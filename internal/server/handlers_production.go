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
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

const productionRequest = "production_change"

type productionInput struct {
	Change   store.ProductionChange `json:"change"`
	Revision string                 `json:"revision"`
	Reason   string                 `json:"reason"`
}

type productionPlan struct {
	Change        store.ProductionChange  `json:"change"`
	Revision      string                  `json:"revision"`
	Objects       []string                `json:"objects"`
	Workload      *k8s.ProductionWorkload `json:"workload,omitempty"`
	SnapshotLabel string                  `json:"snapshotLabel,omitempty"`
	BeforeYAML    string                  `json:"beforeYaml,omitempty"`
	AfterYAML     string                  `json:"afterYaml,omitempty"`
	ManagedBy     string                  `json:"managedBy,omitempty"`
	Operation     string                  `json:"operation,omitempty"`
	snapshot      *store.SpaceSnapshot
	release       *store.AppRelease
	versions      map[string]string
}

func (s *Server) productionScope(w http.ResponseWriter, r *http.Request, spaceID string) (*store.Space, *store.Cluster) {
	me := identityFromCtx(r.Context())
	sp, err := s.store.GetSpace(r.Context(), spaceID)
	if err != nil {
		writeErr(w, 404, "space not found")
		return nil, nil
	}
	if !canViewTeam(me, sp.TeamID) {
		writeErr(w, 403, "production space access denied")
		return nil, nil
	}
	cl, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, 404, "cluster not found")
		return nil, nil
	}
	reasons, err := store.ProductionReasons(r.Context(), s.store, cl, sp)
	if err != nil {
		writeErr(w, 503, "cannot determine production protection")
		return nil, nil
	}
	if len(reasons) == 0 {
		writeErr(w, 409, "space is not a production target")
		return nil, nil
	}
	return sp, cl
}

func (s *Server) handleProductionWorkloads(w http.ResponseWriter, r *http.Request) {
	sp, cl := s.productionScope(w, r, chi.URLParam(r, "id"))
	if sp == nil {
		return
	}
	items, err := s.k8sMgr.ProductionWorkloads(r.Context(), cl, sp.Namespace)
	if err != nil {
		writeErr(w, 502, "cannot read live production workloads")
		return
	}
	result := map[string]any{"items": items, "sampledAt": time.Now().UTC()}
	if r.URL.Query().Get("services") == "true" {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		services, err := s.k8sMgr.ProductionServices(ctx, cl, sp.Namespace)
		if err != nil {
			result["serviceStatus"] = "unknown"
		} else {
			result["serviceStatus"] = "observed"
			result["services"] = services
			history, historyErr := s.store.ListAuditEvents(ctx, store.AuditFilter{ClusterID: cl.ID, TeamID: sp.TeamID, SpaceID: sp.ID, Verb: "verify_service", Limit: 100})
			if historyErr != nil {
				result["verificationStatus"] = "unknown"
			} else {
				result["verificationStatus"] = "observed"
				result["verifications"] = matchingServiceChecks(services, history)
			}
		}
	}
	writeJSON(w, 200, result)
}

// This is an optimistic concurrency check, not a credential. Every write separately
// checks the authenticated role, latest target binding, and Kubernetes versions.
func (s *Server) planProduction(ctx context.Context, sp *store.Space, c *store.Cluster, change store.ProductionChange) (*productionPlan, error) {
	plan := &productionPlan{Change: change}
	if sp.Sleeping {
		return nil, errors.New("space is sleeping")
	}
	if depRel := s.findDeployingReleaseOnSpace(ctx, sp.ID); depRel != nil {
		return nil, fmt.Errorf("release %s is currently deploying to this production space; wait for rollout completion first", depRel.Version)
	}
	switch change.Action {
	case "restart", "scale":
		if change.SnapshotID != "" || change.ReleaseID != "" || (change.Action == "restart" && change.Replicas != 0) {
			return nil, errors.New("incompatible workload parameters")
		}
		w, err := s.k8sMgr.InspectWorkloadChange(ctx, c, sp, change)
		if err != nil {
			return nil, err
		}
		plan.Workload = &w
		plan.Objects = []string{change.Kind + "/" + change.Name}
		plan.versions = map[string]string{plan.Objects[0]: w.ReviewVersion()}
	case "restore":
		if change.SnapshotID == "" || change.Name != "" || change.Kind != "" || change.Replicas != 0 {
			return nil, errors.New("select a space snapshot to restore")
		}
		snap, err := s.store.GetSpaceSnapshot(ctx, change.SnapshotID)
		if err != nil || snap.SpaceID != sp.ID || snap.ClusterID != c.ID || snap.Namespace != sp.Namespace {
			return nil, errors.New("snapshot does not belong to this production space")
		}
		if snap.ResourceCount <= 0 {
			return nil, errors.New("snapshot has no restorable resources")
		}
		if change.ReleaseID != "" {
			rel, err := s.store.GetAppRelease(ctx, change.ReleaseID)
			if err != nil || rel.ProdStatus != "deployed" || rel.ProdPreSnapshotID != snap.ID {
				return nil, errors.New("release has no matching pre-deployment snapshot")
			}
			track, err := s.store.GetReleaseTrack(ctx, rel.TrackID)
			if err != nil || track.ProdSpaceID != sp.ID || track.TeamID != sp.TeamID {
				return nil, errors.New("production target has changed")
			}
			plan.release = rel
		}
		objects, err := k8s.SnapshotObjects(sp.Namespace, snap.ManifestYAML)
		if err != nil || len(objects) != snap.ResourceCount {
			return nil, errors.New("snapshot object list is incomplete")
		}
		plan.Objects = objects
		plan.SnapshotLabel = snap.Label
		plan.snapshot = snap
		plan.versions, err = s.k8sMgr.ObjectVersions(ctx, c, sp.Namespace, objects)
		if err != nil {
			return nil, err
		}
		if qCheck, qErr := s.preflightStageQuota(ctx, c, sp, snap.ManifestYAML); qErr != nil {
			return nil, qErr
		} else if qCheck != nil && !qCheck.Allowed {
			return nil, errors.New(qCheck.Summary)
		}
	case "apply_yaml":
		if change.SnapshotID != "" || change.ReleaseID != "" || change.Replicas != 0 {
			return nil, errors.New("incompatible yaml change parameters")
		}
		parsed, err := k8s.ParseAndValidateYAML(sp.Namespace, change.ManifestYAML)
		if err != nil {
			return nil, err
		}
		if change.Kind != "" && !strings.EqualFold(change.Kind, parsed.Spec.Kind) {
			return nil, errors.New("yaml kind does not match requested target")
		}
		if change.Name != "" && change.Name != parsed.Name {
			return nil, errors.New("yaml metadata.name does not match requested target")
		}
		plan.Change.Kind = parsed.Spec.Kind
		plan.Change.Name = parsed.Name
		plan.Change.ManifestYAML = parsed.CleanYAML
		objKey := parsed.Spec.Kind + "/" + parsed.Name
		live, err := s.k8sMgr.GetResourceYAML(ctx, c, sp.Namespace, parsed.Spec.Kind, parsed.Name)
		if err != nil {
			if !errors.Is(err, k8s.ErrYAMLNotFound) {
				return nil, err
			}
			plan.BeforeYAML = ""
			plan.Operation = "create"
			plan.versions = map[string]string{objKey: ""}
		} else {
			if strings.TrimSpace(live.YAML) == strings.TrimSpace(parsed.CleanYAML) {
				return nil, errors.New("no YAML changes detected")
			}
			plan.BeforeYAML = live.YAML
			plan.ManagedBy = live.ManagedBy
			plan.Operation = "update"
			plan.versions = map[string]string{objKey: live.ResourceVersion}
		}
		plan.AfterYAML = parsed.CleanYAML
		plan.Objects = []string{objKey}
		if parsed.Spec.Kind == "Deployment" || parsed.Spec.Kind == "StatefulSet" || parsed.Spec.Kind == "DaemonSet" {
			if qCheck, qErr := s.preflightStageQuota(ctx, c, sp, parsed.CleanYAML); qErr != nil {
				return nil, qErr
			} else if qCheck != nil && !qCheck.Allowed {
				return nil, errors.New(qCheck.Summary)
			}
		}
	case "delete_yaml":
		if change.SnapshotID != "" || change.ReleaseID != "" || change.Replicas != 0 || change.ManifestYAML != "" {
			return nil, errors.New("incompatible delete parameters")
		}
		spec, err := k8s.LookupEditableResource(change.Kind)
		if err != nil {
			return nil, err
		}
		if spec.Kind == "ConfigMap" && strings.TrimSpace(change.Name) == "kube-root-ca.crt" {
			return nil, errors.New("system configmap kube-root-ca.crt is protected")
		}
		live, err := s.k8sMgr.GetResourceYAML(ctx, c, sp.Namespace, spec.Kind, change.Name)
		if err != nil {
			return nil, err
		}
		plan.Change.Kind = live.Kind
		plan.Change.Name = live.Name
		objKey := live.Kind + "/" + live.Name
		plan.BeforeYAML = live.YAML
		plan.AfterYAML = ""
		plan.ManagedBy = live.ManagedBy
		plan.Operation = "delete"
		plan.Objects = []string{objKey}
		plan.versions = map[string]string{objKey: live.ResourceVersion}
	default:
		return nil, errors.New("unknown production action")
	}
	manifest := ""
	if plan.snapshot != nil {
		manifest = plan.snapshot.ManifestYAML
	} else if plan.Change.Action == "apply_yaml" {
		manifest = plan.Change.ManifestYAML
	}
	b, err := json.Marshal([]any{c.ID, sp.ID, sp.TeamID, sp.Namespace, sp.Environment, sp.Frozen, plan.Change, plan.versions, manifest})
	if err != nil {
		return nil, err
	}
	plan.Revision = fmt.Sprintf("%x", sha256.Sum256(b))
	return plan, nil
}

func readProductionInput(w http.ResponseWriter, r *http.Request, needReason bool) (productionInput, bool) {
	var body productionInput
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&body); err != nil {
		writeErr(w, 400, "invalid production operation")
		return body, false
	}
	body.Reason = strings.TrimSpace(body.Reason)
	if needReason && (body.Revision == "" || body.Reason == "" || utf8.RuneCountInString(body.Reason) > 500) {
		writeErr(w, 400, "preview the change and provide a reason (1-500 characters)")
		return body, false
	}
	return body, true
}

func (s *Server) handleProductionPreview(w http.ResponseWriter, r *http.Request) {
	sp, c := s.productionScope(w, r, chi.URLParam(r, "id"))
	if sp == nil {
		return
	}
	body, ok := readProductionInput(w, r, false)
	if !ok {
		return
	}
	plan, err := s.planProduction(r.Context(), sp, c, body.Change)
	if err != nil {
		writeErr(w, 409, err.Error())
		return
	}
	writeJSON(w, 200, plan)
}

func (s *Server) handleProductionExecute(w http.ResponseWriter, r *http.Request) {
	s.submitProduction(w, r, chi.URLParam(r, "id"), "", "")
}

func (s *Server) submitProduction(w http.ResponseWriter, r *http.Request, spaceID, releaseID, snapshotID string) {
	me := identityFromCtx(r.Context())
	if !isGlobalAdmin(me) {
		writeErr(w, 403, "only administrators and operators can execute a production change")
		return
	}
	s.submitProductionChange(w, r, spaceID, releaseID, snapshotID, false)
}

func (s *Server) handleProductionRequest(w http.ResponseWriter, r *http.Request) {
	s.submitProductionChange(w, r, chi.URLParam(r, "id"), "", "", true)
}

func (s *Server) submitProductionChange(w http.ResponseWriter, r *http.Request, spaceID, releaseID, snapshotID string, requestOnly bool) {
	sp, c := s.productionScope(w, r, spaceID)
	if sp == nil {
		return
	}
	body, ok := readProductionInput(w, r, true)
	if !ok {
		return
	}
	if (releaseID != "" && (body.Change.ReleaseID != releaseID || body.Change.Action != "restore")) ||
		(snapshotID != "" && (body.Change.SnapshotID != snapshotID || body.Change.Action != "restore")) {
		writeErr(w, 409, "restore preview target does not match")
		return
	}
	unlock, err := store.LockResourceOperations(r.Context(), s.store, c.ID)
	if err != nil {
		writeErr(w, 409, "another cluster operation is in progress")
		return
	}
	defer unlock()
	sp, live := s.productionScope(w, r, spaceID)
	if sp == nil {
		return
	}
	if live.ID != c.ID {
		writeErr(w, 409, "cluster changed")
		return
	}
	plan, err := s.planProduction(r.Context(), sp, live, body.Change)
	if err != nil || plan.Revision != body.Revision {
		writeErr(w, 409, "target changed or preview expired, preview again")
		return
	}
	if requestOnly {
		s.createProductionRequest(w, r, sp, live, plan, body.Reason)
		return
	}
	s.executeProductionPlan(w, r, sp, live, plan, body.Reason, nil)
}

func (s *Server) createProductionRequest(w http.ResponseWriter, r *http.Request, sp *store.Space, c *store.Cluster, plan *productionPlan, reason string) {
	me := identityFromCtx(r.Context())
	pending, err := s.store.ListResourceRequests(r.Context(), c.ID, sp.ID, "pending")
	if err != nil {
		writeErr(w, 500, "cannot check pending requests")
		return
	}
	for _, p := range pending {
		if p.Type == productionRequest && p.MemberID == me.UserID && p.PreviewRevision == plan.Revision {
			writeJSON(w, 200, p)
			return
		}
	}
	req := &store.ResourceRequest{ID: "req-" + uuid.NewString(), Type: productionRequest, Status: "pending", RiskTier: "red",
		ClusterID: c.ID, ClusterName: c.Name, SpaceID: sp.ID, SpaceName: sp.Name, Namespace: sp.Namespace, TeamID: sp.TeamID,
		MemberID: me.UserID, Username: me.Username, Reason: reason, Change: &plan.Change, PreviewRevision: plan.Revision, ResourceName: plan.Change.Name}
	if err := s.store.CreateResourceRequest(r.Context(), req); err != nil {
		writeErr(w, 500, "cannot create production request")
		return
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestCreated, req)
	}
	writeJSON(w, 202, req)
}

// Caller holds the same cluster lock as release approvals. The reviewer can
// approve only the exact submitted operation; stale requests must be resubmitted.
func (s *Server) approveProduction(w http.ResponseWriter, r *http.Request, req *store.ResourceRequest) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "production approval requires administrator or operations role")
		return
	}
	sp, c := s.productionScope(w, r, req.SpaceID)
	if sp == nil {
		return
	}
	body, ok := readProductionInput(w, r, true)
	if !ok {
		return
	}
	if req.Change == nil || sp.TeamID != req.TeamID || c.ID != req.ClusterID || sp.Namespace != req.Namespace || body.Change != *req.Change || req.PreviewRevision != body.Revision {
		writeErr(w, 409, "request does not match the reviewed operation")
		return
	}
	plan, err := s.planProduction(r.Context(), sp, c, *req.Change)
	if err != nil || plan.Revision != req.PreviewRevision {
		writeErr(w, 409, "requested target has changed; reject and request again")
		return
	}
	s.executeProductionPlan(w, r, sp, c, plan, body.Reason, req)
}

func productionAudit(me *ext.Identity, sp *store.Space, plan *productionPlan, reason, requestID string) *store.AuditEvent {
	name := plan.Change.Name
	resource := plan.Change.Kind
	verb := plan.Change.Action
	if plan.Change.Action == "restore" {
		name = plan.Change.SnapshotID
		resource = "SpaceSnapshot"
	} else if plan.Change.Action == "apply_yaml" {
		if plan.Operation == "create" {
			verb = "create"
		} else {
			verb = "update"
		}
	} else if plan.Change.Action == "delete_yaml" {
		verb = "delete"
	}
	detail := reason
	if plan.Change.Action == "scale" && plan.Workload != nil {
		detail = fmt.Sprintf("%d → %d · %s", plan.Workload.Desired, plan.Change.Replicas, reason)
	}
	return &store.AuditEvent{Source: "console", RequestID: requestID, ClusterID: sp.ClusterID, SpaceID: sp.ID, TeamID: sp.TeamID,
		MemberID: me.UserID, Username: me.Username, Verb: verb, Namespace: sp.Namespace, Resource: resource, Name: name, Detail: detail, CreatedAt: time.Now().UTC()}
}

func (s *Server) executeProductionPlan(w http.ResponseWriter, r *http.Request, sp *store.Space, c *store.Cluster, plan *productionPlan, reason string, req *store.ResourceRequest) {
	me := identityFromCtx(r.Context())
	if !isGlobalAdmin(me) {
		writeErr(w, 403, "production execution denied")
		return
	}
	ctx := r.Context()
	now := time.Now().UTC()
	id := "op-" + uuid.NewString()
	if req != nil {
		id = req.ID
	}
	audit := productionAudit(me, sp, plan, reason, id)
	audit.StatusCode = 202
	if err := s.store.RecordAuditEvent(ctx, audit); err != nil {
		writeErr(w, 500, "cannot record production operation, no change made")
		return
	}
	if req != nil {
		req.ReviewedAt = &now
		req.ReviewedBy = me.Username
		req.ExecutionReason = reason
		req.Status = "executing"
		if err := s.store.UpdateResourceRequest(ctx, req); err != nil {
			writeErr(w, 500, "cannot record approval")
			return
		}
	}
	applied := 0
	autoSnapshotID := ""
	var result *k8s.ProductionWorkload
	var err error
	if plan.snapshot != nil {
		applied, err = s.k8sMgr.RestoreReviewedSnapshot(ctx, c, sp.Namespace, plan.snapshot.ManifestYAML, plan.versions)
		if err == nil && (applied == 0 || applied != len(plan.Objects)) {
			err = errors.New("incomplete snapshot restore")
		}
	} else if plan.Change.Action == "apply_yaml" || plan.Change.Action == "delete_yaml" {
		// Automatically capture a pre-change safety snapshot so production YAML edits can always be rolled back.
		if snapYAML, snapCount, snapErr := s.k8sMgr.CaptureSpaceSnapshot(ctx, c, sp.Namespace); snapErr == nil && snapCount > 0 {
			snap := &store.SpaceSnapshot{
				ID:            "snap-" + uuid.NewString(),
				SpaceID:       sp.ID,
				ClusterID:     c.ID,
				Namespace:     sp.Namespace,
				Label:         fmt.Sprintf("pre-yaml-%s-%s", strings.ToLower(plan.Change.Kind), now.Format("0102-1504")),
				Note:          reason,
				ResourceCount: snapCount,
				ManifestYAML:  snapYAML,
				CreatedBy:     me.Username,
			}
			if createErr := s.store.CreateSpaceSnapshot(ctx, snap); createErr == nil {
				autoSnapshotID = snap.ID
			}
		}
		objKey := plan.Change.Kind + "/" + plan.Change.Name
		expectedRV := plan.versions[objKey]
		if plan.Change.Action == "apply_yaml" {
			var res *k8s.ApplyResourceResult
			res, err = s.k8sMgr.ApplyResourceYAML(ctx, c, sp.Namespace, plan.Change.ManifestYAML, expectedRV, true)
			if err == nil && res != nil {
				applied = 1
				_ = s.store.UpsertResourceAttribution(ctx, &store.ResourceAttribution{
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
			}
		} else {
			var spec k8s.EditableResourceSpec
			spec, err = s.k8sMgr.DeleteResourceObject(ctx, c, sp.Namespace, plan.Change.Kind, plan.Change.Name, expectedRV)
			if err == nil {
				applied = 1
				_ = s.store.DeleteResourceAttribution(ctx, c.ID, sp.Namespace, spec.GVR.Group, spec.GVR.Resource, plan.Change.Name)
			}
		}
	} else {
		var updated k8s.ProductionWorkload
		updated, err = s.k8sMgr.ApplyWorkloadChange(ctx, c, sp.Namespace, *plan.Workload, plan.Change)
		if err == nil {
			result = &updated
			applied = 1
		}
	}
	// Record the outcome even if the caller stopped waiting for Kubernetes.
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if plan.release != nil && err == nil {
		plan.release.ProdStatus = "rolled_back"
		err = s.store.UpdateAppRelease(saveCtx, plan.release)
	}
	outcome := productionAudit(me, sp, plan, reason, id)
	outcome.StatusCode = 200
	if err != nil {
		outcome.StatusCode = 502
	}
	outcome.DurationMs = time.Since(now).Milliseconds()
	if plan.snapshot != nil {
		outcome.Detail = fmt.Sprintf("%d/%d · %s", applied, len(plan.Objects), reason)
	} else if autoSnapshotID != "" {
		outcome.Detail = fmt.Sprintf("%s (snapshot: %s)", reason, autoSnapshotID)
	}
	logErr := s.store.RecordAuditEvent(saveCtx, outcome)
	if req != nil {
		req.Status = "approved"
		if err != nil {
			req.Status = "failed"
		}
		if saveErr := s.store.UpdateResourceRequest(saveCtx, req); saveErr != nil {
			logErr = saveErr
		}
	}
	if logErr != nil {
		writeErr(w, 500, "change attempted, verify the workload and audit before retrying")
		return
	}
	if err != nil {
		writeErr(w, 502, fmt.Sprintf("production change incomplete (%d/%d), check the live resources before retrying", applied, len(plan.Objects)))
		return
	}
	if req != nil {
		if s.eventBus != nil {
			s.eventBus.Publish(saveCtx, events.EventRequestApproved, req)
		}
		writeJSON(w, 200, req)
		return
	}
	writeJSON(w, 200, map[string]any{"operationId": id, "appliedResources": applied, "workload": result, "status": "submitted", "restoredCount": applied, "autoSnapshotId": autoSnapshotID})
}
