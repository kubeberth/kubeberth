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

const (
	BuiltinTraefikGatewayClass      = "kubeberth-traefik"
	BuiltinTraefikHTTPListenerPort  = int32(8000)
	defaultGatewayNamespace         = "kubeberth-system"
	defaultGatewayName              = "kubeberth-gateway"
)

// EnsureGateway guarantees the cluster Gateway exists with cross-namespace allowedRoutes (from: All),
// configures its HTTP listener port (default 80, or 8000 for built-in kubeberth-traefik; customizable e.g. 8081),
// and when tcpPort > 0 ensures a matching TCP listener (`tcp-<port>`) is present on spec.listeners.
func EnsureGateway(ctx context.Context, cfg *rest.Config, cs *kubernetes.Clientset, gwNS, gwName, gwClass string, tcpPort int32, httpPortOpt ...int32) error {
	var requestedHTTPPort int32
	if len(httpPortOpt) > 0 && httpPortOpt[0] > 0 {
		requestedHTTPPort = httpPortOpt[0]
	}
	_, _, err := ensureGatewayResolved(ctx, cfg, cs, gwNS, gwName, strings.TrimSpace(gwClass), "", tcpPort, requestedHTTPPort, true)
	return err
}

func ensureGatewayResolved(
	ctx context.Context,
	cfg *rest.Config,
	cs *kubernetes.Clientset,
	gwNS, gwName, explicitClass, defaultClass string,
	tcpPort, requestedHTTPPort int32,
	syncHTTPListener bool,
) (effectiveClass string, effectiveHTTPPort int32, err error) {
	if gwNS == "" {
		gwNS = defaultGatewayNamespace
	}
	if gwName == "" {
		gwName = defaultGatewayName
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return "", 0, fmt.Errorf("create dynamic client: %w", err)
	}

	// Ensure Gateway namespace exists (best-effort when creating/ensuring).
	if _, err := cs.CoreV1().Namespaces().Get(ctx, gwNS, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		_, _ = cs.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: gwNS, Labels: map[string]string{"kubeberth.io/managed-by": "kubeberth"}},
		}, metav1.CreateOptions{})
	}

	// Always inspect an existing named Gateway BEFORE listing GatewayClasses so we never
	// make unnecessary list calls, arbitrarily pick a class, or overwrite an external Gateway.
	existing, err := dyn.Resource(GVRGateway).Namespace(gwNS).Get(ctx, gwName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		resolvedClass := strings.TrimSpace(explicitClass)
		if resolvedClass == "" {
			resolvedClass = strings.TrimSpace(defaultClass)
		}
		if resolvedClass == "" {
			resolvedClass, err = resolveSingleGatewayClass(ctx, dyn)
			if err != nil {
				return "", 0, err
			}
		}
		httpPort := requestedHTTPPort
		if resolvedClass == BuiltinTraefikGatewayClass && (httpPort <= 0 || httpPort == 80) {
			httpPort = BuiltinTraefikHTTPListenerPort
		} else if httpPort <= 0 {
			httpPort = 80
		}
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
					"gatewayClassName": resolvedClass,
					"listeners":        listeners,
				},
			},
		}
		_, err = dyn.Resource(GVRGateway).Namespace(gwNS).Create(ctx, gwObj, metav1.CreateOptions{})
		if err != nil {
			return "", 0, fmt.Errorf("create Gateway %s/%s (ensure Gateway API v1 CRDs are installed): %w", gwNS, gwName, err)
		}
		return resolvedClass, httpPort, nil
	}
	if err != nil {
		return "", 0, fmt.Errorf("get Gateway %s/%s (ensure Gateway API v1 CRDs are installed): %w", gwNS, gwName, err)
	}

	spec, _ := existing.Object["spec"].(map[string]any)
	if spec == nil {
		spec = map[string]any{}
		existing.Object["spec"] = spec
	}
	existingClass, _ := spec["gatewayClassName"].(string)
	existingClass = strings.TrimSpace(existingClass)
	if explicitClass != "" && existingClass != "" && existingClass != explicitClass {
		return "", 0, fmt.Errorf("existing Gateway %s/%s uses gatewayClassName %q, which does not match requested %q; refusing to modify existing Gateway", gwNS, gwName, existingClass, explicitClass)
	}
	effectiveClass = existingClass
	if effectiveClass == "" {
		effectiveClass = explicitClass
	}

	listeners, _ := spec["listeners"].([]any)
	existingHTTPPort, httpFound := findHTTPListenerPort(listeners)
	effectiveHTTPPort = existingHTTPPort

	// Never mutate listeners on an externally managed Gateway.
	if !isKubeBerthManaged(existing) {
		return effectiveClass, effectiveHTTPPort, nil
	}

	changed := false
	if syncHTTPListener && requestedHTTPPort > 0 {
		targetPort := requestedHTTPPort
		// Preserve built-in kubeberth-traefik's internal 8000 listener when legacy configs pass default 80.
		if effectiveClass == BuiltinTraefikGatewayClass && existingHTTPPort == BuiltinTraefikHTTPListenerPort && requestedHTTPPort == 80 {
			targetPort = BuiltinTraefikHTTPListenerPort
		}
		if httpFound {
			for _, item := range listeners {
				if m, ok := item.(map[string]any); ok && m["name"] == "http" {
					curPort := listenerPortInt32(m["port"])
					if curPort != targetPort {
						m["port"] = int64(targetPort)
						changed = true
					}
					effectiveHTTPPort = targetPort
					break
				}
			}
		} else {
			listeners = append([]any{map[string]any{
				"name":     "http",
				"protocol": "HTTP",
				"port":     int64(targetPort),
				"allowedRoutes": map[string]any{
					"namespaces": map[string]any{"from": "All"},
				},
			}}, listeners...)
			effectiveHTTPPort = targetPort
			changed = true
		}
	}
	if tcpPort > 0 {
		targetName := fmt.Sprintf("tcp-%d", tcpPort)
		found := false
		for _, item := range listeners {
			if m, ok := item.(map[string]any); ok && m["name"] == targetName {
				found = true
				break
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
			return "", 0, fmt.Errorf("update listeners on Gateway %s/%s: %w", gwNS, gwName, err)
		}
	}
	return effectiveClass, effectiveHTTPPort, nil
}

func resolveSingleGatewayClass(ctx context.Context, dyn dynamic.Interface) (string, error) {
	gcs, err := dyn.Resource(GVRGatewayClass).List(ctx, metav1.ListOptions{})
	if err != nil {
		return "", fmt.Errorf("list GatewayClasses (specify gatewayClassName explicitly): %w", err)
	}
	switch len(gcs.Items) {
	case 0:
		return "", fmt.Errorf("no GatewayClass found in cluster; install a Gateway controller or specify gatewayClassName explicitly")
	case 1:
		return gcs.Items[0].GetName(), nil
	default:
		names := make([]string, 0, len(gcs.Items))
		for _, gc := range gcs.Items {
			names = append(names, gc.GetName())
		}
		return "", fmt.Errorf("multiple GatewayClasses found (%s); specify gatewayClassName explicitly instead of picking one arbitrarily", strings.Join(names, ", "))
	}
}

func isKubeBerthManaged(obj *unstructured.Unstructured) bool {
	if obj == nil {
		return false
	}
	return obj.GetLabels()["kubeberth.io/managed-by"] == "kubeberth"
}

func listenerPortInt32(raw any) int32 {
	switch pv := raw.(type) {
	case int64:
		return int32(pv)
	case int32:
		return pv
	case int:
		return int32(pv)
	case float64:
		return int32(pv)
	default:
		return 0
	}
}

func findHTTPListenerPort(listeners []any) (int32, bool) {
	for _, item := range listeners {
		if m, ok := item.(map[string]any); ok && m["name"] == "http" {
			return listenerPortInt32(m["port"]), true
		}
	}
	for _, item := range listeners {
		if m, ok := item.(map[string]any); ok {
			if proto, ok := m["protocol"].(string); ok && strings.EqualFold(proto, "HTTP") {
				return listenerPortInt32(m["port"]), true
			}
		}
	}
	return 0, false
}

// resolveExternalHTTPPort returns the external access port for HTTPRoute access URLs.
// Only the explicitly identified built-in kubeberth-traefik package maps internal listener 8000
// to external Service port 80; externally managed Traefik, Envoy, and custom ports keep their port.
func resolveExternalHTTPPort(gwClass string, listenerPort, configuredPort int32) int32 {
	port := listenerPort
	if port <= 0 {
		port = configuredPort
	}
	if port <= 0 {
		port = 80
	}
	if strings.TrimSpace(gwClass) == BuiltinTraefikGatewayClass && port == BuiltinTraefikHTTPListenerPort {
		if configuredPort > 0 && configuredPort != 80 && configuredPort != BuiltinTraefikHTTPListenerPort {
			return configuredPort
		}
		return 80
	}
	return port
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
		gwName = defaultGatewayName
	}
	gwNS := strings.TrimSpace(spec.GatewayNamespace)
	if gwNS == "" {
		gwNS = defaultGatewayNamespace
	}
	explicitClass := strings.TrimSpace(spec.GatewayClassName)

	var tcpPort int32
	if proto == "tcp" {
		tcpPort = spec.TCPPort
	}
	effectiveClass, effectiveHTTPPort, err := ensureGatewayResolved(
		ctx, cfg, cs, gwNS, gwName, explicitClass, p.defaultGatewayClass, tcpPort, spec.HTTPPort, false,
	)
	if err != nil {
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
	accessPort := resolveExternalHTTPPort(effectiveClass, effectiveHTTPPort, spec.HTTPPort)
	if accessPort > 0 && accessPort != 80 {
		accessURL = fmt.Sprintf("http://%s:%d", spec.Host, accessPort)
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
