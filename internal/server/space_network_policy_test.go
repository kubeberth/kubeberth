package server

import (
	"context"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestSpaceEgressLifecycle(t *testing.T) {
	ctx := context.Background()
	cs := fake.NewSimpleClientset()
	client := cs.NetworkingV1().NetworkPolicies("demo")
	other := &networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: "user-policy", Namespace: "demo"}}
	if _, err := client.Create(ctx, other, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	sp := &store.Space{ID: "space-one", Namespace: "demo", Guardrails: store.SpaceGuardrails{RestrictEgress: true}}
	if err := syncSpaceEgress(ctx, client, sp); err != nil {
		t.Fatal(err)
	}
	if sp.Guardrails.EgressPolicyStatus != "submitted-enforcement-unverified" {
		t.Fatal("must distinguish API acceptance from enforcement")
	}
	policy, err := client.Get(ctx, spaceEgressPolicyName, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(policy.Spec.PolicyTypes) != 1 || policy.Spec.PolicyTypes[0] != networkingv1.PolicyTypeEgress || len(policy.Spec.PodSelector.MatchLabels) != 0 {
		t.Fatal("expected all-Pod egress policy")
	}
	rule := policy.Spec.Egress[0]
	if len(rule.Ports) != 2 || rule.Ports[0].Port.IntValue() != 53 || rule.Ports[1].Port.IntValue() != 53 || rule.To[0].NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] != "kube-system" {
		t.Fatal("standard cluster DNS must remain available")
	}
	if err := syncSpaceEgress(ctx, client, sp); err != nil {
		t.Fatal("repeat submission", err)
	}
	sp.Guardrails.RestrictEgress = false
	if err := syncSpaceEgress(ctx, client, sp); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Get(ctx, spaceEgressPolicyName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatal("platform policy not removed")
	}
	if _, err := client.Get(ctx, "user-policy", metav1.GetOptions{}); err != nil {
		t.Fatal("user policy must remain")
	}
	if err := syncSpaceEgress(ctx, client, sp); err != nil {
		t.Fatal("repeated disable", err)
	}
}

func TestSpaceEgressPreservesForeignOwner(t *testing.T) {
	ctx := context.Background()
	cs := fake.NewSimpleClientset(&networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: spaceEgressPolicyName, Namespace: "demo"}})
	client := cs.NetworkingV1().NetworkPolicies("demo")
	sp := &store.Space{ID: "space-one", Namespace: "demo", Guardrails: store.SpaceGuardrails{RestrictEgress: true}}
	if err := syncSpaceEgress(ctx, client, sp); err == nil {
		t.Fatal("must not overwrite a foreign policy")
	}
	sp.Guardrails.RestrictEgress = false
	if err := syncSpaceEgress(ctx, client, sp); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Get(ctx, spaceEgressPolicyName, metav1.GetOptions{}); err != nil {
		t.Fatal("foreign policy removed")
	}
}

func TestWorkloadGuardrailValidation(t *testing.T) {
	if err := validateWorkloadGuardrails(store.SpaceGuardrails{}); err != nil {
		t.Fatal("legacy settings", err)
	}
	if err := validateWorkloadGuardrails(store.SpaceGuardrails{AllowedSecrets: []string{"invalid name"}}); err == nil {
		t.Fatal("invalid resource name accepted")
	}
}
