package proxy_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/proxy"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestKubectlTaskServerPath(t *testing.T) {
	kubectl, err := exec.LookPath("kubectl")
	if err != nil {
		t.Skip("kubectl unavailable")
	}
	ctx := t.Context()
	repo := store.NewMemoryStore()
	mgr := k8s.NewManager()
	gotPath := ""
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if serveTestRBAC(w, r) {
			return
		}
		if r.Method == "GET" {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/api":
				_, _ = w.Write([]byte(`{"kind":"APIVersions","apiVersion":"v1","versions":["v1"]}`))
			case "/apis":
				_, _ = w.Write([]byte(`{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`))
			case "/api/v1":
				_, _ = w.Write([]byte(`{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"v1","resources":[{"name":"configmaps","singularName":"configmap","namespaced":true,"kind":"ConfigMap","verbs":["create","get","list"]}]}`))
			default:
				w.WriteHeader(404)
			}
			return
		}
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"audit-check"}}`))
	}))
	defer upstream.Close()
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c", Status: "connected"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "s", ClusterID: "c", TeamID: "a", Namespace: "ns-a"})
	if err := repo.CreateMember(ctx, &store.Member{ID: "m", Username: "tester", TeamID: "a"}); err != nil {
		t.Fatal(err)
	}
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "cred", ClusterID: "c", SpaceID: "s", Namespace: "ns-a", TeamID: "a", MemberID: "m", Permissions: store.Permissions{AllowWrite: true}, TokenHash: ext.HashToken(t.Name())})
	_ = mgr.RegisterRestConfig("c", &rest.Config{Host: upstream.URL})
	router := chi.NewRouter()
	router.Handle("/k8s-proxy/{clusterID}/*", proxy.NewHandler(repo, mgr, ext.NewRegistry(ext.NewLocalAuthProvider(repo)), ""))
	incomingPath := ""
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { incomingPath = r.URL.Path; router.ServeHTTP(w, r) }))
	defer server.Close()
	dir := t.TempDir()
	manifest := filepath.Join(dir, "configmap.json")
	config := filepath.Join(dir, "config")
	if err := os.WriteFile(config, []byte("apiVersion: v1\nkind: Config\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, []byte(`{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"audit-check","namespace":"ns-a"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, kubectl, "--kubeconfig="+config, "--server="+server.URL+"/k8s-proxy/c/tasks/job-42", "--token="+t.Name(), "--insecure-skip-tls-verify=true", "--namespace=ns-a", "create", "configmap", "audit-check", "--from-literal=check=ok", "--validate=false", "-o=json")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("kubectl invocation failed on path %s: %s", incomingPath, strings.ReplaceAll(string(output), t.Name(), "[redacted]"))
	}
	if gotPath != "/api/v1/namespaces/ns-a/configmaps" {
		t.Fatal("task path leaked to upstream")
	}
	audits, err := repo.ListAuditEvents(ctx, store.AuditFilter{TaskID: "job-42", TokenID: "cred", SpaceID: "s"})
	if err != nil || len(audits) != 1 || audits[0].StatusCode != 201 {
		t.Fatal("kubectl operation not correlated")
	}
	// The same path correlates permission denials, with no client-supplied identity override.
	req := httptest.NewRequest("DELETE", "/k8s-proxy/c/tasks/job-42/api/v1/namespaces/ns-a/configmaps/audit-check", nil)
	req.Header.Set("Authorization", "Bearer "+t.Name())
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	audits, err = repo.ListAuditEvents(ctx, store.AuditFilter{TaskID: "job-42", TokenID: "cred", OnlyDenied: true})
	if err != nil || len(audits) != 1 || !audits[0].Denied {
		t.Fatal("denial not correlated")
	}
	req = httptest.NewRequest("POST", "/k8s-proxy/c/tasks/job-42/api/v1/namespaces/ns-a/configmaps", strings.NewReader("{}"))
	req.Header.Set("Authorization", "Bearer "+t.Name())
	req.Header.Set(store.TaskIDHeader, "different")
	w = httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != 400 {
		t.Fatal("conflicting task identifiers accepted")
	}
}
