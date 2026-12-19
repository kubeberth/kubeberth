package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func TestScopedGrantLifecycleAcrossClients(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, repo, reader store.Repository) {
		ctx := t.Context()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		must(repo.CreateCluster(ctx, &store.Cluster{ID: "c", Env: "dev"}))
		must(repo.CreateSpace(ctx, &store.Space{ID: "s", TeamID: "team", ClusterID: "c", Namespace: "demo"}))
		member := &store.Member{ID: "member", Username: "developer", TeamID: "team"}
		must(repo.CreateMember(ctx, member))
		const origin = "https://console.example.org"
		service := New(Config{PublicURL: origin + "/"}, reader, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(reader))).Handler()
		create := func(id, preset string, expiry *time.Time) {
			must(repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: id, MemberID: "member", TeamID: "team", ClusterID: "c", SpaceID: "s", Namespace: "demo", TokenHash: ext.HashToken(t.Name() + id), ExpiresAt: expiry, Permissions: store.PermissionsFromPreset(preset)}))
		}
		request := func(id, path, body, site, protocol string, want int) []byte {
			t.Helper()
			method := http.MethodGet
			if body != "" {
				method = http.MethodPost
			}
			req := httptest.NewRequest(method, path, strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+t.Name()+id)
			if site != "" {
				req.Header.Set("Origin", site)
			}
			if protocol != "" {
				req.Header.Set("MCP-Protocol-Version", protocol)
			}
			w := httptest.NewRecorder()
			service.ServeHTTP(w, req)
			if w.Code != want {
				t.Fatalf("%s HTTP %d, expected %d", path, w.Code, want)
			}
			return w.Body.Bytes()
		}
		past := time.Now().Add(-time.Hour).UTC()
		create("expired", "deploy", &past)
		create("active", "deploy", nil)
		create("reader", "readonly", nil)
		const list = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
		for _, version := range []string{"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"} {
			var handshake struct {
				Result struct{ ProtocolVersion string }
			}
			payload := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"` + version + `"}}`
			must(json.Unmarshal(request("active", "/mcp", payload, origin, version, 200), &handshake))
			if handshake.Result.ProtocolVersion != version {
				t.Fatal("client version not negotiated")
			}
		}
		request("active", "/mcp", list, "https://other.example.org", "", 403)
		request("active", "/mcp", list, "", "unrecognized", 400)
		request("active", "/mcp", `{"jsonrpc":"2.0","method":"notifications/initialized"}`, origin, "", 202)
		for _, id := range []string{"reader", "active"} {
			var catalog struct {
				Result struct {
					Tools []struct {
						Name        string
						Annotations struct{ ReadOnlyHint *bool }
					}
				}
			}
			must(json.Unmarshal(request(id, "/mcp", list, "", "", 200), &catalog))
			found := map[string]bool{}
			for _, tool := range catalog.Result.Tools {
				write := tool.Name == "request_storage" || tool.Name == "request_route" || tool.Name == "start_source_build"
				if tool.Annotations.ReadOnlyHint == nil || *tool.Annotations.ReadOnlyHint == write {
					t.Fatalf("incorrect tool hint for %s", tool.Name)
				}
				if write && id == "reader" {
					t.Fatal("write tool shown with read-only grant")
				}
				found[tool.Name] = true
			}
			if !found["get_request_status"] || !found["get_space_context"] || (id == "active" && !found["request_storage"]) {
				t.Fatal("missing authorized tools")
			}
		}
		request("active", "/openapi/v1/requests", "", "", "", 200)
		must(repo.RevokeKubeconfigToken(ctx, "active"))
		for _, id := range []string{"expired", "active"} {
			request(id, "/openapi/v1/requests", "", "", "", 401)
			request(id, "/k8s-proxy/c/api/v1/namespaces/demo/pods", "", "", "", 401)
			var result struct {
				Error  struct{ Code int }
				Result json.RawMessage
			}
			must(json.Unmarshal(request(id, "/mcp", list, "", "", 200), &result))
			if result.Error.Code != -32001 || result.Result != nil {
				t.Errorf("inactive access allowed for %s", id)
			}
		}
		request("reader", "/openapi/v1/requests", "", "", "", 200)
		// Simulate delayed credential cleanup after a membership change.
		for _, change := range []string{"moved", "disabled", "removed"} {
			switch change {
			case "moved":
				member.TeamID = "other"
				must(repo.UpdateMember(ctx, member))
			case "disabled":
				member.TeamID = "team"
				member.Disabled = true
				must(repo.UpdateMember(ctx, member))
			case "removed":
				must(repo.DeleteMember(ctx, member.ID))
			}
			request("reader", "/openapi/v1/requests", "", "", "", 401)
			request("reader", "/k8s-proxy/c/api/v1/namespaces/demo/pods", "", "", "", 401)
			var denied struct{ Error struct{ Code int } }
			must(json.Unmarshal(request("reader", "/mcp", list, "", "", 200), &denied))
			if denied.Error.Code != -32001 {
				t.Fatal("inactive member still authorized")
			}
		}
	})
}
