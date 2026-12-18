package server

import (
	"context"
	"encoding/json"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"net/http/httptest"
	"testing"
)

func TestGovernanceAuthorizationAndMissingCoverage(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := context.Background()
	for _, sp := range []*store.Space{{ID: "own", Namespace: "own", TeamID: "a", ClusterID: "c1", OwnerMemberID: "owner"}, {ID: "other", Namespace: "other", TeamID: "b", ClusterID: "c2"}, {ID: "peer", Namespace: "peer", TeamID: "a", ClusterID: "c1", OwnerMemberID: "peer"}} {
		if err := repo.CreateSpace(ctx, sp); err != nil {
			t.Fatal(err)
		}
	}
	s := &Server{store: repo}
	for _, tc := range []struct {
		role, team, query string
		code, count       int
	}{
		{"dev", "a", "", 200, 1}, {"lead", "a", "", 200, 2}, {"admin", "", "", 200, 3}, {"dev", "a", "?clusterId=c2", 200, 0}, {"dev", "a", "?teamId=b", 403, 0}, {"dev", "", "", 403, 0}, {"ops", "", "?cpuPrice=NaN", 400, 0}, {"ops", "", "?memoryPrice=-1", 400, 0},
	} {
		r := httptest.NewRequest("GET", "/governance"+tc.query, nil)
		r = r.WithContext(context.WithValue(r.Context(), identityCtxKey, &ext.Identity{Role: tc.role, TeamID: tc.team, UserID: "owner"}))
		w := httptest.NewRecorder()
		s.handleGovernance(w, r)
		if w.Code != tc.code {
			t.Fatalf("%s %s: status %d", tc.role, tc.query, w.Code)
		}
		if tc.code == 200 {
			var body struct {
				Spaces []governanceSpace `json:"spaces"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if len(body.Spaces) != tc.count {
				t.Fatalf("unexpected visible count: %d", len(body.Spaces))
			}
			for _, row := range body.Spaces {
				if row.MonthlyEstimate != nil || len(row.Candidates) > 0 || !missingAny(row.Missing, "cluster_connection", "activity_history") {
					t.Fatal("missing collection produced fabricated estimate or evidence")
				}
			}
		}
	}
}
func TestGovernancePriceFormula(t *testing.T) {
	cpu, mem, storage := 2., 3., 4.
	p := []*float64{&cpu, &mem, &storage}
	u := k8s.UsageMetrics{CPURequestMilli: 1000, MemRequestBytes: 1 << 30, StorageBytes: 2 << 30}
	if got := governanceCost(u, p, false); got == nil || *got != 3658 {
		t.Fatal("incorrect full-month request estimate")
	}
	p[2] = nil
	if governanceCost(u, p, false) != nil {
		t.Fatal("missing storage price must not fabricate total")
	}
	if got := governanceCost(u, p, true); got == nil || *got != 3650 {
		t.Fatal("sleep estimate should exclude storage")
	}
}
