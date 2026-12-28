package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestConsoleCreateSpaceBuildUsesBoundSourceAndRejectsMissingRegistry(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()

	var mu sync.Mutex
	var createdJobs []map[string]any
	fakeK8s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/jobs") {
			b, _ := io.ReadAll(r.Body)
			var job map[string]any
			_ = json.Unmarshal(b, &job)
			mu.Lock()
			createdJobs = append(createdJobs, job)
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write(b)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"List","items":[]}`))
	}))
	defer fakeK8s.Close()

	k8sMgr := k8s.NewManager()
	if err := k8sMgr.RegisterRestConfig("c1", &rest.Config{Host: fakeK8s.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}); err != nil {
		t.Fatal(err)
	}
	_ = st.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Team 1"})
	_ = st.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev", Env: "dev", Arch: "arm64", Status: "connected"})
	_ = st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-1", Name: "Harbor", URL: "harbor.example.com", NamespacePrefix: "team-1"})
	_ = st.CreateSpace(ctx, &store.Space{
		ID:           "sp1",
		ClusterID:    "c1",
		TeamID:       "t1",
		Name:         "demo",
		Namespace:    "dev-demo",
		RegistryID:   "reg-1",
		RegistryURL:  "stale.example.com/old",
		SourceRef:    "https://git.example.com/org/app.git",
		SourceBranch: "release/v2",
	})
	admin := &store.Member{ID: "u-admin", Username: "admin", TeamID: "t1", Role: "admin", CanLogin: true}
	admin.NormalizeMemberships()
	_ = st.CreateMember(ctx, admin)
	adminTok := "sess_admin_build"
	_ = st.CreateSession(ctx, ext.HashToken(adminTok), admin.ID, time.Now().Add(time.Hour))

	srv := New(Config{Mode: "control", PublicURL: "http://kb.example.com"}, st, k8sMgr, ext.NewRegistry(ext.NewLocalAuthProvider(st)))
	handler := srv.Handler()

	post := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/sp1/builds", bytes.NewBufferString(body))
		r.Header.Set("Authorization", "Bearer "+adminTok)
		r.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		return rec
	}

	// 1. Omitted gitUrl/gitRef reuses bound sourceRef & sourceBranch in actual K8s Job.
	rec := post(`{"appName":"demo"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	jobJSON, _ := json.Marshal(createdJobs[0])
	mu.Unlock()
	if !strings.Contains(string(jobJSON), "git.example.com/org/app.git#refs/heads/release/v2") ||
		!strings.Contains(string(jobJSON), "--destination=harbor.example.com/team-1/demo:") {
		t.Fatalf("Job spec missing resolved values: %s", string(jobJSON))
	}

	// 1b. Explicit targetImage strictly inside bound registry succeeds; explicit gitRef=main pins #refs/heads/main.
	rec = post(`{"appName":"demo","gitRef":"main","targetImage":"harbor.example.com/team-1/custom:v9"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("valid explicit targetImage: expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	job2JSON, _ := json.Marshal(createdJobs[1])
	mu.Unlock()
	if !strings.Contains(string(job2JSON), "git.example.com/org/app.git#refs/heads/main") ||
		!strings.Contains(string(job2JSON), "--destination=harbor.example.com/team-1/custom:v9") {
		t.Fatalf("Job spec missing explicit main ref or custom destination: %s", string(job2JSON))
	}

	// 1c. Prefix-confusion, host-confusion, traversal, and credential targetImage rejected with no Job created.
	beforeBadTarget := len(createdJobs)
	for _, badImg := range []string{
		"harbor.example.com/team-1-evil/demo:1",
		"harbor.example.com.evil.com/team-1/demo:1",
		"harbor.example.com/team-1/../team-2/demo:1",
		"u:topsecret@harbor.example.com/team-1/demo:1",
	} {
		rec = post(`{"appName":"demo","targetImage":"` + badImg + `"}`)
		if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "topsecret") || len(createdJobs) != beforeBadTarget {
			t.Fatalf("bad targetImage %q: code=%d jobs=%d->%d body=%s", badImg, rec.Code, beforeBadTarget, len(createdJobs), rec.Body.String())
		}
	}

	// 2. Missing bound registryId rejected BEFORE touching K8s even with manual targetImage.
	beforeJobs := len(createdJobs)
	sp, _ := st.GetSpace(ctx, "sp1")
	sp.RegistryID = "reg-missing"
	_ = st.UpdateSpace(ctx, sp)
	rec = post(`{"appName":"demo","targetImage":"evil.example.com/x/demo:1"}`)
	if rec.Code != http.StatusBadRequest || len(createdJobs) != beforeJobs {
		t.Fatalf("missing registryId: expected 400 and no new job, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Frozen space rejected by requireNormalSpace (409) with no new job.
	sp.RegistryID = "reg-1"
	sp.Frozen = true
	_ = st.UpdateSpace(ctx, sp)
	rec = post(`{"appName":"demo"}`)
	if rec.Code != http.StatusConflict || len(createdJobs) != beforeJobs {
		t.Fatalf("frozen space: expected 409 and no new job, got %d: %s", rec.Code, rec.Body.String())
	}
}
