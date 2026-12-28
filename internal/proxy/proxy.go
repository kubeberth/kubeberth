package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/yaml"
)

type Handler struct {
	store     store.Repository
	k8sMgr    *k8s.Manager
	registry  *ext.Registry
	publicURL string
}

func NewHandler(st store.Repository, k8sMgr *k8s.Manager, reg *ext.Registry, publicURL string) *Handler {
	return &Handler{
		store:     st,
		k8sMgr:    k8sMgr,
		registry:  reg,
		publicURL: strings.TrimRight(publicURL, "/"),
	}
}

func (h *Handler) resolveOpenAPIBase(r *http.Request) string {
	if h.publicURL != "" {
		return h.publicURL + "/openapi/v1"
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	if r.Host != "" {
		return fmt.Sprintf("%s://%s/openapi/v1", scheme, r.Host)
	}
	return "/openapi/v1"
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	clusterID := chi.URLParam(r, "clusterID")
	if clusterID == "" {
		writeK8sError(w, http.StatusBadRequest, "missing cluster id in proxy path")
		return
	}

	rawToken := ext.ExtractBearerToken(r)
	pathToken := chi.URLParam(r, "token")
	if rawToken == "" {
		rawToken = pathToken
	}
	if rawToken == "" {
		writeK8sError(w, http.StatusUnauthorized, "missing KubeBerth bearer token in kubeconfig")
		return
	}

	tok, err := h.store.GetKubeconfigTokenByHash(r.Context(), ext.HashToken(rawToken))
	if err != nil {
		writeK8sError(w, http.StatusUnauthorized, "invalid KubeBerth kubeconfig token")
		return
	}
	if tok == nil || tok.Revoked || !store.GrantMemberActive(r.Context(), h.store, tok) {
		writeK8sError(w, http.StatusUnauthorized, "this KubeBerth kubeconfig has been revoked")
		return
	}
	if tok.ExpiredAt(time.Now()) {
		writeK8sError(w, http.StatusUnauthorized, "this KubeBerth kubeconfig has expired")
		return
	}
	if tok.ClusterID != clusterID {
		writeK8sError(w, http.StatusForbidden, "kubeconfig token is not authorized for this cluster")
		return
	}

	cluster, err := h.store.GetCluster(r.Context(), clusterID)
	if err != nil {
		writeK8sError(w, http.StatusNotFound, "cluster not found")
		return
	}

	var space *store.Space
	if tok.SpaceID != "" {
		if sp, err := h.store.GetSpace(r.Context(), tok.SpaceID); err == nil {
			space = sp
		}
	}

	prefix := "/k8s-proxy/" + clusterID
	if pathToken != "" {
		prefix = "/k8s-proxy/" + clusterID + "/t/" + pathToken
	}
	k8sPath := strings.TrimPrefix(r.URL.Path, prefix)
	pathTaskID := ""
	if strings.HasPrefix(k8sPath, "/tasks/") {
		parts := strings.SplitN(strings.TrimPrefix(k8sPath, "/tasks/"), "/", 2)
		pathTaskID = parts[0]
		if !store.ValidTaskID(pathTaskID) {
			writeK8sError(w, http.StatusBadRequest, "invalid task identifier")
			return
		}
		k8sPath = "/"
		if len(parts) == 2 {
			k8sPath += parts[1]
		}
	}
	if k8sPath == "" {
		k8sPath = "/"
	}
	parsed := ParseK8sRequest(r.Method, k8sPath, r.URL.RawQuery)

	identity := &ext.Identity{
		UserID:      tok.MemberID,
		Username:    tok.Username,
		DisplayName: tok.DisplayName,
		TeamID:      tok.TeamID,
		TokenID:     tok.ID,
		TokenName:   tok.Name,
		ClusterID:   tok.ClusterID,
		SpaceID:     tok.SpaceID,
		Namespace:   tok.Namespace,
		Permissions: tok.Permissions,
	}

	pctx := &ext.ProxyRequestContext{
		Identity:    identity,
		ClusterID:   clusterID,
		Verb:        parsed.Verb,
		APIGroup:    parsed.APIGroup,
		APIVersion:  parsed.APIVersion,
		Resource:    parsed.Resource,
		Namespace:   parsed.Namespace,
		Name:        parsed.Name,
		Subresource: parsed.Subresource,
		RawPath:     k8sPath,
		RawQuery:    r.URL.RawQuery,
		UserAgent:   r.UserAgent(),
		RemoteAddr:  r.RemoteAddr,
	}

	taskID, taskErr := store.TaskIDFromRequest(r)
	if pathTaskID != "" {
		if taskID != "" && pathTaskID != taskID {
			taskErr = fmt.Errorf("conflicting task identifiers")
		}
		taskID = pathTaskID
	}
	pctx.TaskID = taskID
	if taskErr != nil {
		deny(w, h, pctx, parsed, start, http.StatusBadRequest, "invalid task identifier")
		return
	}

	// Defense-in-depth Space namespace & fine-grained permission guards.
	if !parsed.IsDiscovery {
		if tok.Namespace != "" {
			if parsed.Namespace != "" && parsed.Namespace != tok.Namespace {
				deny(w, h, pctx, parsed, start, http.StatusForbidden,
					fmt.Sprintf("KubeBerth guard: access scoped to space namespace %q, access to %q denied", tok.Namespace, parsed.Namespace))
				return
			}
			if parsed.Namespace == "" && parsed.Resource == "namespaces" && parsed.Name != tok.Namespace {
				deny(w, h, pctx, parsed, start, http.StatusForbidden,
					fmt.Sprintf("KubeBerth guard: access restricted to namespace %q", tok.Namespace))
				return
			}
		}

		if (parsed.Verb == "create" || parsed.Verb == "update" || parsed.Verb == "patch") && !tok.Permissions.AllowWrite {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, "KubeBerth guard: write operations are disabled for this grant")
			return
		}
		if parsed.Verb == "delete" && !tok.Permissions.AllowDelete {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, "KubeBerth guard: delete operations are disabled for this grant")
			return
		}
		if parsed.Verb == "exec" && !tok.Permissions.AllowExec {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, "KubeBerth guard: pod exec/attach is disabled for this grant")
			return
		}
		if parsed.Verb == "portforward" && !tok.Permissions.AllowPortForward {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, "KubeBerth guard: pod port-forward is disabled for this grant")
			return
		}
		if parsed.Resource == "secrets" && !tok.Permissions.AllowSecrets {
			deny(w, h, pctx, parsed, start, http.StatusForbidden,
				fmt.Sprintf("KubeBerth Secret Vault guard: direct Secret plaintext reads/writes are disabled to prevent credential leaks to external LLMs. Query available Secret names & keys via GET %s/secrets and reference them in your Pod env via valueFrom.secretKeyRef.", h.resolveOpenAPIBase(r)))
			return
		}
	}

	// Non-mutating read-only peek of request body for attribution + StrictGuardrails inspection.
	var peekedBody []byte
	isMutating := parsed.Verb == "create" || parsed.Verb == "update" || parsed.Verb == "patch"
	if isMutating && !parsed.IsExec && r.Body != nil {
		if bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024)); err == nil {
			peekedBody = bodyBytes
			r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
			if parsed.Verb == "create" && pctx.Name == "" && isStructuredContent(r.Header.Get("Content-Type")) {
				if name := extractMetadataName(bodyBytes, r.Header.Get("Content-Type")); name != "" {
					pctx.Name = name
				}
			}
		}
	}

	// A grant may predate a production binding or a team transfer. Resolve
	// authorization afresh before delegating anything to the cluster.
	if !store.GrantMatchesSpace(tok, space) {
		deny(w, h, pctx, parsed, start, http.StatusForbidden, "Space assignment changed. Ask the team owner to review the grant.")
		return
	}
	reasons, err := store.ProductionReasons(r.Context(), h.store, cluster, space)
	if err != nil {
		deny(w, h, pctx, parsed, start, http.StatusServiceUnavailable, "Cannot verify production protection. Retry after the control plane is available.")
		return
	}
	if len(reasons) > 0 || space.Frozen {
		if !parsed.IsDiscovery && (r.Method != http.MethodGet && r.Method != http.MethodHead || parsed.IsExec || parsed.Verb == "portforward" || parsed.Resource == "secrets") {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, "KubeBerth Production Lock: direct changes are restricted. Submit the tested version for release approval, or ask the team lead to request a production change in the console. Verify rollout after approval.")
			return
		}
		tok.Permissions = store.PermissionsFromPreset("readonly")
		pctx.Identity.Permissions = tok.Permissions
	}

	// Mandatory platform policy: unconditionally prohibit AI access from creating, updating,
	// patching, rewriting, or deleting Ingress / IngressClass resources (including subresources,
	// batch/collection operations, legacy API groups, and wrapped List payloads), even when
	// optional Space guardrails are disabled or the space record is missing.
	if !parsed.IsDiscovery {
		if msg := checkIngressWritePolicy(r.Method, parsed, peekedBody, r.Header.Get("Content-Type"), h.resolveOpenAPIBase(r)); msg != "" {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, msg)
			return
		}
	}

	// v0.2 Stateful Delete Guardrail: block DELETE on PVCs & StatefulSets to prevent accidental data loss.
	if space != nil && !parsed.IsDiscovery && parsed.Verb == "delete" {
		g := space.Guardrails
		if space.StrictGuardrails && !g.BlockDirectPVC && !g.BlockDirectExposure && !g.BlockHostPath && !g.BlockStatefulDelete {
			g.BlockDirectPVC = true
			g.BlockDirectExposure = true
			g.BlockHostPath = true
			g.BlockStatefulDelete = true
		}
		if g.BlockStatefulDelete && (parsed.Resource == "persistentvolumeclaims" || parsed.Resource == "statefulsets") {
			deny(w, h, pctx, parsed, start, http.StatusForbidden,
				fmt.Sprintf("KubeBerth guardrail: deleting stateful resource (%s/%s) via AI kubeconfig is blocked to prevent accidental data loss. Ask your cluster administrator if deletion is truly required.", parsed.Resource, parsed.Name))
			return
		}
	}

	// Per-resource Space Guardrails: block direct creation/mutation of cluster-shared infra resources
	// (PVC, Ingress/Gateway/HTTPRoute/TCPRoute, NodePort/LoadBalancer Service, hostPath) and guide AI to OpenAPI.
	if space != nil && !parsed.IsDiscovery && isMutating {
		g := space.Guardrails
		if space.StrictGuardrails && !g.BlockDirectPVC && !g.BlockDirectExposure && !g.BlockHostPath && !g.BlockStatefulDelete {
			g.BlockDirectPVC = true
			g.BlockDirectExposure = true
			g.BlockHostPath = true
			g.BlockStatefulDelete = true
		}
		if msg := checkSpaceGuardrails(g, parsed, peekedBody, r.Header.Get("Content-Type"), h.resolveOpenAPIBase(r)); msg != "" {
			deny(w, h, pctx, parsed, start, http.StatusForbidden, msg)
			return
		}
	}

	// Open Core & KBPlugin Webhook ProxyMiddleware hooks.
	if h.registry != nil {
		for _, mw := range h.registry.ProxyMiddlewares {
			if err := mw.BeforeProxy(r.Context(), pctx, r); err != nil {
				deny(w, h, pctx, parsed, start, http.StatusForbidden, fmt.Sprintf("blocked by policy %s: %v", mw.Name(), err))
				return
			}
		}
	}

	cc, err := h.k8sMgr.GetClient(cluster)
	if err != nil {
		writeK8sError(w, http.StatusBadGateway, fmt.Sprintf("cluster client error: %v", err))
		return
	}

	targetURL, err := url.Parse(cc.RestConfig.Host)
	if err != nil {
		writeK8sError(w, http.StatusBadGateway, "invalid upstream api server url")
		return
	}

	// v1.0 Per-Token Independent RBAC Isolation: ensure this token's dedicated K8s Role/RoleBinding
	// exists and impersonate its isolated principal so multiple tokens in the same Space never clash.
	if err := h.k8sMgr.EnsureTokenSpaceRBAC(r.Context(), cluster, tok.Namespace, tok.Username, tok.ID, tok.Permissions); err != nil {
		deny(w, h, pctx, parsed, start, http.StatusServiceUnavailable, "Unable to reconcile scoped permissions. Retry after an administrator checks the cluster connection.")
		return
	}

	impCfg := rest.CopyConfig(cc.RestConfig)
	impCfg.Impersonate = rest.ImpersonationConfig{
		UserName: k8s.ImpersonateTokenPrincipal(tok.Username, tok.ID),
		Groups: []string{
			"kubeberth:authenticated",
			"kubeberth:space:" + tok.Namespace,
		},
	}
	transport, err := rest.TransportFor(impCfg)
	if err != nil {
		writeK8sError(w, http.StatusBadGateway, fmt.Sprintf("build upstream transport: %v", err))
		return
	}

	// P0 Secret Vault Log Redaction: when an AI token reads Pod logs (`kubectl logs` / `logs -f`)
	// without explicit AllowSecrets, strip Accept-Encoding and stream-redact all Vault secret values!
	var logSecretVals []string
	if parsed.Resource == "pods" && parsed.Subresource == "log" && !tok.Permissions.AllowSecrets {
		logSecretVals = h.k8sMgr.CollectSpaceSecretValues(r.Context(), cluster, tok.Namespace)
	}

	rec := &statusRecorder{ResponseWriter: w, statusCode: http.StatusOK}
	rp := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(targetURL)
			pr.Out.URL.Path = singleJoiningSlash(targetURL.Path, k8sPath)
			pr.Out.URL.RawQuery = r.URL.RawQuery
			pr.Out.Host = targetURL.Host
			pr.Out.Header.Del("Authorization")
			pr.Out.Header.Del(store.TaskIDHeader)
			if len(logSecretVals) > 0 {
				pr.Out.Header.Del("Accept-Encoding")
			}
		},
		ErrorHandler: func(rw http.ResponseWriter, req *http.Request, proxyErr error) {
			rec.statusCode = http.StatusBadGateway
			writeK8sError(rw, http.StatusBadGateway, fmt.Sprintf("upstream kubernetes error: %v", proxyErr))
		},
	}
	if len(logSecretVals) > 0 {
		rp.ModifyResponse = func(resp *http.Response) error {
			if resp == nil || resp.Body == nil || resp.StatusCode >= 400 {
				return nil
			}
			resp.Header.Del("Content-Length")
			resp.ContentLength = -1
			resp.Body = NewRedactingReadCloser(resp.Body, logSecretVals)
			return nil
		}
	}

	rp.ServeHTTP(rec, r)

	pctx.StatusCode = rec.statusCode
	pctx.DurationMs = time.Since(start).Milliseconds()
	h.recordSideChannel(pctx, parsed, start)
}

func checkSpaceGuardrails(g store.SpaceGuardrails, parsed ParsedK8sRequest, body []byte, contentType, openAPIBase string) string {
	if msg := checkWorkloadConstraints(g, parsed, body, contentType); msg != "" {
		return msg
	}
	reqURL := openAPIBase + "/requests"
	switch parsed.Resource {
	case "persistentvolumeclaims":
		if g.BlockDirectPVC {
			return fmt.Sprintf(
				"KubeBerth guardrail: direct PersistentVolumeClaim creation is disabled in this Space. Request managed storage via POST %s with {\"type\":\"storage\",\"volumeName\":\"<name>\",\"size\":\"20Gi\",\"reason\":\"...\"} and mount the approved claimName.",
				reqURL,
			)
		}
	case "ingresses", "ingressclasses":
		return ingressProhibitedMessage(openAPIBase)
	case "httproutes", "tcproutes", "tlsroutes", "gateways":
		if g.BlockDirectExposure {
			return fmt.Sprintf(
				"KubeBerth guardrail: direct external route/gateway creation is disabled in this Space. Use `kubectl port-forward` for local testing, or request a managed gateway route via POST %s with {\"type\":\"route\",\"protocol\":\"http\",\"serviceName\":\"<svc>\",\"servicePort\":80,\"subdomain\":\"<sub>\",\"reason\":\"...\"}.",
				reqURL,
			)
		}
	case "services":
		if g.BlockDirectExposure && isDisallowedServiceType(body, contentType) {
			return fmt.Sprintf(
				"KubeBerth guardrail: direct NodePort/LoadBalancer Service creation is disabled in this Space. Create a ClusterIP Service, use `kubectl port-forward` for local self-testing, and request managed external exposure via POST %s with {\"type\":\"route\",\"protocol\":\"http|tcp\",\"serviceName\":\"<svc>\",\"servicePort\":80,\"reason\":\"...\"}.",
				reqURL,
			)
		}
	case "pods", "deployments", "statefulsets", "daemonsets", "jobs", "cronjobs", "replicasets":
		if unsafeField := detectUnsafePodSecurity(body, contentType); unsafeField != "" {
			return fmt.Sprintf(
				"KubeBerth security guardrail: container-escape setting %q is strictly prohibited in managed Spaces (enforced alongside Kubernetes Pod Security Admission baseline). Remove %s and run your workload as an unprivileged container.",
				unsafeField, unsafeField,
			)
		}
		if g.BlockHostPath && containsHostPathVolume(body, contentType) {
			return fmt.Sprintf(
				"KubeBerth guardrail: hostPath volumes are prohibited. Request a managed storage volume via POST %s with {\"type\":\"storage\",\"volumeName\":\"<name>\",\"size\":\"10Gi\",\"reason\":\"...\"} and mount the approved PersistentVolumeClaim instead.",
				reqURL,
			)
		}
	}
	return ""
}

func ingressProhibitedMessage(openAPIBase string) string {
	return fmt.Sprintf(
		"KubeBerth policy: direct Ingress/IngressClass creation, update, patch, rewrite, or deletion via AI access is prohibited regardless of optional Space guardrails. Submit an access intent via POST %s/requests with {\"type\":\"route\",\"protocol\":\"http\",\"serviceName\":\"<svc>\",\"servicePort\":80,\"subdomain\":\"<sub>\",\"reason\":\"...\"} and let the platform map it to Gateway API HTTPRoute by policy (do not select a specific gateway).",
		openAPIBase,
	)
}

func isIngressResourceName(resource string) bool {
	r := strings.ToLower(strings.TrimSpace(resource))
	return r == "ingresses" || r == "ingressclasses"
}

func isIngressKind(kind string) bool {
	k := strings.ToLower(strings.TrimSpace(kind))
	return k == "ingress" || k == "ingressclass"
}

func checkIngressWritePolicy(method string, parsed ParsedK8sRequest, body []byte, contentType, openAPIBase string) string {
	upperMethod := strings.ToUpper(strings.TrimSpace(method))
	isReadOnly := upperMethod == http.MethodGet || upperMethod == http.MethodHead
	if isReadOnly {
		return ""
	}
	if isIngressResourceName(parsed.Resource) {
		return ingressProhibitedMessage(openAPIBase)
	}
	if len(body) > 0 && payloadContainsIngressObject(body, contentType) {
		return ingressProhibitedMessage(openAPIBase)
	}
	return ""
}

func payloadContainsIngressObject(body []byte, contentType string) bool {
	obj, ok := decodeStructuredObject(body, contentType)
	if !ok {
		return false
	}
	if kind, ok := obj["kind"].(string); ok {
		if isIngressKind(kind) {
			return true
		}
		if strings.EqualFold(kind, "List") || strings.EqualFold(kind, "IngressList") || strings.EqualFold(kind, "IngressClassList") {
			if items, ok := obj["items"].([]any); ok {
				for _, item := range items {
					if m, ok := item.(map[string]any); ok {
						if ik, ok := m["kind"].(string); ok && isIngressKind(ik) {
							return true
						}
					}
				}
			}
		}
	}
	return false
}

func isDisallowedServiceType(body []byte, contentType string) bool {
	if len(body) == 0 {
		return false
	}
	if obj, ok := decodeStructuredObject(body, contentType); ok {
		if spec, ok := obj["spec"].(map[string]any); ok {
			if svcType, ok := spec["type"].(string); ok {
				return svcType == "NodePort" || svcType == "LoadBalancer"
			}
		}
		return false
	}
	// Fallback for Kubernetes Protobuf wire format where ServiceSpec.type is stored as UTF-8 string.
	return bytes.Contains(body, []byte("NodePort")) || bytes.Contains(body, []byte("LoadBalancer"))
}

func containsHostPathVolume(body []byte, contentType string) bool {
	if len(body) == 0 {
		return false
	}
	if obj, ok := decodeStructuredObject(body, contentType); ok {
		return mapHasNonNilKey(obj, "hostPath")
	}
	return bytes.Contains(body, []byte(`"hostPath"`))
}

// detectUnsafePodSecurity inspects Pod/Workload manifests for host-escape fields
// (privileged, hostNetwork, hostPID, hostIPC) and returns the first offending key.
func detectUnsafePodSecurity(body []byte, contentType string) string {
	if len(body) == 0 {
		return ""
	}
	unsafeBoolKeys := []string{"privileged", "hostNetwork", "hostPID", "hostIPC"}
	if obj, ok := decodeStructuredObject(body, contentType); ok {
		for _, k := range unsafeBoolKeys {
			if mapHasTrueBoolKey(obj, k) {
				return k
			}
		}
		return ""
	}
	// Fallback for non-JSON/YAML payloads
	for _, k := range unsafeBoolKeys {
		if bytes.Contains(body, []byte(`"`+k+`":true`)) || bytes.Contains(body, []byte(`"`+k+`": true`)) {
			return k
		}
	}
	return ""
}

func mapHasTrueBoolKey(v any, target string) bool {
	switch cur := v.(type) {
	case map[string]any:
		for k, val := range cur {
			if k == target {
				if b, ok := val.(bool); ok && b {
					return true
				}
			}
			if mapHasTrueBoolKey(val, target) {
				return true
			}
		}
	case []any:
		for _, item := range cur {
			if mapHasTrueBoolKey(item, target) {
				return true
			}
		}
	}
	return false
}

func mapHasNonNilKey(v any, target string) bool {
	switch cur := v.(type) {
	case map[string]any:
		for k, val := range cur {
			if k == target && val != nil {
				return true
			}
			if mapHasNonNilKey(val, target) {
				return true
			}
		}
	case []any:
		for _, item := range cur {
			if mapHasNonNilKey(item, target) {
				return true
			}
		}
	}
	return false
}

func decodeStructuredObject(body []byte, contentType string) (map[string]any, bool) {
	ct := strings.ToLower(contentType)
	var obj map[string]any
	if strings.Contains(ct, "yaml") {
		if err := yaml.Unmarshal(body, &obj); err == nil && obj != nil {
			return obj, true
		}
		return nil, false
	}
	if strings.Contains(ct, "json") || (len(body) > 0 && body[0] == '{') {
		if err := json.Unmarshal(body, &obj); err == nil && obj != nil {
			return obj, true
		}
	}
	return nil, false
}

func deny(w http.ResponseWriter, h *Handler, pctx *ext.ProxyRequestContext, parsed ParsedK8sRequest, start time.Time, code int, msg string) {
	pctx.DeniedReason = msg
	pctx.StatusCode = code
	writeK8sError(w, code, msg)
	h.recordSideChannel(pctx, parsed, start)
}

func (h *Handler) recordSideChannel(pctx *ext.ProxyRequestContext, parsed ParsedK8sRequest, start time.Time) {
	if parsed.IsDiscovery {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	_ = h.store.TouchKubeconfigToken(ctx, pctx.Identity.TokenID)

	shouldAudit := pctx.Verb == "create" || pctx.Verb == "update" || pctx.Verb == "patch" ||
		pctx.Verb == "delete" || pctx.Verb == "exec" || pctx.Verb == "portforward" || pctx.StatusCode >= 400

	if shouldAudit {
		resName := pctx.Resource
		if resName == "" {
			resName = "api"
		}
		ev := &store.AuditEvent{
			Source:      "proxy",
			TaskID:      pctx.TaskID,
			ClusterID:   pctx.ClusterID,
			TeamID:      pctx.Identity.TeamID,
			SpaceID:     pctx.Identity.SpaceID,
			MemberID:    pctx.Identity.UserID,
			Username:    pctx.Identity.Username,
			TokenID:     pctx.Identity.TokenID,
			TokenName:   pctx.Identity.TokenName,
			Verb:        pctx.Verb,
			APIGroup:    pctx.APIGroup,
			Resource:    resName,
			Namespace:   pctx.Namespace,
			Name:        pctx.Name,
			Subresource: pctx.Subresource,
			StatusCode:  pctx.StatusCode,
			DurationMs:  time.Since(start).Milliseconds(),
			UserAgent:   pctx.UserAgent,
			RemoteAddr:  pctx.RemoteAddr,
			IsExec:      parsed.IsExec,
			Denied:      pctx.DeniedReason != "" || pctx.StatusCode == http.StatusForbidden,
			Detail:      pctx.DeniedReason,
		}
		store.SanitizeAuditEvent(ev)
		_ = h.store.RecordAuditEvent(ctx, ev)
		if h.registry != nil {
			for _, sink := range h.registry.AuditSinks {
				_ = sink.Emit(ctx, ev)
			}
		}
	}

	if pctx.StatusCode >= 200 && pctx.StatusCode < 300 && pctx.Resource != "" && pctx.Name != "" && pctx.Subresource == "" {
		switch pctx.Verb {
		case "create", "update", "patch":
			_ = h.store.UpsertResourceAttribution(ctx, &store.ResourceAttribution{
				ClusterID:        pctx.ClusterID,
				Namespace:        pctx.Namespace,
				APIGroup:         pctx.APIGroup,
				Resource:         pctx.Resource,
				Name:             pctx.Name,
				CreatedByUserID:  pctx.Identity.UserID,
				CreatedByUser:    pctx.Identity.Username,
				CreatedByTokenID: pctx.Identity.TokenID,
				UpdatedByUserID:  pctx.Identity.UserID,
				UpdatedByUser:    pctx.Identity.Username,
				UpdatedByTokenID: pctx.Identity.TokenID,
			})
		case "delete":
			_ = h.store.DeleteResourceAttribution(ctx, pctx.ClusterID, pctx.Namespace, pctx.APIGroup, pctx.Resource, pctx.Name)
		}
	}

	if h.registry != nil {
		for _, mw := range h.registry.ProxyMiddlewares {
			mw.AfterProxy(ctx, pctx)
		}
	}
}

type statusRecorder struct {
	http.ResponseWriter
	statusCode int
}

func (sr *statusRecorder) WriteHeader(code int) {
	sr.statusCode = code
	sr.ResponseWriter.WriteHeader(code)
}

func (sr *statusRecorder) Flush() {
	if fl, ok := sr.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (sr *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if hj, ok := sr.ResponseWriter.(http.Hijacker); ok {
		return hj.Hijack()
	}
	return nil, nil, fmt.Errorf("upstream response writer does not support hijacking")
}

func (sr *statusRecorder) Unwrap() http.ResponseWriter {
	return sr.ResponseWriter
}

// redactingReadCloser performs line-aware streaming secret redaction so both static
// `kubectl logs` and live `kubectl logs -f` scrub Vault secrets even across read boundaries.
type redactingReadCloser struct {
	src        io.ReadCloser
	secrets    []string
	maxSecret  int
	pending    string
	outBuf     []byte
	eofReached bool
}

func NewRedactingReadCloser(src io.ReadCloser, secrets []string) io.ReadCloser {
	maxLen := 0
	for _, s := range secrets {
		if len(s) > maxLen {
			maxLen = len(s)
		}
	}
	return &redactingReadCloser{
		src:       src,
		secrets:   secrets,
		maxSecret: maxLen,
	}
}

func (r *redactingReadCloser) Read(p []byte) (int, error) {
	if len(r.outBuf) > 0 {
		n := copy(p, r.outBuf)
		r.outBuf = r.outBuf[n:]
		return n, nil
	}
	if r.eofReached {
		return 0, io.EOF
	}

	tmp := make([]byte, 4096)
	for len(r.outBuf) == 0 {
		n, err := r.src.Read(tmp)
		if n > 0 {
			r.pending += string(tmp[:n])
			// Flush all complete lines immediately (ideal for streaming `kubectl logs -f`)
			if idx := strings.LastIndexByte(r.pending, '\n'); idx >= 0 {
				ready := r.pending[:idx+1]
				r.pending = r.pending[idx+1:]
				r.outBuf = append(r.outBuf, k8s.RedactValues(ready, r.secrets)...)
			} else if r.maxSecret > 0 && len(r.pending) > r.maxSecret*4 {
				keep := r.maxSecret
				ready := r.pending[:len(r.pending)-keep]
				r.pending = r.pending[len(r.pending)-keep:]
				r.outBuf = append(r.outBuf, k8s.RedactValues(ready, r.secrets)...)
			}
		}
		if err != nil {
			r.eofReached = true
			if r.pending != "" {
				r.outBuf = append(r.outBuf, k8s.RedactValues(r.pending, r.secrets)...)
				r.pending = ""
			}
			if len(r.outBuf) > 0 {
				copied := copy(p, r.outBuf)
				r.outBuf = r.outBuf[copied:]
				return copied, nil
			}
			return 0, err
		}
	}

	copied := copy(p, r.outBuf)
	r.outBuf = r.outBuf[copied:]
	return copied, nil
}

func (r *redactingReadCloser) Close() error {
	return r.src.Close()
}

func writeK8sError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"kind":       "Status",
		"apiVersion": "v1",
		"status":     "Failure",
		"message":    msg,
		"code":       code,
	})
}

func isStructuredContent(ct string) bool {
	ct = strings.ToLower(ct)
	return strings.Contains(ct, "application/json") ||
		strings.Contains(ct, "application/merge-patch+json") ||
		strings.Contains(ct, "application/strategic-merge-patch+json") ||
		strings.Contains(ct, "application/apply-patch+yaml") ||
		strings.Contains(ct, "application/yaml")
}

func extractMetadataName(b []byte, ct string) string {
	obj, ok := decodeStructuredObject(b, ct)
	if !ok {
		return ""
	}
	if meta, ok := obj["metadata"].(map[string]any); ok {
		if name, ok := meta["name"].(string); ok {
			return name
		}
	}
	return ""
}

func singleJoiningSlash(a, b string) string {
	aslash := strings.HasSuffix(a, "/")
	bslash := strings.HasPrefix(b, "/")
	switch {
	case aslash && bslash:
		return a + b[1:]
	case !aslash && !bslash:
		return a + "/" + b
	}
	return a + b
}
