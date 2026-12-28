package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/store"
	"helm.sh/helm/v3/pkg/chartutil"
	"k8s.io/client-go/rest"
)

var (
	marketUIKeyMu sync.Mutex
	marketUIKey   []byte
)

func (s *Server) getMarketUIKey() []byte {
	marketUIKeyMu.Lock()
	defer marketUIKeyMu.Unlock()
	if len(marketUIKey) == 32 {
		return marketUIKey
	}
	const keyName = "market_ui_signing_key"
	if s != nil && s.store != nil {
		if raw, err := s.store.GetSetting(context.Background(), keyName); err == nil && len(raw) == 64 {
			if decoded, derr := hex.DecodeString(raw); derr == nil && len(decoded) == 32 {
				marketUIKey = decoded
				return marketUIKey
			}
		}
	}
	buf := make([]byte, 32)
	_, _ = rand.Read(buf)
	marketUIKey = buf
	if s != nil && s.store != nil {
		_ = s.store.SaveSetting(context.Background(), keyName, hex.EncodeToString(buf))
	}
	return marketUIKey
}

type marketUITokenClaims struct {
	InstallID string `json:"i"`
	PageIdx   int    `json:"p"`
	UserID    string `json:"u"`
	Username  string `json:"n"`
	Role      string `json:"r"`
	TeamID    string `json:"t,omitempty"`
	Exp       int64  `json:"e"`
}

func (s *Server) signMarketUIToken(c marketUITokenClaims) string {
	raw, _ := json.Marshal(c)
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, s.getMarketUIKey())
	_, _ = mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + sig
}

func (s *Server) verifyMarketUIToken(tok, installID string, pageIdx int) (*marketUITokenClaims, bool) {
	payload, sig, ok := strings.Cut(strings.TrimSpace(tok), ".")
	if !ok || payload == "" || sig == "" {
		return nil, false
	}
	mac := hmac.New(sha256.New, s.getMarketUIKey())
	_, _ = mac.Write([]byte(payload))
	want := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(sig), []byte(want)) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return nil, false
	}
	var c marketUITokenClaims
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, false
	}
	if c.InstallID != installID || c.PageIdx != pageIdx || c.Exp <= time.Now().Unix() {
		return nil, false
	}
	return &c, true
}

func canAccessMarketInstall(me *ext.Identity, inst *store.MarketInstall) bool {
	if me == nil || inst == nil {
		return false
	}
	if isGlobalAdmin(me) {
		return true
	}
	return canViewTeam(me, inst.TeamID)
}

// POST /api/v1/market/versions/{id}/install
func (s *Server) installMarketVersion(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SpaceID          string `json:"spaceId"`
		ReleaseName      string `json:"releaseName"`
		ValuesYAML       string `json:"valuesYaml"`
		EnableExtension  bool   `json:"enableExtension"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	in.ReleaseName = strings.TrimSpace(in.ReleaseName)
	if in.ReleaseName == "" || chartutil.ValidateReleaseName(in.ReleaseName) != nil {
		writeErr(w, 400, "valid releaseName is required")
		return
	}
	v := s.marketVersion(w, r, "install", true)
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
	s.deployMarketArchive(w, r, sp, deployMarketParams{
		VersionID:       v.ID,
		SourceID:        "local",
		SourceName:      "本地应用",
		ReleaseName:     in.ReleaseName,
		ValuesYAML:      in.ValuesYAML,
		EnableExtension: in.EnableExtension,
		ArchiveBytes:    v.ArchiveBytes,
		AuditVersion:    v,
	})
}

type deployMarketParams struct {
	VersionID       string
	SourceID        string
	SourceName      string
	ReleaseName     string
	ValuesYAML      string
	EnableExtension bool
	ArchiveBytes    []byte
	AuditVersion    *store.MarketVersion
}

func (s *Server) deployMarketArchive(w http.ResponseWriter, r *http.Request, sp *store.Space, p deployMarketParams) {
	cl, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, 404, "cluster not found")
		return
	}
	cc, err := s.k8sMgr.GetClient(cl)
	if err != nil {
		writeErr(w, 502, "cannot connect to target cluster: "+err.Error())
		return
	}

	// Validate chart archive, defaults, rendered resources, and kubeberth.yaml extension declaration in isolation.
	inspected, err := helm.InspectMarketChartIsolated(r.Context(), p.ArchiveBytes, p.ReleaseName, sp.Namespace)
	if err != nil {
		writeErr(w, 422, err.Error())
		return
	}

	extPages, extDisplayName, err := helm.ResolveMarketExtensionPages(inspected.Extension, p.ReleaseName)
	if err != nil {
		writeErr(w, 422, "cannot resolve extension pages: "+err.Error())
		return
	}

	rel, err := s.helmEng.InstallOrUpgrade(r.Context(), cc.RestConfig, sp.Namespace, p.ReleaseName, p.ArchiveBytes, p.ValuesYAML)
	if err != nil {
		writeErr(w, 502, "helm install failed: "+err.Error())
		return
	}
	bindings := make([]store.MarketPageBinding, 0, len(extPages))
	for _, pg := range extPages {
		bindings = append(bindings, store.MarketPageBinding{
			Slot:    pg.Slot,
			Title:   pg.Title,
			Service: pg.Service,
			Port:    pg.Port,
			Path:    pg.Path,
		})
	}
	displayName := extDisplayName
	if displayName == "" {
		displayName = inspected.Name
	}

	me := identityFromCtx(r.Context())
	now := time.Now().UTC()
	inst := &store.MarketInstall{
		ID:               uuid.NewString(),
		VersionID:        p.VersionID,
		SourceID:         p.SourceID,
		SourceName:       p.SourceName,
		ChartName:        inspected.Name,
		ChartVersion:     inspected.Version,
		DisplayName:      displayName,
		SHA256:           marketDigest(p.ArchiveBytes),
		ClusterID:        sp.ClusterID,
		SpaceID:          sp.ID,
		TeamID:           sp.TeamID,
		Namespace:        sp.Namespace,
		ReleaseName:      p.ReleaseName,
		ValuesYAML:       p.ValuesYAML,
		Status:           "installed",
		Extension:        inspected.Extension,
		Pages:            bindings,
		ExtensionEnabled: len(bindings) > 0 && p.EnableExtension,
		InstalledBy:      me.Username,
		CreatedAt:        now,
		UpdatedAt:        now,
	}

	// Upsert if re-deploying the same release in the same space.
	existing, _ := s.store.ListMarketInstalls(r.Context(), sp.ID)
	var updated bool
	for _, ex := range existing {
		if ex.ReleaseName == p.ReleaseName {
			inst.ID = ex.ID
			inst.CreatedAt = ex.CreatedAt
			if err := s.store.UpdateMarketInstall(r.Context(), inst); err != nil {
				writeErr(w, 500, "cannot update install record")
				return
			}
			updated = true
			break
		}
	}
	if !updated {
		if err := s.store.CreateMarketInstall(r.Context(), inst); err != nil {
			writeErr(w, 500, "cannot persist install record")
			return
		}
	}

	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventReleaseDeployed, rel)
	}
	if p.AuditVersion != nil {
		s.recordMarketAction(r, "install", p.AuditVersion, 201)
	} else {
		_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
			Source: "console", MemberID: me.UserID, Username: me.Username, TeamID: sp.TeamID, SpaceID: sp.ID,
			ClusterID: sp.ClusterID, Namespace: sp.Namespace, Verb: "market_install",
			Resource: "marketinstalls", Name: inst.ID, Subresource: p.SourceID, RequestID: uuid.NewString(), StatusCode: 201,
			Detail: fmt.Sprintf("%s@%s release=%s sha256=%s", inst.ChartName, inst.ChartVersion, inst.ReleaseName, inst.SHA256),
			CreatedAt: now,
		})
	}
	writeJSON(w, 201, map[string]any{
		"install": inst,
		"release": rel,
	})
}

// POST /api/v1/market/sources/{id}/install
// Downloads, verifies SHA-256, inspects, and installs a chart from an enabled external Helm source in 1 step.
func (s *Server) installMarketSourceChart(w http.ResponseWriter, r *http.Request) {
	sourceID := chi.URLParam(r, "id")
	var in struct {
		Name            string `json:"name"`
		Version         string `json:"version"`
		SpaceID         string `json:"spaceId"`
		ReleaseName     string `json:"releaseName"`
		ValuesYAML      string `json:"valuesYaml"`
		EnableExtension bool   `json:"enableExtension"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	in.Name = strings.TrimSpace(in.Name)
	in.Version = strings.TrimSpace(in.Version)
	in.ReleaseName = strings.TrimSpace(in.ReleaseName)
	if in.Name == "" || in.Version == "" || in.ReleaseName == "" || chartutil.ValidateReleaseName(in.ReleaseName) != nil {
		writeErr(w, 400, "name, version and valid releaseName are required")
		return
	}
	sp := s.marketSpace(w, r, in.SpaceID)
	if sp == nil {
		return
	}
	var src *MarketSource
	for _, candidate := range s.loadMarketSources(r.Context()) {
		if candidate.ID == sourceID {
			cp := candidate
			src = &cp
			break
		}
	}
	if src != nil && isUnpublishedMarketSource(*src) {
		writeErr(w, 409, unpublishedOfficialErrMsg)
		return
	}
	if src == nil || !src.Enabled {
		writeErr(w, 404, "enabled market source not found")
		return
	}
	idx, err := helm.FetchRepoIndex(r.Context(), src.URL, src.AuthToken)
	if err != nil {
		writeErr(w, 502, "cannot fetch repository index: "+err.Error())
		return
	}
	var matched *helm.RepoChartEntry
	for _, entry := range idx.Entries[in.Name] {
		if entry.Version == in.Version {
			cp := entry
			matched = &cp
			break
		}
	}
	if matched == nil || len(matched.URLs) == 0 {
		writeErr(w, 404, "chart version not found in source repository")
		return
	}
	data, err := helm.DownloadRepoChart(r.Context(), matched.URLs[0], src.AuthToken, matched.Digest)
	if err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	s.deployMarketArchive(w, r, sp, deployMarketParams{
		SourceID:        src.ID,
		SourceName:      src.Name,
		ReleaseName:     in.ReleaseName,
		ValuesYAML:      in.ValuesYAML,
		EnableExtension: in.EnableExtension,
		ArchiveBytes:    data,
	})
}

// POST /api/v1/market/install-upload
// Validates and installs a local Helm .tgz directly into a target space in 1 step.
func (s *Server) installUploadedMarketChart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, helm.MaxMarketChartBytes+(256<<10))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeErr(w, 413, "chart upload exceeds 16 MiB limit")
			return
		}
		writeErr(w, 400, "expected multipart chart upload")
		return
	}
	defer r.MultipartForm.RemoveAll()
	file, _, err := r.FormFile("chart")
	if err != nil {
		writeErr(w, 400, "missing chart file")
		return
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, helm.MaxMarketChartBytes+1))
	if err != nil || len(data) == 0 || len(data) > helm.MaxMarketChartBytes {
		writeErr(w, 413, "chart must be nonempty and at most 16 MiB")
		return
	}
	spaceID := strings.TrimSpace(r.FormValue("spaceId"))
	releaseName := strings.TrimSpace(r.FormValue("releaseName"))
	valuesYAML := r.FormValue("valuesYaml")
	enableExt := r.FormValue("enableExtension") != "false"
	if releaseName == "" || chartutil.ValidateReleaseName(releaseName) != nil {
		writeErr(w, 400, "valid releaseName is required")
		return
	}
	sp := s.marketSpace(w, r, spaceID)
	if sp == nil {
		return
	}
	s.deployMarketArchive(w, r, sp, deployMarketParams{
		SourceID:        "upload",
		SourceName:      "本地上传",
		ReleaseName:     releaseName,
		ValuesYAML:      valuesYAML,
		EnableExtension: enableExt,
		ArchiveBytes:    data,
	})
}

// GET /api/v1/market/installs
func (s *Server) listMarketInstalls(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	spaceID := strings.TrimSpace(r.URL.Query().Get("spaceId"))
	slot := strings.TrimSpace(r.URL.Query().Get("slot"))
	enabledOnly := r.URL.Query().Get("enabledOnly") == "true"

	list, err := s.store.ListMarketInstalls(r.Context(), spaceID)
	if err != nil {
		writeErr(w, 500, "cannot read market installs")
		return
	}
	out := make([]*store.MarketInstall, 0, len(list))
	for _, inst := range list {
		if !canAccessMarketInstall(me, inst) {
			continue
		}
		if enabledOnly && !inst.ExtensionEnabled {
			continue
		}
		if slot != "" {
			hasSlot := false
			for _, p := range inst.Pages {
				if p.Slot == slot {
					hasSlot = true
					break
				}
			}
			if !hasSlot {
				continue
			}
		}
		out = append(out, inst)
	}
	writeJSON(w, 200, map[string]any{"items": out})
}

// PUT /api/v1/market/installs/{id}
func (s *Server) updateMarketInstall(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	inst, err := s.store.GetMarketInstall(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, 404, "market install not found")
		} else {
			writeErr(w, 500, "cannot read market install")
		}
		return
	}
	if !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	var in struct {
		ExtensionEnabled *bool `json:"extensionEnabled"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if in.ExtensionEnabled != nil {
		if *in.ExtensionEnabled && len(inst.Pages) == 0 {
			writeErr(w, 400, "this installed app does not declare any extension UI pages")
			return
		}
		inst.ExtensionEnabled = *in.ExtensionEnabled
	}
	inst.UpdatedAt = time.Now().UTC()
	if err := s.store.UpdateMarketInstall(r.Context(), inst); err != nil {
		writeErr(w, 500, "cannot update market install")
		return
	}
	writeJSON(w, 200, inst)
}

// DELETE /api/v1/market/installs/{id}
func (s *Server) deleteMarketInstall(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	inst, err := s.store.GetMarketInstall(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, 404, "market install not found")
		} else {
			writeErr(w, 500, "cannot read market install")
		}
		return
	}
	if !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	skipHelm := r.URL.Query().Get("recordOnly") == "true"
	helmWarning := ""
	if !skipHelm {
		if cl, err := s.store.GetCluster(r.Context(), inst.ClusterID); err == nil {
			if cc, err := s.k8sMgr.GetClient(cl); err == nil {
				if err := s.helmEng.Uninstall(r.Context(), cc.RestConfig, inst.Namespace, inst.ReleaseName); err != nil {
					helmWarning = err.Error()
				}
			} else {
				helmWarning = err.Error()
			}
		}
	}
	if err := s.store.DeleteMarketInstall(r.Context(), inst.ID); err != nil {
		writeErr(w, 500, "cannot delete market install record")
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": true, "helmWarning": helmWarning})
}

// POST /api/v1/market/installs/{id}/ui-token
// Issues a short-lived token scoped strictly to one installed extension page so
// sandboxed iframes (without allow-same-origin) can securely call their own backend.
func (s *Server) issueMarketUIToken(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	inst, err := s.store.GetMarketInstall(r.Context(), chi.URLParam(r, "id"))
	if err != nil || !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	if !inst.ExtensionEnabled {
		writeErr(w, 403, "extension UI is disabled for this instance")
		return
	}
	var in struct {
		PageIdx int `json:"pageIdx"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if in.PageIdx < 0 || in.PageIdx >= len(inst.Pages) {
		writeErr(w, 404, "extension page not found")
		return
	}
	exp := time.Now().Add(30 * time.Minute)
	tok := s.signMarketUIToken(marketUITokenClaims{
		InstallID: inst.ID,
		PageIdx:   in.PageIdx,
		UserID:    me.UserID,
		Username:  me.Username,
		Role:      me.Role,
		TeamID:    me.TeamID,
		Exp:       exp.Unix(),
	})
	base := fmt.Sprintf("/api/v1/market/installs/%s/ui/%d/", url.PathEscape(inst.ID), in.PageIdx)
	writeJSON(w, 200, map[string]any{
		"token":     tok,
		"url":       base + "?kb_ui_token=" + url.QueryEscape(tok),
		"expiresAt": exp.UTC().Format(time.RFC3339),
	})
}

// handleMarketUIProxy handles BOTH authenticated console session requests AND
// opaque-origin sandboxed iframe requests carrying a valid instance-scoped kb_ui_token.
func (s *Server) handlePublicMarketUIProxy(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") == "null" {
		w.Header().Set("Access-Control-Allow-Origin", "null")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-KB-UI-Token")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	installID := chi.URLParam(r, "id")
	pageIdx, err := strconv.Atoi(chi.URLParam(r, "pageIdx"))
	if err != nil || pageIdx < 0 {
		writeErr(w, 400, "invalid extension page index")
		return
	}

	// Authenticate either via standard session/bearer OR single-instance signed UI token.
	var me *ext.Identity
	if tok := strings.TrimSpace(r.URL.Query().Get("kb_ui_token")); tok != "" {
		if claims, ok := s.verifyMarketUIToken(tok, installID, pageIdx); ok {
			me = &ext.Identity{
				UserID:   claims.UserID,
				Username: claims.Username,
				Role:     claims.Role,
				TeamID:   claims.TeamID,
			}
		}
	} else if tok := strings.TrimSpace(r.Header.Get("X-KB-UI-Token")); tok != "" {
		if claims, ok := s.verifyMarketUIToken(tok, installID, pageIdx); ok {
			me = &ext.Identity{
				UserID:   claims.UserID,
				Username: claims.Username,
				Role:     claims.Role,
				TeamID:   claims.TeamID,
			}
		}
	}
	if me == nil && s.registry != nil && s.registry.Auth != nil {
		if id, err := s.registry.Auth.AuthenticateRequest(r.Context(), r); err == nil {
			me = id
		}
	}
	if me == nil || !isAdminOrOps(me) {
		writeErr(w, 401, "unauthorized")
		return
	}
	s.serveMarketInstallUI(w, r, me, installID, pageIdx)
}

func (s *Server) proxyMarketInstallUI(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	installID := chi.URLParam(r, "id")
	pageIdx, err := strconv.Atoi(chi.URLParam(r, "pageIdx"))
	if err != nil || pageIdx < 0 {
		writeErr(w, 400, "invalid extension page index")
		return
	}
	s.serveMarketInstallUI(w, r, me, installID, pageIdx)
}

func (s *Server) serveMarketInstallUI(w http.ResponseWriter, r *http.Request, me *ext.Identity, installID string, pageIdx int) {
	inst, err := s.store.GetMarketInstall(r.Context(), installID)
	if err != nil || !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	if !inst.ExtensionEnabled || inst.Status != "installed" {
		writeErr(w, 403, "extension UI is disabled for this instance")
		return
	}
	if pageIdx < 0 || pageIdx >= len(inst.Pages) {
		writeErr(w, 404, "extension page not found")
		return
	}
	page := inst.Pages[pageIdx]

	basePrefix := fmt.Sprintf("/api/v1/market/installs/%s/ui/%d", url.PathEscape(inst.ID), pageIdx)
	if r.URL.Path == basePrefix {
		target := basePrefix + "/"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusTemporaryRedirect)
		return
	}

	cl, err := s.store.GetCluster(r.Context(), inst.ClusterID)
	if err != nil {
		writeErr(w, 404, "target cluster not found")
		return
	}
	cc, err := s.k8sMgr.GetClient(cl)
	if err != nil {
		writeErr(w, 502, "cannot connect to target cluster")
		return
	}
	apiURL, err := url.Parse(cc.RestConfig.Host)
	if err != nil || apiURL.Host == "" {
		writeErr(w, 502, "invalid cluster API endpoint")
		return
	}
	rt, err := rest.TransportFor(cc.RestConfig)
	if err != nil {
		writeErr(w, 502, "cannot initialize cluster transport")
		return
	}

	suffix := strings.TrimPrefix(r.URL.Path, basePrefix)
	if suffix == "" {
		suffix = "/"
	}
	// Safely join declared page.Path with requested relative suffix.
	pageBase := page.Path
	if pageBase == "" {
		pageBase = "/"
	}
	upstreamSub := suffix
	if pageBase != "/" {
		if suffix == "/" {
			upstreamSub = pageBase
		} else {
			upstreamSub = strings.TrimRight(pageBase, "/") + "/" + strings.TrimLeft(suffix, "/")
		}
	}
	cleanSub := path.Clean("/" + upstreamSub)
	if strings.HasSuffix(upstreamSub, "/") && cleanSub != "/" {
		cleanSub += "/"
	}

	svcProxyPath := fmt.Sprintf("%s/api/v1/namespaces/%s/services/http:%s:%d/proxy%s",
		strings.TrimRight(apiURL.Path, "/"),
		url.PathEscape(inst.Namespace),
		url.PathEscape(page.Service),
		page.Port,
		cleanSub,
	)

	// Strip kb_ui_token before forwarding query parameters to the plugin Service.
	q := r.URL.Query()
	q.Del("kb_ui_token")
	rawQuery := q.Encode()

	proxy := &httputil.ReverseProxy{
		Transport: rt,
		Director: func(req *http.Request) {
			req.URL.Scheme = apiURL.Scheme
			req.URL.Host = apiURL.Host
			req.Host = apiURL.Host
			req.URL.Path = svcProxyPath
			req.URL.RawPath = ""
			req.URL.RawQuery = rawQuery

			// Never forward KubeBerth console credentials or cookies to third-party plugins.
			req.Header.Del("Cookie")
			req.Header.Del("Authorization")
			req.Header.Del("Proxy-Authorization")
			req.Header.Del("X-KB-UI-Token")

			// Inject trusted read-only platform context headers.
			req.Header.Set("X-KubeBerth-User", me.Username)
			req.Header.Set("X-KubeBerth-User-ID", me.UserID)
			req.Header.Set("X-KubeBerth-Role", me.Role)
			req.Header.Set("X-KubeBerth-Team-ID", inst.TeamID)
			req.Header.Set("X-KubeBerth-Space-ID", inst.SpaceID)
			req.Header.Set("X-KubeBerth-Cluster-ID", inst.ClusterID)
			req.Header.Set("X-KubeBerth-Namespace", inst.Namespace)
			req.Header.Set("X-KubeBerth-Release", inst.ReleaseName)
			req.Header.Set("X-KubeBerth-Base-Path", basePrefix)
		},
		ModifyResponse: func(resp *http.Response) error {
			// Prevent a plugin from planting cookies on the KubeBerth origin.
			resp.Header.Del("Set-Cookie")
			resp.Header.Del("X-Frame-Options")
			resp.Header.Set("X-Content-Type-Options", "nosniff")
			resp.Header.Set("Referrer-Policy", "no-referrer")
			resp.Header.Set("Cache-Control", "private, no-store")
			if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, "//") && !strings.HasPrefix(loc, basePrefix) {
				resp.Header.Set("Location", basePrefix+loc)
			}
			return nil
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, _ error) {
			writeErr(rw, http.StatusBadGateway, "extension service is unreachable; ensure the workload is running and ready")
		},
	}
	proxy.ServeHTTP(w, r)
}
