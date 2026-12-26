package server

import (
	"bufio"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
)

const (
	defaultSlowAPIThreshold    = time.Second
	defaultSlowLongOpThreshold = 10 * time.Second
	defaultSlowLogInterval     = 30 * time.Second
	defaultSlowMaxBuckets      = 256
)

type slowRequestClass string

const (
	reqClassAPI    slowRequestClass = "api"
	reqClassExport slowRequestClass = "export"
	reqClassLongOp slowRequestClass = "long_op"
	reqClassStream slowRequestClass = "stream"
)

type slowRequestConfig struct {
	apiThreshold    time.Duration
	longOpThreshold time.Duration
	logInterval     time.Duration
	maxBuckets      int
	logf            func(format string, args ...any)
	now             func() time.Time
}

type slowBucketKey struct {
	class  slowRequestClass
	method string
	route  string
}

type slowBucketState struct {
	lastLogged  time.Time
	windowCount int64
	windowMaxMs int64
}

type slowRequestObserver struct {
	cfg     slowRequestConfig
	mu      sync.Mutex
	buckets map[slowBucketKey]*slowBucketState
}

func newSlowRequestObserver(cfg slowRequestConfig) *slowRequestObserver {
	if cfg.apiThreshold <= 0 {
		cfg.apiThreshold = defaultSlowAPIThreshold
	}
	if cfg.longOpThreshold <= 0 {
		cfg.longOpThreshold = defaultSlowLongOpThreshold
	}
	if cfg.logInterval <= 0 {
		cfg.logInterval = defaultSlowLogInterval
	}
	if cfg.maxBuckets <= 0 {
		cfg.maxBuckets = defaultSlowMaxBuckets
	}
	if cfg.logf == nil {
		cfg.logf = log.Printf
	}
	if cfg.now == nil {
		cfg.now = time.Now
	}
	return &slowRequestObserver{
		cfg:     cfg,
		buckets: make(map[slowBucketKey]*slowBucketState, 32),
	}
}

func (o *slowRequestObserver) middleware(next http.Handler) http.Handler {
	if o == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := o.cfg.now()
		wrapped, state := wrapSlowResponseWriter(w)
		next.ServeHTTP(wrapped, r)

		dur := o.cfg.now().Sub(start)
		if dur < o.cfg.apiThreshold {
			// Fast path: zero lock, zero map lookup, zero log for normal requests.
			return
		}

		route := extractSafeRoutePattern(r)
		class := classifySlowRequest(r, route, state)
		if class == reqClassStream {
			return
		}

		threshold := o.cfg.apiThreshold
		if class == reqClassExport || class == reqClassLongOp {
			threshold = o.cfg.longOpThreshold
		}
		if dur < threshold {
			return
		}

		o.recordSlow(class, sanitizeHTTPMethod(r.Method), route, state.statusCode(), dur, threshold)
	})
}

func (o *slowRequestObserver) recordSlow(class slowRequestClass, method, route string, status int, dur, threshold time.Duration) {
	now := o.cfg.now()
	durMs := dur.Milliseconds()
	key := slowBucketKey{class: class, method: method, route: route}

	o.mu.Lock()
	b, exists := o.buckets[key]
	if !exists {
		if len(o.buckets) >= o.cfg.maxBuckets {
			key = slowBucketKey{class: class, method: "*", route: "<overflow>"}
			b = o.buckets[key]
		}
		if b == nil {
			b = &slowBucketState{}
			o.buckets[key] = b
		}
	}
	b.windowCount++
	if durMs > b.windowMaxMs {
		b.windowMaxMs = durMs
	}
	shouldLog := b.lastLogged.IsZero() || now.Sub(b.lastLogged) >= o.cfg.logInterval
	var emitCount, emitMaxMs int64
	if shouldLog {
		emitCount = b.windowCount
		emitMaxMs = b.windowMaxMs
		b.windowCount = 0
		b.windowMaxMs = 0
		b.lastLogged = now
	}
	o.mu.Unlock()

	if shouldLog {
		o.cfg.logf("[http.slow] class=%s method=%s route=%s status=%d duration_ms=%d threshold_ms=%d count=%d max_ms=%d",
			key.class, key.method, key.route, status, durMs, threshold.Milliseconds(), emitCount, emitMaxMs)
	}
}

func sanitizeHTTPMethod(m string) string {
	switch m {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions:
		return m
	default:
		return "OTHER"
	}
}

// extractSafeRoutePattern returns ONLY chi's registered static route template,
// never the raw URL, query string, or dynamic path parameters.
func extractSafeRoutePattern(r *http.Request) string {
	rctx := chi.RouteContext(r.Context())
	if rctx == nil {
		return "<unmatched>"
	}
	pattern := strings.TrimSpace(rctx.RoutePattern())
	if idx := strings.IndexByte(pattern, '?'); idx >= 0 {
		pattern = pattern[:idx]
	}
	// Collapse proxy wildcard mounts into fixed buckets so no proxy subpath or credential slot leaks.
	if pattern == "/k8s-proxy" || strings.HasPrefix(pattern, "/k8s-proxy/") {
		return "/k8s-proxy/*"
	}
	if strings.HasPrefix(pattern, "/api/v1/market/installs/{id}/ui") {
		return "/api/v1/market/installs/{id}/ui/*"
	}
	// Root or subrouter wildcard fallthrough (e.g. "/*", "/api/v1/*", "/openapi/v1/*") means unmatched.
	if pattern == "" || strings.HasSuffix(pattern, "/*") {
		return "<unmatched>"
	}
	return pattern
}

func classifySlowRequest(r *http.Request, route string, state *slowRespState) slowRequestClass {
	// 1. Streaming, protocol upgrades, hijacked connections, and reverse proxies.
	if state.hijacked || state.flushed || state.status == http.StatusSwitchingProtocols {
		return reqClassStream
	}
	if r.Method == http.MethodConnect || r.Header.Get("Upgrade") != "" || containsTokenFold(r.Header.Get("Connection"), "upgrade") {
		return reqClassStream
	}
	if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
		return reqClassStream
	}
	if isStreamQuery(r) {
		return reqClassStream
	}
	ct := strings.ToLower(strings.TrimSpace(state.w.Header().Get("Content-Type")))
	if strings.HasPrefix(ct, "text/event-stream") {
		return reqClassStream
	}
	switch route {
	case "/k8s-proxy/*",
		"/api/v1/market/installs/{id}/ui/*",
		"/mcp",
		"/api/v1/clusters/{id}/pods/{namespace}/{pod}/logs",
		"/api/v1/portal/spaces/{id}/pods/{pod}/logs":
		return reqClassStream
	}

	// 2. File/archive/CSV exports and downloads.
	if strings.Contains(strings.ToLower(state.w.Header().Get("Content-Disposition")), "attachment") ||
		strings.HasPrefix(ct, "application/gzip") ||
		strings.HasPrefix(ct, "application/zip") ||
		strings.HasPrefix(ct, "application/octet-stream") ||
		strings.HasPrefix(ct, "text/csv") {
		return reqClassExport
	}
	switch route {
	case "/api/v1/audit/export",
		"/api/v1/portal/teams/{id}/ai-kit.zip",
		"/api/v1/releases/{id}/export-helm",
		"/api/v1/charts/{id}/download",
		"/api/v1/charts/{id}/offline-bundle",
		"/api/v1/market/versions/{id}/download",
		"/api/v1/spaces/{id}/capture/export",
		"/api/v1/spaces/{id}/capture/export-offline":
		return reqClassExport
	}

	// 3. Known long-running cluster/Helm/plugin/build/capture tasks.
	switch route {
	case "/api/v1/clusters/bootstrap-job",
		"/api/v1/clusters/{id}/refresh",
		"/api/v1/clusters/{id}/gateways/bootstrap",
		"/api/v1/clusters/{id}/helm/preflight",
		"/api/v1/clusters/{id}/helm/diff",
		"/api/v1/clusters/{id}/helm/deploy",
		"/api/v1/clusters/{id}/helm/releases/{namespace}/{name}/rollback",
		"/api/v1/clusters/{id}/helm/releases/{namespace}/{name}",
		"/api/v1/clusters/{id}/helm/releases/{namespace}/{name}/verify",
		"/api/v1/plugins/install-catalog",
		"/api/v1/plugins/install-tgz",
		"/api/v1/market/versions/{id}/install",
		"/api/v1/market/sources/{id}/install",
		"/api/v1/market/sources/{id}/import",
		"/api/v1/market/install-upload",
		"/api/v1/delivery/push-images",
		"/api/v1/spaces/{id}/capture/preview",
		"/api/v1/spaces/{id}/capture/publish":
		return reqClassLongOp
	}
	if route == "/api/v1/spaces/{id}/builds" && r.Method == http.MethodPost {
		return reqClassLongOp
	}

	return reqClassAPI
}

func isStreamQuery(r *http.Request) bool {
	if r.URL == nil || r.URL.RawQuery == "" {
		return false
	}
	raw := r.URL.RawQuery
	if !strings.Contains(raw, "watch") && !strings.Contains(raw, "follow") {
		return false
	}
	q := r.URL.Query()
	for _, k := range []string{"watch", "follow"} {
		v := strings.ToLower(strings.TrimSpace(q.Get(k)))
		if v == "true" || v == "1" {
			return true
		}
	}
	return false
}

func containsTokenFold(headerVal, token string) bool {
	for _, part := range strings.Split(headerVal, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

// slowRespState records response status & streaming signals without buffering response body.
type slowRespState struct {
	w           http.ResponseWriter
	status      int
	wroteHeader bool
	flushed     bool
	hijacked    bool
}

func (s *slowRespState) statusCode() int {
	if s.status == 0 {
		return http.StatusOK
	}
	return s.status
}

func (s *slowRespState) Header() http.Header { return s.w.Header() }

func (s *slowRespState) WriteHeader(code int) {
	if !s.wroteHeader {
		s.status = code
		s.wroteHeader = true
	}
	s.w.WriteHeader(code)
}

func (s *slowRespState) Write(p []byte) (int, error) {
	if !s.wroteHeader {
		s.status = http.StatusOK
		s.wroteHeader = true
	}
	return s.w.Write(p)
}

func (s *slowRespState) Unwrap() http.ResponseWriter { return s.w }

type slowRWFlusher struct {
	*slowRespState
	fl http.Flusher
}

func (w slowRWFlusher) Flush() {
	w.flushed = true
	w.fl.Flush()
}

type slowRWHijacker struct {
	*slowRespState
	hj http.Hijacker
}

func (w slowRWHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	w.hijacked = true
	return w.hj.Hijack()
}

type slowRWFlusherHijacker struct {
	*slowRespState
	fl http.Flusher
	hj http.Hijacker
}

func (w slowRWFlusherHijacker) Flush() {
	w.flushed = true
	w.fl.Flush()
}

func (w slowRWFlusherHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	w.hijacked = true
	return w.hj.Hijack()
}

// wrapSlowResponseWriter preserves the exact http.Flusher and http.Hijacker interface
// set of the underlying ResponseWriter so proxies, SSE, and WebSocket/SPDY upgrades work identically.
func wrapSlowResponseWriter(w http.ResponseWriter) (http.ResponseWriter, *slowRespState) {
	st := &slowRespState{w: w}
	fl, hasFl := w.(http.Flusher)
	hj, hasHj := w.(http.Hijacker)
	switch {
	case hasFl && hasHj:
		return slowRWFlusherHijacker{slowRespState: st, fl: fl, hj: hj}, st
	case hasFl:
		return slowRWFlusher{slowRespState: st, fl: fl}, st
	case hasHj:
		return slowRWHijacker{slowRespState: st, hj: hj}, st
	default:
		return st, st
	}
}
