package k8s

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
)

type TopologyNode struct {
	ID            string   `json:"id"`
	Layer         string   `json:"layer"` // entry | service | workload | storage
	Kind          string   `json:"kind"`  // Ingress | NodePort | Service | Deployment | StatefulSet | DaemonSet | PVC
	Name          string   `json:"name"`
	Status        string   `json:"status"`
	Ready         string   `json:"ready,omitempty"`
	Detail        string   `json:"detail,omitempty"`
	AccessURL     string   `json:"accessUrl,omitempty"`
	Images        []string `json:"images,omitempty"`
	CreatedByUser string   `json:"createdByUser,omitempty"`
}

type TopologyEdge struct {
	From  string `json:"from"`
	To    string `json:"to"`
	Label string `json:"label,omitempty"`
}

type TopologySummary struct {
	WorkloadCount int `json:"workloadCount"`
	ServiceCount  int `json:"serviceCount"`
	RouteCount    int `json:"routeCount"`
	NodePortCount int `json:"nodePortCount"`
	PVCCount      int `json:"pvcCount"`
	ReadyPods     int `json:"readyPods"`
	TotalPods     int `json:"totalPods"`
}

type SpaceTopology struct {
	ClusterID string          `json:"clusterId"`
	Namespace string          `json:"namespace"`
	Summary   TopologySummary `json:"summary"`
	Nodes     []TopologyNode  `json:"nodes"`
	Edges     []TopologyEdge  `json:"edges"`
}

// BuildSpaceTopology computes a clean 4-layer application topology graph for a Space:
// Entry (Ingress / NodePort) -> Services -> Workloads (Deployments/StatefulSets/DaemonSets) -> Storage (PVCs).
func (m *Manager) BuildSpaceTopology(ctx context.Context, c *store.Cluster, namespace string, attrs []*store.ResourceAttribution) (*SpaceTopology, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}

	attrMap := make(map[string]*store.ResourceAttribution, len(attrs))
	for _, a := range attrs {
		key := fmt.Sprintf("%s/%s/%s/%s", a.Namespace, a.APIGroup, a.Resource, a.Name)
		attrMap[key] = a
	}
	creator := func(group, res, name string) string {
		if a := attrMap[fmt.Sprintf("%s/%s/%s/%s", namespace, group, res, name)]; a != nil {
			return a.CreatedByUser
		}
		return ""
	}

	var (
		deps *appsv1.DeploymentList
		sts  *appsv1.StatefulSetList
		ds   *appsv1.DaemonSetList
		svcs *corev1.ServiceList
		ings *networkingv1.IngressList
		pvcs *corev1.PersistentVolumeClaimList
		pods *corev1.PodList
		wg   sync.WaitGroup
	)
	wg.Add(7)
	go func() { defer wg.Done(); deps, _ = cc.Clientset.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); sts, _ = cc.Clientset.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); ds, _ = cc.Clientset.AppsV1().DaemonSets(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); svcs, _ = cc.Clientset.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); ings, _ = cc.Clientset.NetworkingV1().Ingresses(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); pvcs, _ = cc.Clientset.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); pods, _ = cc.Clientset.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{}) }()
	wg.Wait()

	topo := &SpaceTopology{
		ClusterID: c.ID,
		Namespace: namespace,
		Nodes:     make([]TopologyNode, 0),
		Edges:     make([]TopologyEdge, 0),
	}

	if pods != nil {
		for _, p := range pods.Items {
			if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
				continue
			}
			topo.Summary.TotalPods++
			ready := len(p.Status.ContainerStatuses) > 0
			for _, cs := range p.Status.ContainerStatuses {
				if !cs.Ready {
					ready = false
					break
				}
			}
			if ready {
				topo.Summary.ReadyPods++
			}
		}
	}

	type workloadMeta struct {
		nodeID      string
		podLabels   map[string]string
		pvcNames    []string
		secretNames []string
	}
	var workloads []workloadMeta

	collectPVCs := func(podSpec corev1.PodSpec, claimTemplates []corev1.PersistentVolumeClaim) []string {
		seen := map[string]bool{}
		var names []string
		for _, v := range podSpec.Volumes {
			if v.PersistentVolumeClaim != nil && v.PersistentVolumeClaim.ClaimName != "" {
				if !seen[v.PersistentVolumeClaim.ClaimName] {
					seen[v.PersistentVolumeClaim.ClaimName] = true
					names = append(names, v.PersistentVolumeClaim.ClaimName)
				}
			}
		}
		for _, tpl := range claimTemplates {
			if tpl.Name != "" && !seen[tpl.Name] {
				seen[tpl.Name] = true
				names = append(names, tpl.Name)
			}
		}
		return names
	}

	collectSecrets := func(podSpec corev1.PodSpec) []string {
		seen := map[string]bool{}
		var names []string
		add := func(n string) {
			if n != "" && !seen[n] {
				seen[n] = true
				names = append(names, n)
			}
		}
		for _, v := range podSpec.Volumes {
			if v.Secret != nil {
				add(v.Secret.SecretName)
			}
		}
		allC := append([]corev1.Container{}, podSpec.InitContainers...)
		allC = append(allC, podSpec.Containers...)
		for _, ctn := range allC {
			for _, ef := range ctn.EnvFrom {
				if ef.SecretRef != nil {
					add(ef.SecretRef.Name)
				}
			}
			for _, env := range ctn.Env {
				if env.ValueFrom != nil && env.ValueFrom.SecretKeyRef != nil {
					add(env.ValueFrom.SecretKeyRef.Name)
				}
			}
		}
		return names
	}

	if deps != nil {
		for _, d := range deps.Items {
			desired := int32(1)
			if d.Spec.Replicas != nil {
				desired = *d.Spec.Replicas
			}
			status := "Healthy"
			if d.Status.ReadyReplicas < desired {
				status = "Progressing"
			}
			id := "wl:deploy:" + d.Name
			topo.Summary.WorkloadCount++
			topo.Nodes = append(topo.Nodes, TopologyNode{
				ID:            id,
				Layer:         "workload",
				Kind:          "Deployment",
				Name:          d.Name,
				Status:        status,
				Ready:         fmt.Sprintf("%d/%d", d.Status.ReadyReplicas, desired),
				Images:        extractImages(d.Spec.Template.Spec.Containers),
				CreatedByUser: creator("apps", "deployments", d.Name),
			})
			workloads = append(workloads, workloadMeta{
				nodeID:      id,
				podLabels:   d.Spec.Template.Labels,
				pvcNames:    collectPVCs(d.Spec.Template.Spec, nil),
				secretNames: collectSecrets(d.Spec.Template.Spec),
			})
		}
	}

	if sts != nil {
		for _, s := range sts.Items {
			desired := int32(1)
			if s.Spec.Replicas != nil {
				desired = *s.Spec.Replicas
			}
			status := "Healthy"
			if s.Status.ReadyReplicas < desired {
				status = "Progressing"
			}
			id := "wl:sts:" + s.Name
			topo.Summary.WorkloadCount++
			topo.Nodes = append(topo.Nodes, TopologyNode{
				ID:            id,
				Layer:         "workload",
				Kind:          "StatefulSet",
				Name:          s.Name,
				Status:        status,
				Ready:         fmt.Sprintf("%d/%d", s.Status.ReadyReplicas, desired),
				Images:        extractImages(s.Spec.Template.Spec.Containers),
				CreatedByUser: creator("apps", "statefulsets", s.Name),
			})
			workloads = append(workloads, workloadMeta{
				nodeID:      id,
				podLabels:   s.Spec.Template.Labels,
				pvcNames:    collectPVCs(s.Spec.Template.Spec, s.Spec.VolumeClaimTemplates),
				secretNames: collectSecrets(s.Spec.Template.Spec),
			})
		}
	}

	if ds != nil {
		for _, d := range ds.Items {
			status := "Healthy"
			if d.Status.NumberReady < d.Status.DesiredNumberScheduled {
				status = "Progressing"
			}
			id := "wl:ds:" + d.Name
			topo.Summary.WorkloadCount++
			topo.Nodes = append(topo.Nodes, TopologyNode{
				ID:            id,
				Layer:         "workload",
				Kind:          "DaemonSet",
				Name:          d.Name,
				Status:        status,
				Ready:         fmt.Sprintf("%d/%d", d.Status.NumberReady, d.Status.DesiredNumberScheduled),
				Images:        extractImages(d.Spec.Template.Spec.Containers),
				CreatedByUser: creator("apps", "daemonsets", d.Name),
			})
			workloads = append(workloads, workloadMeta{
				nodeID:      id,
				podLabels:   d.Spec.Template.Labels,
				pvcNames:    collectPVCs(d.Spec.Template.Spec, nil),
				secretNames: collectSecrets(d.Spec.Template.Spec),
			})
		}
	}

	pvcNodeIDs := map[string]string{}
	if pvcs != nil {
		for _, p := range pvcs.Items {
			qty := ""
			if req, ok := p.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
				qty = req.String()
			}
			id := "pvc:" + p.Name
			pvcNodeIDs[p.Name] = id
			topo.Summary.PVCCount++
			topo.Nodes = append(topo.Nodes, TopologyNode{
				ID:            id,
				Layer:         "storage",
				Kind:          "PVC",
				Name:          p.Name,
				Status:        string(p.Status.Phase),
				Ready:         qty,
				Detail:        p.Spec.VolumeName,
				CreatedByUser: creator("", "persistentvolumeclaims", p.Name),
			})
		}
	}

	for _, wl := range workloads {
		for _, pvcName := range wl.pvcNames {
			if pvcID, ok := pvcNodeIDs[pvcName]; ok {
				topo.Edges = append(topo.Edges, TopologyEdge{From: wl.nodeID, To: pvcID, Label: "mounts"})
			} else {
				// Match StatefulSet volumeClaimTemplate prefix
				for actualName, pvcID := range pvcNodeIDs {
					if strings.HasPrefix(actualName, pvcName+"-") {
						topo.Edges = append(topo.Edges, TopologyEdge{From: wl.nodeID, To: pvcID, Label: "mounts"})
					}
				}
			}
		}
		// Only emit real Workload -> Secret Vault edges when PodSpec actually references that Secret!
		for _, secName := range wl.secretNames {
			topo.Edges = append(topo.Edges, TopologyEdge{From: wl.nodeID, To: "vault:" + secName, Label: "secretKeyRef"})
		}
	}

	host := resolvePublicHost(c)
	svcNodeIDs := map[string]string{}
	if svcs != nil {
		for _, s := range svcs.Items {
			var ports []string
			var nodePorts []int32
			for _, p := range s.Spec.Ports {
				ports = append(ports, fmt.Sprintf("%d/%s", p.Port, p.Protocol))
				if p.NodePort > 0 {
					nodePorts = append(nodePorts, p.NodePort)
				}
			}
			isNodePort := (s.Spec.Type == corev1.ServiceTypeNodePort || s.Spec.Type == corev1.ServiceTypeLoadBalancer) && len(nodePorts) > 0
			id := "svc:" + s.Name
			svcNodeIDs[s.Name] = id
			if isNodePort {
				topo.Summary.NodePortCount++
				accessURL := fmt.Sprintf(":%d", nodePorts[0])
				if host != "" {
					accessURL = fmt.Sprintf("http://%s:%d", host, nodePorts[0])
				}
				topo.Nodes = append(topo.Nodes, TopologyNode{
					ID:            id,
					Layer:         "entry",
					Kind:          "NodePort",
					Name:          s.Name,
					Status:        string(s.Spec.Type),
					Ready:         fmt.Sprintf(":%d", nodePorts[0]),
					Detail:        strings.Join(ports, ", "),
					AccessURL:     accessURL,
					CreatedByUser: creator("", "services", s.Name),
				})
			} else {
				topo.Summary.ServiceCount++
				topo.Nodes = append(topo.Nodes, TopologyNode{
					ID:            id,
					Layer:         "service",
					Kind:          "Service",
					Name:          s.Name,
					Status:        string(s.Spec.Type),
					Detail:        strings.Join(ports, ", "),
					CreatedByUser: creator("", "services", s.Name),
				})
			}

			// Link Service -> matching Workloads via label selector
			if len(s.Spec.Selector) > 0 {
				for _, wl := range workloads {
					if selectorMatches(s.Spec.Selector, wl.podLabels) {
						topo.Edges = append(topo.Edges, TopologyEdge{From: id, To: wl.nodeID, Label: strings.Join(ports, ",")})
					}
				}
			}
		}
	}

	// Render Gateway API HTTPRoutes and TCPRoutes natively in the Entry layer with real controller status!
	if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
		if list, err := dyn.Resource(provider.GVRHTTPRoute).Namespace(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, u := range list.Items {
				hosts := extractStringSlice(u.Object, "spec", "hostnames")
				svcName, svcPort := extractFirstBackendRef(u.Object)
				routeStatus, statusHint := extractRouteConditionStatus(u.Object)
				id := "http:" + u.GetName()
				topo.Summary.RouteCount++
				accessURL := ""
				if len(hosts) > 0 {
					accessURL = "http://" + hosts[0]
				}
				detail := strings.Join(hosts, ", ")
				if statusHint != "" {
					detail = detail + " · " + statusHint
				}
				topo.Nodes = append(topo.Nodes, TopologyNode{
					ID:            id,
					Layer:         "entry",
					Kind:          "HTTPRoute",
					Name:          u.GetName(),
					Status:        routeStatus,
					Detail:        detail,
					AccessURL:     accessURL,
					CreatedByUser: creator("gateway.networking.k8s.io", "httproutes", u.GetName()),
				})
				if svcID, ok := svcNodeIDs[svcName]; ok {
					topo.Edges = append(topo.Edges, TopologyEdge{From: id, To: svcID, Label: fmt.Sprintf("http:%d", svcPort)})
				}
			}
		}
		if list, err := dyn.Resource(provider.GVRTCPRoute).Namespace(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, u := range list.Items {
				svcName, svcPort := extractFirstBackendRef(u.Object)
				routeStatus, statusHint := extractRouteConditionStatus(u.Object)
				extPort := extractSectionPort(u.Object)
				if extPort <= 0 {
					extPort = svcPort
				}
				id := "tcp:" + u.GetName()
				topo.Summary.RouteCount++
				accessURL := fmt.Sprintf("tcp://:%d", extPort)
				if host != "" {
					accessURL = fmt.Sprintf("tcp://%s:%d", host, extPort)
				}
				detail := fmt.Sprintf("TCP -> %s:%d", svcName, svcPort)
				if statusHint != "" {
					detail = detail + " · " + statusHint
				}
				topo.Nodes = append(topo.Nodes, TopologyNode{
					ID:            id,
					Layer:         "entry",
					Kind:          "TCPRoute",
					Name:          u.GetName(),
					Status:        routeStatus,
					Ready:         fmt.Sprintf(":%d", extPort),
					Detail:        detail,
					AccessURL:     accessURL,
					CreatedByUser: creator("gateway.networking.k8s.io", "tcproutes", u.GetName()),
				})
				if svcID, ok := svcNodeIDs[svcName]; ok {
					topo.Edges = append(topo.Edges, TopologyEdge{From: id, To: svcID, Label: fmt.Sprintf("tcp:%d", svcPort)})
				}
			}
		}
	}

	if ings != nil {
		for _, ig := range ings.Items {
			var hosts []string
			id := "ing:" + ig.Name
			topo.Summary.RouteCount++
			for _, r := range ig.Spec.Rules {
				if r.Host != "" {
					hosts = append(hosts, r.Host)
				}
				if r.HTTP != nil {
					for _, p := range r.HTTP.Paths {
						if p.Backend.Service != nil {
							if svcID, ok := svcNodeIDs[p.Backend.Service.Name]; ok {
								topo.Edges = append(topo.Edges, TopologyEdge{
									From:  id,
									To:    svcID,
									Label: fmt.Sprintf("%s:%d", p.Path, p.Backend.Service.Port.Number),
								})
							}
						}
					}
				}
			}
			accessURL := ""
			if len(hosts) > 0 {
				accessURL = "http://" + hosts[0]
			}
			topo.Nodes = append(topo.Nodes, TopologyNode{
				ID:            id,
				Layer:         "entry",
				Kind:          "Ingress",
				Name:          ig.Name,
				Status:        "Active",
				Detail:        strings.Join(hosts, ", "),
				AccessURL:     accessURL,
				CreatedByUser: creator("networking.k8s.io", "ingresses", ig.Name),
			})
		}
	}

	return topo, nil
}

func selectorMatches(selector, labels map[string]string) bool {
	if len(selector) == 0 || len(labels) == 0 {
		return false
	}
	for k, v := range selector {
		if labels[k] != v {
			return false
		}
	}
	return true
}

// extractRouteConditionStatus inspects real Gateway API status.parents[].conditions
// instead of falsely reporting "Active" when no Gateway controller has programmed the route.
func extractRouteConditionStatus(obj map[string]any) (string, string) {
	statusMap, ok := obj["status"].(map[string]any)
	if !ok {
		return "Unprogrammed", "No Gateway controller status yet"
	}
	parents, ok := statusMap["parents"].([]any)
	if !ok || len(parents) == 0 {
		return "Unprogrammed", "No Gateway controller accepted route"
	}
	for _, p := range parents {
		pm, ok := p.(map[string]any)
		if !ok {
			continue
		}
		conds, _ := pm["conditions"].([]any)
		for _, c := range conds {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			ctype, _ := cm["type"].(string)
			cstatus, _ := cm["status"].(string)
			if (ctype == "Accepted" || ctype == "Programmed") && cstatus == "True" {
				return "Programmed", ""
			}
			if ctype == "Accepted" && cstatus == "False" {
				msg, _ := cm["message"].(string)
				if msg == "" {
					msg, _ = cm["reason"].(string)
				}
				return "Rejected", msg
			}
		}
	}
	return "Unprogrammed", "Waiting for Gateway controller"
}
