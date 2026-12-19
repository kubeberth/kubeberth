package mcp

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/store"
)

// The server knows the authorization and tool. A task ID is a correlation
// label, not a trusted claim about which assistant or human authored a prompt.
func toolMode(name string) (known, readOnly bool) {
	switch name {
	case "get_space_context", "get_berth_context", "inspect_space_resources", "inspect_berth_resources", "diagnose_space", "list_vault_secrets", "list_resource_requests", "list_space_builds", "check_delivery_readiness", "get_request_status":
		return true, true
	case "request_storage", "request_route", "start_source_build":
		return true, false
	}
	return false, false
}

func taskLabel(r *http.Request, args map[string]any) (string, error) {
	task, err := store.TaskIDFromRequest(r)
	if err != nil {
		return "", errors.New("invalid task identifier")
	}
	if arg, ok := args["taskId"]; ok {
		id, valid := arg.(string)
		if !valid || !store.ValidTaskID(id) || (task != "" && task != id) {
			return "", errors.New("invalid or conflicting task identifier")
		}
		task = id
	}
	return task, nil
}

func (h *Handler) auditedCall(r *http.Request, tok *store.KubeconfigToken, rawToken, name string, args map[string]any) (string, error) {
	start := time.Now().UTC()
	taskID, taskErr := taskLabel(r, args)
	known, readOnly := toolMode(name)
	auditName := name
	if !known {
		auditName = "unknown"
	}
	entry := store.AuditEvent{Source: "mcp", Verb: "call", Resource: "tools", Name: auditName,
		RequestID: "mcp-" + uuid.NewString(), TaskID: taskID, ClusterID: tok.ClusterID, TeamID: tok.TeamID, SpaceID: tok.SpaceID,
		Namespace: tok.Namespace, MemberID: tok.MemberID, Username: tok.Username, TokenID: tok.ID}
	// Never log parameters, caller-supplied names, request content, returned
	// data, prompt text or downstream diagnostics.
	save := func(code int, denied bool) error {
		row := entry
		row.CreatedAt = time.Now().UTC()
		row.StatusCode = code
		row.Denied = denied
		row.DurationMs = time.Since(start).Milliseconds()
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
		defer cancel()
		return h.repo.RecordAuditEvent(ctx, &row)
	}
	if !known || taskErr != nil {
		if save(400, true) != nil {
			return "", errors.New("audit unavailable; no operation submitted")
		}
		if taskErr != nil {
			return "", taskErr
		}
		return "", errors.New("unknown tool; use tools/list to see the available operations")
	}
	if !readOnly && !tok.Permissions.AllowWrite {
		if save(403, true) != nil {
			return "", errors.New("audit unavailable; no operation submitted")
		}
		return "", errors.New("this grant is read-only; ask the team owner for deployment access, then retry with the new grant")
	}
	if !readOnly {
		if err := save(102, false); err != nil {
			return "", errors.New("audit unavailable; no operation submitted")
		}
	}
	text, err := h.executeTool(r, tok, rawToken, name, args)
	status := 200
	if err != nil {
		status = 502
		var upstream *bridgeError
		if errors.As(err, &upstream) {
			status = upstream.status
		}
		if errors.Is(err, errScope) {
			status = 403
		}
	}
	if save(status, status == 401 || status == 403) != nil {
		if readOnly {
			return "", errors.New("audit unavailable; retry the read later")
		}
		return "", errors.New("operation result not recorded; check requests or builds before retrying")
	}
	return text, err
}

var errScope = errors.New("space assignment changed; ask the team owner to review your grant")

type bridgeError struct{ status int }

func (e *bridgeError) Error() string {
	guidance := "check the resource or build status before retrying"
	switch e.status {
	case 400, 422:
		guidance = "check the required resource name, size, purpose and space limits"
	case 401:
		guidance = "ask the administrator to renew the scoped grant"
	case 403:
		guidance = "check get_space_context and ask the team owner to review permissions or production protection"
	case 404:
		guidance = "check the request ID and its space with list_resource_requests"
	case 409:
		guidance = "check the existing request status and continue the original task"
	}
	return fmt.Sprintf("HTTP %d: %s", e.status, guidance)
}
