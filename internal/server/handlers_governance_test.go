package server

import (
	"context"
	"encoding/json"
	"github.com/kubeberth/kubeberth/internal/ext"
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
		{"dev", "a", "", 200, 1}, {"lead", "a", "", 200, 2}, {"admin", "", "", 200, 3}, {"dev", "a", "?clusterId=c2", 200, 0}, {"dev", "a", "?teamId=b", 403, 0}, {"dev", "", "", 403, 0},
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
				if row.Usage.CPUActualMilli != nil || row.Usage.CPURequestMilli != nil || row.Usage.PVCRequestBytes != nil || len(row.Candidates) > 0 || len(row.Missing) < 2 {
					t.Fatal("missing collection produced fabricated values or evidence")
				}
			}
		}
	}
}
