package k8s

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// VaultSecretMeta exposes ONLY Secret names and field key names — NEVER plaintext values!
// This lets AI agents reference Secrets via `secretKeyRef` without leaking credentials to external LLMs.
type VaultSecretMeta struct {
	Name        string    `json:"name"`
	Keys        []string  `json:"keys"`
	Description string    `json:"description,omitempty"`
	Managed     bool      `json:"managed"`
	CreatedAt   time.Time `json:"createdAt"`
}

func (m *Manager) ListVaultSecrets(ctx context.Context, c *store.Cluster, namespace string) ([]VaultSecretMeta, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	list, err := cc.Clientset.CoreV1().Secrets(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	out := make([]VaultSecretMeta, 0)
	for _, sec := range list.Items {
		if sec.Type == corev1.SecretTypeServiceAccountToken || sec.Type == corev1.SecretTypeDockerConfigJson || strings.HasPrefix(sec.Name, "sh.helm.release.") {
			continue
		}
		keys := make([]string, 0, len(sec.Data))
		for k := range sec.Data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out = append(out, VaultSecretMeta{
			Name:        sec.Name,
			Keys:        keys,
			Description: sec.Annotations["kubeberth.io/description"],
			Managed:     sec.Labels["kubeberth.io/vault"] == "true",
			CreatedAt:   sec.CreationTimestamp.Time,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (m *Manager) UpsertVaultSecret(ctx context.Context, c *store.Cluster, namespace, name, description string, data map[string]string) (*VaultSecretMeta, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	name = sanitizeName(name)
	if name == "" || name == "default" {
		return nil, fmt.Errorf("valid secret name is required")
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("at least one key/value pair is required")
	}
	byteData := make(map[string][]byte, len(data))
	keys := make([]string, 0, len(data))
	for k, v := range data {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		byteData[k] = []byte(v)
		keys = append(keys, k)
	}
	sort.Strings(keys)

	sec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: namespace,
			Labels: map[string]string{
				"kubeberth.io/managed-by": "kubeberth",
				"kubeberth.io/vault":      "true",
			},
			Annotations: map[string]string{
				"kubeberth.io/description": strings.TrimSpace(description),
			},
		},
		Type: corev1.SecretTypeOpaque,
		Data: byteData,
	}

	if existing, err := cc.Clientset.CoreV1().Secrets(namespace).Get(ctx, name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		if _, err := cc.Clientset.CoreV1().Secrets(namespace).Create(ctx, sec, metav1.CreateOptions{}); err != nil {
			return nil, err
		}
	} else if err == nil {
		// Merge new keys into existing secret so admins can update single keys without wiping others
		if existing.Data == nil {
			existing.Data = map[string][]byte{}
		}
		for k, v := range byteData {
			existing.Data[k] = v
		}
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		existing.Labels["kubeberth.io/managed-by"] = "kubeberth"
		existing.Labels["kubeberth.io/vault"] = "true"
		if existing.Annotations == nil {
			existing.Annotations = map[string]string{}
		}
		if description != "" {
			existing.Annotations["kubeberth.io/description"] = strings.TrimSpace(description)
		}
		if _, err := cc.Clientset.CoreV1().Secrets(namespace).Update(ctx, existing, metav1.UpdateOptions{}); err != nil {
			return nil, err
		}
		keys = make([]string, 0, len(existing.Data))
		for k := range existing.Data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
	} else {
		return nil, err
	}

	return &VaultSecretMeta{
		Name:        name,
		Keys:        keys,
		Description: description,
		Managed:     true,
		CreatedAt:   time.Now().UTC(),
	}, nil
}

func (m *Manager) DeleteVaultSecret(ctx context.Context, c *store.Cluster, namespace, name string) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	err = cc.Clientset.CoreV1().Secrets(namespace).Delete(ctx, name, metav1.DeleteOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

// CollectSpaceSecretValues returns all non-system Secret values (length >= 6) in a Space
// sorted longest-first for deterministic redaction before exposing Pod logs or diagnostics to AI.
func (m *Manager) CollectSpaceSecretValues(ctx context.Context, c *store.Cluster, namespace string) []string {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil
	}
	list, err := cc.Clientset.CoreV1().Secrets(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	seen := map[string]struct{}{}
	vals := make([]string, 0)
	for _, sec := range list.Items {
		if sec.Type == corev1.SecretTypeServiceAccountToken || strings.HasPrefix(sec.Name, "sh.helm.release.") {
			continue
		}
		for _, raw := range sec.Data {
			v := strings.TrimSpace(string(raw))
			if len(v) < 6 {
				continue
			}
			if _, ok := seen[v]; !ok {
				seen[v] = struct{}{}
				vals = append(vals, v)
			}
		}
	}
	// Longest-first avoids partial masking when one secret is a substring of another
	sort.Slice(vals, func(i, j int) bool { return len(vals[i]) > len(vals[j]) })
	return vals
}

// RedactValues scrubs every secret value from text, replacing occurrences with ***REDACTED***.
func RedactValues(text string, secretValues []string) string {
	if text == "" || len(secretValues) == 0 {
		return text
	}
	out := text
	for _, v := range secretValues {
		if v != "" && strings.Contains(out, v) {
			out = strings.ReplaceAll(out, v, "***REDACTED***")
		}
	}
	return out
}

// RedactSpaceSecrets fetches Space Vault secrets and scrubs all matching plaintext values from text.
func (m *Manager) RedactSpaceSecrets(ctx context.Context, c *store.Cluster, namespace, text string) string {
	if text == "" {
		return text
	}
	vals := m.CollectSpaceSecretValues(ctx, c, namespace)
	return RedactValues(text, vals)
}
