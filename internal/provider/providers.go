package provider

import (
	"context"
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

var (
	GVRGatewayClass = schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gatewayclasses"}
	GVRGateway      = schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"}
	GVRHTTPRoute    = schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "httproutes"}
	GVRTCPRoute     = schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1alpha2", Resource: "tcproutes"}
)

// RouteSpec defines an infrastructure-agnostic external route request (HTTP domain or TCP port)
// strictly provisioned via Kubernetes Gateway API (GatewayClass -> Gateway -> HTTPRoute / TCPRoute).
type RouteSpec struct {
	Protocol         string // http | tcp
	Namespace        string
	Name             string
	Host             string // For HTTPRoute
	HTTPPort         int32  // Gateway HTTP listener port (default 80; if != 80 appended to accessUrl)
	TCPPort          int32  // For TCPRoute (synced to Gateway listener tcp-<port>)
	PublicHost       string // Cluster public IP/host for TCP accessUrl
	ServiceName      string
	ServicePort      int32
	GatewayClassName string
	GatewayName      string
	GatewayNamespace string
	Labels           map[string]string
}

type RouteResult struct {
	ProviderName  string
	ResourceKind  string // HTTPRoute | TCPRoute
	ResourceName  string
	Host          string
	AllocatedPort int
	AccessURL     string
}

type RouteProvider interface {
	Name() string
	SupportsTCP() bool
	ProvisionRoute(ctx context.Context, cfg *rest.Config, cs *kubernetes.Clientset, spec RouteSpec) (*RouteResult, error)
	DeleteRoute(ctx context.Context, cfg *rest.Config, protocol, namespace, name string) error
}

// StorageSpec defines an infrastructure-agnostic storage allocation request.
type StorageSpec struct {
	Namespace    string
	ClaimName    string
	Size         string
	StorageClass string
	StaticPVName string
	Labels       map[string]string
}

type StorageResult struct {
	ProviderName string
	ClaimName    string
	StorageClass string
	StaticPVName string
}

type StorageProvider interface {
	Name() string
	ProvisionStorage(ctx context.Context, cs *kubernetes.Clientset, spec StorageSpec) (*StorageResult, error)
}

// --- Pure Kubernetes Gateway API Route Provider (ZERO legacy Ingress fallback!) ---

type GatewayAPIRouteProvider struct {
	providerName        string
	defaultGatewayClass string
}

func NewGatewayAPIRouteProvider(name, defaultGatewayClass string) *GatewayAPIRouteProvider {
	return &GatewayAPIRouteProvider{
		providerName:        name,
		defaultGatewayClass: defaultGatewayClass,
	}
}

func (p *GatewayAPIRouteProvider) Name() string      { return p.providerName }
func (p *GatewayAPIRouteProvider) SupportsTCP() bool { return true }

// EnsureGateway guarantees the cluster Gateway exists with cross-namespace allowedRoutes (from: All),
// configures its HTTP listener port (default 80, customizable e.g. 8081 for non-80 clouds),
// and when tcpPort > 0 ensures a matching TCP listener (`tcp-<port>`) is present on spec.listeners.
func EnsureGateway(ctx context.Context, cfg *rest.Config, cs *kubernetes.Clientset, gwNS, gwName, gwClass string, tcpPort int32, httpPortOpt ...int32) error {
	if gwNS == "" {
		gwNS = "kubeberth-system"
	}
	if gwName == "" {
		gwName = "kubeberth-gateway"
	}
	httpPort := int32(80)
	if len(httpPortOpt) > 0 && httpPortOpt[0] > 0 {
		httpPort = httpPortOpt[0]
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return fmt.Errorf("create dynamic client: %w", err)
	}

	// Ensure Gateway namespace exists
	if _, err := cs.CoreV1().Namespaces().Get(ctx, gwNS, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		_, _ = cs.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: gwNS, Labels: map[string]string{"kubeberth.io/managed-by": "kubeberth"}},
		}, metav1.CreateOptions{})
	}

	// Resolve GatewayClass if not specified: pick first existing GatewayClass in cluster or fallback default
	if gwClass == "" {
		if gcs, err := dyn.Resource(GVRGatewayClass).List(ctx, metav1.ListOptions{}); err == nil && len(gcs.Items) > 0 {
			gwClass = gcs.Items[0].GetName()
		}
	}
	if gwClass == "" {
		gwClass = "kubeberth"
	}

	existing, err := dyn.Resource(GVRGateway).Namespace(gwNS).Get(ctx, gwName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		listeners := []any{
			map[string]any{
				"name":     "http",
				"protocol": "HTTP",
				"port":     int64(httpPort),
				"allowedRoutes": map[string]any{
					"namespaces": map[string]any{"from": "All"},
				},
			},
		}
		if tcpPort > 0 {
			listeners = append(listeners, tcpListenerObj(tcpPort))
		}
		gwObj := &unstructured.Unstructured{
			Object: map[string]any{
				"apiVersion": "gateway.networking.k8s.io/v1",
				"kind":       "Gateway",
				"metadata": map[string]any{
					"name":      gwName,
					"namespace": gwNS,
					"labels":    map[string]any{"kubeberth.io/managed-by": "kubeberth"},
				},
				"spec": map[string]any{
					"gatewayClassName": gwClass,
					"listeners":        listeners,
				},
			},
		}
		_, err = dyn.Resource(GVRGateway).Namespace(gwNS).Create(ctx, gwObj, metav1.CreateOptions{})
		if err != nil {
			return fmt.Errorf("create Gateway %s/%s (ensure Gateway API v1 CRDs are installed): %w", gwNS, gwName, err)
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("get Gateway %s/%s (ensure Gateway API v1 CRDs are installed): %w", gwNS, gwName, err)
	}

	// Sync HTTP listener port if explicitly customized and ensure requested TCP listener exists.
	spec, _ := existing.Object["spec"].(map[string]any)
	if spec == nil {
		spec = map[string]any{}
		existing.Object["spec"] = spec
	}
	listeners, _ := spec["listeners"].([]any)
	changed := false
	if len(httpPortOpt) > 0 && httpPortOpt[0] > 0 {
		httpFound := false
		for _, item := range listeners {
			if m, ok := item.(map[string]any); ok && m["name"] == "http" {
				httpFound = true
				var curPort int64
				switch pv := m["port"].(type) {
				case int64:
					curPort = pv
				case float64:
					curPort = int64(pv)
				}
				if curPort != int64(httpPort) {
					m["port"] = int64(httpPort)
					changed = true
				}
			}
		}
		if !httpFound {
			listeners = append([]any{map[string]any{
				"name":     "http",
				"protocol": "HTTP",
				"port":     int64(httpPort),
				"allowedRoutes": map[string]any{
					"namespaces": map[string]any{"from": "All"},
				},
			}}, listeners...)
			changed = true
		}
	}
	if tcpPort > 0 {
		targetName := fmt.Sprintf("tcp-%d", tcpPort)
		found := false
		for _, item := range listeners {
			if m, ok := item.(map[string]any); ok {
				if m["name"] == targetName {
					found = true
					break
				}
			}
		}
		if !found {
			listeners = append(listeners, tcpListenerObj(tcpPort))
			changed = true
		}
	}
	if changed {
		spec["listeners"] = listeners
		if _, err := dyn.Resource(GVRGateway).Namespace(gwNS).Update(ctx, existing, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update listeners on Gateway %s/%s: %w", gwNS, gwName, err)
		}
	}
	return nil
}

func tcpListenerObj(port int32) map[string]any {
	return map[string]any{
		"name":     fmt.Sprintf("tcp-%d", port),
		"protocol": "TCP",
		"port":     int64(port),
		"allowedRoutes": map[string]any{
			"namespaces": map[string]any{"from": "All"},
		},
	}
}

func (p *GatewayAPIRouteProvider) ProvisionRoute(ctx context.Context, cfg *rest.Config, cs *kubernetes.Clientset, spec RouteSpec) (*RouteResult, error) {
	proto := strings.ToLower(strings.TrimSpace(spec.Protocol))
	if proto == "" {
		proto = "http"
	}

	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("create dynamic client: %w", err)
	}

	gwName := strings.TrimSpace(spec.GatewayName)
	if gwName == "" {
		gwName = "kubeberth-gateway"
	}
	gwNS := strings.TrimSpace(spec.GatewayNamespace)
	if gwNS == "" {
		gwNS = "kubeberth-system"
	}
	gwClass := strings.TrimSpace(spec.GatewayClassName)
	if gwClass == "" {
		gwClass = p.defaultGatewayClass
	}

	var tcpPort int32
	if proto == "tcp" {
		tcpPort = spec.TCPPort
	}
	httpPort := spec.HTTPPort
	if httpPort <= 0 {
		httpPort = 80
	}
	if err := EnsureGateway(ctx, cfg, cs, gwNS, gwName, gwClass, tcpPort, httpPort); err != nil {
		return nil, err
	}

	labels := map[string]any{
		"kubeberth.io/managed-by": "kubeberth",
		"kubeberth.io/gateway":    p.providerName,
	}
	for k, v := range spec.Labels {
		labels[k] = v
	}

	if proto == "tcp" {
		parentRef := map[string]any{
			"name":      gwName,
			"namespace": gwNS,
		}
		if spec.TCPPort > 0 {
			parentRef["sectionName"] = fmt.Sprintf("tcp-%d", spec.TCPPort)
		}
		obj := &unstructured.Unstructured{
			Object: map[string]any{
				"apiVersion": "gateway.networking.k8s.io/v1alpha2",
				"kind":       "TCPRoute",
				"metadata": map[string]any{
					"name":      spec.Name,
					"namespace": spec.Namespace,
					"labels":    labels,
				},
				"spec": map[string]any{
					"parentRefs": []any{parentRef},
					"rules": []any{
						map[string]any{
							"backendRefs": []any{
								map[string]any{
									"name": spec.ServiceName,
									"port": int64(spec.ServicePort),
								},
							},
						},
					},
				},
			},
		}
		if err := upsertUnstructured(ctx, dyn, GVRTCPRoute, spec.Namespace, spec.Name, obj); err != nil {
			return nil, fmt.Errorf("Gateway API TCPRoute failed (requires Experimental gateway.networking.k8s.io/v1alpha2 TCPRoute CRD): %w", err)
		}
		accessURL := fmt.Sprintf("tcp://:%d", spec.TCPPort)
		if spec.PublicHost != "" && spec.TCPPort > 0 {
			accessURL = fmt.Sprintf("tcp://%s:%d", spec.PublicHost, spec.TCPPort)
		}
		return &RouteResult{
			ProviderName:  p.providerName,
			ResourceKind:  "TCPRoute",
			ResourceName:  spec.Name,
			AllocatedPort: int(spec.TCPPort),
			AccessURL:     accessURL,
		}, nil
	}

	// Strictly provision Gateway API v1 HTTPRoute — NEVER fall back to legacy Ingress!
	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "HTTPRoute",
			"metadata": map[string]any{
				"name":      spec.Name,
				"namespace": spec.Namespace,
				"labels":    labels,
			},
			"spec": map[string]any{
				"parentRefs": []any{
					map[string]any{
						"name":      gwName,
						"namespace": gwNS,
					},
				},
				"hostnames": []any{spec.Host},
				"rules": []any{
					map[string]any{
						"matches": []any{
							map[string]any{
								"path": map[string]any{
									"type":  "PathPrefix",
									"value": "/",
								},
							},
						},
						"backendRefs": []any{
							map[string]any{
								"name": spec.ServiceName,
								"port": int64(spec.ServicePort),
							},
						},
					},
				},
			},
		},
	}
	if err := upsertUnstructured(ctx, dyn, GVRHTTPRoute, spec.Namespace, spec.Name, obj); err != nil {
		return nil, fmt.Errorf("Gateway API HTTPRoute failed (install Gateway API v1 CRDs and a Gateway controller first — legacy Ingress fallback is disabled): %w", err)
	}
	accessURL := "http://" + spec.Host
	if httpPort > 0 && httpPort != 80 {
		accessURL = fmt.Sprintf("http://%s:%d", spec.Host, httpPort)
	}
	return &RouteResult{
		ProviderName: p.providerName,
		ResourceKind: "HTTPRoute",
		ResourceName: spec.Name,
		Host:         spec.Host,
		AccessURL:    accessURL,
	}, nil
}

func (p *GatewayAPIRouteProvider) DeleteRoute(ctx context.Context, cfg *rest.Config, protocol, namespace, name string) error {
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return err
	}
	gvr := GVRHTTPRoute
	if strings.EqualFold(protocol, "tcp") {
		gvr = GVRTCPRoute
	}
	err = dyn.Resource(gvr).Namespace(namespace).Delete(ctx, name, metav1.DeleteOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

// RemoveGatewayTCPListener removes an expired/deleted tcp-<port> listener from the Gateway so ports don't leak.
func RemoveGatewayTCPListener(ctx context.Context, cfg *rest.Config, gwNS, gwName string, tcpPort int32) error {
	if tcpPort <= 0 {
		return nil
	}
	if gwNS == "" {
		gwNS = "kubeberth-system"
	}
	if gwName == "" {
		gwName = "kubeberth-gateway"
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return err
	}
	existing, err := dyn.Resource(GVRGateway).Namespace(gwNS).Get(ctx, gwName, metav1.GetOptions{})
	if err != nil {
		return nil
	}
	spec, _ := existing.Object["spec"].(map[string]any)
	listeners, _ := spec["listeners"].([]any)
	target := fmt.Sprintf("tcp-%d", tcpPort)
	filtered := make([]any, 0, len(listeners))
	removed := false
	for _, item := range listeners {
		if m, ok := item.(map[string]any); ok && m["name"] == target {
			removed = true
			continue
		}
		filtered = append(filtered, item)
	}
	if !removed || len(filtered) == 0 {
		return nil
	}
	spec["listeners"] = filtered
	_, err = dyn.Resource(GVRGateway).Namespace(gwNS).Update(ctx, existing, metav1.UpdateOptions{})
	return err
}

func upsertUnstructured(ctx context.Context, dyn dynamic.Interface, gvr schema.GroupVersionResource, ns, name string, obj *unstructured.Unstructured) error {
	existing, err := dyn.Resource(gvr).Namespace(ns).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		_, err = dyn.Resource(gvr).Namespace(ns).Create(ctx, obj, metav1.CreateOptions{})
		return err
	}
	if err != nil {
		return err
	}
	obj.SetResourceVersion(existing.GetResourceVersion())
	_, err = dyn.Resource(gvr).Namespace(ns).Update(ctx, obj, metav1.UpdateOptions{})
	return err
}

// --- Built-in Storage Provider (Dynamic SC + Static PV Binding) ---

type K8sPVCStorageProvider struct{}

func (p *K8sPVCStorageProvider) Name() string { return "k8s-pvc" }

func (p *K8sPVCStorageProvider) ProvisionStorage(ctx context.Context, cs *kubernetes.Clientset, spec StorageSpec) (*StorageResult, error) {
	qty, err := resource.ParseQuantity(spec.Size)
	if err != nil {
		return nil, fmt.Errorf("invalid storage size %q: %w", spec.Size, err)
	}
	labels := map[string]string{"kubeberth.io/managed-by": "kubeberth"}
	for k, v := range spec.Labels {
		labels[k] = v
	}
	pvcSpec := corev1.PersistentVolumeClaimSpec{
		AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
		Resources: corev1.VolumeResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceStorage: qty},
		},
	}
	if spec.StaticPVName != "" {
		pvcSpec.VolumeName = spec.StaticPVName
		if spec.StorageClass != "" {
			sc := spec.StorageClass
			pvcSpec.StorageClassName = &sc
		}
	} else if spec.StorageClass != "" {
		sc := spec.StorageClass
		pvcSpec.StorageClassName = &sc
	}

	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      spec.ClaimName,
			Namespace: spec.Namespace,
			Labels:    labels,
		},
		Spec: pvcSpec,
	}
	if _, err := cs.CoreV1().PersistentVolumeClaims(spec.Namespace).Create(ctx, pvc, metav1.CreateOptions{}); err != nil {
		if !apierrors.IsAlreadyExists(err) {
			return nil, fmt.Errorf("create pvc %s: %w", spec.ClaimName, err)
		}
	}
	return &StorageResult{
		ProviderName: p.Name(),
		ClaimName:    spec.ClaimName,
		StorageClass: spec.StorageClass,
		StaticPVName: spec.StaticPVName,
	}, nil
}

// Registry holds pure Gateway API Route providers & Storage providers.
type Registry struct {
	routeProviders   map[string]RouteProvider
	storageProviders map[string]StorageProvider
}

func NewRegistry() *Registry {
	r := &Registry{
		routeProviders:   map[string]RouteProvider{},
		storageProviders: map[string]StorageProvider{},
	}
	// Pure Kubernetes Gateway API ecosystem adapters (ZERO legacy Ingress!)
	r.RegisterRouteProvider(NewGatewayAPIRouteProvider("gateway-api", ""))
	r.RegisterRouteProvider(NewGatewayAPIRouteProvider("envoy-gateway", "eg"))
	r.RegisterRouteProvider(NewGatewayAPIRouteProvider("kong", "kong"))
	r.RegisterRouteProvider(NewGatewayAPIRouteProvider("istio", "istio"))
	r.RegisterRouteProvider(NewGatewayAPIRouteProvider("traefik", "traefik"))

	r.RegisterStorageProvider(&K8sPVCStorageProvider{})
	return r
}

func (r *Registry) RegisterRouteProvider(p RouteProvider)     { r.routeProviders[p.Name()] = p }
func (r *Registry) RegisterStorageProvider(p StorageProvider) { r.storageProviders[p.Name()] = p }

func (r *Registry) GetRouteProvider(name string) RouteProvider {
	if p, ok := r.routeProviders[name]; ok {
		return p
	}
	return r.routeProviders["gateway-api"]
}

func (r *Registry) GetStorageProvider(name string) StorageProvider {
	if p, ok := r.storageProviders[name]; ok {
		return p
	}
	return r.storageProviders["k8s-pvc"]
}
