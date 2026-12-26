package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func newMockK8sAPIServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := r.URL.Path
		switch {
		case r.Method == http.MethodGet && strings.Contains(p, "/secrets"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"SecretList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasPrefix(p, "/api/v1/namespaces/"):
			parts := strings.Split(strings.TrimPrefix(p, "/api/v1/namespaces/"), "/")
			if len(parts) == 1 {
				_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"Namespace","metadata":{"name":%q}}`, parts[0])
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
		case r.Method == http.MethodGet:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
		case r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch:
			_, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusCreated)
			switch {
			case strings.Contains(p, "/resourcequotas"):
				_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ResourceQuota","metadata":{"name":"kubeberth-quota"}}`))
			case strings.Contains(p, "/limitranges"):
				_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"LimitRange","metadata":{"name":"kubeberth-limits"}}`))
			case strings.Contains(p, "/rolebindings"):
				_, _ = w.Write([]byte(`{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"RoleBinding","metadata":{"name":"kb-rb"}}`))
			case strings.Contains(p, "/roles"):
				_, _ = w.Write([]byte(`{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"Role","metadata":{"name":"kb-role"}}`))
			case strings.Contains(p, "/networkpolicies"):
				_, _ = w.Write([]byte(`{"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy","metadata":{"name":"kb-np"}}`))
			default:
				_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"Namespace","metadata":{"name":"kb-ns"}}`))
			}
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	kubeconfig := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: mock
  cluster:
    server: %s
contexts:
- name: mock
  context:
    cluster: mock
    user: mock
current-context: mock
users:
- name: mock
  user:
    token: mock-token
`, srv.URL)
	return srv, kubeconfig
}

func TestInviteBoundSpacesAutoGrantAndExistingMemberAccept(t *testing.T) {
	_, kc := newMockK8sAPIServer(t)

	testutil.Stores(t, func(t *testing.T, repo, reader store.Repository) {
		ctx := t.Context()
		_ = repo.CreateTeam(ctx, &store.Team{ID: "default", Name: "Default Team"})
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-shop", Name: "电商核心组"})
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-pay", Name: "支付清算组"})

		_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cl-dev", Name: "dev-cluster", Env: "dev", KubeconfigRaw: kc})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-shop-dev", ClusterID: "cl-dev", ClusterEnv: "dev", Environment: "dev", TeamID: "team-shop", Name: "电商中心-开发", Namespace: "kb-shop-dev"})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-shop-test", ClusterID: "cl-dev", ClusterEnv: "dev", Environment: "test", TeamID: "team-shop", Name: "电商中心-测试", Namespace: "kb-shop-test"})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-shop-prod", ClusterID: "cl-dev", ClusterEnv: "dev", Environment: "prod", TeamID: "team-shop", Name: "电商中心-生产", Namespace: "kb-shop-prod"})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-pay-dev", ClusterID: "cl-dev", ClusterEnv: "dev", Environment: "dev", TeamID: "team-pay", Name: "支付网关-开发", Namespace: "kb-pay-dev"})

		passHash, _ := ext.HashPassword("Pass@1234")
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-admin", Username: "admin", DisplayName: "平台管理员", TeamID: "default", Role: "admin", CanLogin: true, PasswordHash: passHash,
		})

		srv := New(Config{Mode: "control", PublicURL: "https://kb.example.com"}, reader, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(reader)))
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		reqJSON := func(method, path, tok string, payload any) *http.Response {
			t.Helper()
			var r io.Reader
			if payload != nil {
				b, _ := json.Marshal(payload)
				r = bytes.NewReader(b)
			}
			req, _ := http.NewRequest(method, ts.URL+path, r)
			if tok != "" {
				req.Header.Set("Authorization", "Bearer "+tok)
			}
			if payload != nil {
				req.Header.Set("Content-Type", "application/json")
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("%s %s failed: %v", method, path, err)
			}
			return resp
		}

		// Login admin
		resp := reqJSON(http.MethodPost, "/api/v1/auth/login", "", map[string]string{"username": "admin", "password": "Pass@1234"})
		var loginOut struct {
			Token string `json:"token"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&loginOut)
		resp.Body.Close()
		if resp.StatusCode != 200 || loginOut.Token == "" {
			t.Fatalf("admin login failed: status=%d", resp.StatusCode)
		}

		// 1. Production space must be rejected (403)
		resp = reqJSON(http.MethodPost, "/api/v1/invites", loginOut.Token, map[string]any{
			"teamId":   "team-shop",
			"role":     "dev",
			"spaceIds": []string{"sp-shop-prod"},
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 binding production space to invite, got %d", resp.StatusCode)
		}

		// 2. Cross-team space must be rejected (403)
		resp = reqJSON(http.MethodPost, "/api/v1/invites", loginOut.Token, map[string]any{
			"teamId":   "team-shop",
			"role":     "dev",
			"spaceIds": []string{"sp-pay-dev"},
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 binding cross-team space to invite, got %d", resp.StatusCode)
		}

		// 3. Create valid invite bound to 2 non-prod spaces in team-shop
		resp = reqJSON(http.MethodPost, "/api/v1/invites", loginOut.Token, map[string]any{
			"teamId":        "team-shop",
			"role":          "dev",
			"spaceIds":      []string{"sp-shop-dev", "sp-shop-test"},
			"grantPreset":   "deploy",
			"grantTtlDays":  30,
			"maxUses":       10,
			"expiresInDays": 7,
		})
		var shopInvRes struct {
			Invite store.TeamInvite `json:"invite"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&shopInvRes)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || len(shopInvRes.Invite.SpaceIDs) != 2 || shopInvRes.Invite.GrantPreset != "deploy" || shopInvRes.Invite.GrantTTLDays != 30 {
			t.Fatalf("unexpected shop invite create response: status=%d inv=%+v", resp.StatusCode, shopInvRes.Invite)
		}

		// 4. Preview invite returns bound spaces and AI kit metadata
		resp = reqJSON(http.MethodGet, "/api/v1/portal/invite/"+shopInvRes.Invite.Code, "", nil)
		var prev struct {
			Valid       bool                 `json:"valid"`
			GrantPreset string               `json:"grantPreset"`
			Spaces      []inviteSpacePreview `json:"spaces"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&prev)
		resp.Body.Close()
		if resp.StatusCode != 200 || !prev.Valid || len(prev.Spaces) != 2 || prev.GrantPreset != "deploy" {
			t.Fatalf("unexpected invite preview: status=%d %+v", resp.StatusCode, prev)
		}

		// 5. Brand-new member joins via invite -> gets 2 real-name AI Access Packs automatically
		resp = reqJSON(http.MethodPost, "/api/v1/portal/join", "", map[string]string{
			"inviteCode":  shopInvRes.Invite.Code,
			"username":    "zhangsan",
			"displayName": "张三",
			"password":    "secret123",
		})
		var joinRes struct {
			Token       string           `json:"token"`
			IssuedPacks []map[string]any `json:"issuedPacks"`
			Warnings    []string         `json:"warnings"`
			User        struct {
				ID string `json:"id"`
			} `json:"user"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&joinRes)
		resp.Body.Close()
		if resp.StatusCode != 200 || joinRes.Token == "" || len(joinRes.IssuedPacks) != 2 {
			t.Fatalf("expected 2 auto-issued access packs on join, got status=%d packs=%d warnings=%v", resp.StatusCode, len(joinRes.IssuedPacks), joinRes.Warnings)
		}
		for i, pk := range joinRes.IssuedPacks {
			if pk["rawToken"] == "" || pk["kubeconfigYaml"] == "" || pk["aiAccessPackB64"] == "" {
				t.Fatalf("pack %d missing credentials or zip", i)
			}
		}

		// 6. Create 2nd invite for team-pay + sp-pay-dev; existing signed-in zhangsan accepts it!
		resp = reqJSON(http.MethodPost, "/api/v1/invites", loginOut.Token, map[string]any{
			"teamId":       "team-pay",
			"role":         "dev",
			"spaceIds":     []string{"sp-pay-dev"},
			"grantPreset":  "readonly",
			"grantTtlDays": 14,
		})
		var payInvRes struct {
			Invite store.TeamInvite `json:"invite"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&payInvRes)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create pay invite failed: %d", resp.StatusCode)
		}

		resp = reqJSON(http.MethodPost, "/api/v1/portal/accept-invite", joinRes.Token, map[string]string{
			"inviteCode": payInvRes.Invite.Code,
		})
		var acceptRes struct {
			AddedTeam     bool             `json:"addedTeam"`
			IssuedPacks   []map[string]any `json:"issuedPacks"`
			SkippedSpaces []string         `json:"skippedSpaces"`
			User          struct {
				Memberships []store.TeamMembership `json:"memberships"`
			} `json:"user"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&acceptRes)
		resp.Body.Close()
		if resp.StatusCode != 200 || !acceptRes.AddedTeam || len(acceptRes.IssuedPacks) != 1 || len(acceptRes.User.Memberships) != 2 {
			t.Fatalf("unexpected accept-invite result: status=%d %+v", resp.StatusCode, acceptRes)
		}

		// 7. Re-accepting shop invite skips already-active spaces without duplicating tokens
		resp = reqJSON(http.MethodPost, "/api/v1/portal/accept-invite", joinRes.Token, map[string]string{
			"inviteCode": shopInvRes.Invite.Code,
		})
		var reAcceptRes struct {
			AddedTeam     bool             `json:"addedTeam"`
			IssuedPacks   []map[string]any `json:"issuedPacks"`
			SkippedSpaces []string         `json:"skippedSpaces"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&reAcceptRes)
		resp.Body.Close()
		if resp.StatusCode != 200 || reAcceptRes.AddedTeam || len(reAcceptRes.IssuedPacks) != 0 || len(reAcceptRes.SkippedSpaces) != 2 {
			t.Fatalf("expected 0 new packs and 2 skipped on repeat accept, got status=%d %+v", resp.StatusCode, reAcceptRes)
		}

		// Confirm member holds exactly 3 active tokens (sp-shop-dev, sp-shop-test, sp-pay-dev)
		toks, err := reader.ListKubeconfigTokens(ctx, joinRes.User.ID, "")
		if err != nil || len(toks) != 3 {
			t.Fatalf("expected exactly 3 active tokens for multi-project member, got err=%v count=%d", err, len(toks))
		}
	})
}
