package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

// --- Module A: Release Tracks & Immutable App Releases (Dev -> Test -> Prod + Helm Chart Export) ---

func (s *Server) handleListReleaseTracks(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && me.TeamID == "") {
		writeErr(w, 403, "release access denied")
		return
	}
	teamID := r.URL.Query().Get("teamId")
	if isTeamLead(me) {
		teamID = me.TeamID
	}
	tracks, err := s.store.ListReleaseTracks(r.Context(), teamID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	spaces, _ := s.store.ListSpaces(r.Context(), "", "")
	spaceMap := map[string]*store.Space{}
	for _, sp := range spaces {
		spaceMap[sp.ID] = sp
	}

	type trackView struct {
		*store.ReleaseTrack
		DevSpaceName  string              `json:"devSpaceName,omitempty"`
		DevNamespace  string              `json:"devNamespace,omitempty"`
		DevEnv        string              `json:"devEnv,omitempty"`
		TestSpaceName string              `json:"testSpaceName,omitempty"`
		TestNamespace string              `json:"testNamespace,omitempty"`
		TestEnv       string              `json:"testEnv,omitempty"`
		ProdSpaceName string              `json:"prodSpaceName,omitempty"`
		ProdNamespace string              `json:"prodNamespace,omitempty"`
		ProdEnv       string              `json:"prodEnv,omitempty"`
		ProdFrozen    bool                `json:"prodFrozen,omitempty"`
		Releases      []*store.AppRelease `json:"releases"`
	}

	out := make([]trackView, 0, len(tracks))
	for _, tr := range tracks {
		tr.TeamName = teamNames[tr.TeamID]
		rels, _ := s.store.ListAppReleases(r.Context(), tr.ID)
		if rels == nil {
			rels = []*store.AppRelease{}
		}
		if tr.ProdSpaceID != "" {
			available := map[string]bool{}
			snapshots, _ := s.store.ListSpaceSnapshots(r.Context(), tr.ProdSpaceID)
			for _, sn := range snapshots {
				available[sn.ID] = sn.ResourceCount > 0
			}
			// Find the earliest deployed release on this track for legacy Beta 3 backward compatibility.
			earliestProdID := ""
			var earliestProdAt time.Time
			for _, rel := range rels {
				if rel.ProdStatus != "deployed" {
					continue
				}
				at := rel.CreatedAt
				if rel.ProdDeployedAt != nil && !rel.ProdDeployedAt.IsZero() {
					at = *rel.ProdDeployedAt
				}
				if earliestProdID == "" || at.Before(earliestProdAt) {
					earliestProdID = rel.ID
					earliestProdAt = at
				}
			}
			for i, rel := range rels {
				if rel.ProdPreSnapshotID != "" && !available[rel.ProdPreSnapshotID] {
					cp := *rel
					cp.ProdPreSnapshotID = ""
					cp.ProdPreSnapshotState = "missing"
					rels[i] = &cp
					continue
				}
				if rel.ProdPreSnapshotID != "" && rel.ProdPreSnapshotState == "" {
					cp := *rel
					cp.ProdPreSnapshotState = "captured"
					rels[i] = &cp
					continue
				}
				if rel.ProdStatus == "deployed" && rel.ProdPreSnapshotID == "" && rel.ProdPreSnapshotState == "" {
					cp := *rel
					if rel.ID == earliestProdID {
						cp.ProdPreSnapshotState = "first_deploy"
					} else {
						cp.ProdPreSnapshotState = "missing"
					}
					rels[i] = &cp
				}
			}
		}
		// Strip bulky manifestYaml in list payloads to keep swimlane snappy
		slimRels := make([]*store.AppRelease, 0, len(rels))
		for _, rel := range rels {
			cp := *rel
			cp.ManifestYAML = ""
			slimRels = append(slimRels, &cp)
		}
		tv := trackView{ReleaseTrack: tr, Releases: slimRels}
		if sp := spaceMap[tr.DevSpaceID]; sp != nil {
			tv.DevSpaceName = sp.Name
			tv.DevNamespace = sp.Namespace
			tv.DevEnv = sp.Environment
		}
		if sp := spaceMap[tr.TestSpaceID]; sp != nil {
			tv.TestSpaceName = sp.Name
			tv.TestNamespace = sp.Namespace
			tv.TestEnv = sp.Environment
		}
		if sp := spaceMap[tr.ProdSpaceID]; sp != nil {
			tv.ProdSpaceName = sp.Name
			tv.ProdNamespace = sp.Namespace
			tv.ProdEnv = sp.Environment
			tv.ProdFrozen = sp.Frozen
		}
		out = append(out, tv)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

func (s *Server) handleCreateReleaseTrack(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	var req struct {
		Name            string           `json:"name"`
		Description     string           `json:"description"`
		TeamID          string           `json:"teamId"`
		DevSpaceID      string           `json:"devSpaceId"`
		TestSpaceID     string           `json:"testSpaceId"`
		ProdSpaceID     string           `json:"prodSpaceId"`
		TestOverlay     store.EnvOverlay `json:"testOverlay"`
		ProdOverlay     store.EnvOverlay `json:"prodOverlay"`
		RequireTestPass *bool            `json:"requireTestPass"`
		AutoFreezeProd  *bool            `json:"autoFreezeProd"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || req.DevSpaceID == "" {
		writeErr(w, http.StatusBadRequest, "name and devSpaceId are required")
		return
	}
	devSp, err := s.store.GetSpace(r.Context(), req.DevSpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "dev space not found")
		return
	}
	teamID := strings.TrimSpace(req.TeamID)
	if teamID == "" {
		teamID = devSp.TeamID
	}
	if isTeamLead(me) && teamID != me.TeamID {
		writeErr(w, http.StatusForbidden, "team lead can only create release tracks in their own team")
		return
	}
	if isTeamLead(me) && strings.TrimSpace(req.ProdSpaceID) != "" {
		writeErr(w, http.StatusForbidden, "platform admin permission required to bind a production space")
		return
	}
	reqTestPass := true
	if req.RequireTestPass != nil {
		reqTestPass = *req.RequireTestPass
	}
	autoFreeze := true
	if req.AutoFreezeProd != nil {
		autoFreeze = *req.AutoFreezeProd
	}
	tr := &store.ReleaseTrack{
		ID:              "trk-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Name:            req.Name,
		Description:     strings.TrimSpace(req.Description),
		TeamID:          teamID,
		DevSpaceID:      req.DevSpaceID,
		TestSpaceID:     strings.TrimSpace(req.TestSpaceID),
		ProdSpaceID:     strings.TrimSpace(req.ProdSpaceID),
		TestOverlay:     req.TestOverlay,
		ProdOverlay:     req.ProdOverlay,
		RequireTestPass: reqTestPass,
		AutoFreezeProd:  autoFreeze,
		CreatedBy:       me.Username,
	}
	tr.DevSpaceID = strings.TrimSpace(tr.DevSpaceID)
	if err := s.checkTrackSpaces(r.Context(), tr); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.store.CreateReleaseTrack(r.Context(), tr); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("create release track failed: %v", err))
		return
	}
	writeJSON(w, http.StatusCreated, tr)
}

func (s *Server) handleUpdateReleaseTrack(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "team lead cannot modify another team's release track")
		return
	}
	var req struct {
		Name            string            `json:"name"`
		Description     *string           `json:"description"`
		DevSpaceID      string            `json:"devSpaceId"`
		TestSpaceID     *string           `json:"testSpaceId"`
		ProdSpaceID     *string           `json:"prodSpaceId"`
		TestOverlay     *store.EnvOverlay `json:"testOverlay"`
		ProdOverlay     *store.EnvOverlay `json:"prodOverlay"`
		RequireTestPass *bool             `json:"requireTestPass"`
		AutoFreezeProd  *bool             `json:"autoFreezeProd"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if isTeamLead(me) && (tr.ProdSpaceID != "" || req.ProdSpaceID != nil) {
		writeErr(w, 403, "production binding changes require administrator or operations role")
		return
	}
	if strings.TrimSpace(req.Name) != "" {
		tr.Name = strings.TrimSpace(req.Name)
	}
	if req.Description != nil {
		tr.Description = strings.TrimSpace(*req.Description)
	}
	if strings.TrimSpace(req.DevSpaceID) != "" {
		tr.DevSpaceID = strings.TrimSpace(req.DevSpaceID)
	}
	if req.TestSpaceID != nil {
		tr.TestSpaceID = strings.TrimSpace(*req.TestSpaceID)
	}
	if req.ProdSpaceID != nil {
		tr.ProdSpaceID = strings.TrimSpace(*req.ProdSpaceID)
	}
	if req.TestOverlay != nil {
		tr.TestOverlay = *req.TestOverlay
	}
	if req.ProdOverlay != nil {
		tr.ProdOverlay = *req.ProdOverlay
	}
	if req.RequireTestPass != nil {
		tr.RequireTestPass = *req.RequireTestPass
	}
	if req.AutoFreezeProd != nil {
		tr.AutoFreezeProd = *req.AutoFreezeProd
	}
	if err := s.checkTrackSpaces(r.Context(), tr); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.store.UpdateReleaseTrack(r.Context(), tr); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, tr)
}

func (s *Server) handleDeleteReleaseTrack(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "team lead cannot delete another team's release track")
		return
	}
	if tr.ProdSpaceID != "" && !isGlobalAdmin(me) {
		writeErr(w, 403, "only administrators and operators may remove production bindings")
		return
	}
	if err := s.store.DeleteReleaseTrack(r.Context(), tr.ID); err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleCutRelease(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "team lead can only cut releases for their own team")
		return
	}
	var req struct {
		Version string `json:"version"`
		Notes   string `json:"notes"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	ver := strings.TrimSpace(req.Version)
	if ver == "" {
		existing, _ := s.store.ListAppReleases(r.Context(), tr.ID)
		ver = fmt.Sprintf("v1.0.%d", len(existing))
	}
	devSp, err := s.store.GetSpace(r.Context(), tr.DevSpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "dev space not found")
		return
	}
	if devSp.TeamID != tr.TeamID {
		writeErr(w, 403, "release team mismatch")
		return
	}
	if !s.requireNormalSpace(w, r, devSp) {
		return
	}
	devCluster, err := s.store.GetCluster(r.Context(), devSp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "dev cluster not found")
		return
	}

	captured, err := s.k8sMgr.CaptureImmutableRelease(r.Context(), devCluster, devSp.Namespace)
	if err != nil {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("capture dev space release: %v", err))
		return
	}
	if len(captured.Resources) == 0 {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("dev space %s (ns/%s) has no capturable workloads, services, or configmaps", devSp.Name, devSp.Namespace))
		return
	}

	rel := &store.AppRelease{
		ID:           "rel-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		TrackID:      tr.ID,
		TrackName:    tr.Name,
		TeamID:       tr.TeamID,
		Version:      ver,
		Notes:        strings.TrimSpace(req.Notes),
		ManifestYAML: captured.ManifestYAML,
		Images:       captured.Images,
		Resources:    captured.Resources,
		HasMigration: captured.HasMigration,
		CurrentStage: "dev",
		TestStatus:   "pending",
		ProdStatus:   "pending",
		CreatedBy:    me.Username,
	}
	if err := s.store.CreateAppRelease(r.Context(), rel); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("save release failed: %v", err))
		return
	}
	writeJSON(w, http.StatusCreated, rel)
}

func (s *Server) handleGetAppRelease(w http.ResponseWriter, r *http.Request) {
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	me := identityFromCtx(r.Context())
	if !canViewTeam(me, rel.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	writeJSON(w, http.StatusOK, rel)
}

func (s *Server) handleDiffRelease(w http.ResponseWriter, r *http.Request) {
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), rel.TrackID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(identityFromCtx(r.Context()), tr.TeamID) {
		writeErr(w, 403, "release access denied")
		return
	}
	stage := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("stage")))
	if stage == "" {
		stage = "test"
	}
	var targetSpaceID string
	var overlay store.EnvOverlay
	switch stage {
	case "test":
		targetSpaceID = tr.TestSpaceID
		overlay = tr.TestOverlay
	case "prod":
		targetSpaceID = tr.ProdSpaceID
		overlay = tr.ProdOverlay
	default:
		writeErr(w, http.StatusBadRequest, "stage must be test or prod")
		return
	}
	if targetSpaceID == "" {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("track %q does not have a %s space bound", tr.Name, stage))
		return
	}
	sp, err := s.store.GetSpace(r.Context(), targetSpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "target space not found")
		return
	}
	if sp.TeamID != tr.TeamID {
		writeErr(w, 409, "release team mismatch")
		return
	}
	cl, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "target cluster not found")
		return
	}
	rendered, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, overlay, sp.Namespace)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Sprintf("apply %s overlay: %v", stage, err))
		return
	}
	diffs, err := s.k8sMgr.DiffReleaseAgainstSpace(r.Context(), cl, sp.Namespace, rendered)
	if err != nil {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("diff target space: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"stage":           stage,
		"targetSpaceName": sp.Name,
		"targetNamespace": sp.Namespace,
		"clusterName":     cl.Name,
		"overlay":         overlay,
		"renderedYaml":    rendered,
		"diffs":           diffs,
	})
}

func (s *Server) handlePromoteReleaseToTest(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), rel.TrackID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	if tr.TestSpaceID == "" {
		writeErr(w, http.StatusBadRequest, "no Test Space bound to this release track")
		return
	}
	testSp, err := s.store.GetSpace(r.Context(), tr.TestSpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "test space not found")
		return
	}
	if testSp.TeamID != tr.TeamID {
		writeErr(w, 403, "test space is outside the release team")
		return
	}
	if !s.requireNormalSpace(w, r, testSp) {
		return
	}
	testCluster, err := s.store.GetCluster(r.Context(), testSp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "test cluster not found")
		return
	}
	rendered, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.TestOverlay, testSp.Namespace)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Sprintf("apply test overlay: %v", err))
		return
	}
	unlock, err := store.LockResourceOperations(r.Context(), s.store, "test-space:"+testSp.ID)
	if err != nil {
		writeErr(w, 409, "another test operation is in progress")
		return
	}
	defer unlock()
	if !s.unchangedTestTarget(r.Context(), rel, tr, testSp) {
		writeErr(w, 409, "test target changed; refresh and retry")
		return
	}
	if rel.ProdStatus == "approval_pending" {
		writeErr(w, 409, "resolve the pending production review before redeploying test")
		return
	}
	rel.TestDeploymentRevision = ""
	rel.TestVerifiedBy = ""
	rel.TestVerifiedAt = nil
	applied, appliedRes, err := s.k8sMgr.DeployReleaseToSpace(r.Context(), testCluster, testSp.Namespace, rendered)
	if err != nil {
		rel.TestStatus = "failed"
		_ = s.store.UpdateAppRelease(r.Context(), rel)
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("deploy to test space: %v", err))
		return
	}
	revision, err := s.k8sMgr.ObserveTestRelease(r.Context(), testCluster, testSp.Namespace, rendered, false)
	if err != nil {
		rel.TestStatus = "failed"
		if saveErr := s.store.UpdateAppRelease(r.Context(), rel); saveErr != nil {
			writeErr(w, 500, "could not save test deployment outcome")
			return
		}
		writeErr(w, 502, "test manifests applied but workload identity is unavailable; inspect the test space before retrying")
		return
	}
	rel.TestDeploymentRevision = revision
	rel.CurrentStage = "test"
	rel.TestStatus = "deployed"
	if err := s.store.UpdateAppRelease(r.Context(), rel); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventReleaseDeployed, map[string]any{
			"releaseId": rel.ID,
			"trackName": tr.Name,
			"version":   rel.Version,
			"stage":     "test",
			"space":     testSp.Name,
			"namespace": testSp.Namespace,
			"actor":     me.Username,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"release":   rel,
		"applied":   applied,
		"resources": appliedRes,
	})
}

// Ignore unrelated service status updates, but reject a different test target,
// artifact or release state after we have waited for the test operation lock.
func (s *Server) unchangedTestTarget(ctx context.Context, rel *store.AppRelease, tr *store.ReleaseTrack, target *store.Space) bool {
	fresh, err := s.store.GetAppRelease(ctx, rel.ID)
	if err != nil || !fresh.UpdatedAt.Equal(rel.UpdatedAt) || fresh.TrackID != tr.ID || fresh.TeamID != tr.TeamID {
		return false
	}
	updated, err := s.store.GetReleaseTrack(ctx, tr.ID)
	if err != nil || updated.TestSpaceID != target.ID || updated.TeamID != tr.TeamID || !updated.UpdatedAt.Equal(tr.UpdatedAt) {
		return false
	}
	sp, err := s.store.GetSpace(ctx, target.ID)
	if err != nil || sp.TeamID != tr.TeamID || sp.ClusterID != target.ClusterID || sp.Namespace != target.Namespace || sp.Frozen || sp.Sleeping {
		return false
	}
	protected, err := s.protected(ctx, sp)
	return err == nil && !protected
}

func (s *Server) handleVerifyReleaseTest(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	if !canViewTeam(me, rel.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	if rel.TestStatus != "deployed" && rel.TestStatus != "verified" {
		writeErr(w, http.StatusBadRequest, "release must be deployed to Test before QA sign-off")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), rel.TrackID)
	if err != nil || tr.TeamID != rel.TeamID || !canViewTeam(me, tr.TeamID) || tr.TestSpaceID == "" {
		writeErr(w, 404, "test target unavailable")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), tr.TestSpaceID)
	if err != nil || sp.TeamID != tr.TeamID || sp.ID != tr.TestSpaceID || sp.ID == tr.ProdSpaceID || sp.ID == tr.DevSpaceID {
		writeErr(w, 409, "test target changed; refresh and retry")
		return
	}
	unlock, err := store.LockResourceOperations(r.Context(), s.store, "test-space:"+sp.ID)
	if err != nil {
		writeErr(w, 409, "another test operation is in progress")
		return
	}
	defer unlock()
	if !s.unchangedTestTarget(r.Context(), rel, tr, sp) {
		writeErr(w, 409, "test target changed; refresh and retry")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, 503, "cannot check test deployment")
		return
	}
	rendered, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.TestOverlay, sp.Namespace)
	if err != nil {
		writeErr(w, 409, "test configuration unavailable; redeploy to test")
		return
	}
	checkCtx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	revision, err := s.k8sMgr.ObserveTestRelease(checkCtx, c, sp.Namespace, rendered, true)
	if errors.Is(err, k8s.ErrReleaseNotReady) {
		writeErr(w, 409, "test workloads or service backends are not ready")
		return
	}
	if errors.Is(err, k8s.ErrReleaseChanged) {
		writeErr(w, 409, "test target changed; redeploy this version to test")
		return
	}
	if err != nil {
		writeErr(w, 503, "cannot check test deployment")
		return
	}
	if rel.TestDeploymentRevision == "" || revision != rel.TestDeploymentRevision {
		writeErr(w, 409, "test identity missing or changed; redeploy this version to test")
		return
	}
	if !s.unchangedTestTarget(r.Context(), rel, tr, sp) {
		writeErr(w, 409, "test target changed; refresh and retry")
		return
	}
	if rel.TestStatus == "verified" {
		writeJSON(w, 200, rel)
		return
	}
	now := time.Now().UTC()
	rel.TestStatus = "verified"
	rel.TestVerifiedBy = me.Username
	rel.TestVerifiedAt = &now
	if err := s.store.UpdateAppRelease(r.Context(), rel); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rel)
}

// Bind the decision to the tested artifact and its exact target configuration.
// A change of environment or approval policy invalidates an outstanding request.
func releaseRevision(rel *store.AppRelease, tr *store.ReleaseTrack, sp *store.Space) string {
	b, _ := json.Marshal([]any{rel.ID, rel.Version, rel.ManifestYAML, rel.TestVerifiedBy, rel.TestVerifiedAt, rel.TestStatus,
		tr.ID, tr.TeamID, tr.DevSpaceID, tr.TestSpaceID, tr.ProdSpaceID, tr.TestOverlay, tr.ProdOverlay, tr.RequireTestPass, tr.AutoFreezeProd,
		sp.ClusterID, sp.ID, sp.Namespace, sp.TeamID})
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func (s *Server) handlePromoteReleaseToProd(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), rel.TrackID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	if tr.ProdSpaceID == "" {
		writeErr(w, http.StatusBadRequest, "no Prod Space bound to this release track")
		return
	}
	if tr.RequireTestPass && tr.TestSpaceID != "" && rel.TestStatus != "verified" {
		writeErr(w, http.StatusBadRequest, "QA verification in Test Space is required before promoting to Prod")
		return
	}
	prodSp, err := s.store.GetSpace(r.Context(), tr.ProdSpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "prod space not found")
		return
	}
	if prodSp.TeamID != tr.TeamID || prodSp.ID == tr.DevSpaceID || prodSp.ID == tr.TestSpaceID {
		writeErr(w, 409, "release space mapping must be reviewed")
		return
	}
	prodCluster, err := s.store.GetCluster(r.Context(), prodSp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "prod cluster not found")
		return
	}
	unlock, err := store.LockResourceOperations(r.Context(), s.store, prodCluster.ID)
	if err != nil {
		writeErr(w, http.StatusConflict, "resource operation in progress; retry later")
		return
	}
	defer unlock()
	rel, err = s.store.GetAppRelease(r.Context(), rel.ID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	if rel.ProdStatus == "deployed" || rel.ProdStatus == "rolled_back" {
		writeErr(w, http.StatusConflict, "release was already deployed; cut a new release")
		return
	}
	if rel.ProdApprovalRequestID != "" {
		previous, err := s.store.GetResourceRequest(r.Context(), rel.ProdApprovalRequestID)
		if err != nil {
			writeErr(w, http.StatusConflict, "release approval requires reconciliation")
			return
		}
		if previous.Status == "pending" || previous.Status == "approved" {
			writeJSON(w, http.StatusAccepted, map[string]any{"release": rel, "request": previous})
			return
		}
	}
	teamName := prodSp.TeamName
	if t, err := s.store.GetTeam(r.Context(), prodSp.TeamID); err == nil {
		teamName = t.Name
	}

	var body struct {
		Reason string `json:"reason"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	reason := strings.TrimSpace(body.Reason)
	if reason == "" {
		reason = fmt.Sprintf("Promote release %s (%s) to Production Space %s", tr.Name, rel.Version, prodSp.Name)
	}

	// Mandatory 🔴 Red-Light Approval Request in existing Approvals Queue!
	reqObj := &store.ResourceRequest{
		ID:              "req-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Type:            "release_prod",
		PreviewRevision: releaseRevision(rel, tr, prodSp),
		Status:          "pending",
		RiskTier:        "red",
		ClusterID:       prodCluster.ID,
		ClusterName:     prodCluster.Name,
		TeamID:          prodSp.TeamID,
		TeamName:        teamName,
		SpaceID:         prodSp.ID,
		SpaceName:       prodSp.Name,
		Namespace:       prodSp.Namespace,
		MemberID:        me.UserID,
		Username:        me.Username,
		Reason:          reason,
		ReleaseID:       rel.ID,
		ReleaseVersion:  rel.Version,
		TrackName:       tr.Name,
	}
	if err := s.store.CreateResourceRequest(r.Context(), reqObj); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	rel.ProdStatus = "approval_pending"
	rel.ProdApprovalRequestID = reqObj.ID
	if err := s.store.UpdateAppRelease(r.Context(), rel); err != nil {
		_ = s.store.DeleteResourceRequest(r.Context(), reqObj.ID)
		writeErr(w, http.StatusInternalServerError, "cannot persist release approval")
		return
	}

	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestCreated, reqObj)
	}

	writeJSON(w, http.StatusAccepted, map[string]any{
		"release": rel,
		"request": reqObj,
		"message": "Production promotion submitted to Approvals Queue (Red-light mandatory gate)",
	})
}

// executeApprovedProdRelease is invoked inside handleApproveRequest when a release_prod request is approved.
// It auto-captures a pre-deploy snapshot, applies ProdOverlay (isolating Vault Secrets), deploys to Prod Space,
// and enables Production Lock (Freeze) if AutoFreezeProd is set.
func (s *Server) executeApprovedProdRelease(ctx context.Context, reqObj *store.ResourceRequest, approver string) error {
	rel, err := s.store.GetAppRelease(ctx, reqObj.ReleaseID)
	if err != nil {
		return fmt.Errorf("release %s not found: %w", reqObj.ReleaseID, err)
	}
	if rel.ProdApprovalRequestID != reqObj.ID || rel.ProdStatus != "approval_pending" {
		return fmt.Errorf("release approval is stale or already executed")
	}
	tr, err := s.store.GetReleaseTrack(ctx, rel.TrackID)
	if err != nil {
		return fmt.Errorf("release track %s not found: %w", rel.TrackID, err)
	}
	prodSp, err := s.store.GetSpace(ctx, tr.ProdSpaceID)
	if err != nil {
		return fmt.Errorf("prod space not found: %w", err)
	}
	if prodSp.TeamID != tr.TeamID || prodSp.ID == tr.DevSpaceID || prodSp.ID == tr.TestSpaceID ||
		prodSp.ID != reqObj.SpaceID || prodSp.ClusterID != reqObj.ClusterID || prodSp.Namespace != reqObj.Namespace || prodSp.TeamID != reqObj.TeamID {
		return fmt.Errorf("production target changed after approval was requested")
	}
	if reqObj.PreviewRevision == "" || reqObj.PreviewRevision != releaseRevision(rel, tr, prodSp) ||
		(tr.RequireTestPass && tr.TestSpaceID != "" && rel.TestStatus != "verified") {
		return fmt.Errorf("release parameters changed or approval predates revision checks; reject and request approval again")
	}
	prodCluster, err := s.store.GetCluster(ctx, prodSp.ClusterID)
	if err != nil {
		return fmt.Errorf("prod cluster not found: %w", err)
	}

	// Capture a complete non-empty configuration set. First deployments may have none.
	prevYAML, prevCount, err := s.k8sMgr.CaptureSpaceSnapshot(ctx, prodCluster, prodSp.Namespace)
	if err != nil {
		return fmt.Errorf("cannot capture a complete pre-deployment snapshot")
	}
	if prevCount > 0 {
		snap := &store.SpaceSnapshot{
			ID:            "snap-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
			SpaceID:       prodSp.ID,
			ClusterID:     prodCluster.ID,
			Namespace:     prodSp.Namespace,
			Label:         fmt.Sprintf("pre-%s-%s", k8s.SanitizeName(tr.Name), rel.Version),
			Note:          fmt.Sprintf("Auto pre-deploy snapshot before promoting %s %s to Prod", tr.Name, rel.Version),
			ResourceCount: prevCount,
			ManifestYAML:  prevYAML,
			CreatedBy:     approver,
		}
		if err := s.store.CreateSpaceSnapshot(ctx, snap); err != nil {
			return fmt.Errorf("cannot save pre-deployment snapshot")
		}
		rel.ProdPreSnapshotID = snap.ID
		rel.ProdPreSnapshotState = "captured"
	} else {
		rel.ProdPreSnapshotState = "first_deploy"
	}

	// 2. Apply deterministic ProdOverlay (replicas, limits, gateway host, VaultSecretMap!)
	rendered, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.ProdOverlay, prodSp.Namespace)
	if err != nil {
		rel.ProdStatus = "failed"
		_ = s.store.UpdateAppRelease(ctx, rel)
		return fmt.Errorf("apply prod overlay: %w", err)
	}

	// 3. Deploy to Prod Space (runs pre-upgrade migration Jobs first)
	if _, _, err := s.k8sMgr.DeployReleaseToSpace(ctx, prodCluster, prodSp.Namespace, rendered); err != nil {
		rel.ProdStatus = "failed"
		_ = s.store.UpdateAppRelease(ctx, rel)
		return fmt.Errorf("deploy to prod space: %w", err)
	}

	// 4. Auto-Freeze Prod Space (Production Lock) so AI kubeconfigs cannot directly mutate prod
	if tr.AutoFreezeProd && !prodSp.Frozen {
		prodSp.Frozen = true
		if err := s.store.UpdateSpace(ctx, prodSp); err != nil {
			return fmt.Errorf("configuration applied but unable to persist the lock; verify the space")
		}
	}

	now := time.Now().UTC()
	rel.CurrentStage = "prod"
	rel.ProdStatus = "deployed"
	rel.ProdDeployedBy = approver
	rel.ProdDeployedAt = &now
	if err := s.store.UpdateAppRelease(ctx, rel); err != nil {
		return err
	}

	reqObj.ResourceName = fmt.Sprintf("%s@%s", tr.Name, rel.Version)
	if tr.ProdOverlay.GatewayHost != "" {
		reqObj.AccessURL = "http://" + tr.ProdOverlay.GatewayHost
	}

	if s.eventBus != nil {
		s.eventBus.Publish(ctx, events.EventReleaseDeployed, map[string]any{
			"releaseId":     rel.ID,
			"trackName":     tr.Name,
			"version":       rel.Version,
			"stage":         "prod",
			"space":         prodSp.Name,
			"namespace":     prodSp.Namespace,
			"preSnapshotId": rel.ProdPreSnapshotID,
			"frozen":        prodSp.Frozen,
			"approver":      approver,
		})
	}
	return nil
}

// Keep the legacy route, but require the same preview, scope and reason as the console.
func (s *Server) handleRollbackReleaseProd(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "production execution requires an administrator or operator")
		return
	}
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, 404, "release not found")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), rel.TrackID)
	if err != nil || tr.ProdSpaceID == "" {
		writeErr(w, 409, "production target unavailable")
		return
	}
	s.submitProduction(w, r, tr.ProdSpaceID, rel.ID, "")
}

func (s *Server) handleExportReleaseHelm(w http.ResponseWriter, r *http.Request) {
	rel, err := s.store.GetAppRelease(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release not found")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), rel.TrackID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	me := identityFromCtx(r.Context())
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}

	stage := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("stage")))
	rendered := rel.ManifestYAML
	images := rel.Images
	var ovErr error
	switch stage {
	case "prod":
		rendered, ovErr = k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.ProdOverlay, "default")
		if ovErr != nil {
			writeErr(w, http.StatusUnprocessableEntity, fmt.Sprintf("apply prod overlay: %v", ovErr))
			return
		}
		if extracted := k8s.ExtractImagesFromYAML(rendered); len(extracted) > 0 {
			images = extracted
		}
	case "test":
		rendered, ovErr = k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.TestOverlay, "default")
		if ovErr != nil {
			writeErr(w, http.StatusUnprocessableEntity, fmt.Sprintf("apply test overlay: %v", ovErr))
			return
		}
		if extracted := k8s.ExtractImagesFromYAML(rendered); len(extracted) > 0 {
			images = extracted
		}
	}

	tgz, err := k8s.ExportReleaseAsHelmChart(tr.Name, rel.Version, tr.Description, rendered, images)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Sprintf("export helm chart: %v", err))
		return
	}
	fileName := fmt.Sprintf("%s-%s.tgz", k8s.SanitizeName(tr.Name), strings.TrimPrefix(rel.Version, "v"))
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", fileName))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(tgz)
}
