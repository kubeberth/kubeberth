package ext

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
)

// WebhookPluginRunner bridges runtime KBPlugin CRDs into ProxyMiddleware, AuditSink, and BundleHook.
type WebhookPluginRunner struct {
	repo   store.Repository
	client *http.Client
}

func NewWebhookPluginRunner(repo store.Repository) *WebhookPluginRunner {
	return &WebhookPluginRunner{
		repo:   repo,
		client: &http.Client{Timeout: 4 * time.Second},
	}
}

func (w *WebhookPluginRunner) Name() string { return "kb-webhook-plugins" }

// BeforeProxy invokes enabled "proxy-guardrail" plugins for mutating/exec requests.
func (w *WebhookPluginRunner) BeforeProxy(ctx context.Context, pctx *ProxyRequestContext, r *http.Request) error {
	if pctx.Verb != "create" && pctx.Verb != "update" && pctx.Verb != "patch" && pctx.Verb != "delete" && pctx.Verb != "exec" {
		return nil
	}
	plugins, err := w.repo.ListPlugins(ctx, "proxy-guardrail")
	if err != nil || len(plugins) == 0 {
		return nil
	}
	payload := map[string]any{
		"event":       "proxy.before",
		"clusterId":   pctx.ClusterID,
		"namespace":   pctx.Namespace,
		"verb":        pctx.Verb,
		"apiGroup":    pctx.APIGroup,
		"resource":    pctx.Resource,
		"name":        pctx.Name,
		"subresource": pctx.Subresource,
		"username":    pctx.Identity.Username,
		"teamId":      pctx.Identity.TeamID,
	}
	for _, p := range plugins {
		if !p.Enabled || p.Endpoint == "" {
			continue
		}
		var resp struct {
			Allow  bool   `json:"allow"`
			Reason string `json:"reason"`
		}
		if err := w.postJSON(ctx, p.Endpoint, p.SecretToken, payload, &resp); err == nil {
			if !resp.Allow && resp.Reason != "" {
				return fmt.Errorf("[%s] %s", p.DisplayName, resp.Reason)
			}
		}
	}
	return nil
}

func (w *WebhookPluginRunner) AfterProxy(ctx context.Context, pctx *ProxyRequestContext) {}

// Emit forwards audit events asynchronously to enabled "audit-sink" plugins.
func (w *WebhookPluginRunner) Emit(ctx context.Context, event *store.AuditEvent) error {
	plugins, err := w.repo.ListPlugins(ctx, "audit-sink")
	if err != nil || len(plugins) == 0 {
		return nil
	}
	for _, p := range plugins {
		if !p.Enabled || p.Endpoint == "" {
			continue
		}
		go func(endpoint, secret string, ev store.AuditEvent) {
			c, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			_ = w.postJSON(c, endpoint, secret, map[string]any{"event": "audit.record", "data": ev}, nil)
		}(p.Endpoint, p.SecretToken, *event)
	}
	return nil
}

func (w *WebhookPluginRunner) BeforePack(ctx context.Context, bctx *BundleContext) error { return nil }
func (w *WebhookPluginRunner) BeforeDeliver(ctx context.Context, bctx *BundleContext) error {
	return nil
}
func (w *WebhookPluginRunner) AfterDeliver(ctx context.Context, bctx *BundleContext) error {
	return nil
}

// AfterPack notifies enabled "export-hook" plugins when a Helm Chart or offline bundle is exported.
func (w *WebhookPluginRunner) AfterPack(ctx context.Context, bctx *BundleContext) error {
	plugins, err := w.repo.ListPlugins(ctx, "export-hook")
	if err != nil || len(plugins) == 0 {
		return nil
	}
	for _, p := range plugins {
		if !p.Enabled || p.Endpoint == "" {
			continue
		}
		go func(endpoint, secret string, bc BundleContext) {
			c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = w.postJSON(c, endpoint, secret, map[string]any{"event": "chart.exported", "data": bc}, nil)
		}(p.Endpoint, p.SecretToken, *bctx)
	}
	return nil
}

func (w *WebhookPluginRunner) postJSON(ctx context.Context, endpoint, secret string, body any, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
	res, err := w.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 400 {
		return fmt.Errorf("webhook returned HTTP %d", res.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}
