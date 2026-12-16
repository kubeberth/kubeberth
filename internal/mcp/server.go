package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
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
	repo    store.Repository
	k8sMgr  *k8s.Manager
	capture *capture.Engine
}

func NewHandler(repo store.Repository, k8sMgr *k8s.Manager, capEng *capture.Engine) *Handler {
	return &Handler{repo: repo, k8sMgr: k8sMgr, capture: capEng}
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":     "kubeberth-mcp",
			"version":  version.Version,
			"protocol": "MCP Streamable HTTP (JSON-RPC 2.0)",
			"auth":     "Authorization: Bearer <kubeberth-kubeconfig-token>",
			"tools":    []string{"get_space_context", "inspect_space_resources", "diagnose_space", "list_vault_secrets", "list_resource_requests", "list_space_builds", "check_delivery_readiness"},
		})
		return
	}

	rawToken := ext.ExtractBearerToken(r)
	if rawToken == "" {
		writeRPCError(w, nil, -32001, "missing Authorization Bearer token")
		return
	}
	tok, err := h.repo.GetKubeconfigTokenByHash(r.Context(), ext.HashToken(rawToken))
	if err != nil || tok.Revoked {
		writeRPCError(w, nil, -32001, "invalid or revoked KubeBerth token")
		return
	}
	if tok.ExpiresAt != nil && time.Now().UTC().After(*tok.ExpiresAt) {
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
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "kubeberth-mcp", "version": version.Version},
		})
	case "notifications/initialized":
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
		}
		if tok.Permissions.AllowWrite {
			tools = append(tools,
				map[string]any{
					"name":        "list_space_builds",
					"description": "List in-cluster Kaniko source-to-image builds triggered in this Space.",
					"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
				},
				map[string]any{
					"name":        "check_delivery_readiness",
					"description": "Audit deployment readiness (detects :latest images, hostPath mounts, missing probes, stateful workloads without PVC).",
					"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
				},
			)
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
		text, err := h.executeTool(r.Context(), tok, params.Name)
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
		writeRPCError(w, req.ID, -32601, fmt.Sprintf("unknown method %q", req.Method))
	}
}

func (h *Handler) executeTool(ctx context.Context, tok *store.KubeconfigToken, name string) (string, error) {
	cluster, err := h.repo.GetCluster(ctx, tok.ClusterID)
	if err != nil {
		return "", fmt.Errorf("cluster not found: %w", err)
	}
	space, err := h.repo.GetSpace(ctx, tok.SpaceID)
	if err != nil {
		return "", fmt.Errorf("space not found: %w", err)
	}

	switch name {
	case "get_space_context", "get_berth_context":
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
			"member":          tok.Username,
			"cluster":         cluster.Name,
			"env":             cluster.Env,
			"k8sVersion":      cluster.K8sVersion,
			"targetArch":      cluster.Arch,
			"space":           space.Name,
			"namespace":       space.Namespace,
			"frozen":          space.Frozen,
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
			return "", err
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
			return "", err
		}
		out, _ := json.MarshalIndent(diag, "", "  ")
		return string(out), nil

	case "list_vault_secrets":
		vault, err := h.k8sMgr.ListVaultSecrets(ctx, cluster, space.Namespace)
		if err != nil {
			return "", err
		}
		out, _ := json.MarshalIndent(map[string]any{
			"note":    "Plaintext values are intentionally hidden. Reference these keys via env[].valueFrom.secretKeyRef.",
			"secrets": vault,
		}, "", "  ")
		return string(out), nil

	case "list_resource_requests":
		reqs, err := h.repo.ListResourceRequests(ctx, cluster.ID, space.ID, "")
		if err != nil {
			return "", err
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
			return "", err
		}
		out, _ := json.MarshalIndent(map[string]any{"items": builds}, "", "  ")
		return string(out), nil

	case "check_delivery_readiness":
		attrs, _ := h.repo.ListResourceAttributions(ctx, cluster.ID, space.Namespace, "")
		audits, _ := h.repo.ListAuditEvents(ctx, store.AuditFilter{ClusterID: cluster.ID, Namespace: space.Namespace, OnlyExec: true, Limit: 50})
		plan, err := h.capture.InspectSpace(ctx, cluster, space.Namespace, attrs, audits)
		if err != nil {
			return "", err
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

	default:
		return "", fmt.Errorf("unknown tool %q", name)
	}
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
