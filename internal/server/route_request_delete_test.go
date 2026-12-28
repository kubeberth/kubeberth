package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestDeleteRequestRetainsApprovedRouteAndChecksLockedState(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()

	if err := st.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "Team A"}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "Team B"}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateCluster(ctx, &store.Cluster{
		ID:     "c1",
		Name:   "dev-cluster",
		Env:    "dev",
		Status: "connected",
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSpace(ctx, &store.Space{
		ID:        "sp-a",
		ClusterID: "c1",
		TeamID:    "team-a",
		Name:      "demo",
		Namespace: "team-a-demo",
	}); err != nil {
		t.Fatal(err)
	}

	makeUser := func(id, username, teamID, role string) string {
		m := &store.Member{
			ID:          id,
			Username:    username,
			DisplayName: username,
			TeamID:      teamID,
			Role:        role,
			Memberships: []store.TeamMembership{{TeamID: teamID, Role: role}},
			CanLogin:    true,
		}
		m.NormalizeMemberships()
		if err := st.CreateMember(ctx, m); err != nil {
			t.Fatal(err)
		}
		tok := "sess_" + username
		if err := st.CreateSession(ctx, ext.HashToken(tok), id, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		return tok
	}

	adminTok := makeUser("u-admin", "admin", "team-a", "admin")
	leadATok := makeUser("u-lead-a", "lead-a", "team-a", "lead")
	leadBTok := makeUser("u-lead-b", "lead-b", "team-b", "lead")
	devTok := makeUser("u-dev", "dev", "team-a", "dev")

	var k8sCalls int
	k8sSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		k8sCalls++
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer k8sSrv.Close()

	srv := New(
		Config{Mode: "control", PublicURL: "http://kb.example.com"},
		st,
		k8s.NewManager(),
		ext.NewRegistry(ext.NewLocalAuthProvider(st)),
	)
	handler := srv.Handler()

	doDelete := func(reqID, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodDelete, "/api/v1/requests/"+reqID, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		return rec
	}

	exp := time.Now().UTC().Add(24 * time.Hour)
	for _, rq := range []*store.ResourceRequest{
		{
			ID:           "req-route-approved",
			Type:         "route",
			Protocol:     "http",
			Status:       "approved",
			ClusterID:    "c1",
			TeamID:       "team-a",
			SpaceID:      "sp-a",
			Namespace:    "team-a-demo",
			ServiceName:  "demo",
			ServicePort:  80,
			Subdomain:    "demo",
			ResourceName: "kb-rt-demo",
			ExpiresAt:    &exp,
		},
		{
			ID:        "req-route-pending",
			Type:      "route",
			Protocol:  "http",
			Status:    "pending",
			ClusterID: "c1",
			TeamID:    "team-a",
			SpaceID:   "sp-a",
			Namespace: "team-a-demo",
		},
		{
			ID:        "req-route-rejected",
			Type:      "route",
			Protocol:  "http",
			Status:    "rejected",
			ClusterID: "c1",
			TeamID:    "team-a",
			SpaceID:   "sp-a",
			Namespace: "team-a-demo",
		},
		{
			ID:        "req-storage-approved",
			Type:      "storage",
			Status:    "approved",
			ClusterID: "c1",
			TeamID:    "team-a",
			SpaceID:   "sp-a",
			Namespace: "team-a-demo",
		},
		{
			ID:        "req-route-race",
			Type:      "route",
			Protocol:  "http",
			Status:    "pending",
			ClusterID: "c1",
			TeamID:    "team-a",
			SpaceID:   "sp-a",
			Namespace: "team-a-demo",
		},
	} {
		if err := st.CreateResourceRequest(ctx, rq); err != nil {
			t.Fatal(err)
		}
	}

	// 1. RBAC preserved: ordinary dev and foreign team lead get 403.
	if rec := doDelete("req-route-approved", devTok); rec.Code != http.StatusForbidden {
		t.Fatalf("dev delete approved route: expected 403, got %d: %s", rec.Code, rec.Body.String())
	}
	if rec := doDelete("req-route-approved", leadBTok); rec.Code != http.StatusForbidden {
		t.Fatalf("foreign lead delete approved route: expected 403, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Same-team lead and global admin get 409 on approved route, with actionable message and zero K8s calls.
	for _, tc := range []struct {
		name  string
		token string
	}{
		{"same-team lead", leadATok},
		{"global admin", adminTok},
	} {
		rec := doDelete("req-route-approved", tc.token)
		if rec.Code != http.StatusConflict {
			t.Fatalf("%s delete approved route: expected 409, got %d: %s", tc.name, rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		for _, want := range []string{"approved route", "HTTPRoute", "expiration", "administrator", "audit"} {
			if !strings.Contains(body, want) {
				t.Fatalf("%s delete approved route: expected message to contain %q, got %s", tc.name, want, body)
			}
		}
		// Record MUST still exist.
		got, err := st.GetResourceRequest(ctx, "req-route-approved")
		if err != nil || got == nil || got.Status != "approved" {
			t.Fatalf("%s delete approved route: record must remain approved, got %+v err=%v", tc.name, got, err)
		}
	}
	if k8sCalls != 0 {
		t.Fatalf("expected zero Kubernetes API calls on DELETE request, got %d", k8sCalls)
	}

	// 3. Re-read inside lock: simulate concurrent transition pending -> approved while lock is held.
	unlock, err := store.LockResourceOperations(ctx, st, "c1")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- doDelete("req-route-race", adminTok)
	}()
	time.Sleep(30 * time.Millisecond)
	raceObj, err := st.GetResourceRequest(ctx, "req-route-race")
	if err != nil {
		unlock()
		t.Fatal(err)
	}
	raceObj.Status = "approved"
	raceObj.ResourceName = "kb-rt-race"
	if err := st.UpdateResourceRequest(ctx, raceObj); err != nil {
		unlock()
		t.Fatal(err)
	}
	unlock()

	raceRec := <-done
	if raceRec.Code != http.StatusConflict {
		t.Fatalf("concurrent pending->approved route delete: expected 409 from locked re-read, got %d: %s", raceRec.Code, raceRec.Body.String())
	}
	if still, err := st.GetResourceRequest(ctx, "req-route-race"); err != nil || still.Status != "approved" {
		t.Fatalf("concurrent route record was lost or altered: %+v err=%v", still, err)
	}

	// 4. Non-approved route requests and other request types retain original delete semantics.
	for _, id := range []string{"req-route-pending", "req-route-rejected", "req-storage-approved"} {
		rec := doDelete(id, adminTok)
		if rec.Code != http.StatusOK {
			t.Fatalf("delete %s: expected 200, got %d: %s", id, rec.Code, rec.Body.String())
		}
		if _, err := st.GetResourceRequest(ctx, id); err == nil {
			t.Fatalf("expected %s to be deleted", id)
		}
	}
}
