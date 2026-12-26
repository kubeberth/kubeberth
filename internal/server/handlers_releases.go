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

type releaseTrackSummary struct {
	Total                    int               `json:"total"`
	PendingApproval          int               `json:"pendingApproval"`
	DeployingProd            int               `json:"deployingProd"`
	TestPendingVerify        int               `json:"testPendingVerify"`
	TestVerified             int               `json:"testVerified"`
	DeployedProd             int               `json:"deployedProd"`
	Failed                   int               `json:"failed"`
	HasPendingApproval       bool              `json:"hasPendingApproval"`
	HasDeployingProd         bool              `json:"hasDeployingProd"`
	HasTestPendingVerify     bool              `json:"hasTestPendingVerify"`
	HasFailed                bool              `json:"hasFailed"`
	LatestActivityAt         string            `json:"latestActivityAt,omitempty"`
	LatestTestRelease        *store.AppRelease `json:"latestTestRelease,omitempty"`
	LatestProdAttempt        *store.AppRelease `json:"latestProdAttempt,omitempty"`
	PendingApprovalRelease   *store.AppRelease `json:"pendingApprovalRelease,omitempty"`
	DeployingProdRelease     *store.AppRelease `json:"deployingProdRelease,omitempty"`
	FailedRelease            *store.AppRelease `json:"failedRelease,omitempty"`
	TestPendingVerifyRelease *store.AppRelease `json:"testPendingVerifyRelease,omitempty"`
}

type trackView struct {
	*store.ReleaseTrack
	DevSpaceName         string               `json:"devSpaceName,omitempty"`
	DevNamespace         string               `json:"devNamespace,omitempty"`
	DevEnv               string               `json:"devEnv,omitempty"`
	TestSpaceName        string               `json:"testSpaceName,omitempty"`
	TestNamespace        string               `json:"testNamespace,omitempty"`
	TestEnv              string               `json:"testEnv,omitempty"`
	ProdSpaceName        string               `json:"prodSpaceName,omitempty"`
	ProdNamespace        string               `json:"prodNamespace,omitempty"`
	ProdEnv              string               `json:"prodEnv,omitempty"`
	ProdFrozen           bool                 `json:"prodFrozen,omitempty"`
	SummaryComplete      bool                 `json:"summaryComplete,omitempty"`
	ReleaseTotal         int                  `json:"releaseTotal"`
	ReleasesHasMore      bool                 `json:"releasesHasMore,omitempty"`
	LatestRelease        *store.AppRelease    `json:"latestRelease,omitempty"`
	ActiveProdRelease    *store.AppRelease    `json:"activeProdRelease,omitempty"`
	DeployingProdRelease *store.AppRelease    `json:"deployingProdRelease,omitempty"`
	ReleaseSummary       *releaseTrackSummary `json:"releaseSummary,omitempty"`
	Releases             []*store.AppRelease  `json:"releases"`
}

func relTimeFallback(ts ...time.Time) time.Time {
	for _, t := range ts {
		if !t.IsZero() {
			return t
		}
	}
	return time.Time{}
}

func ptrTime(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

func newerReleaseCandidate(candAt time.Time, candID string, cur *store.AppRelease, curAt time.Time) bool {
	if cur == nil {
		return true
	}
	if !candAt.Equal(curAt) {
		return candAt.After(curAt)
	}
	return candID > cur.ID
}

func slimReleaseCopy(rel *store.AppRelease) *store.AppRelease {
	if rel == nil {
		return nil
	}
	cp := *rel
	cp.ManifestYAML = ""
	return &cp
}

func (s *Server) buildReleaseTrackViews(
	ctx context.Context,
	pageTracks []*store.ReleaseTrack,
	teamNames map[string]string,
	spaceMap map[string]*store.Space,
	prefetchedRels map[string][]*store.AppRelease,
	releaseLimit int,
) []trackView {
	missingTrackIDs := make([]string, 0, len(pageTracks))
	prodSpaceIDs := make([]string, 0, len(pageTracks))
	for _, tr := range pageTracks {
		if prefetchedRels == nil {
			missingTrackIDs = append(missingTrackIDs, tr.ID)
		} else if _, ok := prefetchedRels[tr.ID]; !ok {
			missingTrackIDs = append(missingTrackIDs, tr.ID)
		}
		if tr.ProdSpaceID != "" {
			prodSpaceIDs = append(prodSpaceIDs, tr.ProdSpaceID)
		}
	}

	relsByTrack := make(map[string][]*store.AppRelease, len(pageTracks))
	for id, rels := range prefetchedRels {
		relsByTrack[id] = rels
	}
	if len(missingTrackIDs) > 0 {
		allRels, _ := s.store.ListAppReleasesByTrackIDs(ctx, missingTrackIDs)
		for _, rel := range allRels {
			if rel != nil {
				relsByTrack[rel.TrackID] = append(relsByTrack[rel.TrackID], rel)
			}
		}
	}

	snapAvailableBySpace := make(map[string]map[string]bool, len(prodSpaceIDs))
	if len(prodSpaceIDs) > 0 {
		allSnaps, _ := s.store.ListSpaceSnapshotsBySpaceIDs(ctx, prodSpaceIDs)
		for _, sn := range allSnaps {
			if sn == nil {
				continue
			}
			m := snapAvailableBySpace[sn.SpaceID]
			if m == nil {
				m = map[string]bool{}
				snapAvailableBySpace[sn.SpaceID] = m
			}
			m[sn.ID] = sn.ResourceCount > 0
		}
	}

	includeSummary := releaseLimit >= 0
	out := make([]trackView, 0, len(pageTracks))
	for _, tr := range pageTracks {
		trCopy := *tr
		trCopy.TeamName = teamNames[tr.TeamID]
		rels := normalizeTrackReleases(&trCopy, relsByTrack[tr.ID], snapAvailableBySpace[tr.ProdSpaceID])
		relTotal := len(rels)

		visibleRels := rels
		releasesHasMore := false
		if releaseLimit >= 0 && len(visibleRels) > releaseLimit {
			visibleRels = visibleRels[:releaseLimit]
			releasesHasMore = true
		}
		// Strip bulky manifestYaml in list payloads to keep swimlane snappy
		slimRels := make([]*store.AppRelease, 0, len(visibleRels))
		for _, rel := range visibleRels {
			slimRels = append(slimRels, slimReleaseCopy(rel))
		}

		tv := trackView{
			ReleaseTrack:    &trCopy,
			ReleaseTotal:    relTotal,
			ReleasesHasMore: releasesHasMore,
			Releases:        slimRels,
		}

		// Attach full lightweight summary ONLY when releaseLimit >= 0 (e.g. releaseLimit=0)
		// so legacy default full-history requests do not duplicate bulky AppRelease objects.
		if includeSummary {
			summary := &releaseTrackSummary{Total: relTotal}
			var (
				latestRel, activeProdRel, pendingProdRel, latestFailedRel *store.AppRelease
				deployingProdRel                                          *store.AppRelease
				testRel, latestProdAttempt, testPendingVerifyRel          *store.AppRelease
				latestCreatedAt, latestUpdatedAt, activeProdAt            time.Time
				pendingProdAt, deployingProdAt, latestFailedAt, testRelAt time.Time
				latestProdAttemptAt, latestActivityAt                     time.Time
				testPendingVerifyAt                                       time.Time
			)
			for _, rel := range rels {
				actAt := relTimeFallback(rel.UpdatedAt, rel.CreatedAt)
				if actAt.After(latestActivityAt) {
					latestActivityAt = actAt
				}

				createdAt := relTimeFallback(rel.CreatedAt, rel.UpdatedAt)
				if latestRel == nil ||
					createdAt.After(latestCreatedAt) ||
					(createdAt.Equal(latestCreatedAt) && (rel.UpdatedAt.After(latestUpdatedAt) || (rel.UpdatedAt.Equal(latestUpdatedAt) && rel.ID > latestRel.ID))) {
					latestRel = rel
					latestCreatedAt = createdAt
					latestUpdatedAt = rel.UpdatedAt
				}

				if rel.ProdStatus == "deployed" {
					summary.DeployedProd++
					pAt := relTimeFallback(ptrTime(rel.ProdDeployedAt), rel.UpdatedAt, rel.CreatedAt)
					if newerReleaseCandidate(pAt, rel.ID, activeProdRel, activeProdAt) {
						activeProdRel = rel
						activeProdAt = pAt
					}
				}
				if rel.ProdStatus == "deploying" {
					summary.DeployingProd++
					dAt := relTimeFallback(ptrTime(rel.ProdDeployStartedAt), rel.UpdatedAt, rel.CreatedAt)
					if newerReleaseCandidate(dAt, rel.ID, deployingProdRel, deployingProdAt) {
						deployingProdRel = rel
						deployingProdAt = dAt
					}
				}
				if rel.ProdStatus == "approval_pending" {
					summary.PendingApproval++
					if newerReleaseCandidate(actAt, rel.ID, pendingProdRel, pendingProdAt) {
						pendingProdRel = rel
						pendingProdAt = actAt
					}
				}
				if rel.TestStatus == "failed" || rel.ProdStatus == "failed" {
					summary.Failed++
					if newerReleaseCandidate(actAt, rel.ID, latestFailedRel, latestFailedAt) {
						latestFailedRel = rel
						latestFailedAt = actAt
					}
				}
				if rel.TestStatus == "verified" {
					summary.TestVerified++
				}
				if rel.TestStatus == "deployed" || rel.TestStatus == "verified" {
					tAt := relTimeFallback(ptrTime(rel.TestVerifiedAt), rel.UpdatedAt, rel.CreatedAt)
					if newerReleaseCandidate(tAt, rel.ID, testRel, testRelAt) {
						testRel = rel
						testRelAt = tAt
					}
				}
				if rel.ProdStatus == "deploying" || rel.ProdStatus == "deployed" || rel.ProdStatus == "failed" || rel.ProdStatus == "rolled_back" {
					pAt := relTimeFallback(ptrTime(rel.ProdDeployStartedAt), ptrTime(rel.ProdDeployedAt), rel.UpdatedAt, rel.CreatedAt)
					if newerReleaseCandidate(pAt, rel.ID, latestProdAttempt, latestProdAttemptAt) {
						latestProdAttempt = rel
						latestProdAttemptAt = pAt
					}
				}
			}

			// Second cheap pass over track releases using resolved activeProdRel / activeProdAt
			// to reproduce exact ReleasesView hasVerify and Workbench buildReminders testCandidate.
			for _, rel := range rels {
				if rel.TestStatus != "deployed" || (rel.TestVerifiedAt != nil && !rel.TestVerifiedAt.IsZero()) {
					continue
				}
				if trCopy.TestSpaceID != "" && (activeProdRel == nil || rel.ID != activeProdRel.ID) {
					summary.TestPendingVerify++
				}
				if rel.ProdStatus != "deployed" && rel.ProdStatus != "deploying" {
					actAt := relTimeFallback(rel.UpdatedAt, rel.CreatedAt)
					if (activeProdAt.IsZero() || !actAt.Before(activeProdAt)) &&
						newerReleaseCandidate(actAt, rel.ID, testPendingVerifyRel, testPendingVerifyAt) {
						testPendingVerifyRel = rel
						testPendingVerifyAt = actAt
					}
				}
			}

			summary.HasPendingApproval = summary.PendingApproval > 0
			summary.HasDeployingProd = summary.DeployingProd > 0
			summary.HasTestPendingVerify = summary.TestPendingVerify > 0
			summary.HasFailed = summary.Failed > 0
			if !latestActivityAt.IsZero() {
				summary.LatestActivityAt = latestActivityAt.UTC().Format(time.RFC3339Nano)
			}
			summary.LatestTestRelease = slimReleaseCopy(testRel)
			summary.LatestProdAttempt = slimReleaseCopy(latestProdAttempt)
			summary.PendingApprovalRelease = slimReleaseCopy(pendingProdRel)
			summary.DeployingProdRelease = slimReleaseCopy(deployingProdRel)
			summary.FailedRelease = slimReleaseCopy(latestFailedRel)
			summary.TestPendingVerifyRelease = slimReleaseCopy(testPendingVerifyRel)

			tv.SummaryComplete = true
			tv.LatestRelease = slimReleaseCopy(latestRel)
			tv.ActiveProdRelease = slimReleaseCopy(activeProdRel)
			tv.DeployingProdRelease = slimReleaseCopy(deployingProdRel)
			tv.ReleaseSummary = summary
		}

		if sp := spaceMap[trCopy.DevSpaceID]; sp != nil {
			tv.DevSpaceName = sp.Name
			tv.DevNamespace = sp.Namespace
			tv.DevEnv = sp.Environment
		}
		if sp := spaceMap[trCopy.TestSpaceID]; sp != nil {
			tv.TestSpaceName = sp.Name
			tv.TestNamespace = sp.Namespace
			tv.TestEnv = sp.Environment
		}
		if sp := spaceMap[trCopy.ProdSpaceID]; sp != nil {
			tv.ProdSpaceName = sp.Name
			tv.ProdNamespace = sp.Namespace
			tv.ProdEnv = sp.Environment
			tv.ProdFrozen = sp.Frozen
		}
		out = append(out, tv)
	}
	return out
}

func (s *Server) loadSingleTrackMeta(ctx context.Context, tr *store.ReleaseTrack) (map[string]string, map[string]*store.Space) {
	teamNames := map[string]string{}
	if tr.TeamID != "" {
		if tm, err := s.store.GetTeam(ctx, tr.TeamID); err == nil && tm != nil {
			teamNames[tm.ID] = tm.Name
		}
	}
	spaceMap := map[string]*store.Space{}
	for _, sid := range []string{tr.DevSpaceID, tr.TestSpaceID, tr.ProdSpaceID} {
		if sid == "" || spaceMap[sid] != nil {
			continue
		}
		if sp, err := s.store.GetSpace(ctx, sid); err == nil && sp != nil {
			spaceMap[sp.ID] = sp
		}
	}
	return teamNames, spaceMap
}

func (s *Server) handleGetReleaseTrack(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && len(me.ManagedTeamIDs()) == 0) {
		writeErr(w, http.StatusForbidden, "release access denied")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "release access denied")
		return
	}
	releaseLimit := -1
	if v, ok := parseNonNegativeIntClamped(r.URL.Query().Get("releaseLimit"), maxOptionalPageLimit); ok {
		releaseLimit = v
	}
	teamNames, spaceMap := s.loadSingleTrackMeta(r.Context(), tr)
	views := s.buildReleaseTrackViews(r.Context(), []*store.ReleaseTrack{tr}, teamNames, spaceMap, nil, releaseLimit)
	if len(views) == 0 {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	writeJSON(w, http.StatusOK, views[0])
}

func (s *Server) handleListReleaseTracks(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && len(me.ManagedTeamIDs()) == 0) {
		writeErr(w, 403, "release access denied")
		return
	}
	lp := parseListPage(r, maxOptionalPageLimit)
	releaseLimit := -1 // -1 means omitted (backward-compatible full history without duplicate summary payloads)
	if v, ok := parseNonNegativeIntClamped(r.URL.Query().Get("releaseLimit"), maxOptionalPageLimit); ok {
		releaseLimit = v
	}
	teamID := strings.TrimSpace(r.URL.Query().Get("teamId"))
	trackID := strings.TrimSpace(r.URL.Query().Get("trackId"))

	// Single-track detail lookup via optional ?trackId=<id> (returns full release history unless releaseLimit passed).
	if trackID != "" {
		tr, err := s.store.GetReleaseTrack(r.Context(), trackID)
		if err != nil || (teamID != "" && tr.TeamID != teamID) || !canViewTeam(me, tr.TeamID) {
			writeListResponse(w, []trackView{}, lp)
			return
		}
		teamNames, spaceMap := s.loadSingleTrackMeta(r.Context(), tr)
		pageTracks, totalTracks, hasMore := paginateSlice([]*store.ReleaseTrack{tr}, lp)
		out := s.buildReleaseTrackViews(r.Context(), pageTracks, teamNames, spaceMap, nil, releaseLimit)
		resp := map[string]any{"items": out, "total": totalTracks}
		if lp.active {
			resp["limit"] = lp.limit
			resp["offset"] = lp.offset
			resp["hasMore"] = hasMore
		}
		writeJSON(w, http.StatusOK, resp)
		return
	}

	canSQLPage := lp.active && lp.query == ""
	if isTeamLead(me) {
		if teamID != "" && !me.IsLeadOf(teamID) {
			writeListResponse(w, []*store.ReleaseTrack{}, lp)
			return
		}
		if teamID == "" {
			if managed := me.ManagedTeamIDs(); len(managed) == 1 {
				teamID = managed[0]
			} else {
				canSQLPage = false
			}
		}
	}

	var (
		pageTracks     []*store.ReleaseTrack
		totalTracks    int
		hasMore        bool
		prefetchedRels map[string][]*store.AppRelease
		err            error
	)
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	spaces, _ := s.store.ListSpaces(r.Context(), "", teamID)
	spaceMap := map[string]*store.Space{}
	for _, sp := range spaces {
		spaceMap[sp.ID] = sp
	}

	if canSQLPage {
		pageTracks, totalTracks, err = s.store.ListReleaseTracksPage(r.Context(), teamID, lp.limit, lp.offset)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		hasMore = safeHasMore(lp.offset, len(pageTracks), totalTracks)
	} else {
		tracks, listErr := s.store.ListReleaseTracks(r.Context(), teamID)
		if listErr != nil {
			writeErr(w, http.StatusInternalServerError, listErr.Error())
			return
		}
		if isTeamLead(me) {
			scoped := make([]*store.ReleaseTrack, 0, len(tracks))
			for _, tr := range tracks {
				if me.IsLeadOf(tr.TeamID) {
					scoped = append(scoped, tr)
				}
			}
			tracks = scoped
		}
		if lp.query != "" {
			// Match track metadata first; for remaining tracks, preserve historical release version search
			// in one batched query even when caller passes releaseLimit=0.
			metaMatched := make(map[string]bool, len(tracks))
			unmatchedIDs := make([]string, 0, len(tracks))
			for _, tr := range tracks {
				var devName, testName, prodName string
				if sp := spaceMap[tr.DevSpaceID]; sp != nil {
					devName = sp.Name
				}
				if sp := spaceMap[tr.TestSpaceID]; sp != nil {
					testName = sp.Name
				}
				if sp := spaceMap[tr.ProdSpaceID]; sp != nil {
					prodName = sp.Name
				}
				if matchesAnyFold(lp.query, tr.Name, tr.Description, teamNames[tr.TeamID], devName, testName, prodName) {
					metaMatched[tr.ID] = true
				} else {
					unmatchedIDs = append(unmatchedIDs, tr.ID)
				}
			}
			versionMatched := make(map[string]bool)
			if len(unmatchedIDs) > 0 {
				prefetchedRels = make(map[string][]*store.AppRelease, len(unmatchedIDs))
				for _, tid := range unmatchedIDs {
					prefetchedRels[tid] = nil
				}
				if candRels, rErr := s.store.ListAppReleasesByTrackIDs(r.Context(), unmatchedIDs); rErr == nil {
					for _, rel := range candRels {
						if rel == nil {
							continue
						}
						prefetchedRels[rel.TrackID] = append(prefetchedRels[rel.TrackID], rel)
						if !versionMatched[rel.TrackID] && matchesAnyFold(lp.query, rel.Version, rel.Notes) {
							versionMatched[rel.TrackID] = true
						}
					}
				}
			}
			matched := make([]*store.ReleaseTrack, 0, len(metaMatched)+len(versionMatched))
			for _, tr := range tracks {
				if metaMatched[tr.ID] || versionMatched[tr.ID] {
					matched = append(matched, tr)
				}
			}
			tracks = matched
		}
		pageTracks, totalTracks, hasMore = paginateSlice(tracks, lp)
	}

	out := s.buildReleaseTrackViews(r.Context(), pageTracks, teamNames, spaceMap, prefetchedRels, releaseLimit)
	resp := map[string]any{
		"items": out,
		"total": totalTracks,
	}
	if lp.active {
		resp["limit"] = lp.limit
		resp["offset"] = lp.offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
}

func normalizeTrackReleases(tr *store.ReleaseTrack, rels []*store.AppRelease, available map[string]bool) []*store.AppRelease {
	if rels == nil {
		return []*store.AppRelease{}
	}
	out := make([]*store.AppRelease, len(rels))
	copy(out, rels)
	if tr == nil || tr.ProdSpaceID == "" {
		return out
	}
	// Find the earliest deployed release on this track for legacy Beta 3 backward compatibility.
	earliestProdID := ""
	var earliestProdAt time.Time
	for _, rel := range out {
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
	for i, rel := range out {
		if rel.ProdPreSnapshotID != "" && !available[rel.ProdPreSnapshotID] {
			cp := *rel
			cp.ProdPreSnapshotID = ""
			cp.ProdPreSnapshotState = "missing"
			out[i] = &cp
			continue
		}
		if rel.ProdPreSnapshotID != "" && rel.ProdPreSnapshotState == "" {
			cp := *rel
			cp.ProdPreSnapshotState = "captured"
			out[i] = &cp
			continue
		}
		if rel.ProdStatus == "deployed" && rel.ProdPreSnapshotID == "" && rel.ProdPreSnapshotState == "" {
			cp := *rel
			if rel.ID == earliestProdID {
				cp.ProdPreSnapshotState = "first_deploy"
			} else {
				cp.ProdPreSnapshotState = "missing"
			}
			out[i] = &cp
		}
	}
	return out
}

func (s *Server) handleListTrackReleases(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && len(me.ManagedTeamIDs()) == 0) {
		writeErr(w, http.StatusForbidden, "release access denied")
		return
	}
	tr, err := s.store.GetReleaseTrack(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "release track not found")
		return
	}
	if !canViewTeam(me, tr.TeamID) {
		writeErr(w, http.StatusForbidden, "release access denied")
		return
	}
	lp := parseListPage(r, maxOptionalPageLimit)
	rawRels, err := s.store.ListAppReleases(r.Context(), tr.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	available := map[string]bool{}
	if tr.ProdSpaceID != "" {
		snapshots, _ := s.store.ListSpaceSnapshots(r.Context(), tr.ProdSpaceID)
		for _, sn := range snapshots {
			available[sn.ID] = sn.ResourceCount > 0
		}
	}
	rels := normalizeTrackReleases(tr, rawRels, available)
	if lp.query != "" {
		matched := make([]*store.AppRelease, 0, len(rels))
		for _, rel := range rels {
			if matchesAnyFold(lp.query, rel.Version, rel.Notes, rel.CreatedBy, rel.CurrentStage, rel.TestStatus, rel.ProdStatus) {
				matched = append(matched, rel)
			}
		}
		rels = matched
	}
	pageRels, total, hasMore := paginateSlice(rels, lp)
	slimRels := make([]*store.AppRelease, 0, len(pageRels))
	for _, rel := range pageRels {
		cp := *rel
		cp.ManifestYAML = ""
		slimRels = append(slimRels, &cp)
	}
	resp := map[string]any{"items": slimRels, "total": total}
	if lp.active {
		resp["limit"] = lp.limit
		resp["offset"] = lp.offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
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
	if isTeamLead(me) && !me.IsLeadOf(teamID) {
		writeErr(w, http.StatusForbidden, "team lead can only create release tracks in teams they manage")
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
	targetLabel := strings.TrimSpace(sp.Name)
	if targetLabel == "" {
		targetLabel = sp.Namespace
	}
	rendered, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, overlay, sp.Namespace)
	if err != nil {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
			"error": fmt.Sprintf("目标环境（%s）配置覆盖渲染失败，请检查通道资源限制参数或版本清单格式", stage),
			"code":  "overlay_render_failed",
		})
		return
	}
	diffs, err := s.k8sMgr.DiffReleaseAgainstSpace(r.Context(), cl, sp.Namespace, rendered)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"error": fmt.Sprintf("暂时无法获取目标空间 %q 的集群资源差异，请检查目标集群连接与访问权限后重试", targetLabel),
			"code":  "diff_preview_failed",
		})
		return
	}
	quotaCheck, qErr := s.preflightStageQuota(r.Context(), cl, sp, rendered)
	if qErr != nil {
		if errors.Is(qErr, k8s.ErrInvalidReleaseManifest) {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
				"error": "版本清单中的工作负载规格解析失败，请检查 YAML 格式后重新生成版本",
				"code":  "invalid_release_manifest",
			})
			return
		}
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"error": fmt.Sprintf("暂时无法核对目标空间 %q 的实时配额与现存工作负载，请检查目标集群连接与访问权限后重试", targetLabel),
			"code":  "quota_preflight_failed",
		})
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
		"quotaCheck":      quotaCheck,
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
	if rel.ProdStatus == "approval_pending" || rel.ProdStatus == "deploying" {
		writeErr(w, 409, "resolve the active production review or deployment before redeploying test")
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
	var body struct {
		Reason     string `json:"reason"`
		ExecuteNow bool   `json:"executeNow"`
		Rollback   bool   `json:"rollback"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.ExecuteNow && !isGlobalAdmin(me) {
		writeErr(w, http.StatusForbidden, "direct production execution requires platform admin permission")
		return
	}
	wasPreviouslyLive := rel.ProdDeployedAt != nil || rel.ProdStatus == "deployed" || rel.ProdStatus == "rolled_back"
	if tr.RequireTestPass && tr.TestSpaceID != "" && rel.TestStatus != "verified" && !(body.Rollback && wasPreviouslyLive) {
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
	var startWatchRelID string
	defer func() {
		if startWatchRelID != "" {
			s.startReleaseRolloutWatch(startWatchRelID)
		}
	}()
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
	if rel.ProdStatus == "deploying" {
		writeErr(w, http.StatusConflict, "production rollout for this release is currently in progress")
		return
	}
	if depPeer := s.findDeployingReleaseOnTrack(r.Context(), tr.ID, rel.ID); depPeer != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("release %s is currently deploying to production; wait for it to finish before starting another rollout", depPeer.Version))
		return
	}
	if !body.Rollback && (rel.ProdStatus == "deployed" || rel.ProdStatus == "rolled_back") {
		writeErr(w, http.StatusConflict, "release was already deployed; cut a new release")
		return
	}
	if rel.ProdStatus == "approval_pending" && rel.ProdApprovalRequestID != "" {
		previous, err := s.store.GetResourceRequest(r.Context(), rel.ProdApprovalRequestID)
		if err != nil {
			writeErr(w, http.StatusConflict, "release approval requires reconciliation")
			return
		}
		if previous.Status == "pending" || previous.Status == "executing" || previous.Status == "approved" {
			writeJSON(w, http.StatusAccepted, map[string]any{"release": rel, "request": previous})
			return
		}
	}

	renderedForCheck, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.ProdOverlay, prodSp.Namespace)
	if err != nil {
		writeErr(w, http.StatusUnprocessableEntity, fmt.Sprintf("apply prod overlay: %v", err))
		return
	}
	if qCheck, qErr := s.preflightStageQuota(r.Context(), prodCluster, prodSp, renderedForCheck); qErr != nil {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("validate target space quota: %v", qErr))
		return
	} else if qCheck != nil && !qCheck.Allowed {
		writeQuotaExceeded(w, qCheck)
		return
	}
	teamName := prodSp.TeamName
	if t, err := s.store.GetTeam(r.Context(), prodSp.TeamID); err == nil {
		teamName = t.Name
	}

	reason := strings.TrimSpace(body.Reason)
	if body.Rollback {
		if reason == "" {
			reason = fmt.Sprintf("[Rollback] Roll back Production Space %s to %s (%s)", prodSp.Name, tr.Name, rel.Version)
		} else if !strings.HasPrefix(reason, "[Rollback]") && !strings.HasPrefix(reason, "回滚") {
			reason = fmt.Sprintf("[Rollback] %s", reason)
		}
	} else if reason == "" {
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

	prevProdStatus := rel.ProdStatus
	prevApprovalReqID := rel.ProdApprovalRequestID
	rel.ProdStatus = "approval_pending"
	rel.ProdApprovalRequestID = reqObj.ID
	if err := s.store.UpdateAppRelease(r.Context(), rel); err != nil {
		_ = s.store.DeleteResourceRequest(r.Context(), reqObj.ID)
		writeErr(w, http.StatusInternalServerError, "cannot persist release approval")
		return
	}

	if body.ExecuteNow {
		now := time.Now().UTC()
		reqObj.ReviewedBy = me.Username
		reqObj.ReviewedAt = &now
		reqObj.ExecutionReason = reason
		execRes, err := s.runApprovedProdRelease(r.Context(), reqObj, me.Username)
		if err != nil {
			var qErr *quotaExceededError
			if errors.As(err, &qErr) {
				_ = s.store.DeleteResourceRequest(r.Context(), reqObj.ID)
				restored := prevProdStatus
				if restored == "" {
					restored = "pending"
				}
				rel.ProdStatus = restored
				rel.ProdApprovalRequestID = prevApprovalReqID
				_ = s.store.UpdateAppRelease(r.Context(), rel)
				writeQuotaExceeded(w, qErr.check)
				return
			}
			if fresh, getErr := s.store.GetAppRelease(r.Context(), rel.ID); getErr == nil && fresh != nil && fresh.ProdStatus == "deploying" {
				// Manifests were already applied and release persisted as `deploying`; keep request `executing` for recovery.
				reqObj.Status = "executing"
				_ = s.store.UpdateResourceRequest(r.Context(), reqObj)
				startWatchRelID = rel.ID
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
			reqObj.Status = "failed"
			reqObj.RejectReason = err.Error()
			_ = s.store.UpdateResourceRequest(r.Context(), reqObj)
			if fresh, getErr := s.store.GetAppRelease(r.Context(), rel.ID); getErr == nil && fresh != nil && fresh.ProdStatus == "failed" {
				fresh.ProdApprovalRequestID = ""
				_ = s.store.UpdateAppRelease(r.Context(), fresh)
			} else {
				restored := prevProdStatus
				if restored == "" {
					restored = "pending"
				}
				rel.ProdStatus = restored
				rel.ProdApprovalRequestID = prevApprovalReqID
				_ = s.store.UpdateAppRelease(r.Context(), rel)
			}
			writeProdReleaseExecErr(w, err, "")
			return
		}
		if execRes == nil || (execRes.outcome != prodOutcomeDeployed && execRes.outcome != prodOutcomeDeploying) {
			writeErr(w, http.StatusInternalServerError, "unexpected production rollout execution outcome")
			return
		}
		if execRes.release != nil {
			rel = execRes.release
		}
		deploying := execRes.outcome == prodOutcomeDeploying
		if deploying {
			reqObj.Status = "executing"
			if err := s.store.UpdateResourceRequest(r.Context(), reqObj); err != nil {
				startWatchRelID = rel.ID
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
			startWatchRelID = rel.ID
		} else {
			reqObj.Status = "approved"
			if err := s.store.UpdateResourceRequest(r.Context(), reqObj); err != nil {
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
			if rel.ProdApprovalRequestID != "" {
				rel.ProdApprovalRequestID = ""
				_ = s.store.UpdateAppRelease(r.Context(), rel)
			}
			s.publishProdReleaseDeployedEvent(r.Context(), execRes, me.Username)
			if s.eventBus != nil {
				s.eventBus.Publish(r.Context(), events.EventRequestApproved, reqObj)
			}
		}
		msg := "Production rollout executed directly by platform administrator"
		if deploying {
			msg = "Production manifests applied; waiting for target workload replicas to become ready"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"executed":  true,
			"deploying": deploying,
			"release":   rel,
			"request":   reqObj,
			"message":   msg,
		})
		return
	}

	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestCreated, reqObj)
	}

	writeJSON(w, http.StatusAccepted, map[string]any{
		"executed": false,
		"release":  rel,
		"request":  reqObj,
		"message":  "Production promotion submitted to Approvals Queue (Red-light mandatory gate)",
	})
}

// restoreReleaseProdStatus computes the prior ProdStatus when a pending approval
// for a release is rejected or deleted, preserving deployed/rolled_back history
// for previously live releases instead of resetting them to "pending".
func (s *Server) restoreReleaseProdStatus(ctx context.Context, rel *store.AppRelease) string {
	if rel == nil || rel.ProdDeployedAt == nil {
		return "pending"
	}
	if peers, err := s.store.ListAppReleases(ctx, rel.TrackID); err == nil {
		for _, peer := range peers {
			if peer == nil || peer.ID == rel.ID || peer.ProdStatus != "deployed" || peer.ProdDeployedAt == nil {
				continue
			}
			// Only mark as rolled_back if an older release was deployed after rel;
			// the current live production version or a normally superseded release stays deployed.
			if peer.ProdDeployedAt.After(*rel.ProdDeployedAt) && peer.CreatedAt.Before(rel.CreatedAt) {
				return "rolled_back"
			}
		}
	}
	return "deployed"
}

// executeApprovedProdRelease preserves the single-error signature used by existing concurrency tests.
func (s *Server) executeApprovedProdRelease(ctx context.Context, reqObj *store.ResourceRequest, approver string) error {
	res, err := s.runApprovedProdRelease(ctx, reqObj, approver)
	if err != nil {
		return err
	}
	if res != nil && res.outcome == prodOutcomeDeploying && res.release != nil {
		s.startReleaseRolloutWatch(res.release.ID)
	}
	return nil
}

// runApprovedProdRelease executes preflight quota checks, pre-deploy snapshot capture, K8s manifest apply,
// and initial rollout readiness inspection under the caller's cluster lock. It never launches background
// goroutines or emits success events before the caller commits ResourceRequest status and releases the lock.
func (s *Server) runApprovedProdRelease(ctx context.Context, reqObj *store.ResourceRequest, approver string) (*prodExecutionResult, error) {
	rel, err := s.store.GetAppRelease(ctx, reqObj.ReleaseID)
	if err != nil {
		return nil, fmt.Errorf("release %s not found: %w", reqObj.ReleaseID, err)
	}
	if rel.ProdApprovalRequestID != reqObj.ID || rel.ProdStatus != "approval_pending" {
		return nil, fmt.Errorf("release approval is stale or already executed")
	}
	tr, err := s.store.GetReleaseTrack(ctx, rel.TrackID)
	if err != nil {
		return nil, fmt.Errorf("release track %s not found: %w", rel.TrackID, err)
	}
	prodSp, err := s.store.GetSpace(ctx, tr.ProdSpaceID)
	if err != nil {
		return nil, fmt.Errorf("prod space not found: %w", err)
	}
	if prodSp.TeamID != tr.TeamID || prodSp.ID == tr.DevSpaceID || prodSp.ID == tr.TestSpaceID ||
		prodSp.ID != reqObj.SpaceID || prodSp.ClusterID != reqObj.ClusterID || prodSp.Namespace != reqObj.Namespace || prodSp.TeamID != reqObj.TeamID {
		return nil, fmt.Errorf("production target changed after approval was requested")
	}
	isRollbackReq := strings.HasPrefix(reqObj.Reason, "[Rollback]") || strings.HasPrefix(reqObj.Reason, "回滚")
	if reqObj.PreviewRevision == "" || reqObj.PreviewRevision != releaseRevision(rel, tr, prodSp) ||
		(tr.RequireTestPass && tr.TestSpaceID != "" && rel.TestStatus != "verified" && !(isRollbackReq && rel.ProdDeployedAt != nil)) {
		return nil, fmt.Errorf("release parameters changed or approval predates revision checks; reject and request approval again")
	}
	prodCluster, err := s.store.GetCluster(ctx, prodSp.ClusterID)
	if err != nil {
		return nil, fmt.Errorf("prod cluster not found: %w", err)
	}
	if depPeer := s.findDeployingReleaseOnTrack(ctx, tr.ID, rel.ID); depPeer != nil {
		return nil, fmt.Errorf("release %s is currently deploying to production; wait for it to finish first", depPeer.Version)
	}

	// 1. Render deterministic ProdOverlay first and verify target space ResourceQuota BEFORE mutating K8s.
	rendered, err := k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.ProdOverlay, prodSp.Namespace)
	if err != nil {
		rel.ProdStatus = "failed"
		rel.ProdStatusReason = fmt.Sprintf("apply prod overlay: %v", err)
		_ = s.store.UpdateAppRelease(ctx, rel)
		return nil, fmt.Errorf("apply prod overlay: %w", err)
	}
	if qCheck, qErr := s.preflightStageQuota(ctx, prodCluster, prodSp, rendered); qErr != nil {
		return nil, fmt.Errorf("validate target space quota: %w", qErr)
	} else if qCheck != nil && !qCheck.Allowed {
		return nil, &quotaExceededError{check: qCheck}
	}

	// 2. Capture a complete non-empty configuration set. First deployments may have none.
	prevYAML, prevCount, err := s.k8sMgr.CaptureSpaceSnapshot(ctx, prodCluster, prodSp.Namespace)
	if err != nil {
		return nil, fmt.Errorf("cannot capture a complete pre-deployment snapshot")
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
			return nil, fmt.Errorf("cannot save pre-deployment snapshot")
		}
		rel.ProdPreSnapshotID = snap.ID
		rel.ProdPreSnapshotState = "captured"
	} else {
		rel.ProdPreSnapshotState = "first_deploy"
	}

	// 3. Deploy to Prod Space (runs pre-upgrade migration Jobs first)
	startedAt := time.Now().UTC()
	if _, _, err := s.k8sMgr.DeployReleaseToSpace(ctx, prodCluster, prodSp.Namespace, rendered); err != nil {
		rel.ProdStatus = "failed"
		rel.ProdStatusReason = fmt.Sprintf("deploy to prod space: %v", err)
		_ = s.store.UpdateAppRelease(ctx, rel)
		return nil, fmt.Errorf("deploy to prod space: %w", err)
	}

	// 4. Auto-Freeze Prod Space (Production Lock) so AI kubeconfigs cannot directly mutate prod
	if tr.AutoFreezeProd && !prodSp.Frozen {
		prodSp.Frozen = true
		if err := s.store.UpdateSpace(ctx, prodSp); err != nil {
			return nil, fmt.Errorf("configuration applied but unable to persist the lock; verify the space")
		}
	}

	reqObj.ResourceName = fmt.Sprintf("%s@%s", tr.Name, rel.Version)
	if tr.ProdOverlay.GatewayHost != "" {
		reqObj.AccessURL = "http://" + tr.ProdOverlay.GatewayHost
	}

	// 5. Persist `deploying` state immediately after K8s apply so if any subsequent step or DB write
	// encounters a transient failure, the applied rollout remains recoverable by the reconciler.
	rel.CurrentStage = "prod"
	rel.ProdStatus = "deploying"
	rel.ProdStatusReason = "Waiting for target production replicas to become ready"
	rel.ProdDeployStartedAt = &startedAt
	rel.ProdDeployedBy = approver
	rel.ProdIsRollback = isRollbackReq
	if err := s.store.UpdateAppRelease(ctx, rel); err != nil {
		return nil, fmt.Errorf("persist deploying release state: %w", err)
	}

	evalCtx, evalCancel := context.WithTimeout(ctx, 5*time.Second)
	eval, evalErr := s.k8sMgr.EvaluateReleaseRollout(evalCtx, prodCluster, prodSp.Namespace, rendered, startedAt)
	evalCancel()

	if evalErr == nil && eval.State == k8s.RolloutStateFailed {
		reason := strings.TrimSpace(eval.Reason)
		if reason == "" {
			reason = "production workload rollout failed"
		}
		rel.ProdStatus = "failed"
		rel.ProdStatusReason = reason
		if err := s.store.UpdateAppRelease(ctx, rel); err != nil {
			return nil, fmt.Errorf("rollout failed (%s) and could not persist failed status: %w", reason, err)
		}
		return nil, errors.New(reason)
	}

	if evalErr == nil && eval.State == k8s.RolloutStateReady {
		now := time.Now().UTC()
		rel.ProdStatus = "deployed"
		rel.ProdStatusReason = ""
		rel.ProdDeployedAt = &now
		if err := s.store.UpdateAppRelease(ctx, rel); err != nil {
			return nil, fmt.Errorf("persist deployed release state: %w", err)
		}
		if isRollbackReq {
			if peers, peerErr := s.store.ListAppReleases(ctx, tr.ID); peerErr == nil {
				for _, peer := range peers {
					if peer != nil && peer.ID != rel.ID && peer.ProdStatus == "deployed" {
						peer.ProdStatus = "rolled_back"
						if pErr := s.store.UpdateAppRelease(ctx, peer); pErr != nil {
							return nil, fmt.Errorf("mark superseded release %s rolled_back: %w", peer.ID, pErr)
						}
					}
				}
			}
		}
		return &prodExecutionResult{
			outcome:   prodOutcomeDeployed,
			release:   rel,
			trackName: tr.Name,
			spaceName: prodSp.Name,
			namespace: prodSp.Namespace,
			frozen:    prodSp.Frozen,
		}, nil
	}

	if evalErr == nil && strings.TrimSpace(eval.Reason) != "" && strings.TrimSpace(eval.Reason) != rel.ProdStatusReason {
		rel.ProdStatusReason = strings.TrimSpace(eval.Reason)
		if err := s.store.UpdateAppRelease(ctx, rel); err != nil {
			return nil, fmt.Errorf("update deploying progress: %w", err)
		}
	}
	return &prodExecutionResult{
		outcome:   prodOutcomeDeploying,
		release:   rel,
		trackName: tr.Name,
		spaceName: prodSp.Name,
		namespace: prodSp.Namespace,
		frozen:    prodSp.Frozen,
	}, nil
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

func (s *Server) handleSpaceRolloutStatus(w http.ResponseWriter, r *http.Request) {
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	status, err := s.k8sMgr.SpaceRolloutStatus(ctx, c, sp)
	if err != nil {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("read rollout status: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, status)
}
