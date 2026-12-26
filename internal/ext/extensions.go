package ext

import (
	"context"
	"net/http"

	"github.com/kubeberth/kubeberth/internal/store"
)

// Identity represents an authenticated principal within KubeBerth.
// Explicit camelCase JSON tags keep API responses strictly consistent with the frontend.
type Identity struct {
	UserID      string                 `json:"id"`
	Username    string                 `json:"username"`
	DisplayName string                 `json:"displayName"`
	TeamID      string                 `json:"teamId,omitempty"`
	Role        string                 `json:"role"` // admin | ops | lead | dev | qa | pm
	Memberships []store.TeamMembership `json:"memberships,omitempty"`
	TokenID     string                 `json:"tokenId,omitempty"`
	TokenName   string                 `json:"tokenName,omitempty"`
	ClusterID   string                 `json:"clusterId,omitempty"`
	SpaceID     string                 `json:"spaceId,omitempty"`
	Namespace   string                 `json:"namespace,omitempty"`
	Permissions store.Permissions      `json:"permissions,omitempty"`
}

func (id *Identity) IsGlobalAdmin() bool {
	return id != nil && (id.Role == "admin" || id.Role == "ops")
}

func (id *Identity) HasTeam(teamID string) bool {
	if id == nil || teamID == "" {
		return false
	}
	if len(id.Memberships) > 0 {
		for _, tm := range id.Memberships {
			if tm.TeamID == teamID {
				return true
			}
		}
		return false
	}
	return id.TeamID == teamID
}

func (id *Identity) RoleInTeam(teamID string) string {
	if id == nil || teamID == "" {
		return ""
	}
	if id.IsGlobalAdmin() {
		return id.Role
	}
	if len(id.Memberships) > 0 {
		for _, tm := range id.Memberships {
			if tm.TeamID == teamID {
				return store.NormalizeTeamRole(tm.Role)
			}
		}
		return ""
	}
	if id.TeamID == teamID {
		return store.NormalizeTeamRole(id.Role)
	}
	return ""
}

func (id *Identity) IsLeadOf(teamID string) bool {
	if id == nil || id.IsGlobalAdmin() || teamID == "" {
		return false
	}
	return id.RoleInTeam(teamID) == "lead"
}

func (id *Identity) HasAnyLeadRole() bool {
	if id == nil || id.IsGlobalAdmin() {
		return false
	}
	if len(id.Memberships) > 0 {
		for _, tm := range id.Memberships {
			if tm.TeamID != "" && tm.Role == "lead" {
				return true
			}
		}
		return false
	}
	return id.Role == "lead" && id.TeamID != ""
}

func (id *Identity) ManagedTeamIDs() []string {
	if id == nil || id.IsGlobalAdmin() {
		return nil
	}
	if len(id.Memberships) > 0 {
		seen := map[string]bool{}
		var out []string
		for _, tm := range id.Memberships {
			if tm.TeamID != "" && tm.Role == "lead" && !seen[tm.TeamID] {
				seen[tm.TeamID] = true
				out = append(out, tm.TeamID)
			}
		}
		return out
	}
	if id.Role == "lead" && id.TeamID != "" {
		return []string{id.TeamID}
	}
	return nil
}

func (id *Identity) AccessibleTeamIDs() []string {
	if id == nil {
		return nil
	}
	if len(id.Memberships) > 0 {
		seen := map[string]bool{}
		out := make([]string, 0, len(id.Memberships))
		for _, tm := range id.Memberships {
			if tm.TeamID != "" && !seen[tm.TeamID] {
				seen[tm.TeamID] = true
				out = append(out, tm.TeamID)
			}
		}
		return out
	}
	if id.TeamID != "" {
		return []string{id.TeamID}
	}
	return nil
}

// AuthProvider is the Open Core extension slot for console authentication.
type AuthProvider interface {
	Name() string
	AuthenticateRequest(ctx context.Context, r *http.Request) (*Identity, error)
	AuthenticateCredentials(ctx context.Context, username, password string) (*Identity, string, error)
}

// ProxyRequestContext carries parsed Kubernetes request metadata for proxy middleware.
type ProxyRequestContext struct {
	TaskID string // Validated explicit correlation metadata; never an AI identity claim.
	Identity     *Identity
	ClusterID    string
	Verb         string
	APIGroup     string
	APIVersion   string
	Resource     string
	Namespace    string
	Name         string
	Subresource  string
	RawPath      string
	RawQuery     string
	UserAgent    string
	RemoteAddr   string
	StatusCode   int
	DurationMs   int64
	DeniedReason string
}

// ProxyMiddleware is the Open Core extension slot for the K8s API Proxy pipeline.
type ProxyMiddleware interface {
	Name() string
	BeforeProxy(ctx context.Context, pctx *ProxyRequestContext, r *http.Request) error
	AfterProxy(ctx context.Context, pctx *ProxyRequestContext)
}

// AuditSink exports audit events to external long-term backends.
type AuditSink interface {
	Name() string
	Emit(ctx context.Context, event *store.AuditEvent) error
}

// BundleContext carries metadata during Helm Chart / offline bundle export and delivery.
type BundleContext struct {
	ChartName    string         `json:"chartName"`
	ChartVersion string         `json:"chartVersion"`
	SpaceID      string         `json:"spaceId,omitempty"`
	Namespace    string         `json:"namespace,omitempty"`
	BundlePath   string         `json:"bundlePath,omitempty"`
	TargetReg    string         `json:"targetRegistry,omitempty"`
	Images       []string       `json:"images,omitempty"`
	Metadata     map[string]any `json:"metadata,omitempty"`
}

// BundleHook is the Open Core extension slot for export & delivery pipelines.
type BundleHook interface {
	Name() string
	BeforePack(ctx context.Context, bctx *BundleContext) error
	AfterPack(ctx context.Context, bctx *BundleContext) error
	BeforeDeliver(ctx context.Context, bctx *BundleContext) error
	AfterDeliver(ctx context.Context, bctx *BundleContext) error
}

// Registry holds all active compile-time and runtime extension implementations.
type Registry struct {
	Auth             AuthProvider
	ProxyMiddlewares []ProxyMiddleware
	AuditSinks       []AuditSink
	BundleHooks      []BundleHook
}

func NewRegistry(auth AuthProvider) *Registry {
	return &Registry{
		Auth:             auth,
		ProxyMiddlewares: make([]ProxyMiddleware, 0),
		AuditSinks:       make([]AuditSink, 0),
		BundleHooks:      make([]BundleHook, 0),
	}
}

func (r *Registry) RegisterProxyMiddleware(mw ProxyMiddleware) {
	if mw != nil {
		r.ProxyMiddlewares = append(r.ProxyMiddlewares, mw)
	}
}

func (r *Registry) RegisterAuditSink(sink AuditSink) {
	if sink != nil {
		r.AuditSinks = append(r.AuditSinks, sink)
	}
}

func (r *Registry) RegisterBundleHook(hook BundleHook) {
	if hook != nil {
		r.BundleHooks = append(r.BundleHooks, hook)
	}
}
