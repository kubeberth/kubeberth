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
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
)

type GatewayAdapterStatus struct {
	ID              string   `json:"id"` // gateway-api | envoy-gateway | kong | istio | traefik
	Name            string   `json:"name"`
	Category        string   `json:"category"` // gateway-api
	SupportsHTTP    bool     `json:"supportsHttp"`
	SupportsTCP     bool     `json:"supportsTcp"`
	HTTPRouteReady  bool     `json:"httpRouteReady"`            // gateway.networking.k8s.io/v1 HTTPRoute CRD present
	TCPRouteReady   bool     `json:"tcpRouteReady"`             // gateway.networking.k8s.io/v1 or v1alpha2 TCPRoute CRD served
	TCPRouteVersion string   `json:"tcpRouteVersion,omitempty"` // served version: v1 (preferred) | v1alpha2
	Detected        bool     `json:"detected"`
	APIDetected     bool     `json:"apiDetected"`
	ControllerReady bool     `json:"controllerReady"`
	EntrypointReady bool     `json:"entrypointReady"`
	Active          bool     `json:"active"`
	DetectedDetail  string   `json:"detectedDetail,omitempty"`
	GatewayClasses  []string `json:"gatewayClasses,omitempty"`
	AcceptedClasses []string `json:"acceptedClasses,omitempty"`
	Gateways        []string `json:"gateways,omitempty"`
	ReadyGateways   []string `json:"readyGateways,omitempty"`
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
// HTTPRoute v1 GA vs TCPRoute v1alpha2 Experimental), GatewayClasses, and Gateways,
// clearly distinguishing API presence from an Accepted controller and usable Gateway entrypoints.
func (m *Manager) DetectClusterGateways(ctx context.Context, c *store.Cluster) ([]GatewayAdapterStatus, []string, []string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, nil, nil, err
	}
	var dyn dynamic.Interface
	if cc.RestConfig != nil {
		if d, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
			dyn = d
		}
	}
	return detectGatewaysWithClients(ctx, cc.Clientset.Discovery(), dyn, c.PoolConfig.GatewayPlugin)
}

var gvrCustomResourceDefinitions = schema.GroupVersionResource{
	Group:    "apiextensions.k8s.io",
	Version:  "v1",
	Resource: "customresourcedefinitions",
}

// DetectGatewayAPIVersion reads the installed Gateway API CRD bundle-version annotation
// with a single bounded read-only LIST call. Returns "" if absent, unreadable, mixed, or
// invalid — never infers version from HTTPRoute apiVersion and never contacts external networks.
func (m *Manager) DetectGatewayAPIVersion(ctx context.Context, c *store.Cluster) string {
	cc, err := m.GetClient(c)
	if err != nil || cc == nil || cc.RestConfig == nil {
		return ""
	}
	dyn, err := dynamic.NewForConfig(cc.RestConfig)
	if err != nil {
		return ""
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return detectGatewayAPIVersionWithDynamic(probeCtx, dyn)
}

func detectGatewayAPIVersionWithDynamic(ctx context.Context, dyn dynamic.Interface) string {
	if dyn == nil {
		return ""
	}
	list, err := dyn.Resource(gvrCustomResourceDefinitions).List(ctx, metav1.ListOptions{})
	if err != nil || list == nil {
		return ""
	}
	var seen string
	for _, crd := range list.Items {
		group, _, _ := extractNestedString(crd.Object, "spec", "group")
		if group != "gateway.networking.k8s.io" {
			continue
		}
		ann := crd.GetAnnotations()
		ver := strings.TrimSpace(ann["gateway.networking.k8s.io/bundle-version"])
		if ver == "" {
			// Mixed/missing annotation: do not guess.
			return ""
		}
		if seen == "" {
			seen = ver
		} else if seen != ver {
			// Mixed bundle versions across Gateway API CRDs: report unconfirmed.
			return ""
		}
	}
	return seen
}

func detectGatewaysWithClients(ctx context.Context, disc discovery.DiscoveryInterface, dyn dynamic.Interface, active string) ([]GatewayAdapterStatus, []string, []string, error) {
	var hasHTTPRoute, hasTCPRoute, hasEnvoyCRD, hasKongCRD, hasIstioCRD, hasTraefikCRD bool
	var tcpRouteVersion string

	if disc != nil {
		if resList, err := disc.ServerResourcesForGroupVersion("gateway.networking.k8s.io/v1"); err == nil && resList != nil {
			for _, r := range resList.APIResources {
				switch r.Name {
				case "httproutes":
					hasHTTPRoute = true
				case "tcproutes":
					hasTCPRoute = true
					tcpRouteVersion = "v1"
				}
			}
		}
		if tcpRouteVersion == "" {
			if resList, err := disc.ServerResourcesForGroupVersion("gateway.networking.k8s.io/v1alpha2"); err == nil && resList != nil {
				for _, r := range resList.APIResources {
					if r.Name == "tcproutes" {
						hasTCPRoute = true
						tcpRouteVersion = "v1alpha2"
						break
					}
				}
			}
		}
		if groups, err := disc.ServerGroups(); err == nil && groups != nil {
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
	}

	var allClasses, allGateways []string
	var acceptedClasses, readyGateways []string
	var envoyClasses, kongClasses, istioClasses, traefikClasses []string
	var envoyAccepted, kongAccepted, istioAccepted, traefikAccepted []string
	var envoyGateways, kongGateways, istioGateways, traefikGateways []string
	var envoyReadyGWs, kongReadyGWs, istioReadyGWs, traefikReadyGWs []string

	classProvider := map[string]string{}
	acceptedClassSet := map[string]bool{}
	var genericControllers []string
	if hasHTTPRoute && dyn != nil {
		if gcs, err := dyn.Resource(provider.GVRGatewayClass).List(ctx, metav1.ListOptions{}); err == nil && gcs != nil {
			for _, gc := range gcs.Items {
				name := gc.GetName()
				allClasses = append(allClasses, name)
				accepted := isGatewayClassAccepted(gc.Object)
				if accepted {
					acceptedClasses = append(acceptedClasses, name)
					acceptedClassSet[name] = true
				}
				ctrlName, _, _ := extractNestedString(gc.Object, "spec", "controllerName")
				lowCtrl := strings.ToLower(strings.TrimSpace(ctrlName))
				switch {
				case strings.Contains(lowCtrl, "gateway.envoyproxy.io"):
					classProvider[name] = "envoy-gateway"
					envoyClasses = append(envoyClasses, name)
					if accepted {
						envoyAccepted = append(envoyAccepted, name)
					}
				case strings.Contains(lowCtrl, "konghq.com"):
					classProvider[name] = "kong"
					kongClasses = append(kongClasses, name)
					if accepted {
						kongAccepted = append(kongAccepted, name)
					}
				case strings.Contains(lowCtrl, "istio.io"):
					classProvider[name] = "istio"
					istioClasses = append(istioClasses, name)
					if accepted {
						istioAccepted = append(istioAccepted, name)
					}
				case strings.Contains(lowCtrl, "traefik.io"):
					classProvider[name] = "traefik"
					traefikClasses = append(traefikClasses, name)
					if accepted {
						traefikAccepted = append(traefikAccepted, name)
					}
				default:
					// Unrecognized controllers (including APISIX) stay on the generic standard Gateway API adapter.
					if lowCtrl != "" {
						genericControllers = append(genericControllers, name+"("+ctrlName+")")
					}
				}
			}
		}
		if gws, err := dyn.Resource(provider.GVRGateway).Namespace(metav1.NamespaceAll).List(ctx, metav1.ListOptions{}); err == nil && gws != nil {
			for _, gw := range gws.Items {
				ref := gw.GetNamespace() + "/" + gw.GetName()
				allGateways = append(allGateways, ref)
				ready := isGatewayEntrypointReady(gw.Object, acceptedClassSet)
				if ready {
					readyGateways = append(readyGateways, ref)
				}
				clsName, _, _ := extractNestedString(gw.Object, "spec", "gatewayClassName")
				switch classProvider[clsName] {
				case "envoy-gateway":
					envoyGateways = append(envoyGateways, ref)
					if ready {
						envoyReadyGWs = append(envoyReadyGWs, ref)
					}
				case "kong":
					kongGateways = append(kongGateways, ref)
					if ready {
						kongReadyGWs = append(kongReadyGWs, ref)
					}
				case "istio":
					istioGateways = append(istioGateways, ref)
					if ready {
						istioReadyGWs = append(istioReadyGWs, ref)
					}
				case "traefik":
					traefikGateways = append(traefikGateways, ref)
					if ready {
						traefikReadyGWs = append(traefikReadyGWs, ref)
					}
				}
			}
		}
	}

	envoyDetected := hasHTTPRoute && (hasEnvoyCRD || len(envoyClasses) > 0)
	kongDetected := hasHTTPRoute && (hasKongCRD || len(kongClasses) > 0)
	istioDetected := hasHTTPRoute && (hasIstioCRD || len(istioClasses) > 0)
	traefikDetected := hasHTTPRoute && (hasTraefikCRD || len(traefikClasses) > 0)

	stdBase := gatewayCRDDetail(hasHTTPRoute, hasTCPRoute, tcpRouteVersion, allClasses)
	if len(genericControllers) > 0 {
		if stdBase != "" {
			stdBase += " · "
		}
		stdBase += "Generic Gateway API classes: " + strings.Join(genericControllers, ", ")
	}
	stdDetail := gatewayAdapterDetail(stdBase, hasHTTPRoute, len(acceptedClasses) > 0, len(readyGateways) > 0)

	adapters := []GatewayAdapterStatus{
		{
			ID:              "gateway-api",
			Name:            "Kubernetes Gateway API (Standard)",
			Category:        "gateway-api",
			SupportsHTTP:    true,
			SupportsTCP:     true,
			HTTPRouteReady:  hasHTTPRoute,
			TCPRouteReady:   hasTCPRoute,
			TCPRouteVersion: tcpRouteVersion,
			Detected:        hasHTTPRoute,
			APIDetected:     hasHTTPRoute,
			ControllerReady: hasHTTPRoute && len(acceptedClasses) > 0,
			EntrypointReady: hasHTTPRoute && len(readyGateways) > 0,
			Active:          active == "gateway-api",
			GatewayClasses:  allClasses,
			AcceptedClasses: acceptedClasses,
			Gateways:        allGateways,
			ReadyGateways:   readyGateways,
			DetectedDetail:  stdDetail,
		},
		{
			ID:              "envoy-gateway",
			Name:            "Envoy Gateway",
			Category:        "gateway-api",
			SupportsHTTP:    true,
			SupportsTCP:     true,
			HTTPRouteReady:  hasHTTPRoute,
			TCPRouteReady:   hasTCPRoute,
			TCPRouteVersion: tcpRouteVersion,
			Detected:        envoyDetected,
			APIDetected:     envoyDetected,
			ControllerReady: envoyDetected && len(envoyAccepted) > 0,
			EntrypointReady: envoyDetected && len(envoyReadyGWs) > 0,
			Active:          active == "envoy-gateway",
			GatewayClasses:  envoyClasses,
			AcceptedClasses: envoyAccepted,
			Gateways:        envoyGateways,
			ReadyGateways:   envoyReadyGWs,
			DetectedDetail:  gatewayAdapterDetail(boolStr(envoyDetected, "Envoy GatewayClass / CRD detected"), envoyDetected, len(envoyAccepted) > 0, len(envoyReadyGWs) > 0),
		},
		{
			ID:              "kong",
			Name:            "Kong Gateway (Gateway API)",
			Category:        "gateway-api",
			SupportsHTTP:    true,
			SupportsTCP:     true,
			HTTPRouteReady:  hasHTTPRoute,
			TCPRouteReady:   hasTCPRoute,
			TCPRouteVersion: tcpRouteVersion,
			Detected:        kongDetected,
			APIDetected:     kongDetected,
			ControllerReady: kongDetected && len(kongAccepted) > 0,
			EntrypointReady: kongDetected && len(kongReadyGWs) > 0,
			Active:          active == "kong",
			GatewayClasses:  kongClasses,
			AcceptedClasses: kongAccepted,
			Gateways:        kongGateways,
			ReadyGateways:   kongReadyGWs,
			DetectedDetail:  gatewayAdapterDetail(boolStr(kongDetected, "Kong GatewayClass / CRD detected"), kongDetected, len(kongAccepted) > 0, len(kongReadyGWs) > 0),
		},
		{
			ID:              "istio",
			Name:            "Istio Gateway (Gateway API)",
			Category:        "gateway-api",
			SupportsHTTP:    true,
			SupportsTCP:     true,
			HTTPRouteReady:  hasHTTPRoute,
			TCPRouteReady:   hasTCPRoute,
			TCPRouteVersion: tcpRouteVersion,
			Detected:        istioDetected,
			APIDetected:     istioDetected,
			ControllerReady: istioDetected && len(istioAccepted) > 0,
			EntrypointReady: istioDetected && len(istioReadyGWs) > 0,
			Active:          active == "istio",
			GatewayClasses:  istioClasses,
			AcceptedClasses: istioAccepted,
			Gateways:        istioGateways,
			ReadyGateways:   istioReadyGWs,
			DetectedDetail:  gatewayAdapterDetail(boolStr(istioDetected, "Istio GatewayClass / CRD detected"), istioDetected, len(istioAccepted) > 0, len(istioReadyGWs) > 0),
		},
		{
			ID:              "traefik",
			Name:            "Traefik (Gateway API)",
			Category:        "gateway-api",
			SupportsHTTP:    true,
			SupportsTCP:     true,
			HTTPRouteReady:  hasHTTPRoute,
			TCPRouteReady:   hasTCPRoute,
			TCPRouteVersion: tcpRouteVersion,
			Detected:        traefikDetected,
			APIDetected:     traefikDetected,
			ControllerReady: traefikDetected && len(traefikAccepted) > 0,
			EntrypointReady: traefikDetected && len(traefikReadyGWs) > 0,
			Active:          active == "traefik",
			GatewayClasses:  traefikClasses,
			AcceptedClasses: traefikAccepted,
			Gateways:        traefikGateways,
			ReadyGateways:   traefikReadyGWs,
			DetectedDetail:  gatewayAdapterDetail(boolStr(traefikDetected, "Traefik GatewayClass / CRD detected"), traefikDetected, len(traefikAccepted) > 0, len(traefikReadyGWs) > 0),
		},
	}
	return adapters, allClasses, allGateways, nil
}

func objectGeneration(obj map[string]any) int64 {
	metaMap, ok := obj["metadata"].(map[string]any)
	if !ok {
		return 0
	}
	return anyToInt64(metaMap["generation"])
}

func anyToInt64(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case int:
		return int64(n)
	case float64:
		return int64(n)
	default:
		return 0
	}
}

func conditionTrueAtGeneration(conds []any, condType string, gen int64) bool {
	for _, c := range conds {
		cm, ok := c.(map[string]any)
		if !ok || cm["type"] != condType {
			continue
		}
		if cm["status"] != "True" {
			return false
		}
		if gen > 0 {
			obs := anyToInt64(cm["observedGeneration"])
			if obs != gen {
				return false
			}
		}
		return true
	}
	return false
}

func isGatewayEntrypointReady(obj map[string]any, acceptedClasses map[string]bool) bool {
	clsName, _, _ := extractNestedString(obj, "spec", "gatewayClassName")
	if clsName == "" || !acceptedClasses[clsName] {
		return false
	}
	statusMap, ok := obj["status"].(map[string]any)
	if !ok {
		return false
	}
	conds, ok := statusMap["conditions"].([]any)
	if !ok {
		return false
	}
	gen := objectGeneration(obj)
	if !conditionTrueAtGeneration(conds, "Accepted", gen) || !conditionTrueAtGeneration(conds, "Programmed", gen) {
		return false
	}

	// Collect HTTP/HTTPS listener names from spec.listeners.
	specMap, _ := obj["spec"].(map[string]any)
	specListeners, _ := specMap["listeners"].([]any)
	httpListeners := map[string]bool{}
	for _, l := range specListeners {
		lm, ok := l.(map[string]any)
		if !ok {
			continue
		}
		name, _ := lm["name"].(string)
		proto, _ := lm["protocol"].(string)
		up := strings.ToUpper(strings.TrimSpace(proto))
		if name != "" && (up == "HTTP" || up == "HTTPS") {
			httpListeners[name] = true
		}
	}
	if len(httpListeners) == 0 {
		return false
	}

	// Require at least one matching HTTP(S) listener to be Accepted=True & Programmed=True at latest generation.
	statusListeners, _ := statusMap["listeners"].([]any)
	if len(statusListeners) == 0 {
		return false
	}
	for _, sl := range statusListeners {
		slm, ok := sl.(map[string]any)
		if !ok {
			continue
		}
		name, _ := slm["name"].(string)
		if !httpListeners[name] {
			continue
		}
		lconds, _ := slm["conditions"].([]any)
		if conditionTrueAtGeneration(lconds, "Accepted", gen) && conditionTrueAtGeneration(lconds, "Programmed", gen) {
			return true
		}
	}
	return false
}

func gatewayAdapterDetail(base string, apiDetected, controllerReady, entrypointReady bool) string {
	if !apiDetected {
		return base
	}
	var suffix string
	switch {
	case entrypointReady:
		suffix = "Gateway Accepted+Programmed with HTTP(S) listener (data-plane reachability not probed)"
	case controllerReady:
		suffix = "controller Accepted (no Accepted+Programmed HTTP(S) Gateway listener yet)"
	default:
		suffix = "API detected (no Accepted GatewayClass controller running yet)"
	}
	if base == "" {
		return suffix
	}
	return base + " · " + suffix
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
	return conditionTrueAtGeneration(conds, "Accepted", objectGeneration(obj))
}

func gatewayCRDDetail(httpOK, tcpOK bool, tcpVersion string, classes []string) string {
	var parts []string
	if httpOK {
		parts = append(parts, "HTTPRoute v1")
	}
	if tcpOK {
		if tcpVersion != "" {
			parts = append(parts, "TCPRoute "+tcpVersion)
		} else {
			parts = append(parts, "TCPRoute")
		}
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
