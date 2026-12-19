package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

type serviceVerification struct {
	Result    string    `json:"result"`
	By        string    `json:"by"`
	CheckedAt time.Time `json:"checkedAt"`
}

// Only the most recent observation for a service may represent the current
// endpoint set. A topology change leaves the older report in the audit trail.
func matchingServiceChecks(services []k8s.ServiceHealth, history []*store.AuditEvent) map[string]serviceVerification {
	rev := map[string]string{}
	for _, s := range services {
		if s.Revision != "" {
			rev[s.Name] = "check-" + s.Revision
		}
	}
	checks := map[string]serviceVerification{}
	seen := map[string]bool{}
	for _, event := range history {
		if event == nil || event.Source != "console" || event.Verb != "verify_service" || event.Resource != "services" || event.Denied || event.StatusCode != 201 || seen[event.Name] {
			continue
		}
		seen[event.Name] = true
		if expected, ok := rev[event.Name]; !ok || expected != event.RequestID {
			continue
		}
		if event.Subresource != "passed" && event.Subresource != "failed" {
			continue
		}
		checks[event.Name] = serviceVerification{event.Subresource, event.Username, event.CreatedAt}
	}
	return checks
}

// An operator records what they actually observed. No server-side URL fetch,
// caller-provided identity, request body or credential is stored.
func (s *Server) handleServiceVerification(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isGlobalAdmin(me) {
		writeErr(w, 403, "administrator or operations role required")
		return
	}
	sp, c := s.productionScope(w, r, chi.URLParam(r, "id"))
	if sp == nil {
		return
	}
	var input struct {
		Service  string `json:"service"`
		Revision string `json:"revision"`
		Result   string `json:"result"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	dec.DisallowUnknownFields()
	if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF || (input.Result != "passed" && input.Result != "failed") || input.Service == "" || len(input.Revision) != 64 {
		writeErr(w, 400, "select a current service and verification result")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	services, err := s.k8sMgr.ProductionServices(ctx, c, sp.Namespace)
	if err != nil {
		writeErr(w, 503, "cannot verify the service state")
		return
	}
	for _, svc := range services {
		if svc.Name != input.Service {
			continue
		}
		if svc.Revision == "" || svc.Revision != input.Revision {
			writeErr(w, 409, "service state changed; refresh and check again")
			return
		}
		if input.Result == "passed" && svc.Status != "ready" {
			writeErr(w, 409, "no verified ready service backend")
			return
		}
		at := time.Now().UTC()
		record := &store.AuditEvent{Source: "console", Verb: "verify_service", Resource: "services", Name: svc.Name,
			Subresource: input.Result, RequestID: "check-" + svc.Revision,
			ClusterID: c.ID, SpaceID: sp.ID, Namespace: sp.Namespace, TeamID: sp.TeamID, MemberID: me.UserID, Username: me.Username, StatusCode: 201, CreatedAt: at}
		if err := s.store.RecordAuditEvent(ctx, record); err != nil {
			writeErr(w, 503, "verification was not recorded; check the audit service")
			return
		}
		writeJSON(w, 201, serviceVerification{input.Result, me.Username, at})
		return
	}
	writeErr(w, 404, "service not found in this production space")
}
