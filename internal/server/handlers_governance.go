package server

import (
	"context"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"net/http"
	"sync"
	"time"
)

type governanceSpace struct {
	SpaceID     string                  `json:"spaceId"`
	Name        string                  `json:"name"`
	Namespace   string                  `json:"namespace,omitempty"`
	ClusterID   string                  `json:"clusterId"`
	TeamID      string                  `json:"teamId"`
	MemberID    string                  `json:"memberId"`
	Environment string                  `json:"environment,omitempty"`
	Sleeping    bool                    `json:"sleeping"`
	Quota       store.ResourceQuotaSpec `json:"quota,omitempty"`
	k8s.GovernanceSnapshot
}

// The endpoint only reads authorized resource snapshots.
func (s *Server) handleGovernance(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if me == nil {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	teamID := r.URL.Query().Get("teamId")
	if !isGlobalAdmin(me) {
		if len(me.AccessibleTeamIDs()) == 0 {
			writeErr(w, 403, "team membership required")
			return
		}
		if teamID != "" && !me.HasTeam(teamID) {
			writeErr(w, 403, "team access denied")
			return
		}
	}
	spaces, err := s.store.ListSpaces(ctx, r.URL.Query().Get("clusterId"), teamID)
	if err != nil {
		writeErr(w, 500, "space inventory unavailable")
		return
	}
	if !isGlobalAdmin(me) {
		scoped := make([]*store.Space, 0, len(spaces))
		for _, sp := range spaces {
			if me.IsLeadOf(sp.TeamID) || (me.UserID != "" && sp.OwnerMemberID == me.UserID && me.HasTeam(sp.TeamID)) {
				scoped = append(scoped, sp)
			}
		}
		spaces = scoped
	}
	// A physical namespace appears once even if the inventory contains aliases.
	unique := make([]*store.Space, 0, len(spaces))
	seen := map[string]bool{}
	for _, sp := range spaces {
		key := sp.ClusterID + "\x00" + sp.Namespace
		if sp.Namespace == "" {
			key = sp.ID
		}
		if !seen[key] {
			seen[key] = true
			unique = append(unique, sp)
		}
	}
	spaces = unique
	// Collect unique referenced clusters in deterministic order and load each once per request.
	clusterIDs := make([]string, 0)
	seenCluster := map[string]bool{}
	if qCluster := r.URL.Query().Get("clusterId"); qCluster != "" {
		seenCluster[qCluster] = true
		clusterIDs = append(clusterIDs, qCluster)
	}
	for _, sp := range spaces {
		if sp.ClusterID != "" && !seenCluster[sp.ClusterID] {
			seenCluster[sp.ClusterID] = true
			clusterIDs = append(clusterIDs, sp.ClusterID)
		}
	}
	clustersByID := make(map[string]*store.Cluster, len(clusterIDs))
	for _, cid := range clusterIDs {
		if ctx.Err() != nil {
			break
		}
		if cl, e := s.store.GetCluster(ctx, cid); e == nil && cl != nil {
			clustersByID[cid] = cl
		}
	}

	items := make([]governanceSpace, len(spaces))
	clusterCapSlots := make([]*k8s.ClusterCapacity, len(clusterIDs))

	var wg sync.WaitGroup

	// Collect cluster node allocatable capacity concurrently with space sampling (bounded, deterministic order).
	if s.k8sMgr != nil && len(clusterIDs) > 0 {
		capJobs := make(chan int)
		capWorkers := min(4, len(clusterIDs))
		for n := 0; n < capWorkers; n++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for idx := range capJobs {
					if ctx.Err() != nil {
						continue
					}
					cl := clustersByID[clusterIDs[idx]]
					if cl == nil {
						continue
					}
					capCtx, done := context.WithTimeout(ctx, 3*time.Second)
					clusterCapSlots[idx] = s.k8sMgr.ClusterNodeCapacity(capCtx, cl)
					done()
				}
			}()
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer close(capJobs)
			for idx := range clusterIDs {
				select {
				case capJobs <- idx:
				case <-ctx.Done():
					return
				}
			}
		}()
	}

	jobs := make(chan int)
	spaceWorkers := min(8, len(spaces))
	for n := 0; n < spaceWorkers; n++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				sp := spaces[i]
				row := governanceSpace{
					SpaceID:     sp.ID,
					Name:        sp.Name,
					Namespace:   sp.Namespace,
					ClusterID:   sp.ClusterID,
					TeamID:      sp.TeamID,
					MemberID:    sp.OwnerMemberID,
					Environment: sp.Environment,
					Sleeping:    sp.Sleeping,
					Quota:       sp.Quota,
				}
				row.GovernanceSnapshot = k8s.GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{"cluster_connection"}, Candidates: []k8s.GovernanceCandidate{}}
				sampleCtx, done := context.WithTimeout(ctx, 4*time.Second)
				if cl := clustersByID[sp.ClusterID]; cl != nil && s.k8sMgr != nil {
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
				items[i] = row
			}
		}()
	}
	for i := range spaces {
		if ctx.Err() != nil {
			sp := spaces[i]
			items[i] = governanceSpace{
				SpaceID:            sp.ID,
				Name:               sp.Name,
				Namespace:          sp.Namespace,
				ClusterID:          sp.ClusterID,
				TeamID:             sp.TeamID,
				MemberID:           sp.OwnerMemberID,
				Environment:        sp.Environment,
				Sleeping:           sp.Sleeping,
				Quota:              sp.Quota,
				GovernanceSnapshot: k8s.GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{"cluster_connection", "activity_history"}, Candidates: []k8s.GovernanceCandidate{}},
			}
			continue
		}
		select {
		case jobs <- i:
		case <-ctx.Done():
			sp := spaces[i]
			items[i] = governanceSpace{
				SpaceID:            sp.ID,
				Name:               sp.Name,
				Namespace:          sp.Namespace,
				ClusterID:          sp.ClusterID,
				TeamID:             sp.TeamID,
				MemberID:           sp.OwnerMemberID,
				Environment:        sp.Environment,
				Sleeping:           sp.Sleeping,
				Quota:              sp.Quota,
				GovernanceSnapshot: k8s.GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{"cluster_connection", "activity_history"}, Candidates: []k8s.GovernanceCandidate{}},
			}
		}
	}
	close(jobs)
	wg.Wait()

	clusterCaps := make([]k8s.ClusterCapacity, 0, len(clusterIDs))
	for _, capInfo := range clusterCapSlots {
		if capInfo != nil {
			clusterCaps = append(clusterCaps, *capInfo)
		}
	}

	writeJSON(w, 200, map[string]any{
		"sampledAt":   time.Now().UTC(),
		"spaces":      items,
		"clusters":    clusterCaps,
		"memberBasis": "space_owner",
	})
}
