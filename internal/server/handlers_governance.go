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
	SpaceID   string `json:"spaceId"`
	Name      string `json:"name"`
	ClusterID string `json:"clusterId"`
	TeamID    string `json:"teamId"`
	MemberID    string `json:"memberId"`
	Environment string `json:"environment,omitempty"`
	Sleeping    bool   `json:"sleeping"`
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
	items := make([]governanceSpace, len(spaces))
	jobs := make(chan int)
	var wg sync.WaitGroup
	for n := 0; n < min(4, len(spaces)); n++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				sp := spaces[i]
				row := governanceSpace{SpaceID: sp.ID, Name: sp.Name, ClusterID: sp.ClusterID, TeamID: sp.TeamID, MemberID: sp.OwnerMemberID, Environment: sp.Environment, Sleeping: sp.Sleeping}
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
				items[i] = row
			}
		}()
	}
	for i := range spaces {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	writeJSON(w, 200, map[string]any{"sampledAt": time.Now().UTC(), "spaces": items, "memberBasis": "space_owner"})
}
