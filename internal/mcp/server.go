package mcp

import (
	"bytes"
	"context"
	"net/url"

	"encoding/json"
	"fmt"
	"github.com/go-chi/chi/v5"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/cmd/kubeberth/version"
	"github.com/kubeberth/kubeberth/internal/capture"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

// Handler implements a lightweight Streamable HTTP MCP (JSON-RPC 2.0) server at /mcp.
// AI coding agents authenticate with the exact same Bearer token issued in their kubeconfig,
// and tools/list is dynamically scoped to the token's permissions.
type Handler struct {
	repo     store.Repository
	k8sMgr   *k8s.Manager
	capture  *capture.Engine
	openAPIH http.Handler
}

func NewHandler(repo store.Repository, k8sMgr *k8s.Manager, capEng *capture.Engine, openAPIH ...http.Handler) *Handler {
	var oa http.Handler
	if len(openAPIH) > 0 {
		oa = openAPIH[0]
	}
	return &Handler{repo: repo, k8sMgr: k8sMgr, capture: capEng, openAPIH: oa}
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// Keep the legacy handshake for older clients and accept the stateless
// streamable HTTP revisions used by current CLI clients.
func supportedProtocol(version string) bool {
	switch version {
	case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
		return true
	}
	return false
}
func protocolVersion(raw json.RawMessage) string {
	var p struct {
		Protocol string `json:"protocolVersion"`
	}
	if json.Unmarshal(raw, &p) == nil && supportedProtocol(p.Protocol) {
		return p.Protocol
	}
	return "2024-11-05"
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if v := r.Header.Get("MCP-Protocol-Version"); v != "" && !supportedProtocol(v) {
		http.Error(w, "unsupported MCP protocol version", http.StatusBadRequest)
		return
	}
	if r.Method != http.MethodPost {
		if r.Method != http.MethodGet || strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
			w.Header().Set("Allow", "POST")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":     "kubeberth-mcp",
			"version":  version.Version,
			"protocol": "MCP Streamable HTTP (JSON-RPC 2.0)",
			"auth":     "Authorization: Bearer <kubeberth-kubeconfig-token>",
			"tools": []string{
				"get_space_context", "inspect_space_resources", "diagnose_space",
				"list_vault_secrets", "list_resource_requests", "get_request_status",
				"list_space_builds", "check_delivery_readiness",
				"request_storage", "request_route", "start_source_build",
			},
		})
		return
	}

	rawToken := ext.ExtractBearerToken(r)
	if rawToken == "" {
		writeRPCError(w, nil, -32001, "missing Authorization Bearer token")
		return
	}
	tok, err := h.repo.GetKubeconfigTokenByHash(r.Context(), ext.HashToken(rawToken))
	if err != nil || tok == nil || tok.Revoked || !store.GrantMemberActive(r.Context(), h.repo, tok) {
		writeRPCError(w, nil, -32001, "invalid or revoked KubeBerth token")
		return
	}
	if tok.ExpiredAt(time.Now()) {
		writeRPCError(w, nil, -32001, "expired KubeBerth token; ask your administrator to rotate it")
		return
	}

	var req rpcRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeRPCError(w, nil, -32700, "invalid json-rpc request")
		return
	}

	switch req.Method {
	case "initialize":
		writeRPCResult(w, req.ID, map[string]any{
			"protocolVersion": protocolVersion(req.Params),
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "kubeberth-mcp", "version": version.Version},
		})
	case "ping":
		writeRPCResult(w, req.ID, map[string]any{})
	case "notifications/initialized", "notifications/cancelled":
		w.WriteHeader(http.StatusAccepted)
	case "tools/list":
		tools := []map[string]any{
			{
				"name":        "get_space_context",
				"description": "Get your authorized Kubernetes Project Space, target CPU architecture, Quota, Guardrails, Frozen/Sleeping state, Gateway status, Approver contact, and bound Container Registry.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "inspect_space_resources",
				"description": "List all live workloads, pods, services, Gateway routes, PVCs, and their readiness/images in your Project Space.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "diagnose_space",
				"description": "One-click AI diagnostics: aggregates unhealthy Pods (CrashLoopBackOff / ImagePullBackOff / OOMKilled / Pending), last 50 log lines, Warning Events, and Service endpoint health.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "list_vault_secrets",
				"description": "List Secret names and field key names in the Space Secret Vault (NEVER exposes plaintext values) so you can safely reference them via secretKeyRef.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "list_resource_requests",
				"description": "List pending, auto-approved, approved, and rejected Storage / Gateway Route / Quota requests in your Project Space.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "list_space_builds",
				"description": "List in-cluster Kaniko source-to-image builds triggered in this Space.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "check_delivery_readiness",
				"description": "Audit deployment readiness (detects :latest images, hostPath mounts, missing probes, stateful workloads without PVC).",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "get_request_status",
				"description": "Poll the latest status, provisioned claimName, or Gateway accessUrl of a specific Resource Request ID.",
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"requestId": map[string]any{"type": "string", "description": "Resource request ID (e.g. req-xxxx)"},
					},
					"required": []string{"requestId"},
				},
			},
		}
		if tok.Permissions.AllowWrite {
			tools = append(tools,
				map[string]any{
					"name":        "request_storage",
					"description": "Request a managed PersistentVolumeClaim (tri-color risk evaluation: eligible requests can be auto-approved, others require review).",
					"inputSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"volumeName": map[string]any{"type": "string", "description": "Desired PVC name (e.g. app-data)"},
							"size":       map[string]any{"type": "string", "description": "Storage size (e.g. 5Gi, 20Gi)"},
							"reason":     map[string]any{"type": "string", "description": "Why this storage is needed"},
						},
						"required": []string{"volumeName", "size"},
					},
				},
				map[string]any{
					"name":        "request_route",
					"description": "Submit a managed external access intent (HTTP or TCP). Never create, update, or rewrite Ingress resources directly and do not select a specific gateway; the platform maps access intents to Gateway API HTTPRoute/TCPRoute according to cluster policy.",
					"inputSchema": map[string]any{
						"type":                 "object",
						"additionalProperties": false,
						"properties": map[string]any{
							"protocol":    map[string]any{"type": "string", "enum": []string{"http", "tcp"}, "description": "http (default) or tcp"},
							"serviceName": map[string]any{"type": "string", "description": "Target ClusterIP Service name"},
							"servicePort": map[string]any{"type": "integer", "description": "Target Service port (e.g. 80, 8080)"},
							"subdomain":   map[string]any{"type": "string", "description": "Required for HTTP routes (default protocol), e.g. my-app"},
							"leaseHours":  map[string]any{"type": "integer", "description": "Optional TTL hours for temporary preview routes (e.g. 24)"},
							"reason":      map[string]any{"type": "string", "description": "Why external exposure is needed"},
						},
						"required": []string{"serviceName", "servicePort", "reason"},
					},
				},
				map[string]any{
					"name":        "start_source_build",
					"description": "Trigger an in-cluster Dockerless Kaniko build from a Git repo and push the resulting image to the Space's bound Container Registry. Omit gitUrl/gitRef to reuse the Space's bound HTTPS sourceRef and sourceBranch (explicit other URLs default gitRef to main).",
					"inputSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"gitUrl":         map[string]any{"type": "string", "description": "Optional HTTPS Git repository URL without credentials (defaults to the Space's bound sourceRef)"},
							"gitRef":         map[string]any{"type": "string", "description": "Optional branch, tag, or commit (defaults to bound sourceBranch when building the bound repo, otherwise main)"},
							"contextDir":     map[string]any{"type": "string", "description": "Subdirectory containing Dockerfile (default .)"},
							"dockerfilePath": map[string]any{"type": "string", "description": "Dockerfile path relative to contextDir (default Dockerfile)"},
							"appName":        map[string]any{"type": "string", "description": "Application name under the space registry prefix (e.g. demo-app)"},
							"imageTag":       map[string]any{"type": "string", "description": "Image tag, e.g. v1.0.0 (defaults to a timestamp)"},
						},
						"required": []string{"appName"},
					},
				},
			)
		}
		for _, tool := range tools {
			_, readOnly := toolMode(tool["name"].(string))
			tool["annotations"] = map[string]bool{"readOnlyHint": readOnly}

			schema := tool["inputSchema"].(map[string]any)
			props := schema["properties"].(map[string]any)
			props["taskId"] = map[string]any{"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", "maxLength": 64, "description": "Optional non-sensitive task identifier, scoped to this Space. Never include prompts or credentials."}
		}
		writeRPCResult(w, req.ID, map[string]any{"tools": tools})
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			writeRPCError(w, req.ID, -32602, "invalid tools/call params")
			return
		}
		text, err := h.auditedCall(r, tok, rawToken, params.Name, params.Arguments)
		if err != nil {
			writeRPCResult(w, req.ID, map[string]any{
				"isError": true,
				"content": []map[string]any{{"type": "text", "text": err.Error()}},
			})
			return
		}
		writeRPCResult(w, req.ID, map[string]any{
			"content": []map[string]any{{"type": "text", "text": text}},
		})
	default:
		writeRPCError(w, req.ID, -32601, "unknown method")
	}
}

func (h *Handler) executeTool(r *http.Request, tok *store.KubeconfigToken, rawToken, name string, args map[string]any) (string, error) {
	taskID, err := taskLabel(r, args)
	if err != nil {
		return "", err
	}
	r = r.Clone(r.Context())
	r.Header.Set(store.TaskIDHeader, taskID)
	ctx := r.Context()
	cluster, err := h.repo.GetCluster(ctx, tok.ClusterID)
	if err != nil {
		return "", fmt.Errorf("cluster unavailable; check your assignment or retry later")
	}
	space, err := h.repo.GetSpace(ctx, tok.SpaceID)
	if err != nil {
		return "", fmt.Errorf("space unavailable; ask the team owner to review your grant")
	}

	if !store.GrantMatchesSpace(tok, space) {
		return "", errScope
	}
	switch name {
	case "get_space_context", "get_berth_context":
		reasons, err := store.ProductionReasons(ctx, h.repo, cluster, space)
		if err != nil {
			return "", fmt.Errorf("cannot verify production protection")
		}
		team, _ := h.repo.GetTeam(ctx, space.TeamID)
		approverName, approverContact := "Cluster Admin", ""
		if team != nil {
			if team.ApproverName != "" {
				approverName = team.ApproverName
			}
			approverContact = team.ApproverContact
		}
		vault, _ := h.k8sMgr.ListVaultSecrets(ctx, cluster, space.Namespace)
		out, _ := json.MarshalIndent(map[string]any{
			"member":     tok.Username,
			"cluster":    cluster.Name,
			"env":        cluster.Env,
			"k8sVersion": cluster.K8sVersion,
			"targetArch": cluster.Arch,
			"space":      space.Name,
			"namespace":  space.Namespace,
			"frozen":     space.Frozen, "directWritesRestricted": space.Frozen || len(reasons) > 0, "productionReasons": reasons,
			"sleeping":        space.Sleeping,
			"quota":           space.Quota,
			"guardrails":      space.Guardrails,
			"gatewayPlugin":   cluster.PoolConfig.GatewayPlugin,
			"approvalPolicy":  cluster.PoolConfig.ApprovalPolicy,
			"approverName":    approverName,
			"approverContact": approverContact,
			"defaultRegistry": space.RegistryURL,
			"registrySecret":  space.RegistrySecret,
			"baseDomain":      cluster.PoolConfig.BaseDomain,
			"vaultSecrets":    vault,
			"permissions":     tok.Permissions,
		}, "", "  ")
		return string(out), nil

	case "inspect_space_resources", "inspect_berth_resources":
		attrs, _ := h.repo.ListResourceAttributions(ctx, cluster.ID, space.Namespace, "")
		items, err := h.k8sMgr.ListResources(ctx, cluster, space.Namespace, attrs)
		if err != nil {
			return "", fmt.Errorf("could not read the requested data; check the grant and cluster status")
		}
		out, _ := json.MarshalIndent(map[string]any{
			"namespace": space.Namespace,
			"count":     len(items),
			"resources": items,
		}, "", "  ")
		return string(out), nil

	case "diagnose_space":
		diag, err := h.k8sMgr.DiagnoseSpace(ctx, cluster, space.Namespace)
		if err != nil {
			return "", fmt.Errorf("could not read the requested data; check the grant and cluster status")
		}
		out, _ := json.MarshalIndent(diag, "", "  ")
		return string(out), nil

	case "list_vault_secrets":
		vault, err := h.k8sMgr.ListVaultSecrets(ctx, cluster, space.Namespace)
		if err != nil {
			return "", fmt.Errorf("could not read the requested data; check the grant and cluster status")
		}
		out, _ := json.MarshalIndent(map[string]any{
			"note":    "Plaintext values are intentionally hidden. Reference these keys via env[].valueFrom.secretKeyRef.",
			"secrets": vault,
		}, "", "  ")
		return string(out), nil

	case "list_resource_requests":
		reqs, err := h.repo.ListResourceRequests(ctx, cluster.ID, space.ID, "")
		if err != nil {
			return "", fmt.Errorf("could not read the requested data; check the grant and cluster status")
		}
		out, _ := json.MarshalIndent(map[string]any{
			"space":    space.Name,
			"count":    len(reqs),
			"requests": reqs,
		}, "", "  ")
		return string(out), nil

	case "list_space_builds":
		builds, err := h.repo.ListBuilds(ctx, space.ID)
		if err != nil {
			return "", fmt.Errorf("could not read the requested data; check the grant and cluster status")
		}
		out, _ := json.MarshalIndent(map[string]any{"items": builds}, "", "  ")
		return string(out), nil

	case "check_delivery_readiness":
		attrs, _ := h.repo.ListResourceAttributions(ctx, cluster.ID, space.Namespace, "")
		audits, _ := h.repo.ListAuditEvents(ctx, store.AuditFilter{ClusterID: cluster.ID, Namespace: space.Namespace, OnlyExec: true, Limit: 50})
		plan, err := h.capture.InspectSpace(ctx, cluster, space.Namespace, attrs, audits)
		if err != nil {
			return "", fmt.Errorf("could not read the requested data; check the grant and cluster status")
		}
		out, _ := json.MarshalIndent(map[string]any{
			"namespace":          space.Namespace,
			"exportableCount":    len(plan.Resources),
			"images":             plan.Images,
			"hazardCount":        len(plan.Hazards),
			"hazards":            plan.Hazards,
			"readyForHelmExport": len(plan.Hazards) == 0,
		}, "", "  ")
		return string(out), nil

	case "get_request_status":
		reqID, _ := args["requestId"].(string)
		reqID = strings.TrimSpace(reqID)
		if reqID == "" {
			return "", fmt.Errorf("requestId is required")
		}
		return h.callOpenAPI(r, rawToken, http.MethodGet, "/requests/"+url.PathEscape(reqID), nil)

	case "request_storage":
		if !tok.Permissions.AllowWrite {
			return "", fmt.Errorf("write permission is disabled for this token")
		}
		payload := map[string]any{
			"type":       "storage",
			"volumeName": args["volumeName"],
			"size":       args["size"],
			"reason":     args["reason"],
		}
		return h.callOpenAPI(r, rawToken, http.MethodPost, "/requests", payload)

	case "request_route":
		if !tok.Permissions.AllowWrite {
			return "", fmt.Errorf("write permission is disabled for this token")
		}
		if field := findForbiddenGatewaySelectionField(args); field != "" {
			return "", fmt.Errorf("argument %q is not allowed: submit an access intent only without selecting a specific gateway or Ingress class; the platform maps routes by policy", field)
		}
		proto, _ := args["protocol"].(string)
		proto = strings.ToLower(strings.TrimSpace(proto))
		if proto == "" {
			proto = "http"
		}
		if proto != "http" && proto != "tcp" {
			return "", fmt.Errorf("protocol must be http or tcp (direct Ingress requests are prohibited; submit an access intent only)")
		}
		payload := map[string]any{
			"type":        "route",
			"protocol":    proto,
			"serviceName": args["serviceName"],
			"servicePort": args["servicePort"],
			"subdomain":   args["subdomain"],
			"leaseHours":  args["leaseHours"],
			"reason":      args["reason"],
		}
		return h.callOpenAPI(r, rawToken, http.MethodPost, "/requests", payload)

	case "start_source_build":
		if !tok.Permissions.AllowWrite {
			return "", fmt.Errorf("write permission is disabled for this token")
		}
		// Older MCP clients cached the original imageName and dockerfile schema.
		if _, ok := args["appName"]; !ok && args["imageName"] != nil {
			args["appName"] = args["imageName"]
		}
		if _, ok := args["dockerfilePath"]; !ok && args["dockerfile"] != nil {
			args["dockerfilePath"] = args["dockerfile"]
		}
		return h.callOpenAPI(r, rawToken, http.MethodPost, "/builds", args)

	default:
		return "", fmt.Errorf("unknown tool %q", name)
	}
}

func (h *Handler) callOpenAPI(origReq *http.Request, rawToken, method, path string, body any) (string, error) {
	if h.openAPIH == nil {
		return "", fmt.Errorf("OpenAPI write bridge is not wired")
	}
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			return "", err
		}
	}
	// Carry cancellation and tracing but not the outer POST /mcp route.
	// Otherwise chi treats the inner status lookup as a POST instead of a GET.
	ctx := context.WithValue(origReq.Context(), chi.RouteCtxKey, chi.NewRouteContext())
	subReq := httptest.NewRequest(method, path, &buf).WithContext(ctx)
	subReq.Host = origReq.Host
	subReq.Header.Set("Authorization", "Bearer "+rawToken)
	subReq.Header.Set("Content-Type", "application/json")
	subReq.Header.Set(store.TaskIDHeader, origReq.Header.Get(store.TaskIDHeader))
	if xf := origReq.Header.Get("X-Forwarded-Proto"); xf != "" {
		subReq.Header.Set("X-Forwarded-Proto", xf)
	}
	rec := httptest.NewRecorder()
	h.openAPIH.ServeHTTP(rec, subReq)
	respText := strings.TrimSpace(rec.Body.String())
	if rec.Code >= 400 {
		return "", &bridgeError{status: rec.Code}
	}
	return respText, nil
}

var forbiddenGatewaySelectionFields = map[string]struct{}{
	"gatewayname":      {},
	"gatewaynamespace": {},
	"gatewayplugin":    {},
	"gatewayclass":     {},
	"gatewayclassname": {},
	"ingressclass":     {},
	"ingressclassname": {},
	"routeprovider":    {},
	"provider":         {},
	"parentref":        {},
	"parentrefs":       {},
	"kind":             {},
}

func findForbiddenGatewaySelectionField(args map[string]any) string {
	for k, v := range args {
		if _, forbidden := forbiddenGatewaySelectionFields[strings.ToLower(strings.TrimSpace(k))]; !forbidden {
			continue
		}
		if v == nil {
			continue
		}
		switch val := v.(type) {
		case string:
			if strings.TrimSpace(val) == "" {
				continue
			}
		case []any:
			if len(val) == 0 {
				continue
			}
		case map[string]any:
			if len(val) == 0 {
				continue
			}
		}
		return k
	}
	return ""
}

func writeRPCResult(w http.ResponseWriter, id any, result any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	})
}

func writeRPCError(w http.ResponseWriter, id any, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": msg},
	})
}
