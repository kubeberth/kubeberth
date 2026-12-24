package openapi

import (
	"context"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

func TestClassifyRiskRespectsDisabledAutoApproveAndSpaceEnv(t *testing.T) {
	repo := store.NewMemoryStore()
	h := &Handler{store: repo}
	ctx := context.Background()

	// 1. Disabled autoApproveDevHttpRoute must NOT be bypassed by leaseHours > 0
	cl := &store.Cluster{
		ID:  "c1",
		Env: "dev",
		PoolConfig: store.ClusterPoolConfig{
			ApprovalPolicy: store.ApprovalPolicy{
				AutoApproveStorageMaxGi: 0,
				AutoApproveDevHTTPRoute: false,
				RequireManualForNonDev:  true,
				DefaultLeaseHours:       24,
			},
		},
	}
	spDev := &store.Space{ID: "sp-dev", Namespace: "ns-dev", Environment: "dev", TeamID: "t1"}
	tier, _ := h.classifyRisk(ctx, cl, spDev, &store.ResourceRequest{
		Type:        "route",
		Protocol:    "http",
		Subdomain:   "demo",
		ServiceName: "web",
		ServicePort: 80,
		LeaseHours:  24,
	})
	if tier != "red" {
		t.Fatalf("expected red when autoApproveDevHttpRoute is disabled even with leaseHours=24, got %s", tier)
	}

	// 2. Non-dev Space label on a shared dev cluster requires manual approval when requireManualForNonDev is true
	cl.PoolConfig.ApprovalPolicy.AutoApproveStorageMaxGi = 10
	spUAT := &store.Space{ID: "sp-uat", Namespace: "ns-uat", Environment: "uat", TeamID: "t1"}
	tierUAT, _ := h.classifyRisk(ctx, cl, spUAT, &store.ResourceRequest{
		Type:       "storage",
		VolumeName: "data",
		Size:       "1Gi",
	})
	if tierUAT != "red" {
		t.Fatalf("expected red for uat space on dev cluster when requireManualForNonDev is true, got %s", tierUAT)
	}
}

func TestRenderSkillMarkdownReflectsActualPolicy(t *testing.T) {
	sc := SkillContext{
		Cluster: &store.Cluster{
			Name: "dev-cluster",
			Env:  "dev",
			PoolConfig: store.ClusterPoolConfig{
				GatewayPlugin: "none",
				ApprovalPolicy: store.ApprovalPolicy{
					AutoApproveStorageMaxGi: 0,
					AutoApproveDevHTTPRoute: false,
					RequireManualForNonDev:  true,
				},
			},
		},
		Space:  &store.Space{Name: "demo", Namespace: "ns-demo", Environment: "dev"},
		Member: &store.Member{Username: "dev", DisplayName: "Dev"},
	}
	zh := RenderSkillMarkdown(sc, "zh")
	if strings.Contains(zh, "0 秒自动批") {
		t.Fatalf("ZH SKILL.md must not promise 0s auto-approval when disabled:\n%s", zh)
	}
	en := RenderSkillMarkdown(sc, "en")
	if strings.Contains(en, "auto-approved in 0s") {
		t.Fatalf("EN SKILL.md must not promise 0s auto-approval when disabled:\n%s", en)
	}
}
