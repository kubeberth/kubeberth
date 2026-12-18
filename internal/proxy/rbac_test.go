package proxy_test

import (
	"net/http"
	"strings"
)

// Model successful RBAC reconciliation separately from application requests.
func serveTestRBAC(w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(r.URL.Path, "/apis/rbac.authorization.k8s.io/v1/") {
		return false
	}
	w.Header().Set("Content-Type", "application/json")
	switch r.Method {
	case http.MethodGet:
		w.WriteHeader(404)
	case http.MethodPost:
		w.WriteHeader(201)
		_, _ = w.Write([]byte("{}"))
	default:
		w.WriteHeader(405)
	}
	return true
}
