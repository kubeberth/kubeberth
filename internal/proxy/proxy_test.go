package proxy_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/proxy"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestProxyImpersonationGuardsAndAttribution(t *testing.T) {
	ctx := context.Background()

	var gotImpUser, gotAuth, gotPath, gotBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if serveTestRBAC(w, r) {
			return
		}
		gotImpUser = r.Header.Get("Impersonate-User")
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		gotBody = buf.String()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"kind":"Deployment","metadata":{"name":"order-api"}}`))
	}))
	defer upstream.Close()

	repo := store.NewMemoryStore()
	k8sMgr := k8s.NewManager()
	_ = k8sMgr.RegisterRestConfig("c1", &rest.Config{Host: upstream.URL})
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-k8s", Env: "dev", Status: "connected"})
	_ = repo.CreateSpace(ctx, &store.Space{
		ID:               "sp1",
		ClusterID:        "c1",
		TeamID:           "default",
		Name:             "order-app",
		Namespace:        "dev-order",
		Guardrails:       store.DefaultSpaceGuardrails(),
		StrictGuardrails: true,
	})

	rawToken := "kbtok_test_secret"
	if err := repo.CreateMember(ctx, &store.Member{ID: "m1", Username: "zhangsan", TeamID: "default"}); err != nil {
		t.Fatal(err)
	}
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID:        "tok1",
		Name:      "zhangsan-ai",
		MemberID:  "m1",
		Username:  "zhangsan",
		TeamID:    "default",
		ClusterID: "c1",
		SpaceID:   "sp1",
		Namespace: "dev-order",
		Permissions: store.Permissions{
			Preset:           "deploy",
			AllowWrite:       true,
			AllowDelete:      false,
			AllowExec:        false,
			AllowPortForward: true,
			AllowSecrets:     true,
		},
		TokenHash:   ext.HashToken(rawToken),
		TokenPrefix: "kbtok_test...",
	})

	h := proxy.NewHandler(repo, k8sMgr, ext.NewRegistry(ext.NewLocalAuthProvider(repo)), "http://kb.example.com")
	r := chi.NewRouter()
	r.Handle("/k8s-proxy/{clusterID}/*", h)

	// 1. Authorized Deployment create -> forwarded cleanly with Impersonate-User & zero body mutation.
	payload := `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"order-api"}}`
	req := httptest.NewRequest(http.MethodPost, "/k8s-proxy/c1/apis/apps/v1/namespaces/dev-order/deployments", bytes.NewBufferString(payload))
	req.Header.Set("Authorization", "Bearer "+rawToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	if gotImpUser != "kubeberth:zhangsan:tok-tok1" || gotAuth != "" || gotPath != "/apis/apps/v1/namespaces/dev-order/deployments" || gotBody != payload {
		t.Fatalf("unexpected upstream call: imp=%q auth=%q path=%q body=%q", gotImpUser, gotAuth, gotPath, gotBody)
	}

	attrs, _ := repo.ListResourceAttributions(ctx, "c1", "dev-order", "m1")
	if len(attrs) != 1 || attrs[0].CreatedByUser != "zhangsan" || attrs[0].Name != "order-api" {
		t.Fatalf("unexpected attributions: %+v", attrs)
	}

	// 2. Fine-grained guard blocks exec when AllowExec == false, while portforward is allowed!
	execReq := httptest.NewRequest(http.MethodPost, "/k8s-proxy/c1/api/v1/namespaces/dev-order/pods/api-0/exec?command=sh", nil)
	execReq.Header.Set("Authorization", "Bearer "+rawToken)
	execRec := httptest.NewRecorder()
	r.ServeHTTP(execRec, execReq)
	if execRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when exec disabled, got %d", execRec.Code)
	}

	pfReq := httptest.NewRequest(http.MethodPost, "/k8s-proxy/c1/api/v1/namespaces/dev-order/pods/api-0/portforward", nil)
	pfReq.Header.Set("Authorization", "Bearer "+rawToken)
	pfRec := httptest.NewRecorder()
	r.ServeHTTP(pfRec, pfReq)
	if pfRec.Code != http.StatusCreated {
		t.Fatalf("expected portforward allowed when AllowPortForward=true, got %d: %s", pfRec.Code, pfRec.Body.String())
	}

	// 3. Space Guardrails block direct PVC, NodePort Service, Ingress/HTTPRoute, and hostPath with OpenAPI guidance.
	guardCases := []struct {
		name   string
		path   string
		body   string
		expect string
	}{
		{
			name:   "direct PVC",
			path:   "/k8s-proxy/c1/api/v1/namespaces/dev-order/persistentvolumeclaims",
			body:   `{"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"pg-data"}}`,
			expect: "http://kb.example.com/openapi/v1/requests",
		},
		{
			name:   "direct NodePort Service",
			path:   "/k8s-proxy/c1/api/v1/namespaces/dev-order/services",
			body:   `{"apiVersion":"v1","kind":"Service","metadata":{"name":"web"},"spec":{"type":"NodePort"}}`,
			expect: "kubectl port-forward",
		},
		{
			name:   "direct Ingress",
			path:   "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses",
			body:   `{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"web-ing"}}`,
			expect: "http://kb.example.com/openapi/v1/requests",
		},
		{
			name:   "direct Gateway API HTTPRoute",
			path:   "/k8s-proxy/c1/apis/gateway.networking.k8s.io/v1/namespaces/dev-order/httproutes",
			body:   `{"apiVersion":"gateway.networking.k8s.io/v1","kind":"HTTPRoute","metadata":{"name":"web-rt"}}`,
			expect: "http://kb.example.com/openapi/v1/requests",
		},
		{
			name:   "hostPath volume",
			path:   "/k8s-proxy/c1/apis/apps/v1/namespaces/dev-order/deployments",
			body:   `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"bad"},"spec":{"template":{"spec":{"volumes":[{"name":"v","hostPath":{"path":"/etc"}}]}}}}`,
			expect: "hostPath volumes are prohibited",
		},
	}
	for _, tc := range guardCases {
		gReq := httptest.NewRequest(http.MethodPost, tc.path, bytes.NewBufferString(tc.body))
		gReq.Header.Set("Authorization", "Bearer "+rawToken)
		gReq.Header.Set("Content-Type", "application/json")
		gRec := httptest.NewRecorder()
		r.ServeHTTP(gRec, gReq)
		if gRec.Code != http.StatusForbidden {
			t.Fatalf("%s: expected 403, got %d: %s", tc.name, gRec.Code, gRec.Body.String())
		}
		if !strings.Contains(gRec.Body.String(), tc.expect) {
			t.Fatalf("%s: expected error to contain %q, got %s", tc.name, tc.expect, gRec.Body.String())
		}
	}

	// 4. ClusterIP Service is allowed cleanly!
	cipReq := httptest.NewRequest(http.MethodPost, "/k8s-proxy/c1/api/v1/namespaces/dev-order/services",
		bytes.NewBufferString(`{"apiVersion":"v1","kind":"Service","metadata":{"name":"web-internal"},"spec":{"type":"ClusterIP"}}`))
	cipReq.Header.Set("Authorization", "Bearer "+rawToken)
	cipReq.Header.Set("Content-Type", "application/json")
	cipRec := httptest.NewRecorder()
	r.ServeHTTP(cipRec, cipReq)
	if cipRec.Code != http.StatusCreated {
		t.Fatalf("expected ClusterIP service allowed (201), got %d: %s", cipRec.Code, cipRec.Body.String())
	}

	// 3b. Container-escape security guardrails block privileged, hostNetwork, hostPID, and hostIPC!
	escapePayloads := []struct {
		name      string
		body      string
		wantField string
	}{
		{
			name:      "privileged container",
			body:      `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"evil-priv"},"spec":{"containers":[{"name":"sh","image":"alpine","securityContext":{"privileged":true}}]}}`,
			wantField: "privileged",
		},
		{
			name:      "hostNetwork pod",
			body:      `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"evil-net"},"spec":{"hostNetwork":true,"containers":[{"name":"sh","image":"alpine"}]}}`,
			wantField: "hostNetwork",
		},
		{
			name:      "hostPID deployment",
			body:      `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"evil-pid"},"spec":{"template":{"spec":{"hostPID":true,"containers":[{"name":"sh","image":"alpine"}]}}}}`,
			wantField: "hostPID",
		},
		{
			name:      "hostIPC pod",
			body:      `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"evil-ipc"},"spec":{"hostIPC":true,"containers":[{"name":"sh","image":"alpine"}]}}`,
			wantField: "hostIPC",
		},
	}
	for _, tc := range escapePayloads {
		ep := "/k8s-proxy/c1/api/v1/namespaces/dev-order/pods"
		if strings.Contains(tc.body, "Deployment") {
			ep = "/k8s-proxy/c1/apis/apps/v1/namespaces/dev-order/deployments"
		}
		escReq := httptest.NewRequest(http.MethodPost, ep, bytes.NewBufferString(tc.body))
		escReq.Header.Set("Authorization", "Bearer "+rawToken)
		escReq.Header.Set("Content-Type", "application/json")
		escRec := httptest.NewRecorder()
		r.ServeHTTP(escRec, escReq)
		if escRec.Code != http.StatusForbidden || !strings.Contains(escRec.Body.String(), tc.wantField) {
			t.Fatalf("escape case %s: expected 403 mentioning %q, got %d: %s", tc.name, tc.wantField, escRec.Code, escRec.Body.String())
		}
	}

	// 5. Fine-grained guard blocks delete when AllowDelete == false.
	delReq := httptest.NewRequest(http.MethodDelete, "/k8s-proxy/c1/apis/apps/v1/namespaces/dev-order/deployments/order-api", nil)
	delReq.Header.Set("Authorization", "Bearer "+rawToken)
	delRec := httptest.NewRecorder()
	r.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when delete disabled, got %d", delRec.Code)
	}

	// 5b. Even when AllowDelete == true, BlockStatefulDelete blocks DELETE on PVC & StatefulSet!
	_ = repo.UpdateKubeconfigTokenPermissions(ctx, "tok1", store.Permissions{
		Preset: "edit", AllowWrite: true, AllowDelete: true, AllowExec: true, AllowPortForward: true, AllowSecrets: false,
	})
	pvcDel := httptest.NewRequest(http.MethodDelete, "/k8s-proxy/c1/api/v1/namespaces/dev-order/persistentvolumeclaims/pg-data", nil)
	pvcDel.Header.Set("Authorization", "Bearer "+rawToken)
	pvcDelRec := httptest.NewRecorder()
	r.ServeHTTP(pvcDelRec, pvcDel)
	if pvcDelRec.Code != http.StatusForbidden || !strings.Contains(pvcDelRec.Body.String(), "stateful resource") {
		t.Fatalf("expected 403 blocking stateful PVC delete, got %d: %s", pvcDelRec.Code, pvcDelRec.Body.String())
	}

	// 5c. Secret Vault guard blocks direct Secret reads when AllowSecrets == false and guides to /openapi/v1/secrets!
	secGet := httptest.NewRequest(http.MethodGet, "/k8s-proxy/c1/api/v1/namespaces/dev-order/secrets/api-keys", nil)
	secGet.Header.Set("Authorization", "Bearer "+rawToken)
	secRec := httptest.NewRecorder()
	r.ServeHTTP(secRec, secGet)
	if secRec.Code != http.StatusForbidden || !strings.Contains(secRec.Body.String(), "secretKeyRef") {
		t.Fatalf("expected 403 Secret Vault guard, got %d: %s", secRec.Code, secRec.Body.String())
	}

	// 5d. Production Lock (Frozen) blocks ALL writes immediately!
	spObj, _ := repo.GetSpace(ctx, "sp1")
	spObj.Frozen = true
	_ = repo.UpdateSpace(ctx, spObj)
	frzReq := httptest.NewRequest(http.MethodPost, "/k8s-proxy/c1/apis/apps/v1/namespaces/dev-order/deployments", bytes.NewBufferString(payload))
	frzReq.Header.Set("Authorization", "Bearer "+rawToken)
	frzReq.Header.Set("Content-Type", "application/json")
	frzRec := httptest.NewRecorder()
	r.ServeHTTP(frzRec, frzReq)
	if frzRec.Code != http.StatusForbidden || !strings.Contains(frzRec.Body.String(), "Production Lock") {
		t.Fatalf("expected 403 Production Lock when frozen, got %d: %s", frzRec.Code, frzRec.Body.String())
	}

	// 6. Cross-namespace guard blocks access outside dev-order.
	nsReq := httptest.NewRequest(http.MethodGet, "/k8s-proxy/c1/api/v1/namespaces/kube-system/pods", nil)
	nsReq.Header.Set("Authorization", "Bearer "+rawToken)
	nsRec := httptest.NewRecorder()
	r.ServeHTTP(nsRec, nsReq)
	if nsRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-namespace access, got %d", nsRec.Code)
	}

	// 7. Revoked token rejected immediately with K8s Status JSON.
	_ = repo.RevokeKubeconfigToken(ctx, "tok1")
	revReq := httptest.NewRequest(http.MethodGet, "/k8s-proxy/c1/api/v1/namespaces/dev-order/pods", nil)
	revReq.Header.Set("Authorization", "Bearer "+rawToken)
	revRec := httptest.NewRecorder()
	r.ServeHTTP(revRec, revReq)
	if revRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 after revoke, got %d", revRec.Code)
	}
	var st map[string]any
	_ = json.Unmarshal(revRec.Body.Bytes(), &st)
	if st["kind"] != "Status" {
		t.Fatalf("expected K8s Status JSON, got %v", st)
	}
}

type chunkedReader struct {
	chunks []string
	idx    int
}

func (c *chunkedReader) Read(p []byte) (int, error) {
	if c.idx >= len(c.chunks) {
		return 0, io.EOF
	}
	n := copy(p, c.chunks[c.idx])
	c.chunks[c.idx] = c.chunks[c.idx][n:]
	if len(c.chunks[c.idx]) == 0 {
		c.idx++
	}
	return n, nil
}
func (c *chunkedReader) Close() error { return nil }

func TestRedactingReadCloserStreamingSplitChunks(t *testing.T) {
	secrets := []string{
		"postgres://crm_admin:SuperSecretPass_2026!@10.0.0.5:5432/crm",
		"sk-live-secret-openai-99887766",
	}
	// Intentionally split secrets across multiple TCP/HTTP read chunks!
	src := &chunkedReader{chunks: []string{
		"2026-12-17 booting...\nFATAL connect dsn=postgres://crm_admin:SuperSec",
		"retPass_2026!@10.0.0.5:5432/crm apiKey=sk-live-secr",
		"et-openai-99887766\nstill running without trailing newline sk-live-secret-openai-99887766",
	}}
	rc := proxy.NewRedactingReadCloser(src, secrets)
	defer rc.Close()

	outBytes, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("read redacted stream: %v", err)
	}
	out := string(outBytes)
	if strings.Contains(out, "SuperSecretPass_2026!") || strings.Contains(out, "sk-live-secret-openai-99887766") {
		t.Fatalf("secret leaked in redacted log output: %s", out)
	}
	if strings.Count(out, "***REDACTED***") != 3 {
		t.Fatalf("expected 3 redactions, got output: %s", out)
	}
}

func TestProxyUnconditionallyBlocksIngressWrites(t *testing.T) {
	ctx := context.Background()

	var upstreamCalls []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if serveTestRBAC(w, r) {
			return
		}
		upstreamCalls = append(upstreamCalls, r.Method+" "+r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
		} else {
			w.WriteHeader(http.StatusOK)
		}
		_, _ = w.Write([]byte(`{"kind":"IngressList","items":[]}`))
	}))
	defer upstream.Close()

	repo := store.NewMemoryStore()
	k8sMgr := k8s.NewManager()
	_ = k8sMgr.RegisterRestConfig("c1", &rest.Config{Host: upstream.URL})
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-k8s", Env: "dev", Status: "connected"})
	// Deliberately disable ALL optional Space guardrails.
	_ = repo.CreateSpace(ctx, &store.Space{
		ID:               "sp1",
		ClusterID:        "c1",
		TeamID:           "default",
		Name:             "order-app",
		Namespace:        "dev-order",
		Guardrails:       store.SpaceGuardrails{},
		StrictGuardrails: false,
	})
	_ = repo.CreateMember(ctx, &store.Member{ID: "m1", Username: "alice", TeamID: "default"})

	rawToken := "kbtok_ingress_policy"
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID:        "tok-ing",
		Name:      "alice-ai",
		MemberID:  "m1",
		Username:  "alice",
		TeamID:    "default",
		ClusterID: "c1",
		SpaceID:   "sp1",
		Namespace: "dev-order",
		Permissions: store.Permissions{
			Preset:           "edit",
			AllowWrite:       true,
			AllowDelete:      true,
			AllowExec:        false,
			AllowPortForward: true,
			AllowSecrets:     false,
		},
		TokenHash:   ext.HashToken(rawToken),
		TokenPrefix: "kbtok_ing...",
	})

	h := proxy.NewHandler(repo, k8sMgr, ext.NewRegistry(ext.NewLocalAuthProvider(repo)), "http://kb.example.com")
	r := chi.NewRouter()
	r.Handle("/k8s-proxy/{clusterID}/*", h)

	blockedCases := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"create networking v1 ingress", http.MethodPost, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses", `{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"web"}}`},
		{"create dryRun ingress", http.MethodPost, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses?dryRun=All", `{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"web"}}`},
		{"update ingress", http.MethodPut, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses/web", `{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"web"}}`},
		{"patch ingress", http.MethodPatch, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses/web", `{"metadata":{"annotations":{"a":"b"}}}`},
		{"patch ingress status subresource", http.MethodPatch, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses/web/status", `{"status":{}}`},
		{"delete ingress", http.MethodDelete, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses/web", ``},
		{"batch deletecollection ingress", http.MethodDelete, "/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses", ``},
		{"legacy extensions v1beta1 ingress", http.MethodPost, "/k8s-proxy/c1/apis/extensions/v1beta1/namespaces/dev-order/ingresses", `{"apiVersion":"extensions/v1beta1","kind":"Ingress","metadata":{"name":"old"}}`},
		{"update ingressclass", http.MethodPut, "/k8s-proxy/c1/apis/networking.k8s.io/v1/ingressclasses/nginx", `{"apiVersion":"networking.k8s.io/v1","kind":"IngressClass","metadata":{"name":"nginx"}}`},
		{"wrapped kind Ingress in other path", http.MethodPost, "/k8s-proxy/c1/api/v1/namespaces/dev-order/configmaps", `{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"smuggled"}}`},
		{"batch List containing Ingress", http.MethodPost, "/k8s-proxy/c1/api/v1/namespaces/dev-order/configmaps", `{"apiVersion":"v1","kind":"List","items":[{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"in-list"}}]}`},
	}

	for _, tc := range blockedCases {
		req := httptest.NewRequest(tc.method, tc.path, bytes.NewBufferString(tc.body))
		req.Header.Set("Authorization", "Bearer "+rawToken)
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: expected 403 even with guardrails off, got %d: %s", tc.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "http://kb.example.com/openapi/v1/requests") {
			t.Fatalf("%s: expected OpenAPI access intent guidance, got %s", tc.name, rec.Body.String())
		}
	}
	if len(upstreamCalls) != 0 {
		t.Fatalf("expected zero upstream calls for blocked Ingress writes, got %v", upstreamCalls)
	}

	// Read-only inventory of Ingresses remains allowed.
	for _, readPath := range []string{
		"/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses",
		"/k8s-proxy/c1/apis/networking.k8s.io/v1/namespaces/dev-order/ingresses/web",
	} {
		req := httptest.NewRequest(http.MethodGet, readPath, nil)
		req.Header.Set("Authorization", "Bearer "+rawToken)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: expected 200 read-only inventory allowed, got %d: %s", readPath, rec.Code, rec.Body.String())
		}
	}

	// Normal workload writes remain unaffected.
	depReq := httptest.NewRequest(http.MethodPost, "/k8s-proxy/c1/apis/apps/v1/namespaces/dev-order/deployments",
		bytes.NewBufferString(`{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web"}}`))
	depReq.Header.Set("Authorization", "Bearer "+rawToken)
	depReq.Header.Set("Content-Type", "application/json")
	depRec := httptest.NewRecorder()
	r.ServeHTTP(depRec, depReq)
	if depRec.Code != http.StatusCreated {
		t.Fatalf("expected Deployment create allowed (201), got %d: %s", depRec.Code, depRec.Body.String())
	}

	// Audit events must record all denied Ingress/IngressClass attempts (including cluster-scoped).
	events, _ := repo.ListAuditEvents(ctx, store.AuditFilter{ClusterID: "c1", Limit: 50})
	deniedCount := 0
	for _, ev := range events {
		if ev.Denied {
			deniedCount++
		}
	}
	if deniedCount < len(blockedCases) {
		t.Fatalf("expected at least %d denied audit events, got %d", len(blockedCases), deniedCount)
	}
}
