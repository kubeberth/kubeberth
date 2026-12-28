package openapi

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

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestOpenAPICreateBuildResolvesBoundSourceAndRegistry(t *testing.T) {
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
	_ = st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-1", Name: "Harbor", URL: "https://harbor.example.com", NamespacePrefix: "team-1"})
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
	_ = st.CreateMember(ctx, &store.Member{ID: "m1", Username: "dev", TeamID: "t1"})
	rawTok := "kbtok_build_source_oa"
	_ = st.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID:          "tok1",
		MemberID:    "m1",
		Username:    "dev",
		TeamID:      "t1",
		ClusterID:   "c1",
		SpaceID:     "sp1",
		Namespace:   "dev-demo",
		Permissions: store.PermissionsFromPreset("deploy"),
		TokenHash:   ext.HashToken(rawTok),
	})

	h := NewHandler(st, k8sMgr, nil, nil, nil, "http://kb.example.com").Routes()
	postBuild := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/builds", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+rawTok)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Omit gitUrl & gitRef -> Job args and BuildRecord use bound repo + release/v2 + bound registry.
	rec := postBuild(`{"appName":"demo","imageTag":"v1"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("omit gitUrl/gitRef: expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Build store.BuildRecord `json:"build"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if resp.Build.GitURL != "https://git.example.com/org/app.git" || resp.Build.GitRef != "release/v2" || resp.Build.TargetImage != "harbor.example.com/team-1/demo:v1" {
		t.Fatalf("unexpected resolved build: %+v", resp.Build)
	}
	mu.Lock()
	jobJSON, _ := json.Marshal(createdJobs[0])
	mu.Unlock()
	if !strings.Contains(string(jobJSON), "git.example.com/org/app.git#refs/heads/release/v2") ||
		!strings.Contains(string(jobJSON), "--destination=harbor.example.com/team-1/demo:v1") {
		t.Fatalf("Job spec did not receive resolved source/branch/image: %s", string(jobJSON))
	}

	// 2. Explicit different gitUrl without gitRef -> defaults to main AND Job explicitly pins #refs/heads/main.
	rec = postBuild(`{"appName":"other","gitUrl":"https://git.example.com/other/repo.git","imageTag":"v2"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("different gitUrl: expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if resp.Build.GitURL != "https://git.example.com/other/repo.git" || resp.Build.GitRef != "main" {
		t.Fatalf("different gitUrl must default to main, got %+v", resp.Build)
	}
	mu.Lock()
	job2JSON, _ := json.Marshal(createdJobs[1])
	mu.Unlock()
	if !strings.Contains(string(job2JSON), "git.example.com/other/repo.git#refs/heads/main") {
		t.Fatalf("Job spec for main must explicitly include #refs/heads/main: %s", string(job2JSON))
	}

	// 2b. Invalid imageTag rejected without echoing input or creating a Job.
	beforeTagJobs := len(createdJobs)
	for _, badTag := range []string{"v1/evil", "v1@toksecret", "v1:extra", "v1?tok=toksecret"} {
		rec = postBuild(`{"appName":"demo","imageTag":"` + badTag + `"}`)
		if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "toksecret") || len(createdJobs) != beforeTagJobs {
			t.Fatalf("invalid imageTag %q: code=%d jobs=%d->%d body=%s", badTag, rec.Code, beforeTagJobs, len(createdJobs), rec.Body.String())
		}
	}

	// 3. Credentials in gitUrl rejected without echoing secret or creating a Job.
	beforeJobs := len(createdJobs)
	rec = postBuild(`{"appName":"bad","gitUrl":"https://u:supersecret@git.example.com/org/app.git"}`)
	if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "supersecret") || len(createdJobs) != beforeJobs {
		t.Fatalf("credential gitUrl: code=%d jobs=%d->%d body=%s", rec.Code, beforeJobs, len(createdJobs), rec.Body.String())
	}

	// 4. Missing bound registryId rejected (must NOT fall back to stale RegistryURL).
	sp, _ := st.GetSpace(ctx, "sp1")
	sp.RegistryID = "reg-deleted"
	_ = st.UpdateSpace(ctx, sp)
	rec = postBuild(`{"appName":"demo","imageTag":"v3"}`)
	if rec.Code != http.StatusBadRequest || len(createdJobs) != beforeJobs {
		t.Fatalf("missing registryId: expected 400 with no new job, got %d: %s", rec.Code, rec.Body.String())
	}

	// 5. Frozen space rejected 403.
	sp.RegistryID = "reg-1"
	sp.Frozen = true
	_ = st.UpdateSpace(ctx, sp)
	rec = postBuild(`{"appName":"demo","imageTag":"v4"}`)
	if rec.Code != http.StatusForbidden || len(createdJobs) != beforeJobs {
		t.Fatalf("frozen space: expected 403 with no new job, got %d: %s", rec.Code, rec.Body.String())
	}
}
