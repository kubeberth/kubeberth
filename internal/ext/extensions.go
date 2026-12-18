package ext

import (
	"context"
	"net/http"

	"github.com/kubeberth/kubeberth/internal/store"
)

// Identity represents an authenticated principal within KubeBerth.
// Explicit camelCase JSON tags keep API responses strictly consistent with the frontend.
type Identity struct {
	UserID      string            `json:"id"`
	Username    string            `json:"username"`
	DisplayName string            `json:"displayName"`
	TeamID      string            `json:"teamId,omitempty"`
	Role        string            `json:"role"` // admin | lead | dev | qa | ops
	TokenID     string            `json:"tokenId,omitempty"`
	TokenName   string            `json:"tokenName,omitempty"`
	ClusterID   string            `json:"clusterId,omitempty"`
	SpaceID     string            `json:"spaceId,omitempty"`
	Namespace   string            `json:"namespace,omitempty"`
	Permissions store.Permissions `json:"permissions,omitempty"`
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
