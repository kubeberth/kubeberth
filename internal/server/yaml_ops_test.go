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
	"sync"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestSpaceResourceYAMLAndProductionWorkflow(t *testing.T) {
	var mu sync.Mutex
	cmData := map[string]string{"MODE": "v1"}
	cmRV := 1
	cmDeleted := false

	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()
		switch {
		case strings.HasSuffix(r.URL.Path, "/deployments") || strings.HasSuffix(r.URL.Path, "/statefulsets") || strings.HasSuffix(r.URL.Path, "/services"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"List","items":[]}`))
		case strings.HasSuffix(r.URL.Path, "/configmaps") && r.Method == http.MethodGet:
			if cmDeleted {
				_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ConfigMapList","items":[]}`))
				return
			}
			ns := "prod-online"
			if strings.Contains(r.URL.Path, "/dev-online/") {
				ns = "dev-online"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "ConfigMapList",
				"items": []any{map[string]any{
					"apiVersion": "v1",
					"kind":       "ConfigMap",
					"metadata":   map[string]any{"name": "app-cfg", "namespace": ns, "resourceVersion": fmt.Sprintf("%d", cmRV)},
					"data":       cmData,
				}},
			})
		case strings.HasSuffix(r.URL.Path, "/configmaps/app-cfg") && r.Method == http.MethodGet:
			if cmDeleted {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
				return
			}
			ns := "prod-online"
			if strings.Contains(r.URL.Path, "/dev-online/") {
				ns = "dev-online"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "ConfigMap",
				"metadata":   map[string]any{"name": "app-cfg", "namespace": ns, "resourceVersion": fmt.Sprintf("%d", cmRV)},
				"data":       cmData,
			})
		case strings.HasSuffix(r.URL.Path, "/configmaps/app-cfg") && r.Method == http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			var obj map[string]any
			_ = json.Unmarshal(b, &obj)
			if d, ok := obj["data"].(map[string]any); ok {
				next := map[string]string{}
				for k, v := range d {
					if s, ok := v.(string); ok {
						next[k] = s
					}
				}
				cmData = next
			}
			cmRV++
			obj["metadata"].(map[string]any)["resourceVersion"] = fmt.Sprintf("%d", cmRV)
			_ = json.NewEncoder(w).Encode(obj)
		case strings.HasSuffix(r.URL.Path, "/configmaps/app-cfg") && r.Method == http.MethodDelete:
			cmDeleted = true
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "Success"})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
		}
	}))
	defer fake.Close()

	repo := store.NewMemoryStore()
	defer repo.Close()
	ctx := context.Background()
	mgr := k8s.NewManager()
	if err := mgr.RegisterRestConfig("c1", &rest.Config{Host: fake.URL}); err != nil {
		t.Fatal(err)
	}
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-cluster", Env: "dev"})
	if err := repo.CreateSpace(ctx, &store.Space{ID: "sp-dev", ClusterID: "c1", TeamID: "team-a", Name: "dev", Namespace: "dev-online", Environment: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateSpace(ctx, &store.Space{ID: "sp-prod", ClusterID: "c1", TeamID: "team-a", Name: "prod", Namespace: "prod-online", Environment: "prod"}); err != nil {
		t.Fatal(err)
	}
	s := &Server{store: repo, k8sMgr: mgr}

	callYAML := func(method, target string, h http.HandlerFunc, spaceID, role, team string, body any, want int) []byte {
		t.Helper()
		var reader io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			reader = bytes.NewReader(b)
		}
		r := httptest.NewRequest(method, target, reader)
		rc := chi.NewRouteContext()
		rc.URLParams.Add("id", spaceID)
		cctx := context.WithValue(r.Context(), chi.RouteCtxKey, rc)
		cctx = context.WithValue(cctx, identityCtxKey, &ext.Identity{Role: role, TeamID: team, UserID: role, Username: role})
		w := httptest.NewRecorder()
		s.requireSpaceAccess(h).ServeHTTP(w, r.WithContext(cctx))
		if w.Code != want {
			t.Fatalf("%s %s (%s/%s): expected %d, got %d: %s", method, target, role, spaceID, want, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}

	// 1. Secret YAML view must be blocked with 403 even for admin
	callYAML(http.MethodGet, "/spaces/sp-dev/resources/yaml?kind=Secret&name=db-pass", s.handleGetSpaceResourceYAML, "sp-dev", "admin", "", nil, http.StatusForbidden)
	// 2. Cross-team lead must be blocked with 403
	callYAML(http.MethodGet, "/spaces/sp-dev/resources/yaml?kind=ConfigMap&name=app-cfg", s.handleGetSpaceResourceYAML, "sp-dev", "lead", "team-b", nil, http.StatusForbidden)
	// 3. Same-team lead can read ConfigMap YAML cleanly
	raw := callYAML(http.MethodGet, "/spaces/sp-dev/resources/yaml?kind=ConfigMap&name=app-cfg", s.handleGetSpaceResourceYAML, "sp-dev", "lead", "team-a", nil, http.StatusOK)
	var detail k8s.ResourceYAMLDetail
	if err := json.Unmarshal(raw, &detail); err != nil || detail.ConfigMapData["MODE"] != "v1" {
		t.Fatalf("unexpected yaml detail: %s", string(raw))
	}
	// 4. Dev space direct YAML apply succeeds for team lead and records audit
	updatedYAML := "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app-cfg\n  namespace: dev-online\ndata:\n  MODE: v2\n"
	callYAML(http.MethodPost, "/spaces/sp-dev/resources/yaml", s.handleApplySpaceResourceYAML, "sp-dev", "lead", "team-a", map[string]any{
		"yaml":                    updatedYAML,
		"expectedResourceVersion": "1",
		"reason":                  "dev toggle",
	}, http.StatusOK)
	if cmData["MODE"] != "v2" {
		t.Fatalf("expected dev ConfigMap updated to v2, got %v", cmData)
	}

	// 5. Protected prod space MUST block direct POST /resources/yaml even for admin (409)
	callYAML(http.MethodPost, "/spaces/sp-prod/resources/yaml", s.handleApplySpaceResourceYAML, "sp-prod", "admin", "", map[string]any{
		"yaml": updatedYAML,
	}, http.StatusConflict)
	callYAML(http.MethodDelete, "/spaces/sp-prod/resources/yaml?kind=ConfigMap&name=app-cfg", s.handleDeleteSpaceResourceYAML, "sp-prod", "admin", "", nil, http.StatusConflict)

	// 6. Protected prod space apply_yaml flows through preview -> lead request -> admin approve + auto-snapshot!
	prodYAML := "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app-cfg\n  namespace: prod-online\ndata:\n  MODE: prod-v3\n"
	prevBytes := prodCall(t, s.handleProductionPreview, "sp-prod", "lead", "team-a", productionInput{
		Change: store.ProductionChange{Action: "apply_yaml", Kind: "ConfigMap", Name: "app-cfg", ManifestYAML: prodYAML},
	}, http.StatusOK)
	var plan productionPlan
	if err := json.Unmarshal(prevBytes, &plan); err != nil {
		t.Fatal(err)
	}
	if plan.Operation != "update" || !strings.Contains(plan.BeforeYAML, "v2") || !strings.Contains(plan.AfterYAML, "prod-v3") {
		t.Fatalf("unexpected prod YAML preview plan: %+v", plan)
	}
	// Lead submits request
	reqBytes := prodCall(t, s.handleProductionRequest, "sp-prod", "lead", "team-a", productionInput{
		Change:   plan.Change,
		Revision: plan.Revision,
		Reason:   "enable prod feature flag",
	}, http.StatusAccepted)
	var req store.ResourceRequest
	if err := json.Unmarshal(reqBytes, &req); err != nil || req.Type != productionRequest {
		t.Fatalf("unexpected prod request: %s", string(reqBytes))
	}
	// Admin approves & executes
	prodCall(t, s.handleApproveRequest, req.ID, "admin", "", productionInput{
		Change:   plan.Change,
		Revision: plan.Revision,
		Reason:   "approved flag change",
	}, http.StatusOK)
	if cmData["MODE"] != "prod-v3" {
		t.Fatalf("expected prod ConfigMap updated to prod-v3, got %v", cmData)
	}
	snaps, err := repo.ListSpaceSnapshots(ctx, "sp-prod")
	if err != nil || len(snaps) == 0 {
		t.Fatalf("expected automatic pre-yaml safety snapshot in prod space, got %v (err=%v)", snaps, err)
	}

	// 7. Protected prod space delete_yaml preview -> admin direct execute
	delPrevBytes := prodCall(t, s.handleProductionPreview, "sp-prod", "admin", "", productionInput{
		Change: store.ProductionChange{Action: "delete_yaml", Kind: "ConfigMap", Name: "app-cfg"},
	}, http.StatusOK)
	var delPlan productionPlan
	_ = json.Unmarshal(delPrevBytes, &delPlan)
	if delPlan.Operation != "delete" || !strings.Contains(delPlan.BeforeYAML, "prod-v3") {
		t.Fatalf("unexpected delete plan: %+v", delPlan)
	}
	prodCall(t, s.handleProductionExecute, "sp-prod", "admin", "", productionInput{
		Change:   delPlan.Change,
		Revision: delPlan.Revision,
		Reason:   "cleanup obsolete configmap",
	}, http.StatusOK)
	if !cmDeleted {
		t.Fatal("expected prod ConfigMap deleted")
	}
}
