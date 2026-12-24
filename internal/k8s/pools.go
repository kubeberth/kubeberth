package k8s

import (
	"context"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/dynamic"
)

type GatewayAdapterStatus struct {
	ID             string   `json:"id"` // gateway-api | envoy-gateway | kong | istio | traefik
	Name           string   `json:"name"`
	Category       string   `json:"category"` // gateway-api
	SupportsHTTP   bool     `json:"supportsHttp"`
	SupportsTCP    bool     `json:"supportsTcp"`
	HTTPRouteReady bool     `json:"httpRouteReady"` // gateway.networking.k8s.io/v1 HTTPRoute CRD present
	TCPRouteReady  bool     `json:"tcpRouteReady"`  // gateway.networking.k8s.io/v1alpha2 TCPRoute CRD present
	Detected       bool     `json:"detected"`
	Active         bool     `json:"active"`
	DetectedDetail string   `json:"detectedDetail,omitempty"`
	GatewayClasses []string `json:"gatewayClasses,omitempty"`
	Gateways       []string `json:"gateways,omitempty"`
}

type StaticPVInfo struct {
	Name          string   `json:"name"`
	Capacity      string   `json:"capacity"`
	StorageClass  string   `json:"storageClass"`
	AccessModes   []string `json:"accessModes"`
	Phase         string   `json:"phase"`
	ReclaimPolicy string   `json:"reclaimPolicy"`
}

type StorageLedgerItem struct {
	PendingReason     string    `json:"pendingReason,omitempty"`
	RequestedCapacity string    `json:"requestedCapacity,omitempty"`
	ClusterID         string    `json:"clusterId"`
	ClusterName       string    `json:"clusterName"`
	SpaceID           string    `json:"spaceId,omitempty"`
	SpaceName         string    `json:"spaceName,omitempty"`
	TeamName          string    `json:"teamName,omitempty"`
	Namespace         string    `json:"namespace"`
	ClaimName         string    `json:"claimName"`
	VolumeName        string    `json:"volumeName,omitempty"`
	Capacity          string    `json:"capacity"`
	Phase             string    `json:"phase"`
	StorageClass      string    `json:"storageClass,omitempty"`
	ManagedBy         string    `json:"managedBy,omitempty"`
	CreatedAt         time.Time `json:"createdAt"`
}

type PortLedgerItem struct {
	ClusterID   string    `json:"clusterId"`
	ClusterName string    `json:"clusterName"`
	SpaceID     string    `json:"spaceId,omitempty"`
	SpaceName   string    `json:"spaceName,omitempty"`
	TeamName    string    `json:"teamName,omitempty"`
	Namespace   string    `json:"namespace"`
	ServiceName string    `json:"serviceName"`
	PortName    string    `json:"portName,omitempty"`
	TargetPort  int32     `json:"targetPort"`
	NodePort    int32     `json:"nodePort"`
	Protocol    string    `json:"protocol"`
	AccessURL   string    `json:"accessUrl,omitempty"`
	ManagedBy   string    `json:"managedBy,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
}

type RouteLedgerItem struct {
	ClusterID   string    `json:"clusterId"`
	ClusterName string    `json:"clusterName"`
	SpaceID     string    `json:"spaceId,omitempty"`
	SpaceName   string    `json:"spaceName,omitempty"`
	TeamName    string    `json:"teamName,omitempty"`
	Namespace   string    `json:"namespace"`
	RouteName   string    `json:"routeName"`
	Kind        string    `json:"kind"`     // HTTPRoute | TCPRoute
	Protocol    string    `json:"protocol"` // http | tcp
	Host        string    `json:"host"`
	Port        int32     `json:"port,omitempty"`
	Path        string    `json:"path"`
	ServiceName string    `json:"serviceName"`
	ServicePort int32     `json:"servicePort"`
	Provider    string    `json:"provider"`
	Status      string    `json:"status,omitempty"` // Programmed | Unprogrammed | Rejected
	AccessURL   string    `json:"accessUrl"`
	ManagedBy   string    `json:"managedBy,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
}

func (m *Manager) ListStorageClasses(ctx context.Context, c *store.Cluster) ([]string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	list, err := cc.Clientset.StorageV1().StorageClasses().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(list.Items))
	for _, sc := range list.Items {
		out = append(out, sc.Name)
	}
	sort.Strings(out)
	return out, nil
}

func (m *Manager) GetSpaceStorageBytes(ctx context.Context, c *store.Cluster, namespace string) int64 {
	cc, err := m.GetClient(c)
	if err != nil {
		return 0
	}
	pvcs, err := cc.Clientset.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return 0
	}
	var total int64
	for _, p := range pvcs.Items {
		if q, ok := p.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
			total += q.Value()
		}
	}
	return total
}

func (m *Manager) ListAvailableStaticPVs(ctx context.Context, c *store.Cluster) ([]StaticPVInfo, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	pvs, err := cc.Clientset.CoreV1().PersistentVolumes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	out := make([]StaticPVInfo, 0)
	for _, pv := range pvs.Items {
		if pv.Status.Phase != corev1.VolumeAvailable {
			continue
		}
		capStr := ""
		if q, ok := pv.Spec.Capacity[corev1.ResourceStorage]; ok {
			capStr = q.String()
		}
		modes := make([]string, 0, len(pv.Spec.AccessModes))
		for _, am := range pv.Spec.AccessModes {
			modes = append(modes, string(am))
		}
		out = append(out, StaticPVInfo{
			Name:          pv.Name,
			Capacity:      capStr,
			StorageClass:  pv.Spec.StorageClassName,
			AccessModes:   modes,
			Phase:         string(pv.Status.Phase),
			ReclaimPolicy: string(pv.Spec.PersistentVolumeReclaimPolicy),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func spaceByNamespace(spaces []*store.Space, clusterID string) map[string]*store.Space {
	m := make(map[string]*store.Space)
	for _, sp := range spaces {
		if sp.ClusterID == clusterID {
			m[sp.Namespace] = sp
		}
	}
	return m
}

func claimEventReasons(events []corev1.Event) map[string]string {
	latest := map[string]time.Time{}
	result := map[string]string{}
	for _, e := range events {
		uid := string(e.InvolvedObject.UID)
		if uid == "" || e.InvolvedObject.Kind != "PersistentVolumeClaim" {
			continue
		}
		at := e.LastTimestamp.Time
		if at.IsZero() {
			at = e.EventTime.Time
		}
		if e.Series != nil && e.Series.LastObservedTime.After(at) {
			at = e.Series.LastObservedTime.Time
		}
		if at.IsZero() {
			at = e.CreationTimestamp.Time
		}
		if prev, seen := latest[uid]; seen && !at.After(prev) {
			continue
		}
		latest[uid] = at
		delete(result, uid)
		switch e.Reason {
		case "WaitForFirstConsumer", "ProvisioningFailed", "ExternalProvisioning", "FailedBinding", "Provisioning":
			result[uid] = e.Reason
		}
	}
	return result
}

func (m *Manager) ListClusterStorageLedger(ctx context.Context, c *store.Cluster, spaces []*store.Space) ([]StorageLedgerItem, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	pvcs, err := cc.Clientset.CoreV1().PersistentVolumeClaims("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	// Events are optional evidence. An empty or unauthorized event listing is
	// never a reason to infer that a Pending claim failed or is waiting for a pod.
	pending := map[string]string{}
	for _, pvc := range pvcs.Items {
		if pvc.Status.Phase != corev1.ClaimPending {
			continue
		}
		events, err := cc.Clientset.CoreV1().Events("").List(ctx, metav1.ListOptions{FieldSelector: "involvedObject.kind=PersistentVolumeClaim", Limit: 500})
		if err == nil {
			pending = claimEventReasons(events.Items)
		}
		break
	}
	spMap := spaceByNamespace(spaces, c.ID)
	out := make([]StorageLedgerItem, 0, len(pvcs.Items))
	for _, pvc := range pvcs.Items {
		capStr := ""
		if q, ok := pvc.Status.Capacity[corev1.ResourceStorage]; ok {
			capStr = q.String()
		} else if q, ok := pvc.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
			capStr = q.String()
		}
		scName := ""
		if pvc.Spec.StorageClassName != nil {
			scName = *pvc.Spec.StorageClassName
		}
		item := StorageLedgerItem{
			ClusterID:    c.ID,
			ClusterName:  c.Name,
			Namespace:    pvc.Namespace,
			ClaimName:    pvc.Name,
			VolumeName:   pvc.Spec.VolumeName,
			Capacity:     capStr,
			Phase:        string(pvc.Status.Phase),
			StorageClass: scName,
			ManagedBy:    pvc.Labels["kubeberth.io/managed-by"],
			CreatedAt:    pvc.CreationTimestamp.Time,
		}
		if q, ok := pvc.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
			item.RequestedCapacity = q.String()
		}
		if pvc.Status.Phase == corev1.ClaimPending {
			item.PendingReason = pending[string(pvc.UID)]
		}
		if sp, ok := spMap[pvc.Namespace]; ok {
			item.SpaceID = sp.ID
			item.SpaceName = sp.Name
			item.TeamName = sp.TeamName
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *Manager) ListClusterPortLedger(ctx context.Context, c *store.Cluster, spaces []*store.Space) ([]PortLedgerItem, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	svcs, err := cc.Clientset.CoreV1().Services("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	spMap := spaceByNamespace(spaces, c.ID)
	host := resolvePublicHost(c)
	out := make([]PortLedgerItem, 0)
	for _, svc := range svcs.Items {
		if svc.Spec.Type != corev1.ServiceTypeNodePort && svc.Spec.Type != corev1.ServiceTypeLoadBalancer {
			continue
		}
		for _, p := range svc.Spec.Ports {
			if p.NodePort <= 0 {
				continue
			}
			item := PortLedgerItem{
				ClusterID:   c.ID,
				ClusterName: c.Name,
				Namespace:   svc.Namespace,
				ServiceName: svc.Name,
				PortName:    p.Name,
				TargetPort:  p.Port,
				NodePort:    p.NodePort,
				Protocol:    string(p.Protocol),
				ManagedBy:   svc.Labels["kubeberth.io/managed-by"],
				CreatedAt:   svc.CreationTimestamp.Time,
			}
			if host != "" {
				item.AccessURL = fmt.Sprintf("http://%s:%d", host, p.NodePort)
			}
			if sp, ok := spMap[svc.Namespace]; ok {
				item.SpaceID = sp.ID
				item.SpaceName = sp.Name
				item.TeamName = sp.TeamName
			}
			out = append(out, item)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].NodePort < out[j].NodePort })
	return out, nil
}

// ListClusterRouteLedger strictly scans Kubernetes Gateway API HTTPRoutes (v1) and TCPRoutes (v1alpha2).
func (m *Manager) ListClusterRouteLedger(ctx context.Context, c *store.Cluster, spaces []*store.Space) ([]RouteLedgerItem, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	spMap := spaceByNamespace(spaces, c.ID)
	out := make([]RouteLedgerItem, 0)

	dyn, err := dynamic.NewForConfig(cc.RestConfig)
	if err != nil {
		return out, nil
	}

	if list, err := dyn.Resource(provider.GVRHTTPRoute).Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
		for _, u := range list.Items {
			ns := u.GetNamespace()
			hosts := extractStringSlice(u.Object, "spec", "hostnames")
			if len(hosts) == 0 {
				hosts = []string{"*"}
			}
			svcName, svcPort := extractFirstBackendRef(u.Object)
			gwProv := u.GetLabels()["kubeberth.io/gateway"]
			if gwProv == "" {
				gwProv = "gateway-api"
			}
			routeSt, _ := extractRouteConditionStatus(u.Object)
			for _, h := range hosts {
				item := RouteLedgerItem{
					ClusterID:   c.ID,
					ClusterName: c.Name,
					Namespace:   ns,
					RouteName:   u.GetName(),
					Kind:        "HTTPRoute",
					Protocol:    "http",
					Host:        h,
					Path:        "/",
					ServiceName: svcName,
					ServicePort: svcPort,
					Provider:    gwProv,
					Status:      routeSt,
					AccessURL:   "http://" + h,
					ManagedBy:   u.GetLabels()["kubeberth.io/managed-by"],
					CreatedAt:   u.GetCreationTimestamp().Time,
				}
				if sp, ok := spMap[ns]; ok {
					item.SpaceID = sp.ID
					item.SpaceName = sp.Name
					item.TeamName = sp.TeamName
				}
				out = append(out, item)
			}
		}
	}

	if list, err := dyn.Resource(provider.GVRTCPRoute).Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
		host := resolvePublicHost(c)
		for _, u := range list.Items {
			ns := u.GetNamespace()
			svcName, svcPort := extractFirstBackendRef(u.Object)
			gwProv := u.GetLabels()["kubeberth.io/gateway"]
			if gwProv == "" {
				gwProv = "gateway-api"
			}
			extPort := extractSectionPort(u.Object)
			if extPort <= 0 {
				extPort = svcPort
			}
			access := fmt.Sprintf("tcp://:%d", extPort)
			if host != "" {
				access = fmt.Sprintf("tcp://%s:%d", host, extPort)
			}
			routeSt, _ := extractRouteConditionStatus(u.Object)
			item := RouteLedgerItem{
				ClusterID:   c.ID,
				ClusterName: c.Name,
				Namespace:   ns,
				RouteName:   u.GetName(),
				Kind:        "TCPRoute",
				Protocol:    "tcp",
				Host:        host,
				Port:        extPort,
				ServiceName: svcName,
				ServicePort: svcPort,
				Provider:    gwProv,
				Status:      routeSt,
				AccessURL:   access,
				ManagedBy:   u.GetLabels()["kubeberth.io/managed-by"],
				CreatedAt:   u.GetCreationTimestamp().Time,
			}
			if sp, ok := spMap[ns]; ok {
				item.SpaceID = sp.ID
				item.SpaceName = sp.Name
				item.TeamName = sp.TeamName
			}
			out = append(out, item)
		}
	}

	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

// DetectClusterGateways strictly probes Kubernetes Gateway API CRDs (separately checking
// HTTPRoute v1 GA vs TCPRoute v1alpha2 Experimental), GatewayClasses, and Gateways.
func (m *Manager) DetectClusterGateways(ctx context.Context, c *store.Cluster) ([]GatewayAdapterStatus, []string, []string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, nil, nil, err
	}

	var hasHTTPRoute, hasTCPRoute, hasEnvoyCRD, hasKongCRD, hasIstioCRD, hasTraefikCRD bool

	if resList, err := cc.Clientset.Discovery().ServerResourcesForGroupVersion("gateway.networking.k8s.io/v1"); err == nil {
		for _, r := range resList.APIResources {
			if r.Name == "httproutes" {
				hasHTTPRoute = true
			}
		}
	}
	if resList, err := cc.Clientset.Discovery().ServerResourcesForGroupVersion("gateway.networking.k8s.io/v1alpha2"); err == nil {
		for _, r := range resList.APIResources {
			if r.Name == "tcproutes" {
				hasTCPRoute = true
			}
		}
	}
	if groups, err := cc.Clientset.Discovery().ServerGroups(); err == nil {
		for _, g := range groups.Groups {
			switch g.Name {
			case "gateway.envoyproxy.io":
				hasEnvoyCRD = true
			case "configuration.konghq.com":
				hasKongCRD = true
			case "networking.istio.io":
				hasIstioCRD = true
			case "traefik.io", "traefik.containo.us":
				hasTraefikCRD = true
			}
		}
	}

	var allClasses, allGateways []string
	var acceptedClasses []string
	var envoyClasses, kongClasses, istioClasses, traefikClasses []string
	if hasHTTPRoute {
		if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
			if gcs, err := dyn.Resource(provider.GVRGatewayClass).List(ctx, metav1.ListOptions{}); err == nil {
				for _, gc := range gcs.Items {
					name := gc.GetName()
					allClasses = append(allClasses, name)
					if isGatewayClassAccepted(gc.Object) {
						acceptedClasses = append(acceptedClasses, name)
					}
					ctrlName, _, _ := extractNestedString(gc.Object, "spec", "controllerName")
					low := strings.ToLower(name + " " + ctrlName)
					if strings.Contains(low, "envoy") {
						envoyClasses = append(envoyClasses, name)
					}
					if strings.Contains(low, "kong") {
						kongClasses = append(kongClasses, name)
					}
					if strings.Contains(low, "istio") {
						istioClasses = append(istioClasses, name)
					}
					if strings.Contains(low, "traefik") || strings.Contains(low, "apisix") {
						traefikClasses = append(traefikClasses, name)
					}
				}
			}
			if gws, err := dyn.Resource(provider.GVRGateway).Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
				for _, gw := range gws.Items {
					allGateways = append(allGateways, gw.GetNamespace()+"/"+gw.GetName())
				}
			}
		}
	}

	envoyDetected := hasHTTPRoute && (hasEnvoyCRD || len(envoyClasses) > 0)
	kongDetected := hasHTTPRoute && (hasKongCRD || len(kongClasses) > 0)
	istioDetected := hasHTTPRoute && (hasIstioCRD || len(istioClasses) > 0)
	traefikDetected := hasHTTPRoute && (hasTraefikCRD || len(traefikClasses) > 0)

	stdDetail := gatewayCRDDetail(hasHTTPRoute, hasTCPRoute, allClasses)
	if hasHTTPRoute && len(acceptedClasses) == 0 {
		if stdDetail != "" {
			stdDetail += " · "
		}
		stdDetail += "CRDs installed (no Accepted GatewayClass controller running yet)"
	}

	active := c.PoolConfig.GatewayPlugin
	adapters := []GatewayAdapterStatus{
		{
			ID:             "gateway-api",
			Name:           "Kubernetes Gateway API (Standard)",
			Category:       "gateway-api",
			SupportsHTTP:   true,
			SupportsTCP:    true,
			HTTPRouteReady: hasHTTPRoute,
			TCPRouteReady:  hasTCPRoute,
			Detected:       hasHTTPRoute,
			Active:         active == "gateway-api",
			GatewayClasses: allClasses,
			Gateways:       allGateways,
			DetectedDetail: stdDetail,
		},
		{
			ID:             "envoy-gateway",
			Name:           "Envoy Gateway",
			Category:       "gateway-api",
			SupportsHTTP:   true,
			SupportsTCP:    true,
			HTTPRouteReady: envoyDetected,
			TCPRouteReady:  envoyDetected && hasTCPRoute,
			Detected:       envoyDetected,
			Active:         active == "envoy-gateway",
			GatewayClasses: envoyClasses,
			DetectedDetail: boolStr(envoyDetected, "Envoy GatewayClass / CRD detected"),
		},
		{
			ID:             "kong",
			Name:           "Kong Gateway (Gateway API)",
			Category:       "gateway-api",
			SupportsHTTP:   true,
			SupportsTCP:    true,
			HTTPRouteReady: kongDetected,
			TCPRouteReady:  kongDetected && hasTCPRoute,
			Detected:       kongDetected,
			Active:         active == "kong",
			GatewayClasses: kongClasses,
			DetectedDetail: boolStr(kongDetected, "Kong GatewayClass / CRD detected"),
		},
		{
			ID:             "istio",
			Name:           "Istio Gateway (Gateway API)",
			Category:       "gateway-api",
			SupportsHTTP:   true,
			SupportsTCP:    true,
			HTTPRouteReady: istioDetected,
			TCPRouteReady:  istioDetected && hasTCPRoute,
			Detected:       istioDetected,
			Active:         active == "istio",
			GatewayClasses: istioClasses,
			DetectedDetail: boolStr(istioDetected, "Istio GatewayClass / CRD detected"),
		},
		{
			ID:             "traefik",
			Name:           "Traefik / APISIX (Gateway API)",
			Category:       "gateway-api",
			SupportsHTTP:   true,
			SupportsTCP:    true,
			HTTPRouteReady: traefikDetected,
			TCPRouteReady:  traefikDetected && hasTCPRoute,
			Detected:       traefikDetected,
			Active:         active == "traefik",
			GatewayClasses: traefikClasses,
			DetectedDetail: boolStr(traefikDetected, "Traefik/APISIX GatewayClass detected"),
		},
	}
	return adapters, allClasses, allGateways, nil
}

func isGatewayClassAccepted(obj map[string]any) bool {
	statusMap, ok := obj["status"].(map[string]any)
	if !ok {
		return false
	}
	conds, ok := statusMap["conditions"].([]any)
	if !ok {
		return false
	}
	for _, c := range conds {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		if cm["type"] == "Accepted" && cm["status"] == "True" {
			return true
		}
	}
	return false
}

func gatewayCRDDetail(httpOK, tcpOK bool, classes []string) string {
	var parts []string
	if httpOK {
		parts = append(parts, "HTTPRoute v1")
	}
	if tcpOK {
		parts = append(parts, "TCPRoute v1alpha2")
	}
	if len(classes) > 0 {
		parts = append(parts, "Classes: "+strings.Join(classes, ", "))
	}
	return strings.Join(parts, " · ")
}

func (m *Manager) AllocateNextNodePort(ctx context.Context, c *store.Cluster, preferredPort int) (int, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return 0, err
	}
	used := map[int]bool{}
	if svcs, err := cc.Clientset.CoreV1().Services("").List(ctx, metav1.ListOptions{}); err == nil {
		for _, svc := range svcs.Items {
			for _, p := range svc.Spec.Ports {
				if p.NodePort > 0 {
					used[int(p.NodePort)] = true
				}
			}
		}
	}
	// Also scan existing Gateway TCP listener ports so TCPRoutes never collide!
	if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
		if gws, err := dyn.Resource(provider.GVRGateway).Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
			for _, gw := range gws.Items {
				if spec, ok := gw.Object["spec"].(map[string]any); ok {
					if listeners, ok := spec["listeners"].([]any); ok {
						for _, item := range listeners {
							if lm, ok := item.(map[string]any); ok {
								switch pv := lm["port"].(type) {
								case int64:
									used[int(pv)] = true
								case float64:
									used[int(pv)] = true
								}
							}
						}
					}
				}
			}
		}
	}

	start := c.PoolConfig.NodePortStart
	end := c.PoolConfig.NodePortEnd
	if start < 30000 {
		start = 30100
	}
	if end < start || end > 32767 {
		end = 30500
	}
	if preferredPort != 0 {
		if preferredPort < 30000 || preferredPort > 32767 {
			return 0, fmt.Errorf("requested port %d must be between 30000 and 32767", preferredPort)
		}
		if used[preferredPort] {
			return 0, fmt.Errorf("port %d is already in use in cluster %s", preferredPort, c.Name)
		}
		return preferredPort, nil
	}
	for port := start; port <= end; port++ {
		if !used[port] {
			return port, nil
		}
	}
	return 0, fmt.Errorf("no available port in pool [%d-%d]", start, end)
}

// CheckHostAvailable verifies that no Gateway API HTTPRoute cluster-wide already claims host.
func (m *Manager) CheckHostAvailable(ctx context.Context, c *store.Cluster, host string) (bool, string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return false, "", err
	}
	target := strings.ToLower(strings.TrimSpace(host))
	if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
		if list, err := dyn.Resource(provider.GVRHTTPRoute).Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
			for _, u := range list.Items {
				for _, h := range extractStringSlice(u.Object, "spec", "hostnames") {
					if strings.ToLower(strings.TrimSpace(h)) == target {
						return false, "HTTPRoute " + u.GetNamespace() + "/" + u.GetName(), nil
					}
				}
			}
		}
	}
	return true, "", nil
}

func (m *Manager) ProvisionNodePortService(
	ctx context.Context,
	c *store.Cluster,
	namespace, svcName, targetSvc string,
	targetPort, nodePort int,
	extraLabels map[string]string,
) (string, int, string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return "", 0, "", err
	}
	if targetPort <= 0 {
		targetPort = 80
	}
	if svcName == "" {
		svcName = fmt.Sprintf("kb-np-%s-%d", sanitizeName(targetSvc), targetPort)
	}
	selector := map[string]string{"app": targetSvc}
	var resolvedTargetPort intstr.IntOrString = intstr.FromInt(targetPort)
	if existing, err := cc.Clientset.CoreV1().Services(namespace).Get(ctx, targetSvc, metav1.GetOptions{}); err == nil {
		if len(existing.Spec.Selector) > 0 {
			selector = existing.Spec.Selector
		}
		for _, p := range existing.Spec.Ports {
			if int(p.Port) == targetPort {
				if p.TargetPort.IntVal > 0 || p.TargetPort.StrVal != "" {
					resolvedTargetPort = p.TargetPort
				}
				break
			}
		}
	}

	labels := map[string]string{
		"kubeberth.io/managed-by": "kubeberth",
		"kubeberth.io/target-svc": sanitizeLabel(targetSvc),
	}
	for k, v := range extraLabels {
		labels[k] = v
	}

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      svcName,
			Namespace: namespace,
			Labels:    labels,
		},
		Spec: corev1.ServiceSpec{
			Type:     corev1.ServiceTypeNodePort,
			Selector: selector,
			Ports: []corev1.ServicePort{
				{
					Name:       fmt.Sprintf("p-%d", targetPort),
					Protocol:   corev1.ProtocolTCP,
					Port:       int32(targetPort),
					TargetPort: resolvedTargetPort,
					NodePort:   int32(nodePort),
				},
			},
		},
	}

	var created *corev1.Service
	if prev, err := cc.Clientset.CoreV1().Services(namespace).Get(ctx, svcName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		created, err = cc.Clientset.CoreV1().Services(namespace).Create(ctx, svc, metav1.CreateOptions{})
		if err != nil {
			return "", 0, "", fmt.Errorf("create nodeport service: %w", err)
		}
	} else if err == nil {
		svc.ResourceVersion = prev.ResourceVersion
		svc.Spec.ClusterIP = prev.Spec.ClusterIP
		created, err = cc.Clientset.CoreV1().Services(namespace).Update(ctx, svc, metav1.UpdateOptions{})
		if err != nil {
			return "", 0, "", fmt.Errorf("update nodeport service: %w", err)
		}
	} else {
		return "", 0, "", err
	}

	actualPort := nodePort
	if len(created.Spec.Ports) > 0 && created.Spec.Ports[0].NodePort > 0 {
		actualPort = int(created.Spec.Ports[0].NodePort)
	}
	accessURL := fmt.Sprintf(":%d", actualPort)
	if host := resolvePublicHost(c); host != "" {
		accessURL = fmt.Sprintf("http://%s:%d", host, actualPort)
	}
	return created.Name, actualPort, accessURL, nil
}

func (m *Manager) CheckServiceHealth(ctx context.Context, c *store.Cluster, namespace, svcName string) string {
	if svcName == "" {
		return ""
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return "unknown"
	}
	if _, err := cc.Clientset.CoreV1().Services(namespace).Get(ctx, svcName, metav1.GetOptions{}); err != nil {
		return "missing"
	}
	ep, err := cc.Clientset.CoreV1().Endpoints(namespace).Get(ctx, svcName, metav1.GetOptions{})
	if err != nil {
		return "unhealthy"
	}
	for _, sub := range ep.Subsets {
		if len(sub.Addresses) > 0 {
			return "healthy"
		}
	}
	return "unhealthy"
}

// ResolveClusterPublicHost derives the best reachable external IP/hostname for TCP/NodePort
// access URLs: explicit PoolConfig.PublicHost -> nip.io/sslip.io embedded IP -> fallbackPublicURL
// host -> non-loopback APIServerURL host -> custom BaseDomain.
func ResolveClusterPublicHost(c *store.Cluster, fallbackPublicURL string) string {
	if c != nil {
		if h := strings.TrimSpace(c.PoolConfig.PublicHost); h != "" {
			return h
		}
		bd := strings.ToLower(strings.TrimSpace(c.PoolConfig.BaseDomain))
		for _, suffix := range []string{".nip.io", ".sslip.io", ".xip.io"} {
			if strings.HasSuffix(bd, suffix) {
				candidate := strings.TrimSuffix(bd, suffix)
				if candidate != "" {
					return candidate
				}
			}
		}
	}
	if strings.TrimSpace(fallbackPublicURL) != "" {
		if u, err := url.Parse(strings.TrimSpace(fallbackPublicURL)); err == nil {
			if h := u.Hostname(); h != "" && h != "127.0.0.1" && h != "localhost" {
				return h
			}
		}
	}
	if c != nil {
		if u, err := url.Parse(c.APIServerURL); err == nil {
			h := u.Hostname()
			if h != "" && h != "127.0.0.1" && h != "localhost" {
				return h
			}
		}
		if bd := strings.TrimSpace(c.PoolConfig.BaseDomain); bd != "" && bd != "dev.local" {
			return bd
		}
	}
	return ""
}

func resolvePublicHost(c *store.Cluster) string {
	return ResolveClusterPublicHost(c, "")
}

func boolStr(ok bool, s string) string {
	if ok {
		return s
	}
	return ""
}

func extractNestedString(obj map[string]any, keys ...string) (string, bool, error) {
	var cur any = obj
	for _, k := range keys {
		m, ok := cur.(map[string]any)
		if !ok {
			return "", false, nil
		}
		cur = m[k]
	}
	s, ok := cur.(string)
	return s, ok, nil
}

func extractStringSlice(obj map[string]any, keys ...string) []string {
	var cur any = obj
	for _, k := range keys {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = m[k]
	}
	arr, ok := cur.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, v := range arr {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func extractFirstBackendRef(obj map[string]any) (string, int32) {
	spec, ok := obj["spec"].(map[string]any)
	if !ok {
		return "", 0
	}
	rules, ok := spec["rules"].([]any)
	if !ok || len(rules) == 0 {
		return "", 0
	}
	r0, ok := rules[0].(map[string]any)
	if !ok {
		return "", 0
	}
	refs, ok := r0["backendRefs"].([]any)
	if !ok || len(refs) == 0 {
		return "", 0
	}
	b0, ok := refs[0].(map[string]any)
	if !ok {
		return "", 0
	}
	name, _ := b0["name"].(string)
	var port int32
	switch pv := b0["port"].(type) {
	case int64:
		port = int32(pv)
	case float64:
		port = int32(pv)
	}
	return name, port
}

func extractSectionPort(obj map[string]any) int32 {
	spec, ok := obj["spec"].(map[string]any)
	if !ok {
		return 0
	}
	parents, ok := spec["parentRefs"].([]any)
	if !ok || len(parents) == 0 {
		return 0
	}
	p0, ok := parents[0].(map[string]any)
	if !ok {
		return 0
	}
	sec, _ := p0["sectionName"].(string)
	if strings.HasPrefix(sec, "tcp-") {
		var port int
		if _, err := fmt.Sscanf(sec, "tcp-%d", &port); err == nil {
			return int32(port)
		}
	}
	return 0
}
