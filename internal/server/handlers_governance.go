package server

import (
	"context"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"
)

type governanceSpace struct {
	SpaceID   string `json:"spaceId"`
	Name      string `json:"name"`
	ClusterID string `json:"clusterId"`
	TeamID    string `json:"teamId"`
	MemberID  string `json:"memberId"`
	Sleeping  bool   `json:"sleeping"`
	k8s.GovernanceSnapshot
	MonthlyEstimate          *float64 `json:"monthlyEstimate"`
	MonthlySleepingReduction *float64 `json:"monthlySleepingReduction"`
}

// Prices are optional currency units per core-hour, GiB-hour and GiB-month, in that order.
// No price is persisted and no resource is mutated by this endpoint.
func (s *Server) handleGovernance(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if me == nil {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	prices := []*float64{nil, nil, nil}
	for i, key := range []string{"cpuPrice", "memoryPrice", "storagePrice"} {
		if raw := r.URL.Query().Get(key); raw != "" {
			v, err := strconv.ParseFloat(raw, 64)
			if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1e12 {
				writeErr(w, 400, "invalid unit price")
				return
			}
			prices[i] = &v
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	teamID := r.URL.Query().Get("teamId")
	if !isGlobalAdmin(me) {
		if me.TeamID == "" {
			writeErr(w, 403, "team membership required")
			return
		}
		if teamID != "" && teamID != me.TeamID {
			writeErr(w, 403, "team access denied")
			return
		}
		teamID = me.TeamID
	}
	spaces, err := s.store.ListSpaces(ctx, r.URL.Query().Get("clusterId"), teamID)
	if err != nil {
		writeErr(w, 500, "space inventory unavailable")
		return
	}
	if !isGlobalAdmin(me) && !isTeamLead(me) {
		owned := make([]*store.Space, 0, len(spaces))
		for _, sp := range spaces {
			if me.UserID != "" && sp.OwnerMemberID == me.UserID {
				owned = append(owned, sp)
			}
		}
		spaces = owned
	}
	items := make([]governanceSpace, len(spaces))
	jobs := make(chan int)
	var wg sync.WaitGroup
	for n := 0; n < min(4, len(spaces)); n++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				sp := spaces[i]
				row := governanceSpace{SpaceID: sp.ID, Name: sp.Name, ClusterID: sp.ClusterID, TeamID: sp.TeamID, MemberID: sp.OwnerMemberID, Sleeping: sp.Sleeping}
				row.GovernanceSnapshot = k8s.GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{"cluster_connection"}, Candidates: []k8s.GovernanceCandidate{}}
				sampleCtx, done := context.WithTimeout(ctx, 4*time.Second)
				if cl, e := s.store.GetCluster(sampleCtx, sp.ClusterID); e == nil && s.k8sMgr != nil {
					row.GovernanceSnapshot = s.k8sMgr.CollectGovernance(sampleCtx, cl, sp)
				}
				// A positive old audit observation is evidence only for a review candidate, never proof of inactivity.
				audits, e := s.store.ListAuditEvents(sampleCtx, store.AuditFilter{SpaceID: sp.ID, Limit: 1})
				if e != nil || len(audits) == 0 {
					row.Missing = append(row.Missing, "activity_history")
				} else {
					last := audits[0].CreatedAt
					if sp.UpdatedAt.After(last) {
						last = sp.UpdatedAt
					}
					if !last.IsZero() && last.Before(time.Now().Add(-30*24*time.Hour)) {
						row.Candidates = append(row.Candidates, k8s.GovernanceCandidate{Kind: "no_recent_recorded_activity", EvidenceAt: last})
					}
				}
				done()
				if !missingAny(row.Missing, "pods", "persistentvolumeclaims", "cluster_connection") {
					row.MonthlyEstimate = governanceCost(row.Usage, prices, false)
				}
				if sp.Sleeping && !missingAny(row.Missing, "sleep_deployments", "sleep_statefulsets", "sleep_baseline", "cluster_connection") {
					row.MonthlySleepingReduction = governanceCost(row.SleepingReduction, prices, true)
				}
				items[i] = row
			}
		}()
	}
	for i := range spaces {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	writeJSON(w, 200, map[string]any{"sampledAt": time.Now().UTC(), "spaces": items, "hoursPerMonth": 730, "basis": "requests_snapshot", "memberBasis": "space_owner", "formula": "CPU cores × 730 × cpuPrice + memory GiB × 730 × memoryPrice + PVC requested GiB × storagePrice", "sleepFormula": "saved replicas × current zero-scaled workload template requests × 730 × compute prices", "disclaimer": "Estimate only; not an actual cloud bill. Excludes network, platform overhead, discounts and historical runtime. Activity history covers recorded KubeBerth events only."})
}
func missingAny(items []string, keys ...string) bool {
	for _, v := range items {
		for _, k := range keys {
			if v == k {
				return true
			}
		}
	}
	return false
}
func governanceCost(u k8s.UsageMetrics, p []*float64, computeOnly bool) *float64 {
	if p[0] == nil || p[1] == nil || (!computeOnly && p[2] == nil) {
		return nil
	}
	v := float64(u.CPURequestMilli)/1000*730*(*p[0]) + float64(u.MemRequestBytes)/(1<<30)*730*(*p[1])
	if !computeOnly {
		v += float64(u.StorageBytes) / (1 << 30) * (*p[2])
	}
	return &v
}
