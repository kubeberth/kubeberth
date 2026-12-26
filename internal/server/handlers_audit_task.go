package server

import (
	"net/http"
	"sort"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
)

type taskTimelineEntry struct {
	Kind          string    `json:"kind"`
	ID            string    `json:"id"`
	Status        string    `json:"status"`
	CurrentStatus string    `json:"currentStatus,omitempty"`
	Actor         string    `json:"actor,omitempty"`
	CreatedAt     time.Time `json:"createdAt"`
}

// A task is scoped by Space + issuing credential + explicit label. Names alone never join actors.
func (s *Server) handleAuditTask(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && len(me.ManagedTeamIDs()) == 0) {
		writeErr(w, http.StatusForbidden, "audit permission required")
		return
	}
	q := r.URL.Query()
	taskID, spaceID, tokenID := q.Get("taskId"), q.Get("spaceId"), q.Get("tokenId")
	if !store.ValidTaskID(taskID) || spaceID == "" || tokenID == "" {
		writeErr(w, http.StatusBadRequest, "spaceId, tokenId and valid taskId are required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), spaceID)
	if err != nil || (isTeamLead(me) && !me.IsLeadOf(sp.TeamID)) {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	// Credential IDs are metadata, never credential values. Revoke does not erase history.
	tok, err := s.store.GetKubeconfigToken(r.Context(), tokenID)
	if err != nil || tok.SpaceID != sp.ID || tok.ClusterID != sp.ClusterID || tok.TeamID != sp.TeamID {
		writeErr(w, http.StatusNotFound, "task credential not found in space")
		return
	}
	audits, err := s.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: sp.ClusterID, TeamID: sp.TeamID, SpaceID: sp.ID, MemberID: tok.MemberID, TokenID: tokenID, TaskID: taskID, Limit: 500})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot load task events")
		return
	}
	requests, err := s.store.ListResourceRequests(r.Context(), sp.ClusterID, sp.ID, "")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot load task requests")
		return
	}
	builds, err := s.store.ListBuilds(r.Context(), sp.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot load task builds")
		return
	}
	timeline := []taskTimelineEntry{}
	for _, req := range requests {
		if req.TaskID != taskID || req.TaskTokenID != tokenID || req.MemberID != tok.MemberID || req.TeamID != sp.TeamID {
			continue
		}
		if !req.CreatedAt.IsZero() {
			timeline = append(timeline, taskTimelineEntry{Kind: "request", ID: req.ID, Status: "submitted", CurrentStatus: req.Status, Actor: req.Username, CreatedAt: req.CreatedAt})
		}
		if req.ReviewedAt != nil && !req.ReviewedAt.IsZero() {
			decision := ""
			switch req.Status {
			case "approved", "expired":
				decision = "approved"
			case "rejected":
				decision = "rejected"
			}
			if decision != "" {
				timeline = append(timeline, taskTimelineEntry{Kind: "approval", ID: req.ID, Status: decision, Actor: req.ReviewedBy, CreatedAt: *req.ReviewedAt})
			}
		}
		if req.ExpiresAt != nil && !req.ExpiresAt.IsZero() && !time.Now().Before(*req.ExpiresAt) && (req.Status == "expired" || req.Status == "approved") {
			timeline = append(timeline, taskTimelineEntry{Kind: "lease_expiry", ID: req.ID, Status: "lease_elapsed_not_reclamation", CreatedAt: *req.ExpiresAt})
		}
	}
	for _, b := range builds {
		if b.TaskID == taskID && b.TaskTokenID == tokenID && b.ClusterID == sp.ClusterID {
			timeline = append(timeline, taskTimelineEntry{Kind: "build", ID: b.ID, Status: b.Status, Actor: b.TriggeredBy, CreatedAt: b.UpdatedAt})
		}
	}
	sort.SliceStable(timeline, func(i, j int) bool { return timeline[i].CreatedAt.Before(timeline[j].CreatedAt) })
	audits = store.SanitizeAuditEvents(audits)
	writeJSON(w, http.StatusOK, map[string]any{"taskId": taskID, "spaceId": spaceID, "tokenId": tokenID, "items": audits, "timeline": timeline, "auditLimit": 500, "buildLimit": 100})
}
