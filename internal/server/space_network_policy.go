package server

import (
	"context"
	"fmt"

	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/apimachinery/pkg/util/validation"
	networkingclient "k8s.io/client-go/kubernetes/typed/networking/v1"
)

const spaceEgressPolicyName = "kubeberth-space-egress"
const spaceEgressOwner = "kubeberth.io/space-id"

func validateWorkloadGuardrails(g store.SpaceGuardrails) error {
	for _, names := range [][]string{g.AllowedSecrets, g.AllowedServiceAccounts} {
		if len(names) > 256 {
			return fmt.Errorf("workload allowlists support at most 256 names")
		}
		for _, n := range names {
			if len(validation.IsDNS1123Subdomain(n)) != 0 {
				return fmt.Errorf("workload allowlists must contain Kubernetes resource names")
			}
		}
	}
	return nil
}

func desiredSpaceEgressPolicy(sp *store.Space) *networkingv1.NetworkPolicy {
	udp, tcp := corev1.ProtocolUDP, corev1.ProtocolTCP
	port := intstr.FromInt32(53)
	return &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{Name: spaceEgressPolicyName, Namespace: sp.Namespace, Labels: map[string]string{spaceEgressOwner: sp.ID}},
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{}, PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeEgress},
			Egress: []networkingv1.NetworkPolicyEgressRule{{
				To:    []networkingv1.NetworkPolicyPeer{{NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}}}},
				Ports: []networkingv1.NetworkPolicyPort{{Protocol: &udp, Port: &port}, {Protocol: &tcp, Port: &port}},
			}},
		},
	}
}

// Kubernetes accepts policy objects independently of CNI enforcement. Never
// report enforced from an API write; policies from other owners remain intact.
func syncSpaceEgress(ctx context.Context, client networkingclient.NetworkPolicyInterface, sp *store.Space) error {
	existing, err := client.Get(ctx, spaceEgressPolicyName, metav1.GetOptions{})
	if err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	if err == nil && existing.Labels[spaceEgressOwner] != sp.ID {
		if !sp.Guardrails.RestrictEgress {
			sp.Guardrails.EgressPolicyStatus = "disabled"
			return nil
		}
		return fmt.Errorf("reserved egress policy name is owned by another resource; ask an administrator to resolve the conflict")
	}
	if !sp.Guardrails.RestrictEgress {
		if err == nil {
			uid := existing.UID
			if err := client.Delete(ctx, existing.Name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid}}); err != nil && !apierrors.IsNotFound(err) {
				return err
			}
		}
		sp.Guardrails.EgressPolicyStatus = "disabled"
		return nil
	}
	desired := desiredSpaceEgressPolicy(sp)
	if apierrors.IsNotFound(err) {
		_, err = client.Create(ctx, desired, metav1.CreateOptions{})
	} else {
		existing.Spec = desired.Spec
		_, err = client.Update(ctx, existing, metav1.UpdateOptions{})
	}
	if err == nil {
		sp.Guardrails.EgressPolicyStatus = "submitted-enforcement-unverified"
	}
	return err
}

func (s *Server) configureSpaceEgress(ctx context.Context, c *store.Cluster, sp *store.Space) error {
	cc, err := s.k8sMgr.GetClient(c)
	if err != nil {
		return err
	}
	return syncSpaceEgress(ctx, cc.Clientset.NetworkingV1().NetworkPolicies(sp.Namespace), sp)
}

// Keep desired configuration and failure status visible so a failed CNI API
// submission is recoverable by saving the same Space settings again.
func (s *Server) persistSpaceEgress(ctx context.Context, c *store.Cluster, sp *store.Space) error {
	err := s.configureSpaceEgress(ctx, c, sp)
	if err != nil {
		sp.Guardrails.EgressPolicyStatus = "submission-failed"
	}
	if saveErr := s.store.UpdateSpace(ctx, sp); saveErr != nil {
		return fmt.Errorf("save egress submission status failed: %w", saveErr)
	}
	if err != nil {
		return fmt.Errorf("Space %s configuration saved, but policy submission failed; administrator can retry by saving guardrails.restrictEgress again: %w", sp.ID, err)
	}
	return nil
}
