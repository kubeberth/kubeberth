package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

const (
	defaultProdRolloutPollInterval = 1500 * time.Millisecond
	defaultProdRolloutTimeout      = 3 * time.Minute
)

type prodRolloutOutcome int

const (
	prodOutcomeUnknown prodRolloutOutcome = iota
	prodOutcomeDeployed
	prodOutcomeDeploying
)

type prodExecutionResult struct {
	outcome   prodRolloutOutcome
	release   *store.AppRelease
	trackName string
	spaceName string
	namespace string
	frozen    bool
}

type quotaExceededError struct {
	check *k8s.ReleaseQuotaCheck
}

func (e *quotaExceededError) Error() string {
	if e == nil || e.check == nil || e.check.Summary == "" {
		return "target space resource quota exceeded"
	}
	return e.check.Summary
}

func writeQuotaExceeded(w http.ResponseWriter, check *k8s.ReleaseQuotaCheck) {
	msg := "target space resource quota exceeded"
	if check != nil && check.Summary != "" {
		msg = check.Summary
	}
	writeJSON(w, http.StatusConflict, map[string]any{
		"error":      msg,
		"code":       "quota_exceeded",
		"quotaCheck": check,
	})
}

func writeProdReleaseExecErr(w http.ResponseWriter, err error, prefix string) {
	var qErr *quotaExceededError
	if errors.As(err, &qErr) {
		writeQuotaExceeded(w, qErr.check)
		return
	}
	if prefix != "" {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("%s: %v", prefix, err))
		return
	}
	writeErr(w, http.StatusBadGateway, err.Error())
}

func (s *Server) publishProdReleaseDeployedEvent(ctx context.Context, res *prodExecutionResult, approver string) {
	if s == nil || s.eventBus == nil || res == nil || res.release == nil {
		return
	}
	s.eventBus.Publish(ctx, events.EventReleaseDeployed, map[string]any{
		"releaseId":     res.release.ID,
		"trackName":     res.trackName,
		"version":       res.release.Version,
		"stage":         "prod",
		"space":         res.spaceName,
		"namespace":     res.namespace,
		"preSnapshotId": res.release.ProdPreSnapshotID,
		"frozen":        res.frozen,
		"approver":      approver,
	})
}

func (s *Server) effectiveProdRolloutPoll() time.Duration {
	if s.prodRolloutPoll > 0 {
		return s.prodRolloutPoll
	}
	return defaultProdRolloutPollInterval
}

func (s *Server) effectiveProdRolloutTimeout() time.Duration {
	if s.prodRolloutTimeout > 0 {
		return s.prodRolloutTimeout
	}
	return defaultProdRolloutTimeout
}

func (s *Server) rolloutContext() context.Context {
	s.rolloutMu.Lock()
	defer s.rolloutMu.Unlock()
	if s.rolloutBaseCtx != nil {
		return s.rolloutBaseCtx
	}
	return context.Background()
}

// WaitRolloutWatchers waits for all active background rollout convergence goroutines to exit.
func (s *Server) WaitRolloutWatchers() {
	if s == nil {
		return
	}
	s.rolloutWG.Wait()
}

func (s *Server) preflightStageQuota(ctx context.Context, cl *store.Cluster, sp *store.Space, renderedYAML string) (*k8s.ReleaseQuotaCheck, error) {
	if sp == nil {
		return nil, fmt.Errorf("target space not found")
	}
	var mgr *k8s.Manager
	if s != nil {
		mgr = s.k8sMgr
	}
	return mgr.CheckReleaseQuota(ctx, cl, sp, renderedYAML)
}

func (s *Server) findDeployingReleaseOnTrack(ctx context.Context, trackID, excludeRelID string) *store.AppRelease {
	if s == nil || s.store == nil || trackID == "" {
		return nil
	}
	rels, err := s.store.ListAppReleases(ctx, trackID)
	if err != nil {
		return nil
	}
	for _, r := range rels {
		if r != nil && r.ID != excludeRelID && r.ProdStatus == "deploying" {
			return r
		}
	}
	return nil
}

func (s *Server) findDeployingReleaseOnSpace(ctx context.Context, spaceID string) *store.AppRelease {
	if s == nil || s.store == nil || spaceID == "" {
		return nil
	}
	reqs, err := s.store.ListResourceRequests(ctx, "", spaceID, "executing")
	if err == nil {
		for _, rq := range reqs {
			if rq != nil && rq.Type == "release_prod" && rq.ReleaseID != "" {
				if rel, rErr := s.store.GetAppRelease(ctx, rq.ReleaseID); rErr == nil && rel != nil && rel.ProdStatus == "deploying" {
					return rel
				}
			}
		}
	}
	return nil
}

// StartProdRolloutReconciler launches a lightweight background reconciler tied to server
// lifecycle ctx so in-flight `prodStatus="deploying"` releases converge to `deployed` or `failed`
// without relying on browser polling or scanning K8s on release list endpoints.
func (s *Server) StartProdRolloutReconciler(ctx context.Context) {
	if s == nil || s.store == nil {
		return
	}
	s.rolloutMu.Lock()
	if s.rolloutBaseCtx == nil {
		s.rolloutBaseCtx = ctx
	}
	s.rolloutMu.Unlock()

	s.rolloutOnce.Do(func() {
		s.rolloutWG.Add(1)
		go func() {
			defer s.rolloutWG.Done()
			s.recoverBootDeployingReleases(ctx)
			interval := s.effectiveProdRolloutPoll() * 2
			if interval < 200*time.Millisecond {
				interval = 200 * time.Millisecond
			}
			if interval > 5*time.Second {
				interval = 5 * time.Second
			}
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					s.sweepExecutingProdReleases(ctx)
				}
			}
		}()
	})
}

// recoverBootDeployingReleases uses indexed status queries (`executing` and `pending`) on kb_requests
// rather than scanning all historical kb_app_releases ManifestYAML rows on startup.
func (s *Server) recoverBootDeployingReleases(ctx context.Context) {
	if s == nil || s.store == nil {
		return
	}
	s.sweepExecutingProdReleases(ctx)
	pending, err := s.store.ListResourceRequests(ctx, "", "", "pending")
	if err != nil {
		return
	}
	for _, rq := range pending {
		if rq == nil || rq.Type != "release_prod" || rq.ReleaseID == "" {
			continue
		}
		rel, rErr := s.store.GetAppRelease(ctx, rq.ReleaseID)
		if rErr != nil || rel == nil || rel.ProdStatus != "deploying" || rel.ProdApprovalRequestID != rq.ID {
			continue
		}
		// Recover mid-approval crash where AppRelease reached `deploying` before ResourceRequest reached `executing`.
		if unlock, lErr := store.LockResourceOperations(ctx, s.store, s.resolveRolloutLockKey(rq.ClusterID, rel.TrackID)); lErr == nil {
			if freshReq, gErr := s.store.GetResourceRequest(ctx, rq.ID); gErr == nil && freshReq != nil && freshReq.Status == "pending" {
				now := time.Now().UTC()
				freshReq.Status = "executing"
				if freshReq.ReviewedAt == nil {
					freshReq.ReviewedAt = &now
				}
				if freshReq.ReviewedBy == "" {
					freshReq.ReviewedBy = rel.ProdDeployedBy
				}
				_ = s.store.UpdateResourceRequest(ctx, freshReq)
			}
			unlock()
		}
		s.startReleaseRolloutWatch(rel.ID)
	}
}

// sweepExecutingProdReleases uses the indexed `status = 'executing'` query on kb_requests
// so idle steady-state ticks are O(1), never scan historical releases, and heal any orphan
// `executing` request whose release already settled so zombie polling loops cannot occur.
func (s *Server) sweepExecutingProdReleases(ctx context.Context) {
	if s == nil || s.store == nil {
		return
	}
	reqs, err := s.store.ListResourceRequests(ctx, "", "", "executing")
	if err != nil {
		return
	}
	for _, rq := range reqs {
		if rq == nil || rq.Type != "release_prod" {
			continue
		}
		if rq.ReleaseID == "" {
			_ = s.healExecutingRequestForTerminalRelease(ctx, rq, nil)
			continue
		}
		rel, rErr := s.store.GetAppRelease(ctx, rq.ReleaseID)
		if rErr != nil || rel == nil || rel.ProdStatus != "deploying" {
			_ = s.healExecutingRequestForTerminalRelease(ctx, rq, rel)
			continue
		}
		s.startReleaseRolloutWatch(rq.ReleaseID)
	}
}

func (s *Server) resolveRolloutLockKey(clusterID, trackID string) string {
	if strings.TrimSpace(clusterID) != "" {
		return strings.TrimSpace(clusterID)
	}
	if strings.TrimSpace(trackID) != "" {
		return "release-track:" + strings.TrimSpace(trackID)
	}
	return "release-rollout-global"
}

func (s *Server) healExecutingRequestForTerminalRelease(ctx context.Context, rq *store.ResourceRequest, rel *store.AppRelease) error {
	if s == nil || s.store == nil || rq == nil {
		return nil
	}
	trackID := ""
	if rel != nil {
		trackID = rel.TrackID
	}
	unlock, err := store.LockResourceOperations(ctx, s.store, s.resolveRolloutLockKey(rq.ClusterID, trackID))
	if err != nil {
		return err
	}
	defer unlock()

	freshReq, err := s.store.GetResourceRequest(ctx, rq.ID)
	if err != nil || freshReq == nil || freshReq.Status != "executing" {
		return err
	}
	var freshRel *store.AppRelease
	if freshReq.ReleaseID != "" {
		freshRel, _ = s.store.GetAppRelease(ctx, freshReq.ReleaseID)
	}
	if freshRel != nil && freshRel.ProdStatus == "deploying" {
		return nil
	}

	now := time.Now().UTC()
	if freshReq.ReviewedAt == nil {
		freshReq.ReviewedAt = &now
	}
	if freshRel != nil && freshRel.ProdStatus == "deployed" {
		freshReq.Status = "approved"
		freshReq.RejectReason = ""
		if freshReq.ReviewedBy == "" {
			freshReq.ReviewedBy = freshRel.ProdDeployedBy
		}
		if err := s.store.UpdateResourceRequest(ctx, freshReq); err != nil {
			return err
		}
		if s.eventBus != nil {
			s.eventBus.Publish(ctx, events.EventRequestApproved, freshReq)
		}
		return nil
	}

	reason := "production rollout did not complete"
	if freshRel != nil && strings.TrimSpace(freshRel.ProdStatusReason) != "" {
		reason = strings.TrimSpace(freshRel.ProdStatusReason)
	} else if freshRel == nil {
		reason = "associated release record no longer exists"
	}
	freshReq.Status = "failed"
	freshReq.RejectReason = reason
	return s.store.UpdateResourceRequest(ctx, freshReq)
}

type cachedRolloutTarget struct {
	trackID     string
	prodSpaceID string
	clusterID   string
	namespace   string
	rendered    string
	overlay     store.EnvOverlay
}

func (s *Server) startReleaseRolloutWatch(relID string) {
	if s == nil || s.store == nil || s.k8sMgr == nil || strings.TrimSpace(relID) == "" {
		return
	}
	baseCtx := s.rolloutContext()
	if baseCtx.Err() != nil {
		return
	}
	if _, loaded := s.rolloutWatches.LoadOrStore(relID, struct{}{}); loaded {
		return
	}
	poll := s.effectiveProdRolloutPoll()
	maxWait := s.effectiveProdRolloutTimeout() + 15*time.Second

	s.rolloutWG.Add(1)
	go func() {
		defer s.rolloutWG.Done()
		defer s.rolloutWatches.Delete(relID)

		watchCtx, cancel := context.WithTimeout(baseCtx, maxWait)
		defer cancel()

		var cache *cachedRolloutTarget
		ticker := time.NewTicker(poll)
		defer ticker.Stop()

		for {
			select {
			case <-watchCtx.Done():
				// Exit immediately on server shutdown; only run final timeout pass if baseCtx is still active.
				if baseCtx.Err() != nil {
					return
				}
				finCtx, finCancel := context.WithTimeout(baseCtx, 5*time.Second)
				_, _ = s.reconcileProdReleaseOnce(finCtx, relID, &cache)
				finCancel()
				return
			case <-ticker.C:
				if baseCtx.Err() != nil {
					return
				}
				done, err := s.reconcileProdReleaseOnce(watchCtx, relID, &cache)
				if done || err != nil {
					return
				}
			}
		}
	}()
}

// reconcileProdReleaseOnce checks a single deploying production release against live K8s state
// and rollout timeout. If lock acquisition or DB persistence fails during finalization, it returns
// done=false so the next tick retries rather than abandoning an unsettled release or request.
func (s *Server) reconcileProdReleaseOnce(ctx context.Context, relID string, cachePtr **cachedRolloutTarget) (bool, error) {
	if s == nil || s.store == nil {
		return true, fmt.Errorf("store unavailable")
	}
	rel, err := s.store.GetAppRelease(ctx, relID)
	if err != nil {
		return true, err
	}
	if rel.ProdStatus != "deploying" {
		if rel.ProdApprovalRequestID != "" {
			if rq, rErr := s.store.GetResourceRequest(ctx, rel.ProdApprovalRequestID); rErr == nil && rq != nil && rq.Status == "executing" {
				if hErr := s.healExecutingRequestForTerminalRelease(ctx, rq, rel); hErr != nil {
					return false, nil
				}
			}
		}
		return true, nil
	}

	startedAt := rel.UpdatedAt
	if rel.ProdDeployStartedAt != nil && !rel.ProdDeployStartedAt.IsZero() {
		startedAt = *rel.ProdDeployStartedAt
	}
	timeout := s.effectiveProdRolloutTimeout()
	timedOut := !startedAt.IsZero() && time.Since(startedAt) >= timeout

	var (
		prodCluster *store.Cluster
		namespace   string
		rendered    string
	)

	if cachePtr != nil && *cachePtr != nil {
		cVal := **cachePtr
		cl, cErr := s.store.GetCluster(ctx, cVal.clusterID)
		if cErr == nil && cl != nil {
			prodCluster = cl
			namespace = cVal.namespace
			rendered = cVal.rendered
		}
	}

	if prodCluster == nil {
		tr, tErr := s.store.GetReleaseTrack(ctx, rel.TrackID)
		if tErr != nil || tr.ProdSpaceID == "" {
			if fErr := s.finalizeDeployingProdRelease(ctx, relID, "", false, "release track or bound production space no longer exists"); fErr != nil {
				return false, nil
			}
			return true, nil
		}
		prodSp, sErr := s.store.GetSpace(ctx, tr.ProdSpaceID)
		if sErr != nil {
			if fErr := s.finalizeDeployingProdRelease(ctx, relID, "", false, "bound production space not found"); fErr != nil {
				return false, nil
			}
			return true, nil
		}
		cl, cErr := s.store.GetCluster(ctx, prodSp.ClusterID)
		if cErr != nil {
			if fErr := s.finalizeDeployingProdRelease(ctx, relID, prodSp.ClusterID, false, "bound production cluster not found"); fErr != nil {
				return false, nil
			}
			return true, nil
		}
		ren, rErr := k8s.ApplyReleaseOverlay(rel.ManifestYAML, tr.ProdOverlay, prodSp.Namespace)
		if rErr != nil {
			if fErr := s.finalizeDeployingProdRelease(ctx, relID, cl.ID, false, fmt.Sprintf("apply prod overlay: %v", rErr)); fErr != nil {
				return false, nil
			}
			return true, nil
		}
		prodCluster = cl
		namespace = prodSp.Namespace
		rendered = ren
		if cachePtr != nil {
			*cachePtr = &cachedRolloutTarget{
				trackID:     tr.ID,
				prodSpaceID: prodSp.ID,
				clusterID:   cl.ID,
				namespace:   prodSp.Namespace,
				rendered:    ren,
				overlay:     tr.ProdOverlay,
			}
		}
	}

	evalCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	eval, evalErr := s.k8sMgr.EvaluateReleaseRollout(evalCtx, prodCluster, namespace, rendered, startedAt)
	cancel()

	if evalErr != nil {
		if timedOut {
			if fErr := s.finalizeDeployingProdRelease(ctx, relID, prodCluster.ID, false,
				fmt.Sprintf("生产发布等待副本就绪超时（%s），且无法确认集群实时状态：%v", timeout.Round(time.Second), evalErr)); fErr != nil {
				return false, nil
			}
			return true, nil
		}
		return false, nil
	}

	switch eval.State {
	case k8s.RolloutStateReady:
		if fErr := s.finalizeDeployingProdRelease(ctx, relID, prodCluster.ID, true, ""); fErr != nil {
			return false, nil
		}
		return true, nil
	case k8s.RolloutStateFailed:
		reason := strings.TrimSpace(eval.Reason)
		if reason == "" {
			reason = "production workload rollout failed"
		}
		if fErr := s.finalizeDeployingProdRelease(ctx, relID, prodCluster.ID, false, reason); fErr != nil {
			return false, nil
		}
		return true, nil
	default:
		if timedOut {
			detail := strings.TrimSpace(eval.Reason)
			if detail == "" {
				detail = "target replicas did not all become ready"
			}
			if fErr := s.finalizeDeployingProdRelease(ctx, relID, prodCluster.ID, false,
				fmt.Sprintf("生产发布等待副本就绪超时（%s）：%s", timeout.Round(time.Second), detail)); fErr != nil {
				return false, nil
			}
			return true, nil
		}
		if reason := strings.TrimSpace(eval.Reason); reason != "" && reason != rel.ProdStatusReason {
			rel.ProdStatusReason = reason
			_ = s.store.UpdateAppRelease(ctx, rel)
		}
		return false, nil
	}
}

// finalizeDeployingProdRelease acquires the cluster/track operation lock and atomically persists
// terminal AppRelease + ResourceRequest outcomes before emitting any success events.
// Any lock or DB persistence error returns non-nil so the caller retries cleanly on the next tick.
func (s *Server) finalizeDeployingProdRelease(ctx context.Context, relID, clusterID string, succeeded bool, failReason string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	saveCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	// Pre-read trackID if clusterID is empty so we always lock deterministically.
	trackID := ""
	if clusterID == "" {
		if preRel, preErr := s.store.GetAppRelease(saveCtx, relID); preErr == nil && preRel != nil {
			trackID = preRel.TrackID
			if tr, tErr := s.store.GetReleaseTrack(saveCtx, preRel.TrackID); tErr == nil && tr != nil && tr.ProdSpaceID != "" {
				if sp, sErr := s.store.GetSpace(saveCtx, tr.ProdSpaceID); sErr == nil && sp != nil {
					clusterID = sp.ClusterID
				}
			}
		}
	}

	unlock, lockErr := store.LockResourceOperations(saveCtx, s.store, s.resolveRolloutLockKey(clusterID, trackID))
	if lockErr != nil {
		return fmt.Errorf("acquire resource lock for rollout finalization: %w", lockErr)
	}
	defer unlock()

	rel, err := s.store.GetAppRelease(saveCtx, relID)
	if err != nil || rel == nil {
		return err
	}
	if rel.ProdStatus != "deploying" {
		if rel.ProdApprovalRequestID != "" {
			if reqObj, rErr := s.store.GetResourceRequest(saveCtx, rel.ProdApprovalRequestID); rErr == nil && reqObj != nil && reqObj.Status == "executing" {
				now := time.Now().UTC()
				if reqObj.ReviewedAt == nil {
					reqObj.ReviewedAt = &now
				}
				if rel.ProdStatus == "deployed" {
					reqObj.Status = "approved"
					reqObj.RejectReason = ""
					if err := s.store.UpdateResourceRequest(saveCtx, reqObj); err != nil {
						return err
					}
					if s.eventBus != nil {
						s.eventBus.Publish(saveCtx, events.EventRequestApproved, reqObj)
					}
				} else {
					reqObj.Status = "failed"
					if reqObj.RejectReason == "" {
						reqObj.RejectReason = rel.ProdStatusReason
					}
					if err := s.store.UpdateResourceRequest(saveCtx, reqObj); err != nil {
						return err
					}
				}
			}
		}
		return nil
	}

	tr, _ := s.store.GetReleaseTrack(saveCtx, rel.TrackID)
	var prodSp *store.Space
	if tr != nil && tr.ProdSpaceID != "" {
		prodSp, _ = s.store.GetSpace(saveCtx, tr.ProdSpaceID)
	}

	now := time.Now().UTC()
	reqID := rel.ProdApprovalRequestID
	approver := rel.ProdDeployedBy

	if succeeded {
		// 1. Update candidate release to `deployed` first; keep ProdApprovalRequestID until request update succeeds, or clear after request update!
		rel.CurrentStage = "prod"
		rel.ProdStatus = "deployed"
		rel.ProdStatusReason = ""
		rel.ProdDeployedAt = &now
		if reqID == "" {
			rel.ProdApprovalRequestID = ""
		}
		if err := s.store.UpdateAppRelease(saveCtx, rel); err != nil {
			return fmt.Errorf("persist deployed release %s: %w", rel.ID, err)
		}

		// 2. If rollback succeeded, transition superseded `deployed` peers to `rolled_back`.
		if rel.ProdIsRollback && tr != nil {
			if peers, peerErr := s.store.ListAppReleases(saveCtx, tr.ID); peerErr == nil {
				for _, peer := range peers {
					if peer != nil && peer.ID != rel.ID && peer.ProdStatus == "deployed" {
						peer.ProdStatus = "rolled_back"
						if pErr := s.store.UpdateAppRelease(saveCtx, peer); pErr != nil {
							return fmt.Errorf("mark superseded release %s rolled_back: %w", peer.ID, pErr)
						}
					}
				}
			}
		}

		// 3. Persist linked approval request as `approved` BEFORE clearing link or publishing any success events.
		var approvedReq *store.ResourceRequest
		if reqID != "" {
			reqObj, rErr := s.store.GetResourceRequest(saveCtx, reqID)
			if rErr != nil {
				return fmt.Errorf("load executing request %s: %w", reqID, rErr)
			}
			if reqObj.Status == "executing" || reqObj.Status == "pending" {
				reqObj.Status = "approved"
				reqObj.RejectReason = ""
				if reqObj.ReviewedAt == nil {
					reqObj.ReviewedAt = &now
				}
				if reqObj.ReviewedBy == "" {
					reqObj.ReviewedBy = approver
				}
				if uErr := s.store.UpdateResourceRequest(saveCtx, reqObj); uErr != nil {
					return fmt.Errorf("persist approved request %s: %w", reqID, uErr)
				}
				approvedReq = reqObj
			}
			rel.ProdApprovalRequestID = ""
			_ = s.store.UpdateAppRelease(saveCtx, rel)
		}

		// 4. Emit events ONLY after all DB writes have succeeded.
		if approvedReq != nil && s.eventBus != nil {
			s.eventBus.Publish(saveCtx, events.EventRequestApproved, approvedReq)
		}
		if s.eventBus != nil && tr != nil && prodSp != nil {
			s.eventBus.Publish(saveCtx, events.EventReleaseDeployed, map[string]any{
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

	// Failed or timed out: preserve previous live `deployed` release untouched!
	rel.ProdStatus = "failed"
	rel.ProdStatusReason = failReason
	if reqID == "" {
		rel.ProdApprovalRequestID = ""
	}
	if err := s.store.UpdateAppRelease(saveCtx, rel); err != nil {
		return fmt.Errorf("persist failed release %s: %w", rel.ID, err)
	}

	if reqID != "" {
		reqObj, rErr := s.store.GetResourceRequest(saveCtx, reqID)
		if rErr != nil {
			return fmt.Errorf("load executing request %s: %w", reqID, rErr)
		}
		reqObj.Status = "failed"
		reqObj.RejectReason = failReason
		if reqObj.ReviewedAt == nil {
			reqObj.ReviewedAt = &now
		}
		if reqObj.ReviewedBy == "" {
			reqObj.ReviewedBy = approver
		}
		if uErr := s.store.UpdateResourceRequest(saveCtx, reqObj); uErr != nil {
			return fmt.Errorf("persist failed request %s: %w", reqID, uErr)
		}
		rel.ProdApprovalRequestID = ""
		_ = s.store.UpdateAppRelease(saveCtx, rel)
	}
	return nil
}
