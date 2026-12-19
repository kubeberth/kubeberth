package k8s

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"sort"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/yaml"
)

// A test sign-off records a point-in-time observation, not a promise of
// application health. Ignore status-only updates, but detect a replacement or
// a new generation between deployment and review.
var (
	ErrReleaseNotReady = errors.New("release workloads or service backends are not ready")
	ErrReleaseChanged  = errors.New("release target no longer matches the tested version")
)

func (m *Manager) ObserveTestRelease(ctx context.Context, c *store.Cluster, namespace, rendered string, checkReady bool) (string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return "", err
	}
	return observeTestRelease(ctx, cc.Clientset, c.ID, namespace, rendered, checkReady)
}

func observeTestRelease(ctx context.Context, client kubernetes.Interface, clusterID, ns, rendered string, checkReady bool) (string, error) {
	var objects []string
	docs := splitYAMLDocs(rendered)
	if len(docs) == 0 {
		return "", ErrReleaseChanged
	}
	for _, doc := range docs {
		kind, name := extractKindName(doc)
		if kind == "" || name == "" {
			return "", ErrReleaseChanged
		}
		switch kind {
		case "Deployment", "StatefulSet":
			var want, actual corev1.PodSpec
			var summary ProductionWorkload
			var obj metav1.Object
			if kind == "Deployment" {
				var d appsv1.Deployment
				if yaml.Unmarshal([]byte(doc), &d) != nil {
					return "", ErrReleaseChanged
				}
				got, err := client.AppsV1().Deployments(ns).Get(ctx, name, metav1.GetOptions{})
				if err != nil {
					return "", err
				}
				obj = got
				want = d.Spec.Template.Spec
				actual = got.Spec.Template.Spec
			} else {
				var d appsv1.StatefulSet
				if yaml.Unmarshal([]byte(doc), &d) != nil {
					return "", ErrReleaseChanged
				}
				got, err := client.AppsV1().StatefulSets(ns).Get(ctx, name, metav1.GetOptions{})
				if err != nil {
					return "", err
				}
				obj = got
				want = d.Spec.Template.Spec
				actual = got.Spec.Template.Spec
			}
			if obj.GetDeletionTimestamp() != nil || obj.GetUID() == "" || obj.GetGeneration() <= 0 ||
				len(want.Containers) == 0 || !imagesPresent(want.Containers, actual.Containers) || !imagesPresent(want.InitContainers, actual.InitContainers) {
				return "", ErrReleaseChanged
			}
			summary = workload(obj)
			if checkReady && summary.Status != "ready" {
				return "", ErrReleaseNotReady
			}
			objects = append(objects, kind+"/"+name+"/"+summary.ReviewVersion())
		case "Service":
			var service corev1.Service
			if yaml.Unmarshal([]byte(doc), &service) != nil {
				return "", ErrReleaseChanged
			}
			if !checkReady || len(service.Spec.Selector) == 0 || service.Spec.Type == corev1.ServiceTypeExternalName || service.Spec.PublishNotReadyAddresses {
				continue
			}
			svc, err := client.CoreV1().Services(ns).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				return "", err
			}
			if svc.DeletionTimestamp != nil || svc.Spec.PublishNotReadyAddresses || len(svc.Spec.Selector) != len(service.Spec.Selector) {
				return "", ErrReleaseChanged
			}
			for k, v := range service.Spec.Selector {
				if value, found := svc.Spec.Selector[k]; !found || value != v {
					return "", ErrReleaseChanged
				}
			}
			ep, err := client.CoreV1().Endpoints(ns).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				return "", err
			}
			if readyBackends(ep) == 0 {
				return "", ErrReleaseNotReady
			}
		}
	}
	sort.Strings(objects)
	b, err := json.Marshal([]any{clusterID, ns, rendered, objects})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(b)), nil
}

func imagesPresent(wanted, got []corev1.Container) bool {
	live := make(map[string]string, len(got))
	for _, container := range got {
		live[container.Name] = container.Image
	}
	for _, container := range wanted {
		if container.Image == "" || live[container.Name] != container.Image {
			return false
		}
	}
	return true
}

// ServiceHealth reports Kubernetes' view, never a server-initiated request
// to an arbitrary URL. It deliberately omits addresses, pod identities and logs.
type ServiceHealth struct {
	Name     string `json:"name"`
	Ready    int    `json:"ready"`
	Status   string `json:"status"`
	Revision string `json:"revision,omitempty"`
}

func readyBackends(ep *corev1.Endpoints) int {
	addrs := map[string]struct{}{}
	if ep == nil {
		return 0
	}
	for _, subset := range ep.Subsets {
		for _, addr := range subset.Addresses {
			if addr.IP != "" {
				addrs[addr.IP] = struct{}{}
			}
		}
	}
	return len(addrs)
}

func summarizeServices(services []corev1.Service, endpoints []corev1.Endpoints) []ServiceHealth {
	byName := make(map[string]*corev1.Endpoints, len(endpoints))
	for i := range endpoints {
		byName[endpoints[i].Name] = &endpoints[i]
	}
	checks := make([]ServiceHealth, 0, len(services))
	for _, svc := range services {
		result := ServiceHealth{Name: svc.Name, Status: "unknown"}
		ep := byName[svc.Name]
		if len(svc.Spec.Selector) > 0 && svc.Spec.Type != corev1.ServiceTypeExternalName && !svc.Spec.PublishNotReadyAddresses {
			result.Ready = readyBackends(ep)
			result.Status = "ready"
			if result.Ready == 0 {
				result.Status = "no_backends"
			}
		}
		// Version the observed service and endpoint set without exposing Pod IPs.
		if svc.UID != "" && svc.ResourceVersion != "" {
			version := "absent"
			if ep != nil {
				version = string(ep.UID) + ":" + ep.ResourceVersion
			}
			values, _ := json.Marshal([]string{svc.Namespace, svc.Name, string(svc.UID), svc.ResourceVersion, version})
			result.Revision = fmt.Sprintf("%x", sha256.Sum256(values))
		}
		checks = append(checks, result)
	}
	sort.Slice(checks, func(i, j int) bool { return checks[i].Name < checks[j].Name })
	return checks
}

func (m *Manager) ProductionServices(ctx context.Context, c *store.Cluster, ns string) ([]ServiceHealth, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	svcs, err := cc.Clientset.CoreV1().Services(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	endpoints, err := cc.Clientset.CoreV1().Endpoints(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	return summarizeServices(svcs.Items, endpoints.Items), nil
}
