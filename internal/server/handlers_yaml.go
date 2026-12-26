package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
)

func writeYAMLError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, k8s.ErrYAMLForbidden):
		writeErr(w, http.StatusForbidden, err.Error())
	case errors.Is(err, k8s.ErrYAMLNotFound):
		writeErr(w, http.StatusNotFound, err.Error())
	case errors.Is(err, k8s.ErrYAMLConflict):
		writeErr(w, http.StatusConflict, err.Error())
	case errors.Is(err, k8s.ErrYAMLInvalid):
		writeErr(w, http.StatusBadRequest, err.Error())
	default:
		writeErr(w, http.StatusBadGateway, err.Error())
	}
}

// handleGetSpaceResourceYAML returns clean, editable YAML for a single allowlisted resource in the space.
// Secrets and RBAC/cluster objects are explicitly rejected.
func (s *Server) handleGetSpaceResourceYAML(w http.ResponseWriter, r *http.Request) {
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
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if kind == "" || name == "" {
		writeErr(w, http.StatusBadRequest, "kind and name query parameters are required")
		return
	}
	detail, err := s.k8sMgr.GetResourceYAML(r.Context(), c, sp.Namespace, kind, name)
	if err != nil {
		writeYAMLError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

// handleApplySpaceResourceYAML creates or updates one allowlisted K8s resource in a non-protected space.
// Protected/production spaces MUST use the previewed /production/execute or /production/requests flow.
func (s *Server) handleApplySpaceResourceYAML(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !s.requireNormalSpace(w, r, sp) {
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	var req struct {
		YAML                    string `json:"yaml"`
		ExpectedResourceVersion string `json:"expectedResourceVersion"`
		AllowCreate             bool   `json:"allowCreate"`
		Reason                  string `json:"reason"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256*1024))
	if err := dec.Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid request payload")
		return
	}
	reason := strings.TrimSpace(req.Reason)
	if utf8.RuneCountInString(reason) > 500 {
		writeErr(w, http.StatusBadRequest, "reason must be 500 characters or fewer")
		return
	}
	start := time.Now()
	res, err := s.k8sMgr.ApplyResourceYAML(r.Context(), c, sp.Namespace, req.YAML, strings.TrimSpace(req.ExpectedResourceVersion), req.AllowCreate)
	if err != nil {
		writeYAMLError(w, err)
		return
	}
	_ = s.store.UpsertResourceAttribution(r.Context(), &store.ResourceAttribution{
		ClusterID:       c.ID,
		Namespace:       sp.Namespace,
		APIGroup:        res.APIGroup,
		Resource:        res.Resource,
		Name:            res.Name,
		CreatedByUserID: me.UserID,
		CreatedByUser:   me.Username,
		UpdatedByUserID: me.UserID,
		UpdatedByUser:   me.Username,
	})
	detail := reason
	if detail == "" {
		detail = "console yaml " + res.Action
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		ClusterID:  c.ID,
		TeamID:     sp.TeamID,
		SpaceID:    sp.ID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       res.Action,
		Resource:   res.Kind,
		Namespace:  sp.Namespace,
		Name:       res.Name,
		StatusCode: http.StatusOK,
		DurationMs: time.Since(start).Milliseconds(),
		Detail:     detail,
		CreatedAt:  time.Now().UTC(),
	})
	writeJSON(w, http.StatusOK, res)
}

// handleDeleteSpaceResourceYAML deletes one allowlisted resource in a non-protected space.
// Protected/production spaces MUST use the previewed /production/execute or /production/requests flow.
func (s *Server) handleDeleteSpaceResourceYAML(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !s.requireNormalSpace(w, r, sp) {
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	expectedRV := strings.TrimSpace(r.URL.Query().Get("resourceVersion"))
	reason := strings.TrimSpace(r.URL.Query().Get("reason"))
	if kind == "" || name == "" {
		writeErr(w, http.StatusBadRequest, "kind and name query parameters are required")
		return
	}
	start := time.Now()
	spec, err := s.k8sMgr.DeleteResourceObject(r.Context(), c, sp.Namespace, kind, name, expectedRV)
	if err != nil {
		writeYAMLError(w, err)
		return
	}
	_ = s.store.DeleteResourceAttribution(r.Context(), c.ID, sp.Namespace, spec.GVR.Group, spec.GVR.Resource, name)
	detail := reason
	if detail == "" {
		detail = "console yaml delete"
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		ClusterID:  c.ID,
		TeamID:     sp.TeamID,
		SpaceID:    sp.ID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "delete",
		Resource:   spec.Kind,
		Namespace:  sp.Namespace,
		Name:       name,
		StatusCode: http.StatusOK,
		DurationMs: time.Since(start).Milliseconds(),
		Detail:     detail,
		CreatedAt:  time.Now().UTC(),
	})
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "kind": spec.Kind, "name": name})
}

// handleSpaceWorkloadAction performs quick ops actions (scale / rolling restart) on Deployments or StatefulSets
// inside a non-protected space. Production spaces remain strictly gated behind /production/execute & approvals.
func (s *Server) handleSpaceWorkloadAction(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !s.requireNormalSpace(w, r, sp) {
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	var req struct {
		Action   string `json:"action"` // scale | restart
		Kind     string `json:"kind"`   // Deployment | StatefulSet
		Name     string `json:"name"`
		Replicas int32  `json:"replicas"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	change := store.ProductionChange{
		Action:   strings.TrimSpace(req.Action),
		Kind:     strings.TrimSpace(req.Kind),
		Name:     strings.TrimSpace(req.Name),
		Replicas: req.Replicas,
	}
	start := time.Now()
	var updated k8s.ProductionWorkload
	for attempt := 0; attempt < 4; attempt++ {
		wObj, err := s.k8sMgr.InspectWorkloadChange(r.Context(), c, sp, change)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		updated, err = s.k8sMgr.ApplyWorkloadChange(r.Context(), c, sp.Namespace, wObj, change)
		if err == nil {
			break
		}
		if apierrors.IsConflict(err) && attempt < 3 {
			time.Sleep(60 * time.Millisecond)
			continue
		}
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		ClusterID:  c.ID,
		TeamID:     sp.TeamID,
		SpaceID:    sp.ID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       change.Action,
		Resource:   change.Kind,
		Namespace:  sp.Namespace,
		Name:       change.Name,
		StatusCode: http.StatusOK,
		DurationMs: time.Since(start).Milliseconds(),
		Detail:     "console workload " + change.Action,
		CreatedAt:  time.Now().UTC(),
	})
	writeJSON(w, http.StatusOK, map[string]any{"workload": updated})
}
