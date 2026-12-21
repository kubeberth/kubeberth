package capture

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/Masterminds/semver/v3"
	"github.com/google/go-containerregistry/pkg/name"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/apimachinery/pkg/util/validation"
)

// ExportMarketChart builds a draft from a deployment's portable fields. Never
// use fetchSnapshot or InspectSpace here: both read Secret and ConfigMap data.
func (e *Engine) ExportMarketChart(ctx context.Context, c *store.Cluster, ns, chartName, version string) (*ChartResult, error) {
	if c == nil || len(validation.IsDNS1123Label(ns)) != 0 || len(validation.IsDNS1123Label(chartName)) != 0 {
		return nil, errors.New("expected a source namespace and a valid chart name")
	}
	if _, err := semver.StrictNewVersion(version); err != nil || len(version) > 128 {
		return nil, errors.New("expected a valid chart version")
	}
	cc, err := e.k8sMgr.GetClient(c)
	if err != nil {
		return nil, errors.New("source cluster unavailable")
	}
	// Reject partial captures instead of publishing only the first page.
	opts := metav1.ListOptions{Limit: 512}
	deps, err := cc.Clientset.AppsV1().Deployments(ns).List(ctx, opts)
	if err != nil {
		return nil, errors.New("cannot list source Deployments")
	}
	if len(deps.Items) == 0 {
		return nil, errors.New("market capture requires at least one Deployment")
	}
	services, err := cc.Clientset.CoreV1().Services(ns).List(ctx, opts)
	if err != nil {
		return nil, errors.New("cannot list source Services")
	}
	if deps.Continue != "" || services.Continue != "" {
		return nil, errors.New("too many source objects for market capture")
	}

	// Rebuild objects rather than filtering arbitrary nested metadata or pod
	// fields. Selectors are evaluated locally and replaced by synthetic labels.
	sort.Slice(deps.Items, func(i, j int) bool { return deps.Items[i].Name < deps.Items[j].Name })
	sort.Slice(services.Items, func(i, j int) bool { return services.Items[i].Name < services.Items[j].Name })
	snap := &rawNamespaceSnapshot{}
	portNames := map[string]string{}
	for i, d := range deps.Items {
		component := fmt.Sprintf("component-%d", i+1)
		pod := d.Spec.Template.Spec
		if len(pod.Containers) == 0 {
			return nil, errors.New("empty Deployment pod template")
		}
		containers, err := marketContainers(pod.Containers, "app", portNames)
		if err != nil {
			return nil, err
		}
		initContainers, err := marketContainers(pod.InitContainers, "init", portNames)
		if err != nil {
			return nil, err
		}
		labels := map[string]string{"app.kubernetes.io/name": chartName, "app.kubernetes.io/component": component}
		automount := false
		snap.deps = append(snap.deps, appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: component + "-" + chartName},
			Spec: appsv1.DeploymentSpec{
				Replicas: d.Spec.Replicas,
				Selector: &metav1.LabelSelector{MatchLabels: labels},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app.kubernetes.io/name": chartName, "app.kubernetes.io/component": component}},
					Spec:       corev1.PodSpec{Containers: containers, InitContainers: initContainers, AutomountServiceAccountToken: &automount},
				},
			},
		})
	}
	for _, svc := range services.Items {
		if len(svc.Spec.Selector) == 0 || svc.Spec.Type == corev1.ServiceTypeExternalName || len(svc.Spec.Ports) == 0 {
			continue
		}
		sel := labels.SelectorFromSet(svc.Spec.Selector)
		key := fmt.Sprintf("svc-%d", len(snap.svcs)+1)
		matched := false
		for i, d := range deps.Items {
			if sel.Matches(labels.Set(d.Spec.Template.Labels)) {
				snap.deps[i].Spec.Template.Labels[key] = chartName
				matched = true
			}
		}
		if !matched {
			continue
		}
		spec := corev1.ServiceSpec{Type: corev1.ServiceTypeClusterIP, Selector: map[string]string{key: chartName}}
		for i, p := range svc.Spec.Ports {
			target := p.TargetPort
			if target.Type == intstr.String {
				port, ok := portNames[target.StrVal]
				if !ok {
					return nil, errors.New("Service refers to an unknown named container port")
				}
				target = intstr.FromString(port)
			}
			spec.Ports = append(spec.Ports, corev1.ServicePort{Name: fmt.Sprintf("port-%d", i+1), Port: p.Port, TargetPort: target, Protocol: p.Protocol})
		}
		snap.svcs = append(snap.svcs, corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: strings.TrimRight(fmt.Sprintf("%s-%.54s", key, chartName), "-")}, Spec: spec,
		})
	}
	req := ExportRequest{ChartName: chartName, ChartVersion: version, AppVersion: version, Description: "Portable application draft. Review configuration and dependencies before deployment."}
	plan := &CapturePlan{Hazards: []Hazard{{
		Severity: "warning", Code: "MARKET_PORTABLE_DRAFT",
		Message:    "草稿仅保留 Deployment 的镜像地址、端口、副本数及匹配的内部 Service。资源名称和标签已重建。",
		Suggestion: "部署前请核对镜像地址，补齐环境变量、命令、探针、存储和其他依赖。未导出 Secret、ConfigMap 或原集群入口配置。",
	}}}
	return buildChart(snap, req, plan, nil)
}

func marketContainers(src []corev1.Container, prefix string, portNames map[string]string) ([]corev1.Container, error) {
	var result []corev1.Container
	for i, c := range src {
		if _, err := name.ParseReference(c.Image); err != nil || len(c.Image) > 512 || strings.ContainsAny(c.Image, "{}") {
			return nil, errors.New("invalid source image reference")
		}
		out := corev1.Container{Name: fmt.Sprintf("%s-%d", prefix, i+1), Image: c.Image}
		for _, p := range c.Ports {
			port := corev1.ContainerPort{ContainerPort: p.ContainerPort, Protocol: p.Protocol}
			if p.Name != "" {
				if portNames[p.Name] == "" {
					portNames[p.Name] = fmt.Sprintf("port-%d", len(portNames)+1)
				}
				port.Name = portNames[p.Name]
			}
			out.Ports = append(out.Ports, port)
		}
		result = append(result, out)
	}
	return result, nil
}
