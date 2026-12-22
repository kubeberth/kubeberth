package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/apimachinery/pkg/util/validation"
)

func (s *Server) marketRoutes(r chi.Router) {
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			me := identityFromCtx(r.Context())
			w.Header().Set("Cache-Control", "private, no-store")
			if !isAdminOrOps(me) || me.UserID == "" || me.Username == "" || me.TokenID != "" || (isTeamLead(me) && me.TeamID == "") {
				writeErr(w, 403, "market access denied")
				return
			}
			next.ServeHTTP(w, r)
		})
	})
	r.Get("/settings", s.getMarketSettings)
	r.Put("/settings", s.updateMarketSettings)
	r.Get("/sources", s.listMarketSources)
	r.Post("/sources", s.createMarketSource)
	r.Put("/sources/{id}", s.updateMarketSource)
	r.Delete("/sources/{id}", s.deleteMarketSource)
	r.Get("/sources/catalog", s.listMarketSourcesCatalog)
	r.Post("/sources/{id}/import", s.importMarketSourceChart)
	r.Post("/sources/{id}/install", s.installMarketSourceChart)

	r.Get("/versions", s.listMarketVersions)
	r.Post("/versions", s.uploadMarketVersion)
	r.Post("/capture", s.captureMarketVersion)
	r.Post("/install-upload", s.installUploadedMarketChart)
	r.Post("/versions/{id}/transition", s.transitionMarketVersion)
	r.Get("/versions/{id}/download", s.downloadMarketVersion)
	r.Post("/versions/{id}/preview", s.previewMarketVersion)
	r.Post("/versions/{id}/install", s.installMarketVersion)

	r.Get("/installs", s.listMarketInstalls)
	r.Put("/installs/{id}", s.updateMarketInstall)
	r.Delete("/installs/{id}", s.deleteMarketInstall)
	r.Post("/installs/{id}/ui-token", s.issueMarketUIToken)
}

// Keep visibility and mutations on the same policy, including direct links.
// Downloading is necessary for independent review. It never activates a package.
func marketActions(me *ext.Identity, v *store.MarketVersion, allowSelfPublish bool) []string {
	admin := isGlobalAdmin(me)
	owner := me.UserID == v.AuthorID && canViewTeam(me, v.TeamID)
	if !owner && !admin && !(v.Status == "published" && (v.Visibility == "enterprise" || canViewTeam(me, v.TeamID))) {
		return nil
	}
	actions := []string{"download"}
	switch v.Status {
	case "draft", "rejected", "withdrawn":
		if owner {
			actions = append(actions, "submit")
		}
		if admin && allowSelfPublish {
			actions = append(actions, "publish")
		}
	case "pending":
		if admin && (!owner || allowSelfPublish) {
			actions = append(actions, "publish", "reject")
		}
	case "published":
		actions = append(actions, "preview", "install")
		if admin {
			actions = append(actions, "withdraw")
		}
	}
	return actions
}

type marketItem struct {
	*store.MarketVersion
	AllowedActions []string `json:"allowedActions"`
}

func marketResponse(me *ext.Identity, v *store.MarketVersion, allowSelfPublish bool) marketItem {
	view := *v
	// Review discussion and source identifiers are private to authors and reviewers.
	if !isGlobalAdmin(me) && me.UserID != v.AuthorID {
		view.SourceSpaceID, view.ReviewNote, view.AuthorID = "", "", ""
	}
	return marketItem{&view, marketActions(me, v, allowSelfPublish)}
}

func (s *Server) listMarketVersions(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	allowSelf := s.marketAllowSelfPublish(r.Context())
	versions, err := s.store.ListMarketVersions(r.Context())
	if err != nil {
		writeErr(w, 500, "cannot read market versions")
		return
	}
	items := make([]marketItem, 0, len(versions))
	for _, v := range versions {
		if len(marketActions(me, v, allowSelf)) != 0 {
			items = append(items, marketResponse(me, v, allowSelf))
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "allowSelfPublish": allowSelf})
}

func decodeMarketInput(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		writeErr(w, 400, "invalid market request")
		return false
	}
	return true
}

func validMarketVisibility(visibility string) bool {
	return visibility == "team" || visibility == "enterprise"
}

func (s *Server) uploadMarketVersion(w http.ResponseWriter, r *http.Request) {
	// Bound both the file and multipart overhead, including unexpected fields.
	r.Body = http.MaxBytesReader(w, r.Body, helm.MaxMarketChartBytes+(128<<10))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeErr(w, 413, "chart upload exceeds limit")
			return
		}
		writeErr(w, 400, "expected multipart chart upload")
		return
	}
	defer r.MultipartForm.RemoveAll()
	form := r.MultipartForm
	if len(form.File) != 1 || len(form.File["chart"]) != 1 || len(form.Value["visibility"]) != 1 || len(form.Value["teamId"]) != 1 {
		writeErr(w, 400, "expected one chart, teamId and visibility")
		return
	}
	teamID, visibility := form.Value["teamId"][0], form.Value["visibility"][0]
	if !canViewTeam(identityFromCtx(r.Context()), teamID) {
		writeErr(w, 403, "team access denied")
		return
	}
	if !validMarketVisibility(visibility) {
		writeErr(w, 400, "invalid visibility")
		return
	}
	team, err := s.store.GetTeam(r.Context(), teamID)
	if err != nil || team.ID != teamID {
		writeErr(w, 404, "team not found")
		return
	}
	file := form.File["chart"][0]
	if file.Size > helm.MaxMarketChartBytes {
		writeErr(w, 413, "chart must be at most 16 MiB")
		return
	}
	f, err := file.Open()
	if err != nil {
		writeErr(w, 400, "cannot open chart")
		return
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		writeErr(w, 400, "cannot read chart")
		return
	}
	s.saveMarketDraft(w, r, teamID, visibility, "", data)
}

func (s *Server) marketSpace(w http.ResponseWriter, r *http.Request, id string) *store.Space {
	sp, err := s.store.GetSpace(r.Context(), id)
	if err != nil || sp.ID != id || sp.Namespace == "" || sp.TeamID == "" || sp.ClusterID == "" {
		writeErr(w, 404, "space not found")
		return nil
	}
	if !s.requireNormalSpace(w, r, sp) {
		return nil
	}
	if sp.Sleeping || (sp.TTLExpiresAt != nil && !sp.TTLExpiresAt.After(time.Now())) {
		writeErr(w, 409, "space is asleep or expired")
		return nil
	}
	return sp
}

func (s *Server) captureMarketVersion(w http.ResponseWriter, r *http.Request) {
	var in struct{ SpaceID, Name, Version, Visibility string }
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if _, err := semver.StrictNewVersion(in.Version); err != nil || len(in.Version) > 128 || len(validation.IsDNS1123Label(in.Name)) > 0 || !validMarketVisibility(in.Visibility) {
		writeErr(w, 400, "expected valid chart name, semantic version and visibility")
		return
	}
	sp := s.marketSpace(w, r, in.SpaceID)
	if sp == nil {
		return
	}
	cluster, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, 404, "cluster not found")
		return
	}
	result, err := s.capture.ExportMarketChart(r.Context(), cluster, sp.Namespace, in.Name, in.Version)
	if err != nil {
		writeErr(w, 422, "cannot capture workloads and services; check access or upload a prepared chart")
		return
	}
	s.saveMarketDraft(w, r, sp.TeamID, in.Visibility, sp.ID, result.ArchiveBytes)
}

func marketDigest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func (s *Server) saveMarketDraft(w http.ResponseWriter, r *http.Request, team, visibility, source string, data []byte) {
	s.saveMarketPackage(w, r, team, visibility, source, data, false)
}

func (s *Server) saveMarketPackage(w http.ResponseWriter, r *http.Request, team, visibility, source string, data []byte, autoPublish bool) {
	me := identityFromCtx(r.Context())
	allowSelf := s.marketAllowSelfPublish(r.Context())
	result, err := helm.InspectMarketChartIsolated(r.Context(), data, "preview", "default")
	if err != nil {
		writeErr(w, 422, err.Error())
		return
	}
	now := time.Now().UTC()
	status := "draft"
	reviewedBy := ""
	if autoPublish && isGlobalAdmin(me) && allowSelf {
		status = "published"
		reviewedBy = me.Username
	}
	version := &store.MarketVersion{
		ID: uuid.NewString(), TeamID: team, Name: result.Name, Version: result.Version, Description: result.Description,
		Visibility: visibility, Status: status, SHA256: marketDigest(data), ArchiveSize: len(data), ArchiveBytes: data,
		Images: result.Images, Resources: result.Resources, Extension: result.Extension, SourceSpaceID: source,
		CreatedBy: me.Username, AuthorID: me.UserID, ReviewedBy: reviewedBy,
		Revision: 1, CreatedAt: now, UpdatedAt: now,
	}
	if err := s.store.CreateMarketVersion(r.Context(), version); err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeErr(w, 409, "this team already owns this application version; increment the chart version")
			return
		}
		writeErr(w, 500, "cannot save market draft")
		return
	}
	s.recordMarketAction(r, "create", version, 201)
	if status == "published" {
		s.recordMarketAction(r, "publish", version, 201)
	}
	writeJSON(w, 201, marketResponse(me, version, allowSelf))
}

func (s *Server) recordMarketAction(r *http.Request, action string, v *store.MarketVersion, status int) {
	me := identityFromCtx(r.Context())
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source: "console", MemberID: me.UserID, Username: me.Username, TeamID: v.TeamID, Verb: "market_" + action,
		Resource: "marketversions", Name: v.ID, Subresource: v.Status, RequestID: uuid.NewString(), StatusCode: status,
		Detail: fmt.Sprintf("%s@%s sha256=%s revision=%d", v.Name, v.Version, v.SHA256, v.Revision), CreatedAt: time.Now().UTC(),
	})
}

func (s *Server) marketVersion(w http.ResponseWriter, r *http.Request, action string, withBytes bool) *store.MarketVersion {
	v, err := s.store.GetMarketVersion(r.Context(), chi.URLParam(r, "id"), withBytes)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, 404, "market version not found")
		} else {
			writeErr(w, 500, "cannot read market version")
		}
		return nil
	}
	allowSelf := s.marketAllowSelfPublish(r.Context())
	allowed := marketActions(identityFromCtx(r.Context()), v, allowSelf)
	if len(allowed) == 0 {
		writeErr(w, 404, "market version not found")
		return nil
	}
	if !slices.Contains(allowed, action) {
		writeErr(w, 403, "operation not allowed for this version")
		return nil
	}
	if withBytes && (len(v.ArchiveBytes) != v.ArchiveSize || marketDigest(v.ArchiveBytes) != v.SHA256) {
		writeErr(w, 409, "stored package integrity check failed")
		return nil
	}
	return v
}

func (s *Server) transitionMarketVersion(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action   string
		Revision int
		Note     string
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	next := map[string]string{"submit": "pending", "publish": "published", "reject": "rejected", "withdraw": "withdrawn"}[in.Action]
	in.Note = strings.TrimSpace(in.Note)
	if next == "" || (in.Action == "reject" && in.Note == "") || len([]rune(in.Note)) > 500 {
		writeErr(w, 400, "invalid action or review note (up to 500 characters; required for rejection)")
		return
	}
	v := s.marketVersion(w, r, in.Action, in.Action == "publish" || in.Action == "submit")
	if v == nil {
		return
	}
	if in.Revision != v.Revision {
		writeErr(w, 409, "market version has changed; refresh and retry")
		return
	}
	me := identityFromCtx(r.Context())
	v.Status = next
	v.ReviewedBy, v.ReviewNote = me.Username, in.Note
	if in.Action == "submit" {
		v.ReviewedBy, v.ReviewNote = "", ""
	}
	v.Revision++
	v.UpdatedAt = time.Now().UTC()
	if err := s.store.UpdateMarketVersion(r.Context(), v, in.Revision); err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeErr(w, 409, "market version has changed; refresh and retry")
			return
		}
		writeErr(w, 500, "cannot persist market review")
		return
	}
	s.recordMarketAction(r, in.Action, v, 200)
	writeJSON(w, 200, marketResponse(me, v, s.marketAllowSelfPublish(r.Context())))
}

func (s *Server) marketAllowSelfPublish(ctx context.Context) bool {
	if s.store == nil {
		return false
	}
	v, err := s.store.GetSetting(ctx, settingMarketAllowSelfPublish)
	return err == nil && strings.EqualFold(strings.TrimSpace(v), "true")
}

func (s *Server) downloadMarketVersion(w http.ResponseWriter, r *http.Request) {
	v := s.marketVersion(w, r, "download", true)
	if v == nil {
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", v.Name+"-"+v.Version+".tgz"))
	s.recordMarketAction(r, "download", v, 200)
	_, _ = w.Write(v.ArchiveBytes)
}

func (s *Server) previewMarketVersion(w http.ResponseWriter, r *http.Request) {
	var in struct{ SpaceID, ReleaseName string }
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if in.ReleaseName == "" {
		writeErr(w, 400, "release name required")
		return
	}
	v := s.marketVersion(w, r, "preview", true)
	if v == nil {
		return
	}
	sp := s.marketSpace(w, r, in.SpaceID)
	if sp == nil {
		return
	}
	if v.Visibility == "team" && sp.TeamID != v.TeamID {
		writeErr(w, 403, "team-only version cannot target another team")
		return
	}
	plan, err := helm.InspectMarketChartIsolated(r.Context(), v.ArchiveBytes, in.ReleaseName, sp.Namespace)
	if err != nil {
		writeErr(w, 422, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{
		"spaceId": sp.ID, "clusterId": sp.ClusterID, "namespace": sp.Namespace, "releaseName": in.ReleaseName,
		"resources": plan.Resources, "images": plan.Images, "sha256": v.SHA256,
	})
}
