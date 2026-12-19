package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
	"k8s.io/client-go/rest"
)

type unavailableAudit struct{ store.Repository }

func (unavailableAudit) RecordAuditEvent(context.Context, *store.AuditEvent) error {
	return errors.New("offline")
}
func (unavailableAudit) ListAuditEvents(context.Context, store.AuditFilter) ([]*store.AuditEvent, error) {
	return nil, errors.New("offline")
}

func TestOperatorServiceChecks(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, repo, observer store.Repository) {
		var stage atomic.Int32
		fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.Method != "GET" || !strings.Contains(r.URL.Path, "/namespaces/orders/") {
				t.Error("unexpected cluster operation")
				w.WriteHeader(400)
				return
			}
			switch {
			case strings.HasSuffix(r.URL.Path, "/deployments"):
				fmt.Fprint(w, `{"apiVersion":"apps/v1","kind":"DeploymentList","items":[]}`)
			case strings.HasSuffix(r.URL.Path, "/statefulsets"):
				fmt.Fprint(w, `{"apiVersion":"apps/v1","kind":"StatefulSetList","items":[]}`)
			case strings.HasSuffix(r.URL.Path, "/services"):
				fmt.Fprint(w, `{"apiVersion":"v1","kind":"ServiceList","items":[{"metadata":{"name":"web","namespace":"orders","uid":"s1","resourceVersion":"3"},"spec":{"selector":{"app":"web"}}}]}`)
			case strings.HasSuffix(r.URL.Path, "/endpoints"):
				v := stage.Load()
				if v == 2 {
					w.WriteHeader(403)
					return
				}
				subset := ""
				if v == 0 {
					subset = `{"addresses":[{"ip":"192.0.2.10"}]}`
				}
				fmt.Fprintf(w, `{"apiVersion":"v1","kind":"EndpointsList","items":[{"metadata":{"name":"web","uid":"e1","resourceVersion":"%d"},"subsets":[%s]}]}`, v+1, subset)
			default:
				t.Error("unexpected read")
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
		manager := k8s.NewManager()
		must(manager.RegisterRestConfig("c", &rest.Config{Host: fake.URL, QPS: 1000, Burst: 300}))
		must(repo.CreateCluster(t.Context(), &store.Cluster{ID: "c", Env: "dev"}))
		must(repo.CreateSpace(t.Context(), &store.Space{ID: "space", Namespace: "orders", TeamID: "a", ClusterID: "c", Environment: "prod"}))
		s := &Server{store: repo, k8sMgr: manager}
		type report struct {
			Services                          []k8s.ServiceHealth
			ServiceStatus, VerificationStatus string
			Verifications                     map[string]serviceVerification
		}
		view := func(role, team string, status int) report {
			t.Helper()
			raw := prodCall(t, func(w http.ResponseWriter, r *http.Request) {
				r.URL.RawQuery = "services=true"
				s.handleProductionWorkloads(w, r)
			}, "space", role, team, nil, status)
			if strings.Contains(string(raw), "192.0.2.") {
				t.Fatal("endpoint addresses exposed")
			}
			var doc report
			if status == 200 {
				must(json.Unmarshal(raw, &doc))
			}
			return doc
		}
		view("lead", "b", 403)
		view("dev", "a", 403)
		doc := view("lead", "a", 200)
		if len(doc.Services) != 1 || doc.Services[0].Ready != 1 || doc.ServiceStatus != "observed" || doc.VerificationStatus != "observed" || len(doc.Verifications) != 0 {
			t.Fatal("initial state mismatch")
		}
		input := map[string]string{"service": "web", "revision": doc.Services[0].Revision, "result": "passed"}
		submit := func(role string, status int) {
			t.Helper()
			prodCall(t, s.handleServiceVerification, "space", role, "a", input, status)
		}
		submit("lead", 403)
		input["by"] = "submitted-identity"
		submit("ops", 400)
		delete(input, "by")
		submit("ops", 201)
		s.store = observer
		if check := view("lead", "a", 200).Verifications["web"]; check.By != "ops" || check.Result != "passed" || check.CheckedAt.IsZero() {
			t.Fatal("missing operator evidence")
		}
		stage.Store(1)
		submit("ops", 409)
		doc = view("admin", "a", 200)
		if len(doc.Verifications) != 0 || len(doc.Services) != 1 || doc.Services[0].Status != "no_backends" {
			t.Fatal("stale passing result or missing service warning")
		}
		input["revision"] = doc.Services[0].Revision
		submit("ops", 409)
		input["result"] = "failed"
		submit("admin", 201)
		if check := view("lead", "a", 200).Verifications["web"]; check.By != "admin" || check.Result != "failed" {
			t.Fatal("failure evidence lost")
		}
		s.store = unavailableAudit{observer}
		submit("ops", 503)
		if doc := view("ops", "a", 200); doc.VerificationStatus != "unknown" || len(doc.Verifications) != 0 {
			t.Fatal("history must not be inferred")
		}
		stage.Store(2)
		submit("admin", 503)
		if doc := view("lead", "a", 200); doc.ServiceStatus != "unknown" || len(doc.Services) > 0 {
			t.Fatal("missing data reported as ready")
		}
		events, err := repo.ListAuditEvents(t.Context(), store.AuditFilter{SpaceID: "space", Verb: "verify_service"})
		must(err)
		if len(events) != 2 {
			t.Fatalf("%d audit rows, expected 2", len(events))
		}
		if got := matchingServiceChecks([]k8s.ServiceHealth{{Name: "web", Revision: strings.TrimPrefix(events[1].RequestID, "check-")}}, events); len(got) != 0 {
			t.Fatal("an older check resurfaced after a later observation")
		}
	})
}
