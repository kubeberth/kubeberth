package server

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

type fakeClock struct {
	mu  sync.Mutex
	cur time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cur
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cur = c.cur.Add(d)
}

type hijackableRecorder struct {
	*httptest.ResponseRecorder
	hijacked bool
}

func (h *hijackableRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h.hijacked = true
	return nil, nil, nil
}

type plainWriterOnly struct {
	hdr    http.Header
	code   int
	buffer bytes.Buffer
}

func (p *plainWriterOnly) Header() http.Header         { return p.hdr }
func (p *plainWriterOnly) WriteHeader(code int)        { p.code = code }
func (p *plainWriterOnly) Write(b []byte) (int, error) { return p.buffer.Write(b) }

func TestSlowRequestObserverNormalSlowRateLimitAndRedaction(t *testing.T) {
	clk := &fakeClock{cur: time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)}
	var mu sync.Mutex
	var logs []string
	obs := newSlowRequestObserver(slowRequestConfig{
		apiThreshold:    time.Second,
		longOpThreshold: 10 * time.Second,
		logInterval:     30 * time.Second,
		maxBuckets:      16,
		now:             clk.Now,
		logf: func(format string, args ...any) {
			mu.Lock()
			defer mu.Unlock()
			logs = append(logs, fmt.Sprintf(format, args...))
		},
	})

	r := chi.NewRouter()
	r.Use(obs.middleware)
	r.Route("/api/v1", func(api chi.Router) {
		api.Get("/spaces/{id}/snapshots", func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("delay") == "slow" {
				clk.Advance(1350 * time.Millisecond)
			} else {
				clk.Advance(50 * time.Millisecond)
			}
			// Verify request body is readable and not consumed/buffered by middleware
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(body)
		})
		api.Post("/spaces/{id}/items", func(w http.ResponseWriter, r *http.Request) {
			clk.Advance(1500 * time.Millisecond)
			w.WriteHeader(http.StatusCreated)
		})
	})
	r.Handle("/k8s-proxy/{clusterID}/t/{token}/*", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clk.Advance(2500 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	r.NotFound(func(w http.ResponseWriter, r *http.Request) {
		clk.Advance(1200 * time.Millisecond)
		w.WriteHeader(http.StatusNotFound)
	})

	// 1. Normal fast API request: MUST emit zero logs and preserve body streaming.
	reqFast := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/sp-fast-1/snapshots", strings.NewReader(`{"hello":"world"}`))
	recFast := httptest.NewRecorder()
	r.ServeHTTP(recFast, reqFast)
	if recFast.Code != http.StatusOK || recFast.Body.String() != `{"hello":"world"}` {
		t.Fatalf("fast request altered response: code=%d body=%q", recFast.Code, recFast.Body.String())
	}
	if len(logs) != 0 {
		t.Fatalf("expected 0 logs for normal fast request, got %v", logs)
	}

	// 2. Slow API request with dynamic ID, query secrets, auth header, cookie, IP, username, body:
	// MUST log static chi template only and redact/omit all sensitive details.
	reqSlow := httptest.NewRequest(http.MethodGet,
		"/api/v1/spaces/secret-space-999/snapshots?delay=slow&token=kbtok_secretval&password=pwd123&username=alice.secret",
		strings.NewReader(`{"secretBody":"topsecret-body-value"}`),
	)
	reqSlow.RemoteAddr = "203.0.113.77:54321"
	reqSlow.Header.Set("Authorization", "Bearer kbsess_supersecret")
	reqSlow.Header.Set("Cookie", "kb_session=cookie_secret_val")
	reqSlow.Header.Set("X-Forwarded-For", "198.51.100.42")
	recSlow := httptest.NewRecorder()
	r.ServeHTTP(recSlow, reqSlow)
	if len(logs) != 1 {
		t.Fatalf("expected 1 slow log, got %d: %v", len(logs), logs)
	}
	line := logs[0]
	if !strings.Contains(line, "[http.slow] class=api method=GET route=/api/v1/spaces/{id}/snapshots status=200") ||
		!strings.Contains(line, "count=1") {
		t.Fatalf("unexpected slow log format: %s", line)
	}
	forbidden := []string{
		"secret-space-999", "delay=slow", "kbtok_secretval", "pwd123", "alice.secret",
		"topsecret-body-value", "203.0.113.77", "198.51.100.42", "kbsess_supersecret", "cookie_secret_val",
	}
	for _, f := range forbidden {
		if strings.Contains(line, f) {
			t.Fatalf("slow log leaked sensitive value %q: %s", f, line)
		}
	}

	// 3. Rate-limiting & aggregation within the 30s window.
	for i := 0; i < 3; i++ {
		clk.Advance(time.Second)
		req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/spaces/sp-%d/snapshots?delay=slow", i), nil)
		r.ServeHTTP(httptest.NewRecorder(), req)
	}
	if len(logs) != 1 {
		t.Fatalf("expected burst within 30s window to be rate-limited to 1 log, got %d", len(logs))
	}
	// Advance past rate-limit window; next slow hit emits aggregated count=4 (3 suppressed + 1 current).
	clk.Advance(31 * time.Second)
	reqAfterWin := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/sp-after/snapshots?delay=slow", nil)
	r.ServeHTTP(httptest.NewRecorder(), reqAfterWin)
	if len(logs) != 2 {
		t.Fatalf("expected 2nd log after window, got %d: %v", len(logs), logs)
	}
	if !strings.Contains(logs[1], "count=4") {
		t.Fatalf("expected aggregated count=4 after window, got: %s", logs[1])
	}

	// 4. Unmatched path MUST log route=<unmatched> and never leak dynamic path/query.
	req404 := httptest.NewRequest(http.MethodGet, "/api/v1/missing/kbtok_leak404?secret=xyz", nil)
	r.ServeHTTP(httptest.NewRecorder(), req404)
	if len(logs) != 3 {
		t.Fatalf("expected 3rd log for slow unmatched path, got %d: %v", len(logs), logs)
	}
	if !strings.Contains(logs[2], "route=<unmatched>") || strings.Contains(logs[2], "kbtok_leak404") || strings.Contains(logs[2], "secret=xyz") {
		t.Fatalf("unmatched slow log leaked path or wrong route: %s", logs[2])
	}

	// 5. Proxy path MUST be treated as stream/proxy (0 slow-API alerts) and never leak token.
	reqProxy := httptest.NewRequest(http.MethodGet, "/k8s-proxy/cl-1/t/kbtok_proxyleak/api/v1/pods", nil)
	r.ServeHTTP(httptest.NewRecorder(), reqProxy)
	if len(logs) != 3 {
		t.Fatalf("expected proxy path not to emit slow normal API log, got %v", logs[3:])
	}
}

func TestSlowRequestObserverStreamingUpgradeExportLongOpAndCapabilities(t *testing.T) {
	clk := &fakeClock{cur: time.Date(2026, 12, 25, 13, 0, 0, 0, time.UTC)}
	var mu sync.Mutex
	var logs []string
	obs := newSlowRequestObserver(slowRequestConfig{
		apiThreshold:    time.Second,
		longOpThreshold: 10 * time.Second,
		logInterval:     30 * time.Second,
		maxBuckets:      16,
		now:             clk.Now,
		logf: func(format string, args ...any) {
			mu.Lock()
			defer mu.Unlock()
			logs = append(logs, fmt.Sprintf(format, args...))
		},
	})

	r := chi.NewRouter()
	r.Use(obs.middleware)
	r.Get("/api/v1/events/sse", func(w http.ResponseWriter, r *http.Request) {
		fl, ok := w.(http.Flusher)
		if !ok {
			t.Errorf("expected http.Flusher to be preserved")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: chunk1\n\n"))
		if ok {
			fl.Flush()
		}
		clk.Advance(5 * time.Second)
		_, _ = w.Write([]byte("data: chunk2\n\n"))
		if ok {
			fl.Flush()
		}
	})
	r.Get("/api/v1/ws/exec", func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Errorf("expected http.Hijacker to be preserved on hijackable writer")
			return
		}
		_, _, _ = hj.Hijack()
		clk.Advance(15 * time.Second)
	})
	r.Get("/api/v1/audit/export", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("verySlow") == "1" {
			clk.Advance(12 * time.Second)
		} else {
			clk.Advance(3 * time.Second)
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="audit.csv"`)
		_, _ = w.Write([]byte("col1,col2\n"))
	})
	r.Post("/api/v1/clusters/{id}/helm/deploy", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("verySlow") == "1" {
			clk.Advance(11 * time.Second)
		} else {
			clk.Advance(4 * time.Second)
		}
		w.WriteHeader(http.StatusOK)
	})
	r.Get("/api/v1/spaces/{id}/builds", func(w http.ResponseWriter, r *http.Request) {
		clk.Advance(1500 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	})
	r.Post("/api/v1/spaces/{id}/builds", func(w http.ResponseWriter, r *http.Request) {
		clk.Advance(3 * time.Second)
		w.WriteHeader(http.StatusCreated)
	})

	// 1. SSE streaming (5s): must flush cleanly and emit 0 slow logs.
	recSSE := httptest.NewRecorder()
	r.ServeHTTP(recSSE, httptest.NewRequest(http.MethodGet, "/api/v1/events/sse", nil))
	if !recSSE.Flushed || !strings.Contains(recSSE.Body.String(), "chunk2") {
		t.Fatalf("SSE flush/body broken: flushed=%v body=%q", recSSE.Flushed, recSSE.Body.String())
	}
	if len(logs) != 0 {
		t.Fatalf("SSE must not be misreported as slow API, got %v", logs)
	}

	// 2. Hijacked upgrade connection (15s): must delegate Hijack and emit 0 slow logs.
	hjRec := &hijackableRecorder{ResponseRecorder: httptest.NewRecorder()}
	reqWS := httptest.NewRequest(http.MethodGet, "/api/v1/ws/exec", nil)
	reqWS.Header.Set("Connection", "Upgrade")
	reqWS.Header.Set("Upgrade", "websocket")
	r.ServeHTTP(hjRec, reqWS)
	if !hjRec.hijacked {
		t.Fatalf("expected Hijack() to be delegated to underlying writer")
	}
	if len(logs) != 0 {
		t.Fatalf("hijacked upgrade must not be misreported as slow API, got %v", logs)
	}

	// 3. Exact interface preservation: writer without Flusher/Hijacker must NOT falsely satisfy them.
	plain := &plainWriterOnly{hdr: make(http.Header)}
	wrappedPlain, _ := wrapSlowResponseWriter(plain)
	if _, ok := wrappedPlain.(http.Flusher); ok {
		t.Fatalf("wrapped plain writer must not falsely implement http.Flusher")
	}
	if _, ok := wrappedPlain.(http.Hijacker); ok {
		t.Fatalf("wrapped plain writer must not falsely implement http.Hijacker")
	}
	wrappedRec, _ := wrapSlowResponseWriter(httptest.NewRecorder())
	if _, ok := wrappedRec.(http.Flusher); !ok {
		t.Fatalf("wrapped ResponseRecorder must preserve http.Flusher")
	}
	if _, ok := wrappedRec.(http.Hijacker); ok {
		t.Fatalf("wrapped ResponseRecorder must not falsely implement http.Hijacker")
	}

	// 4. Export (3s) and LongOp (4s) and POST builds (3s): must NOT trigger 1s normal API slow alert.
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/audit/export", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/clusters/cl-1/helm/deploy", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/spaces/sp-1/builds", nil))
	if len(logs) != 0 {
		t.Fatalf("export/long_op under 10s must not fire 1s normal API alert, got %v", logs)
	}

	// 5. GET /api/v1/spaces/{id}/builds (list API, 1.5s) IS a normal API and SHOULD fire class=api.
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/spaces/sp-1/builds", nil))
	if len(logs) != 1 || !strings.Contains(logs[0], "class=api method=GET route=/api/v1/spaces/{id}/builds") {
		t.Fatalf("expected class=api slow log for GET builds, got %v", logs)
	}

	// 6. Export (12s) and LongOp (11s) exceeding 10s threshold emit distinguished class=export / class=long_op.
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/audit/export?verySlow=1", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/clusters/cl-1/helm/deploy?verySlow=1", nil))
	if len(logs) != 3 {
		t.Fatalf("expected 3 logs total, got %d: %v", len(logs), logs)
	}
	if !strings.Contains(logs[1], "class=export method=GET route=/api/v1/audit/export") {
		t.Fatalf("expected class=export log, got %s", logs[1])
	}
	if !strings.Contains(logs[2], "class=long_op method=POST route=/api/v1/clusters/{id}/helm/deploy") {
		t.Fatalf("expected class=long_op log, got %s", logs[2])
	}
}

func TestSlowRequestObserverBoundedBuckets(t *testing.T) {
	clk := &fakeClock{cur: time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)}
	var logs []string
	obs := newSlowRequestObserver(slowRequestConfig{
		apiThreshold: time.Second,
		logInterval:  30 * time.Second,
		maxBuckets:   3,
		now:          clk.Now,
		logf: func(format string, args ...any) {
			logs = append(logs, fmt.Sprintf(format, args...))
		},
	})

	for i := 0; i < 10; i++ {
		obs.recordSlow(reqClassAPI, http.MethodGet, fmt.Sprintf("/api/v1/route-%d", i), 200, 1500*time.Millisecond, time.Second)
	}
	obs.mu.Lock()
	nBuckets := len(obs.buckets)
	obs.mu.Unlock()
	if nBuckets > 4 { // 3 buckets + 1 overflow bucket
		t.Fatalf("expected strictly bounded buckets <= 4, got %d", nBuckets)
	}
	foundOverflow := false
	for _, l := range logs {
		if strings.Contains(l, "route=<overflow>") {
			foundOverflow = true
			break
		}
	}
	if !foundOverflow {
		t.Fatalf("expected overflow bucket log once maxBuckets exceeded, got %v", logs)
	}
}

func TestSlowRequestMiddlewareWiredInServer(t *testing.T) {
	mem := store.NewMemoryStore()
	srv := New(Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, mem, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(mem)))
	if srv.slowObserver == nil {
		t.Fatalf("expected Server to initialize slowObserver")
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected /api/v1/health 200 through slowRequestMiddleware, got %d", rec.Code)
	}
}
