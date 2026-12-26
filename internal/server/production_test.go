package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
	"k8s.io/client-go/rest"
)

func prodCall(t *testing.T, h http.HandlerFunc, id, role, team string, body any, want int) []byte {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(data))
	route := chi.NewRouteContext()
	route.URLParams.Add("id", id)
	route.URLParams.Add("snapId", "empty")
	ctx := context.WithValue(r.Context(), chi.RouteCtxKey, route)
	ctx = context.WithValue(ctx, identityCtxKey, &ext.Identity{Role: role, TeamID: team, UserID: role, Username: role})
	w := httptest.NewRecorder()
	h(w, r.WithContext(ctx))
	if w.Code != want {
		t.Fatalf("expected %d, got %d for %s on %s: %.240s", want, w.Code, role, id, w.Body.String())
	}
	return w.Body.Bytes()
}

func TestProductionOperations(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, repo, observer store.Repository) {
		ctx := context.Background()
		var version, generation, writes atomic.Int32
		var hpa atomic.Bool
		version.Store(1)
		generation.Store(1)
		fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			path := r.URL.Path
			switch {
			case strings.HasSuffix(path, "/horizontalpodautoscalers"):
				entries := ""
				if hpa.Load() {
					entries = `{"spec":{"scaleTargetRef":{"kind":"Deployment","name":"web"}}}`
				}
				fmt.Fprintf(w, `{"apiVersion":"autoscaling/v2","kind":"HorizontalPodAutoscalerList","items":[%s]}`, entries)
			case strings.HasSuffix(path, "/deployments/web") || strings.HasSuffix(path, "/statefulsets/web"):
				kind := "Deployment"
				if strings.Contains(path, "statefulsets") {
					kind = "StatefulSet"
				}
				if r.Method == "PATCH" {
					b, _ := io.ReadAll(r.Body)
					if !strings.Contains(string(b), fmt.Sprintf(`"resourceVersion":"%d"`, version.Load())) || (!strings.Contains(string(b), "restartedAt") && !strings.Contains(string(b), `"replicas":2`)) {
						t.Errorf("unexpected patch")
					}
					writes.Add(1)
					version.Add(1)
					generation.Add(1)
				}
				fmt.Fprintf(w, `{"apiVersion":"apps/v1","kind":"%s","metadata":{"name":"web","namespace":"online","uid":"workload-a","resourceVersion":"%d","generation":%d},"spec":{"replicas":1},"status":{"observedGeneration":1,"readyReplicas":1,"updatedReplicas":1,"availableReplicas":1}}`, kind, version.Load(), generation.Load())
			case r.Method == "GET" && strings.HasSuffix(path, "/deployments"):
				fmt.Fprintf(w, `{"apiVersion":"apps/v1","kind":"DeploymentList","items":[{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"online","uid":"workload-a","resourceVersion":"%d","generation":%d},"spec":{"replicas":1},"status":{"observedGeneration":1,"readyReplicas":1,"updatedReplicas":1,"availableReplicas":1}}]}`, version.Load(), generation.Load())
			case r.Method == "GET" && strings.HasSuffix(path, "/statefulsets"):
				fmt.Fprint(w, `{"apiVersion":"apps/v1","kind":"StatefulSetList","items":[]}`)
			case r.Method == "GET" && strings.HasSuffix(path, "/daemonsets"):
				fmt.Fprint(w, `{"apiVersion":"apps/v1","kind":"DaemonSetList","items":[]}`)
			case r.Method == "GET" && strings.HasSuffix(path, "/persistentvolumeclaims"):
				fmt.Fprint(w, `{"apiVersion":"v1","kind":"PersistentVolumeClaimList","items":[]}`)
			case r.Method == "GET" && strings.HasSuffix(path, "/limitranges"):
				fmt.Fprint(w, `{"apiVersion":"v1","kind":"LimitRangeList","items":[]}`)
			case r.Method == "GET" && strings.HasSuffix(path, "/resourcequotas"):
				fmt.Fprint(w, `{"apiVersion":"v1","kind":"ResourceQuotaList","items":[]}`)
			case strings.HasSuffix(path, "/configmaps/app"):
				if r.Method == "PUT" {
					writes.Add(1)
					version.Add(1)
				}
				fmt.Fprintf(w, `{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"app","namespace":"online","resourceVersion":"%d"}}`, version.Load())
			default:
				t.Errorf("unexpected Kubernetes request: %s %s", r.Method, path)
				w.WriteHeader(404)
			}
		}))
		defer fake.Close()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		mgr := k8s.NewManager()
		must(mgr.RegisterRestConfig("cluster", &rest.Config{Host: fake.URL, QPS: 500, Burst: 500}))
		must(repo.CreateCluster(ctx, &store.Cluster{ID: "cluster", Env: "dev"}))
		must(repo.CreateSpace(ctx, &store.Space{ID: "space", ClusterID: "cluster", TeamID: "a", Namespace: "online", Quota: store.ResourceQuotaSpec{MaxPods: 3}}))
		must(repo.CreateReleaseTrack(ctx, &store.ReleaseTrack{ID: "track", TeamID: "a", ProdSpaceID: "space"}))
		s := &Server{store: repo, k8sMgr: mgr}
		normal := productionInput{Change: store.ProductionChange{Action: "scale", Kind: "Deployment", Name: "web", Replicas: 2}}
		call := func(h http.HandlerFunc, id, role string, body any, status int) []byte {
			t.Helper()
			return prodCall(t, h, id, role, "a", body, status)
		}
		preview := func(in productionInput) productionInput {
			t.Helper()
			var p productionPlan
			must(json.Unmarshal(call(s.handleProductionPreview, "space", "lead", in, 200), &p))
			if p.Revision == "" || len(p.Objects) == 0 {
				t.Fatal("missing preview evidence")
			}
			in.Revision = p.Revision
			in.Reason = "capacity review"
			return in
		}
		prodCall(t, s.handleProductionPreview, "space", "lead", "b", normal, 403)
		call(s.handleProductionPreview, "space", "dev", normal, 403)
		call(s.handleSleepSpace, "space", "admin", map[string]any{}, 409)
		call(s.handleFreezeSpace, "space", "ops", map[string]bool{"frozen": false}, 409)
		call(s.handleProductionExecute, "space", "ops", normal, 400)
		for _, n := range []int32{0, -1, 1, 4} {
			bad := normal
			bad.Change.Replicas = n
			call(s.handleProductionPreview, "space", "ops", bad, 409)
		}
		hpa.Store(true)
		call(s.handleProductionPreview, "space", "admin", normal, 409)
		hpa.Store(false)
		in := preview(normal)
		call(s.handleProductionExecute, "space", "lead", in, 403)
		noReason := in
		noReason.Reason = "   "
		call(s.handleProductionExecute, "space", "admin", noReason, 400)
		// A status heartbeat changes resourceVersion but leaves the reviewed
		// workload specification and identity unchanged.
		version.Add(1)
		if fresh := preview(normal); fresh.Revision != in.Revision {
			t.Fatal("status-only change invalidated preview")
		}
		generation.Add(1)
		version.Add(1)
		call(s.handleProductionExecute, "space", "admin", in, 409)
		in = preview(normal)
		raw := call(s.handleProductionRequest, "space", "lead", in, 202)
		var req store.ResourceRequest
		must(json.Unmarshal(raw, &req))
		if req.Type != productionRequest || req.Status != "pending" || req.Change == nil || req.SpaceID != "space" {
			t.Fatal("invalid pending operation")
		}
		call(s.handleProductionRequest, "space", "lead", in, 200)
		if writes.Load() != 0 {
			t.Fatal("request or preview mutated cluster")
		}
		call(s.handleApproveRequest, req.ID, "lead", in, 403)
		call(s.handleApproveRequest, req.ID, "admin", map[string]string{}, 400)
		other := in
		other.Change.Replicas = 3
		call(s.handleApproveRequest, req.ID, "admin", other, 409)
		call(s.handleApproveRequest, req.ID, "ops", in, 200)
		call(s.handleApproveRequest, req.ID, "ops", in, 400)
		q, err := observer.GetResourceRequest(ctx, req.ID)
		must(err)
		if writes.Load() != 1 || q.ReviewedBy != "ops" || q.Status != "approved" || q.ExecutionReason == "" {
			t.Fatal("unexpected approval state")
		}
		for _, kind := range []string{"StatefulSet", "Deployment"} {
			in = preview(productionInput{Change: store.ProductionChange{Action: "restart", Kind: kind, Name: "web"}})
			call(s.handleProductionExecute, "space", "admin", in, 200)
			call(s.handleProductionExecute, "space", "admin", in, 409)
		}
		for _, snap := range []*store.SpaceSnapshot{
			{ID: "empty", SpaceID: "space", ClusterID: "cluster", Namespace: "online"},
			{ID: "valid", SpaceID: "space", ClusterID: "cluster", Namespace: "online", Label: "before", ResourceCount: 1, ManifestYAML: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app\n  namespace: online\n"},
		} {
			must(repo.CreateSpaceSnapshot(ctx, snap))
		}
		must(repo.CreateAppRelease(ctx, &store.AppRelease{ID: "rel", TrackID: "track", ProdStatus: "deployed", ProdPreSnapshotID: "empty"}))
		restore := productionInput{Change: store.ProductionChange{Action: "restore", SnapshotID: "empty", ReleaseID: "rel"}}
		call(s.handleProductionPreview, "space", "admin", restore, 409)
		call(s.handleRollbackSpaceSnapshot, "space", "admin", restore, 409)
		call(s.handleRollbackReleaseProd, "rel", "lead", restore, 403)
		rel, err := observer.GetAppRelease(ctx, "rel")
		must(err)
		if rel.ProdStatus != "deployed" {
			t.Fatal("empty restore marked successful")
		}
		rel.ProdPreSnapshotID = "valid"
		must(repo.UpdateAppRelease(ctx, rel))
		restore.Change.SnapshotID = "valid"
		in = preview(restore)
		version.Add(1)
		call(s.handleProductionExecute, "space", "ops", in, 409)
		call(s.handleRollbackReleaseProd, "rel", "ops", preview(restore), 200)
		rel, err = observer.GetAppRelease(ctx, "rel")
		must(err)
		if rel.ProdStatus != "rolled_back" || writes.Load() != 4 {
			t.Fatal("unexpected restore result")
		}
		audit, err := observer.ListAuditEvents(ctx, store.AuditFilter{SpaceID: "space", Limit: 50})
		must(err)
		if len(audit) != 8 {
			t.Fatalf("expected 4 starts and results, got %d", len(audit))
		}
		for _, ev := range audit {
			if ev.Source != "console" || ev.Detail == "" || ev.RequestID == "" {
				t.Fatal("missing operator audit fields")
			}
		}
	})
}

func TestTrackTargets(t *testing.T) {
	ctx := context.Background()
	r := store.NewMemoryStore()
	defer r.Close()
	if err := r.CreateCluster(ctx, &store.Cluster{ID: "cluster", Env: "dev"}); err != nil {
		t.Fatal(err)
	}
	for _, v := range []struct{ id, team, env string }{{"d", "a", "dev"}, {"t", "a", "test"}, {"p", "a", "prod"}, {"foreign", "b", ""}} {
		if err := r.CreateSpace(ctx, &store.Space{ID: v.id, TeamID: v.team, ClusterID: "cluster", Namespace: v.id, Environment: v.env}); err != nil {
			t.Fatal(err)
		}
	}
	s := &Server{store: r}
	for _, pair := range [][3]string{{"p", "t", "d"}, {"d", "d", "p"}, {"d", "p", "t"}, {"d", "t", "foreign"}, {"d", "t", "t"}, {"d", "missing", "p"}} {
		if err := s.checkTrackSpaces(ctx, &store.ReleaseTrack{TeamID: "a", DevSpaceID: pair[0], TestSpaceID: pair[1], ProdSpaceID: pair[2]}); err == nil {
			t.Errorf("invalid mapping accepted: %v", pair)
		}
	}
	if err := s.checkTrackSpaces(ctx, &store.ReleaseTrack{TeamID: "a", DevSpaceID: "d", TestSpaceID: "t", ProdSpaceID: "p"}); err != nil {
		t.Fatal(err)
	}
}

func TestReleaseRevisionIdentifiesOriginalProductionChange(t *testing.T) {
	rel := &store.AppRelease{ID: "rel", Version: "v1", TestStatus: "verified", ManifestYAML: "original"}
	dst := &store.Space{ID: "s", ClusterID: "c", TeamID: "t", Namespace: "prod"}
	track := &store.ReleaseTrack{ID: "r", ProdSpaceID: "s", TeamID: "t", RequireTestPass: true}
	approved := releaseRevision(rel, track, dst)
	rel.ProdStatus = "approval_pending"
	if approved != releaseRevision(rel, track, dst) {
		t.Fatal("approval state changed the payload")
	}
	track.ProdOverlay.GatewayHost = "another.example.com"
	if approved == releaseRevision(rel, track, dst) {
		t.Fatal("target parameter change went undetected")
	}
	track.ProdOverlay.GatewayHost = ""
	rel.TestStatus = "deployed"
	if approved == releaseRevision(rel, track, dst) {
		t.Fatal("lost test verification went undetected")
	}
	rel.TestStatus = "verified"
	rel.ManifestYAML = "new"
	if approved == releaseRevision(rel, track, dst) {
		t.Fatal("different artifact matched the approval")
	}
}

func TestProductionDoesNotExecuteAcrossTeamBoundaries(t *testing.T) {
	r := store.NewMemoryStore()
	defer r.Close()
	ctx := context.Background()
	if err := r.CreateCluster(ctx, &store.Cluster{ID: "c", Env: "prod"}); err != nil {
		t.Fatal(err)
	}
	if err := r.CreateSpace(ctx, &store.Space{ID: "p", ClusterID: "c", TeamID: "t", Namespace: "p", AutoSleepSchedule: time.Now().Format("15:04")}); err != nil {
		t.Fatal(err)
	}
	s := &Server{store: r}
	s.sweepAutoSleepSpaces(ctx)
	sp, err := r.GetSpace(ctx, "p")
	if err != nil || sp.Sleeping {
		t.Fatal("scheduled a production space for sleep")
	}
	prodCall(t, s.handleSleepSpace, "p", "admin", "", nil, 409)
	prodCall(t, s.handleUpdateSpace, "p", "lead", "t", map[string]string{"name": "forbidden"}, 403)
	prodCall(t, s.handleProductionExecute, "p", "lead", "t", productionInput{}, 403)
	prodCall(t, s.handleDeleteSpace, "p", "lead", "t", nil, 409)
	prodCall(t, s.handleDeleteSpace, "p", "lead", "other", nil, 403)
}

func TestRequiredAcceptanceNeedsATestSpace(t *testing.T) {
	s := &Server{store: store.NewMemoryStore()}
	defer s.store.Close()
	tr := &store.ReleaseTrack{TeamID: "a", DevSpaceID: "dev", ProdSpaceID: "prod", RequireTestPass: true}
	if err := s.checkTrackSpaces(t.Context(), tr); err == nil || !strings.Contains(err.Error(), "test verification") {
		t.Fatal("missing test stage not reported")
	}
}
