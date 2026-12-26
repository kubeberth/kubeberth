package server

import (
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/proxy"
	"github.com/kubeberth/kubeberth/internal/store"
	_ "modernc.org/sqlite"
)

func TestAuditFuzzyOperatorSearch(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	srv := &Server{store: st}

	_ = st.CreateMember(ctx, &store.Member{ID: "m1", Username: "lin.dev", DisplayName: "林开发", TeamID: "default", Role: "dev"})
	_ = st.CreateMember(ctx, &store.Member{ID: "m2", Username: "chen.qa", DisplayName: "陈测试", TeamID: "default", Role: "qa"})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "lin.dev", Verb: "create", Resource: "deployments"})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "chen.qa", Verb: "verify_service", Resource: "services"})

	call := func(q string) []*store.AuditEvent {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/audit?username="+url.QueryEscape(q), nil)
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}))
		rec := httptest.NewRecorder()
		srv.handleListAudit(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var resp struct {
			Items []*store.AuditEvent `json:"items"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp.Items
	}

	if got := call("lin"); len(got) != 1 || got[0].Username != "lin.dev" {
		t.Fatalf("expected partial username match for 'lin', got %+v", got)
	}
	if got := call("林开"); len(got) != 1 || got[0].Username != "lin.dev" {
		t.Fatalf("expected display name fuzzy match for '林开', got %+v", got)
	}
	if got := call("陈"); len(got) != 1 || got[0].Username != "chen.qa" {
		t.Fatalf("expected display name fuzzy match for '陈', got %+v", got)
	}
	if got := call("nonexistent"); len(got) != 0 {
		t.Fatalf("expected 0 matches, got %+v", got)
	}
}

func TestAuditCategoryTimeAndFailedFilters(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	srv := &Server{store: st}

	now := time.Now().UTC()
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "lin.dev", Verb: "create", Resource: "deployments", StatusCode: 201, CreatedAt: now.Add(-2 * time.Hour)})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "lin.dev", Verb: "delete", Resource: "pods", StatusCode: 403, Denied: true, CreatedAt: now.Add(-3 * time.Hour)})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "admin", Verb: "approve", Resource: "requests", StatusCode: 200, CreatedAt: now.Add(-48 * time.Hour)})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "admin", Verb: "restart", Resource: "deployments", StatusCode: 502, CreatedAt: now.Add(-1 * time.Hour)})

	query := func(rawQuery string) []*store.AuditEvent {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/audit?"+rawQuery, nil)
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}))
		rec := httptest.NewRecorder()
		srv.handleListAudit(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var resp struct {
			Items []*store.AuditEvent `json:"items"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp.Items
	}

	if got := query("verbs=create,update,patch"); len(got) != 1 || got[0].Verb != "create" {
		t.Fatalf("verbs multi-filter failed: %+v", got)
	}
	if got := query("verbs=approve,restart"); len(got) != 2 {
		t.Fatalf("verbs ops filter expected 2, got %d", len(got))
	}
	if got := query("hours=24"); len(got) != 3 {
		t.Fatalf("hours=24 expected 3 recent events, got %d", len(got))
	}
	if got := query("onlyFailed=true"); len(got) != 2 {
		t.Fatalf("onlyFailed expected 2 (403 + 502), got %d", len(got))
	}
}

type testEchoQueryMiddleware struct {
	enabled bool
}

func (m *testEchoQueryMiddleware) Name() string { return "sample-policy" }
func (m *testEchoQueryMiddleware) BeforeProxy(_ context.Context, pctx *ext.ProxyRequestContext, _ *http.Request) error {
	if m.enabled && pctx.Verb == "exec" {
		return fmt.Errorf("disallowed exec %s?%s", pctx.RawPath, pctx.RawQuery)
	}
	return nil
}
func (m *testEchoQueryMiddleware) AfterProxy(_ context.Context, _ *ext.ProxyRequestContext) {}

type testCaptureAuditSink struct {
	events []*store.AuditEvent
}

func (s *testCaptureAuditSink) Name() string { return "capture-sink" }
func (s *testCaptureAuditSink) Emit(_ context.Context, ev *store.AuditEvent) error {
	cp := *ev
	s.events = append(s.events, &cp)
	return nil
}

func TestAuditSanitizationAcrossProxyDisplayAndCSVExport(t *testing.T) {
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "audit-sanitize.db")
	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite store: %v", err)
	}
	defer st.Close()

	_, kc := newMockK8sAPIServer(t)
	_ = st.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "研发组"})
	_ = st.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "dev-cls", Env: "dev", KubeconfigRaw: kc})
	_ = st.CreateSpace(ctx, &store.Space{ID: "sp-1", ClusterID: "cl-1", TeamID: "team-a", Name: "开发空间", Namespace: "ns-demo", Environment: "dev"})
	_ = st.CreateMember(ctx, &store.Member{ID: "m-dev", Username: "alice.dev", DisplayName: "爱丽丝", TeamID: "team-a", Role: "dev", CanLogin: true})

	allowExecTok := "kbtok_allow_exec_synthetic_001"
	denyExecTok := "kbtok_deny_exec_synthetic_002"
	_ = st.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID: "tk-allow", Name: "allow-exec", MemberID: "m-dev", Username: "alice.dev", TeamID: "team-a",
		ClusterID: "cl-1", SpaceID: "sp-1", Namespace: "ns-demo", TokenHash: ext.HashToken(allowExecTok),
		Permissions: store.Permissions{AllowExec: true},
	})
	_ = st.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID: "tk-deny", Name: "deny-exec", MemberID: "m-dev", Username: "alice.dev", TeamID: "team-a",
		ClusterID: "cl-1", SpaceID: "sp-1", Namespace: "ns-demo", TokenHash: ext.HashToken(denyExecTok),
		Permissions: store.Permissions{AllowExec: false},
	})

	// 1. Real K8s proxy path: allowed exec, builtin guardrail denied exec, and custom middleware echoing raw query
	mw := &testEchoQueryMiddleware{}
	sink := &testCaptureAuditSink{}
	reg := ext.NewRegistry(ext.NewLocalAuthProvider(st))
	reg.RegisterProxyMiddleware(mw)
	reg.RegisterAuditSink(sink)
	proxyHandler := proxy.NewHandler(st, k8s.NewManager(), reg, "https://kb.example.com")

	proxyRouter := chi.NewRouter()
	proxyRouter.Handle("/k8s-proxy/{clusterID}/*", proxyHandler)

	execURL := "/k8s-proxy/cl-1/api/v1/namespaces/ns-demo/pods/api-0/exec?command=demo-bin&command=demo-flag&command=synthetic-arg&stdin=true&tty=true"

	// 1a. Allowed exec through real proxy
	reqAllow := httptest.NewRequest(http.MethodPost, execURL, nil)
	reqAllow.Header.Set("Authorization", "Bearer "+allowExecTok)
	recAllow := httptest.NewRecorder()
	proxyRouter.ServeHTTP(recAllow, reqAllow)

	// 1b. Builtin guardrail denied exec through real proxy
	reqDeny := httptest.NewRequest(http.MethodPost, execURL, nil)
	reqDeny.Header.Set("Authorization", "Bearer "+denyExecTok)
	recDeny := httptest.NewRecorder()
	proxyRouter.ServeHTTP(recDeny, reqDeny)
	if recDeny.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for AllowExec=false, got %d", recDeny.Code)
	}

	// 1c. Middleware denied exec where middleware error echoes RawPath?RawQuery
	mw.enabled = true
	reqMW := httptest.NewRequest(http.MethodPost, execURL, nil)
	reqMW.Header.Set("Authorization", "Bearer "+allowExecTok)
	recMW := httptest.NewRecorder()
	proxyRouter.ServeHTTP(recMW, reqMW)
	if recMW.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for policy middleware deny, got %d", recMW.Code)
	}
	for _, ev := range sink.events {
		for _, leaked := range []string{"demo-bin", "demo-flag", "synthetic-arg", "stdin=true"} {
			if strings.Contains(ev.Detail, leaked) || strings.Contains(ev.Name, leaked) || strings.Contains(ev.Subresource, leaked) {
				t.Fatalf("audit sink received unsanitized marker %q: %+v", leaked, ev)
			}
		}
	}

	// 2. Direct legacy SQLite rows bypassing RecordAuditEvent (simulating pre-existing/direct-injected rows)
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()

	now := time.Now().UTC()
	legacyRows := []store.AuditEvent{
		{
			Source: "proxy", ClusterID: "cl-1", TeamID: "team-a", SpaceID: "sp-1", Namespace: "ns-demo",
			MemberID: "m-dev", Username: "alice.dev", TokenID: "tk-allow", TokenName: "allow-exec",
			Verb: "exec", Resource: "pods", Name: "legacy-pod?command=legacy-cmd&tty=true", Subresource: "exec?stdin=true",
			StatusCode: 200, IsExec: true, Denied: false, Detail: "sh -c 'legacy-cmd --flag legacy-param'", CreatedAt: now,
		},
		{
			Source: "console", ClusterID: "cl-1", TeamID: "team-a", SpaceID: "sp-1", Namespace: "ns-demo",
			MemberID: "m-dev", Username: "alice.dev", Verb: "update", Resource: "deployments", Name: "web",
			StatusCode: 200, Detail: `=SUM(A1:A2) params={"field":"legacy-json-val"} token=legacy-secret-val`, CreatedAt: now,
		},
		{
			Source: "console", ClusterID: "cl-1", TeamID: "team-a", SpaceID: "sp-1", Namespace: "ns-demo",
			MemberID: "m-dev", Username: "admin", Verb: "approve", Resource: "requests", Name: "data-vol 20Gi",
			StatusCode: 200, Detail: "申请人 @alice.dev · 开发空间", CreatedAt: now,
		},
	}
	for _, ev := range legacyRows {
		payload, _ := json.Marshal(ev)
		isExec := 0
		if ev.IsExec {
			isExec = 1
		}
		if _, err := rawDB.Exec(
			`INSERT INTO kb_audit_events (cluster_id, team_id, space_id, namespace, member_id, username, verb, is_exec, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			ev.ClusterID, ev.TeamID, ev.SpaceID, ev.Namespace, ev.MemberID, ev.Username, ev.Verb, isExec, string(payload), ev.CreatedAt.Format(time.RFC3339Nano),
		); err != nil {
			t.Fatalf("insert legacy audit row: %v", err)
		}
	}

	srv := &Server{store: st}
	adminID := &ext.Identity{UserID: "m-admin", Username: "admin", Role: "admin"}

	// 3. Verify JSON display endpoint (/api/v1/audit)
	listReq := httptest.NewRequest(http.MethodGet, "/api/v1/audit?limit=50", nil)
	listReq = listReq.WithContext(context.WithValue(listReq.Context(), identityCtxKey, adminID))
	listRec := httptest.NewRecorder()
	srv.handleListAudit(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/audit status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	listBody := listRec.Body.String()
	disallowed := []string{
		"demo-bin", "demo-flag", "synthetic-arg", "stdin=true", "tty=true",
		"legacy-cmd", "legacy-param", "legacy-json-val", "legacy-secret-val",
	}
	for _, marker := range disallowed {
		if strings.Contains(listBody, marker) {
			t.Fatalf("GET /api/v1/audit leaked disallowed marker %q", marker)
		}
	}

	// 4. Verify CSV export endpoint (/api/v1/audit/export)
	expReq := httptest.NewRequest(http.MethodGet, "/api/v1/audit/export", nil)
	expReq = expReq.WithContext(context.WithValue(expReq.Context(), identityCtxKey, adminID))
	expRec := httptest.NewRecorder()
	srv.handleExportAuditCSV(expRec, expReq)
	if expRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/audit/export status=%d body=%s", expRec.Code, expRec.Body.String())
	}
	csvRaw := strings.TrimPrefix(expRec.Body.String(), "\xef\xbb\xbf")
	for _, marker := range disallowed {
		if strings.Contains(csvRaw, marker) {
			t.Fatalf("GET /api/v1/audit/export CSV leaked disallowed marker %q", marker)
		}
	}
	rows, err := csv.NewReader(strings.NewReader(csvRaw)).ReadAll()
	if err != nil {
		t.Fatalf("parse exported audit CSV: %v", err)
	}
	if len(rows) < 7 { // 1 header + 3 proxy + 3 legacy
		t.Fatalf("expected at least 7 CSV rows, got %d", len(rows))
	}

	// Verify troubleshooting context & CSV formula protection are preserved
	var sawBuiltinGuard, sawMiddlewarePrefix, sawFormulaGuard, sawNormalApproval, sawSanitizedPod bool
	for _, row := range rows[1:] {
		name, detail := row[7], row[12]
		if name == "legacy-pod" && detail == "[exec command redacted]" {
			sawSanitizedPod = true
		}
		if strings.Contains(detail, "KubeBerth guard: pod exec/attach is disabled for this grant") {
			sawBuiltinGuard = true
		}
		if strings.Contains(detail, "blocked by policy sample-policy:") && strings.Contains(detail, "?[REDACTED]") {
			sawMiddlewarePrefix = true
		}
		if strings.HasPrefix(detail, "'=SUM(A1:A2)") && strings.Contains(detail, "[REDACTED]") {
			sawFormulaGuard = true
		}
		if name == "data-vol 20Gi" && detail == "申请人 @alice.dev · 开发空间" {
			sawNormalApproval = true
		}
	}
	if !sawSanitizedPod || !sawBuiltinGuard || !sawMiddlewarePrefix || !sawFormulaGuard || !sawNormalApproval {
		t.Fatalf("missing expected safe troubleshooting/protection assertions: sanitizedPod=%v builtinGuard=%v mwPrefix=%v formulaGuard=%v normalApproval=%v",
			sawSanitizedPod, sawBuiltinGuard, sawMiddlewarePrefix, sawFormulaGuard, sawNormalApproval)
	}
}
