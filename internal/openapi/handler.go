package openapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/capture"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/apimachinery/pkg/api/resource"
)

type Handler struct {
	store     store.Repository
	k8sMgr    *k8s.Manager
	capture   *capture.Engine
	providers *provider.Registry
	eventBus  *events.Bus
	publicURL string
}

func NewHandler(st store.Repository, k8sMgr *k8s.Manager, capEng *capture.Engine, provs *provider.Registry, bus *events.Bus, publicURL string) *Handler {
	return &Handler{
		store:     st,
		k8sMgr:    k8sMgr,
		capture:   capEng,
		providers: provs,
		eventBus:  bus,
		publicURL: strings.TrimRight(publicURL, "/"),
	}
}

type authCtxKey struct{}

type tokenContext struct {
	Token   *store.KubeconfigToken
	Cluster *store.Cluster
	Space   *store.Space
	Team    *store.Team
}

func (h *Handler) Routes() http.Handler {
	r := chi.NewRouter()
	r.Use(h.authMiddleware)
	r.Get("/space", h.handleGetSpace)
	r.Get("/space/diagnose", h.handleDiagnoseSpace)
	r.Get("/secrets", h.handleListVaultSecrets)
	r.Get("/requests", h.handleListRequests)
	r.Post("/requests", h.handleCreateRequest)
	r.Get("/requests/{id}", h.handleGetRequest)
	r.Get("/builds", h.handleListBuilds)
	r.Post("/builds", h.handleCreateBuild)
	r.Get("/builds/{id}", h.handleGetBuild)
	r.Get("/readiness", h.handleGetReadiness)
	r.Get("/ai-kit", h.handleGetAIKit)
	return r
}

func (h *Handler) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawToken := ext.ExtractBearerToken(r)
		if rawToken == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "missing Bearer token (use the token from your KubeBerth kubeconfig.yaml)"})
			return
		}
		tok, err := h.store.GetKubeconfigTokenByHash(r.Context(), ext.HashToken(rawToken))
		if err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid KubeBerth token"})
			return
		}
		if tok == nil || tok.Revoked || !store.GrantMemberActive(r.Context(), h.store, tok) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "this KubeBerth token has been revoked"})
			return
		}
		if tok.ExpiredAt(time.Now()) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "this KubeBerth token has expired"})
			return
		}
		cluster, err := h.store.GetCluster(r.Context(), tok.ClusterID)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "target cluster not found"})
			return
		}
		space, err := h.store.GetSpace(r.Context(), tok.SpaceID)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "target space not found"})
			return
		}
		if !store.GrantMatchesSpace(tok, space) {
			writeJSON(w, 403, map[string]any{"error": "Space assignment changed. Ask the team owner to review the grant."})
			return
		}
		team, _ := h.store.GetTeam(r.Context(), space.TeamID)
		_ = h.store.TouchKubeconfigToken(r.Context(), tok.ID)

		tc := &tokenContext{Token: tok, Cluster: cluster, Space: space, Team: team}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, tc)))
	})
}

func getTokenCtx(r *http.Request) *tokenContext {
	return r.Context().Value(authCtxKey{}).(*tokenContext)
}

func (h *Handler) resolveBaseURL(r *http.Request) string {
	if h.publicURL != "" {
		return h.publicURL
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return fmt.Sprintf("%s://%s", scheme, r.Host)
}

func (h *Handler) handleGetSpace(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	reasons, err := store.ProductionReasons(r.Context(), h.store, tc.Cluster, tc.Space)
	if err != nil {
		writeJSON(w, 503, map[string]any{"error": "cannot verify production protection"})
		return
	}

	spaces := []*store.Space{tc.Space}

	type spaceVolume struct {
		ClaimName string `json:"claimName"`
		Size      string `json:"size"`
		Status    string `json:"status"`
	}
	type spaceRoute struct {
		RouteName   string `json:"routeName"`
		Kind        string `json:"kind"`
		Protocol    string `json:"protocol"`
		Host        string `json:"host"`
		ServiceName string `json:"serviceName"`
		ServicePort int32  `json:"servicePort"`
		AccessURL   string `json:"accessUrl"`
	}

	volumes := make([]spaceVolume, 0)
	if items, err := h.k8sMgr.ListClusterStorageLedger(r.Context(), tc.Cluster, spaces); err == nil {
		for _, it := range items {
			if it.Namespace == tc.Space.Namespace {
				volumes = append(volumes, spaceVolume{
					ClaimName: it.ClaimName,
					Size:      it.Capacity,
					Status:    it.Phase,
				})
			}
		}
	}

	routes := make([]spaceRoute, 0)
	if items, err := h.k8sMgr.ListClusterRouteLedger(r.Context(), tc.Cluster, spaces); err == nil {
		for _, it := range items {
			if it.Namespace == tc.Space.Namespace {
				routes = append(routes, spaceRoute{
					RouteName:   it.RouteName,
					Kind:        it.Kind,
					Protocol:    it.Protocol,
					Host:        it.Host,
					ServiceName: it.ServiceName,
					ServicePort: it.ServicePort,
					AccessURL:   it.AccessURL,
				})
			}
		}
	}

	vaultSecrets, _ := h.k8sMgr.ListVaultSecrets(r.Context(), tc.Cluster, tc.Space.Namespace)
	if vaultSecrets == nil {
		vaultSecrets = []k8s.VaultSecretMeta{}
	}

	pluginTools := make([]store.PluginAITool, 0)
	if plugins, err := h.store.ListPlugins(r.Context(), ""); err == nil {
		for _, p := range plugins {
			if p.Enabled && len(p.AITools) > 0 {
				pluginTools = append(pluginTools, p.AITools...)
			}
		}
	}
	if installs, err := h.store.ListMarketInstalls(r.Context(), ""); err == nil {
		pluginTools = append(pluginTools, helm.CollectInstalledAITools(installs, tc.Space.ID)...)
	}

	approverName, approverContact := approverInfo(tc.Team)
	teamName := tc.Space.TeamName
	if tc.Team != nil && tc.Team.Name != "" {
		teamName = tc.Team.Name
	}
	kit := ResolveTeamAIKit(r.Context(), h.store, tc.Space.TeamID, teamName)
	safeSourceRef, safeSourceBranch := store.SafeSourceRepoForDisplay(tc.Space.SourceRef, tc.Space.SourceBranch)

	writeJSON(w, http.StatusOK, map[string]any{
		"space": map[string]any{
			"id":               tc.Space.ID,
			"name":             tc.Space.Name,
			"namespace":        tc.Space.Namespace,
			"description":      tc.Space.Description,
			"guardrails":       tc.Space.Guardrails,
			"strictGuardrails": tc.Space.StrictGuardrails,
			"frozen":           tc.Space.Frozen, "productionReasons": reasons, "directWritesRestricted": tc.Space.Frozen || len(reasons) > 0,
			"sleeping":     tc.Space.Sleeping,
			"ttlExpiresAt": tc.Space.TTLExpiresAt,
			"quota":        tc.Space.Quota,
			"registryUrl":  tc.Space.RegistryURL,
			"sourceRef":    safeSourceRef,
			"sourceBranch": safeSourceBranch,
		},
		"cluster": map[string]any{
			"id":                     tc.Cluster.ID,
			"name":                   tc.Cluster.Name,
			"env":                    tc.Cluster.Env,
			"arch":                   tc.Cluster.Arch,
			"k8sVersion":             tc.Cluster.K8sVersion,
			"gatewayPlugin":          tc.Cluster.PoolConfig.GatewayPlugin,
			"allowEmergencyNodePort": tc.Cluster.PoolConfig.AllowEmergencyNodePort,
			"baseDomain":             tc.Cluster.PoolConfig.BaseDomain,
			"publicHost":             tc.Cluster.PoolConfig.PublicHost,
			"defaultContainerCpu":    tc.Cluster.PoolConfig.DefaultContainerCPU,
			"defaultContainerMemory": tc.Cluster.PoolConfig.DefaultContainerMemory,
			"approvalPolicy":         tc.Cluster.PoolConfig.ApprovalPolicy,
		},
		"team": map[string]any{
			"id":              tc.Space.TeamID,
			"name":            teamName,
			"approverName":    approverName,
			"approverContact": approverContact,
		},
		"member": map[string]any{
			"id":          tc.Token.MemberID,
			"username":    tc.Token.Username,
			"displayName": tc.Token.DisplayName,
		},
		"permissions":  tc.Token.Permissions,
		"vaultSecrets": vaultSecrets,
		"allocated": map[string]any{
			"volumes": volumes,
			"routes":  routes,
		},
		"pluginTools": pluginTools,
		"aiKit":       kit.Summary(),
	})
}

// handleGetAIKit serves the team's credential-free AI Kit (Skills + MCP templates + sync archive)
// over Bearer token authentication so developers can run `kubeberth sync` without rotating tokens.
func (h *Handler) handleGetAIKit(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	teamName := tc.Space.TeamName
	if tc.Team != nil && tc.Team.Name != "" {
		teamName = tc.Team.Name
	}
	kit := ResolveTeamAIKit(r.Context(), h.store, tc.Space.TeamID, teamName)
	baseURL := h.resolveBaseURL(r)
	syncB64, err := BuildTeamRulesSyncB64(baseURL, kit)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to assemble AI kit archive"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"teamId":             kit.TeamID,
		"teamName":           kit.TeamName,
		"kitHash":            kit.KitHash,
		"includeBuiltinMcp":  kit.IncludeBuiltinMCP,
		"customInstructions": kit.CustomInstructions,
		"skills":             kit.Skills,
		"mcps":               kit.MCPs,
		"summary":            kit.Summary(),
		"mcpTemplateJson":    RenderMCPTemplateJSON(baseURL, kit),
		"syncPackB64":        syncB64,
	})
}

func (h *Handler) handleDiagnoseSpace(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	diag, err := h.k8sMgr.DiagnoseSpace(r.Context(), tc.Cluster, tc.Space.Namespace)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, diag)
}

func (h *Handler) handleListVaultSecrets(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	items, err := h.k8sMgr.ListVaultSecrets(r.Context(), tc.Cluster, tc.Space.Namespace)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"note":  "Plaintext Secret values are intentionally hidden. Mount these keys via Pod env[].valueFrom.secretKeyRef.",
		"items": items,
	})
}

func (h *Handler) handleListRequests(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	list, err := h.store.ListResourceRequests(r.Context(), tc.Cluster.ID, tc.Space.ID, status)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": list})
}

func (h *Handler) handleGetRequest(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	id := chi.URLParam(r, "id")
	req, err := h.store.GetResourceRequest(r.Context(), id)
	if err != nil || req.SpaceID != tc.Space.ID {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "request not found in this space"})
		return
	}
	approverName, approverContact := approverInfo(tc.Team)
	nextAction := "wait_for_approval"
	msg := fmt.Sprintf("Request is pending approval. Please contact %s (%s).", approverName, approverContact)
	switch req.Status {
	case "approved":
		nextAction = "ready_to_use"
		switch req.Type {
		case "storage":
			msg = fmt.Sprintf("Approved! Mount PersistentVolumeClaim %q in your workload spec.", req.ClaimName)
		case "nodeport":
			msg = fmt.Sprintf("Approved! NodePort %d provisioned via Service %q (%s).", req.AllocatedPort, req.ResourceName, req.AccessURL)
		case "route":
			msg = fmt.Sprintf("Approved! Gateway API %s provisioned at %s.", req.ResourceName, req.AccessURL)
		case "quota":
			msg = "Approved! Space ResourceQuota has been updated."
		}
	case "rejected":
		nextAction = "rejected"
		msg = fmt.Sprintf("Request rejected by %s: %s", req.ReviewedBy, req.RejectReason)
	case "expired":
		nextAction = "expired"
		msg = "This temporary preview lease has expired."
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"request":    req,
		"status":     req.Status,
		"riskTier":   req.RiskTier,
		"nextAction": nextAction,
		"approver":   map[string]string{"name": approverName, "contact": approverContact},
		"message":    msg,
	})
}

func (h *Handler) handleCreateRequest(w http.ResponseWriter, r *http.Request) {
	taskID, taskErr := store.TaskIDFromRequest(r)
	if taskErr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid task identifier"})
		return
	}
	tc := getTokenCtx(r)
	if !tc.Token.Permissions.AllowWrite {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "write permission required to submit resource requests"})
		return
	}
	if tc.Space.Frozen {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": fmt.Sprintf("Space %q is frozen under Production Lock. Ask a team lead to request a production change or submit the tested version for release approval.", tc.Space.Name)})
		return
	}

	var raw map[string]any
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	if field := findForbiddenGatewaySelectionField(raw); field != "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": fmt.Sprintf("field %q is not allowed: submit an access intent only (type: \"route\") without selecting a specific gateway or Ingress class; the platform maps routes to Gateway API HTTPRoute/TCPRoute according to cluster policy.", field),
		})
		return
	}
	rawBytes, err := json.Marshal(raw)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	var body struct {
		Type        string                  `json:"type"`
		Protocol    string                  `json:"protocol"` // http | tcp (for route)
		Reason      string                  `json:"reason"`
		LeaseHours  int                     `json:"leaseHours"` // Optional for Yellow temporary preview route
		VolumeName  string                  `json:"volumeName"`
		Size        string                  `json:"size"`
		ServiceName string                  `json:"serviceName"`
		ServicePort int                     `json:"servicePort"`
		Subdomain   string                  `json:"subdomain"`
		TargetQuota store.ResourceQuotaSpec `json:"targetQuota"`
	}
	if err := json.Unmarshal(rawBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	body.Type = strings.ToLower(strings.TrimSpace(body.Type))
	body.Protocol = strings.ToLower(strings.TrimSpace(body.Protocol))
	body.Reason = strings.TrimSpace(body.Reason)
	approverName, approverContact := approverInfo(tc.Team)

	switch body.Type {
	case "storage":
		body.VolumeName = k8s.SanitizeName(body.VolumeName)
		body.Size = strings.TrimSpace(body.Size)
		if body.VolumeName == "" || body.VolumeName == "default" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "volumeName is required for storage request"})
			return
		}
		if body.Size == "" {
			body.Size = "5Gi"
		}
		if _, err := resource.ParseQuantity(body.Size); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": fmt.Sprintf("invalid storage size %q (example: 10Gi)", body.Size)})
			return
		}
		if body.Reason == "" {
			body.Reason = "Persistent storage requested by AI assistant"
		}
	case "route":
		if body.Protocol == "" {
			body.Protocol = "http"
		}
		if body.Protocol != "http" && body.Protocol != "tcp" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "protocol must be http or tcp"})
			return
		}
		if tc.Cluster.PoolConfig.GatewayPlugin == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error":    fmt.Sprintf("External exposure is disabled because no Gateway API plugin is enabled on cluster %q. Use `kubectl port-forward` for local self-testing, or ask %s (%s) to enable a Gateway API plugin in KubeBerth Console.", tc.Cluster.Name, approverName, approverContact),
				"approver": map[string]string{"name": approverName, "contact": approverContact},
			})
			return
		}
		body.ServiceName = strings.TrimSpace(body.ServiceName)
		body.Subdomain = strings.ToLower(strings.TrimSpace(body.Subdomain))
		if body.ServiceName == "" || body.ServicePort <= 0 || body.ServicePort > 65535 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "serviceName and valid servicePort (1-65535) are required"})
			return
		}
		if body.Protocol == "http" && body.Subdomain == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "subdomain is required for HTTP route request"})
			return
		}
		if body.Reason == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "reason is required when requesting external exposure"})
			return
		}
	case "nodeport":
		if !tc.Cluster.PoolConfig.AllowEmergencyNodePort {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error":    fmt.Sprintf("Direct NodePort requests are disabled on cluster %q. Use `kubectl port-forward` for local testing, or request a Gateway API route (type: \"route\", protocol: \"http\" or \"tcp\") instead.", tc.Cluster.Name),
				"approver": map[string]string{"name": approverName, "contact": approverContact},
			})
			return
		}
		body.ServiceName = strings.TrimSpace(body.ServiceName)
		if body.ServiceName == "" || body.ServicePort <= 0 || body.ServicePort > 65535 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "serviceName and valid servicePort are required for nodeport request"})
			return
		}
		if body.Reason == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "reason is required when requesting external NodePort exposure"})
			return
		}
	case "quota":
		if body.TargetQuota.CPULimit == "" && body.TargetQuota.MemoryLimit == "" && body.TargetQuota.StorageLimit == "" && body.TargetQuota.MaxPods <= 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "targetQuota must specify at least one of cpuLimit, memoryLimit, storageLimit, or maxPods"})
			return
		}
		if body.Reason == "" {
			body.Reason = "Quota expansion requested by AI assistant"
		}
	case "ingress":
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "direct Ingress requests are prohibited; submit an access intent with type: \"route\" and let the platform map it to Gateway API HTTPRoute/TCPRoute by policy (do not select a specific gateway)"})
		return
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "type must be one of: storage, route, nodeport, quota"})
		return
	}

	baseURL := h.resolveBaseURL(r)

	unlock, err := store.LockResourceOperations(r.Context(), h.store, tc.Cluster.ID)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "resource operation in progress; retry later"})
		return
	}
	defer unlock()
	candidate := &store.ResourceRequest{ClusterID: tc.Cluster.ID, SpaceID: tc.Space.ID, MemberID: tc.Token.MemberID, Type: body.Type, Protocol: body.Protocol, VolumeName: body.VolumeName, ServiceName: body.ServiceName, ServicePort: body.ServicePort, Subdomain: body.Subdomain, TargetQuota: body.TargetQuota}
	existing, err := h.store.ListResourceRequests(r.Context(), tc.Cluster.ID, tc.Space.ID, "")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "cannot check existing requests"})
		return
	}
	for _, ex := range existing {
		if (ex.Status == "pending" || ex.Status == "approved") && store.SameRequestTarget(ex, candidate) {
			next := "wait_for_approval"
			if ex.Status == "approved" {
				next = "use_resource"
			}
			if taskID != "" {
				if err := h.store.RecordAuditEvent(r.Context(), &store.AuditEvent{TaskID: taskID, ClusterID: tc.Cluster.ID, TeamID: tc.Space.TeamID, SpaceID: tc.Space.ID, Namespace: tc.Space.Namespace, MemberID: tc.Token.MemberID, Username: tc.Token.Username, TokenID: tc.Token.ID, TokenName: tc.Token.Name, Verb: "reuse", Resource: "requests", Name: ex.ID, StatusCode: http.StatusOK}); err != nil {
					writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "cannot record request reuse"})
					return
				}
			}
			writeJSON(w, http.StatusOK, map[string]any{"reused": true, "requestId": ex.ID, "taskId": taskID, "request": ex, "status": ex.Status, "riskTier": ex.RiskTier, "nextAction": next, "approver": map[string]string{"name": approverName, "contact": approverContact}, "pollUrl": fmt.Sprintf("%s/openapi/v1/requests/%s", baseURL, ex.ID)})
			return
		}
	}

	if body.Type == "storage" {
		for _, ex := range existing {
			if ex.Status == "approved" && ex.Type == "storage" && ex.VolumeName == body.VolumeName {
				writeJSON(w, http.StatusConflict, map[string]any{"error": "resource already allocated by another request"})
				return
			}
		}
	}

	reqObj := &store.ResourceRequest{
		TaskTokenID: tc.Token.ID,
		TaskID:      taskID,
		ID:          "req-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Type:        body.Type,
		Protocol:    body.Protocol,
		Status:      "pending",
		ClusterID:   tc.Cluster.ID,
		ClusterName: tc.Cluster.Name,
		TeamID:      tc.Space.TeamID,
		TeamName:    tc.Space.TeamName,
		SpaceID:     tc.Space.ID,
		SpaceName:   tc.Space.Name,
		Namespace:   tc.Space.Namespace,
		MemberID:    tc.Token.MemberID,
		Username:    tc.Token.Username,
		Reason:      body.Reason,
		LeaseHours:  body.LeaseHours,
		VolumeName:  body.VolumeName,
		Size:        body.Size,
		ServiceName: body.ServiceName,
		ServicePort: body.ServicePort,
		Subdomain:   body.Subdomain,
		TargetQuota: body.TargetQuota,
	}

	// Evaluate Tri-Color Risk Tier (Green auto-approve / Yellow lease auto-approve / Red manual approval)
	tier, leaseHrs := h.classifyRisk(r.Context(), tc.Cluster, tc.Space, reqObj)
	reqObj.RiskTier = tier
	if tier == "yellow" && leaseHrs > 0 {
		reqObj.LeaseHours = leaseHrs
		exp := time.Now().UTC().Add(time.Duration(leaseHrs) * time.Hour)
		reqObj.ExpiresAt = &exp
	}

	if err := h.store.CreateResourceRequest(r.Context(), reqObj); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	pollURL := fmt.Sprintf("%s/openapi/v1/requests/%s", baseURL, reqObj.ID)

	// Green / Yellow auto-approve and provision immediately!
	if (tier == "green" || tier == "yellow") && h.providers != nil {
		if err := h.autoProvision(r.Context(), tc.Cluster, tc.Space, reqObj); err == nil {
			now := time.Now().UTC()
			reqObj.Status = "approved"
			reqObj.AutoApproved = true
			reqObj.ReviewedBy = "kubeberth-auto(" + tier + ")"
			reqObj.ReviewedAt = &now
			_ = h.store.UpdateResourceRequest(r.Context(), reqObj)
			if h.eventBus != nil {
				h.eventBus.Publish(r.Context(), events.EventRequestAutoApproved, reqObj)
			}
			msg := fmt.Sprintf("Auto-approved (%s tier)! Resource provisioned immediately.", tier)
			if reqObj.ClaimName != "" {
				msg = fmt.Sprintf("Green-tier auto-approved! Mount PersistentVolumeClaim %q immediately.", reqObj.ClaimName)
			} else if reqObj.AccessURL != "" {
				msg = fmt.Sprintf("%s-tier auto-approved! Gateway API route ready at %s.", strings.ToUpper(tier[:1])+tier[1:], reqObj.AccessURL)
			}
			writeJSON(w, http.StatusCreated, map[string]any{
				"request":    reqObj,
				"status":     "approved",
				"riskTier":   tier,
				"nextAction": "ready_to_use",
				"pollUrl":    pollURL,
				"message":    msg,
			})
			return
		}
		// If auto-provisioning encountered a cluster issue (e.g., CRD missing), downgrade to Red manual pending
		reqObj.RiskTier = "red"
		_ = h.store.UpdateResourceRequest(r.Context(), reqObj)
	}

	if h.eventBus != nil {
		h.eventBus.Publish(r.Context(), events.EventRequestCreated, reqObj)
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"request":    reqObj,
		"status":     "pending",
		"riskTier":   reqObj.RiskTier,
		"nextAction": "wait_for_approval",
		"approver":   map[string]string{"name": approverName, "contact": approverContact},
		"pollUrl":    pollURL,
		"message":    fmt.Sprintf("Red-tier request %s submitted for manual approval. Tell the user to contact %s (%s) to approve in KubeBerth Console, then poll GET %s.", reqObj.ID, approverName, approverContact, pollURL),
	})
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

func findForbiddenGatewaySelectionField(raw map[string]any) string {
	for k, v := range raw {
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

func (h *Handler) classifyRisk(ctx context.Context, c *store.Cluster, sp *store.Space, r *store.ResourceRequest) (string, int) {
	pol := c.PoolConfig.ApprovalPolicy
	// A production destination on a shared development cluster still needs human review.
	if store.ProductionEnv(c.Env) || store.ProductionEnv(sp.Environment) {
		return "red", 0
	}
	if targets, err := store.LoadProductionTargets(ctx, h.store); err != nil || targets[sp.ID] {
		return "red", 0
	}
	// Non-dev environments always require Red manual approval (both cluster env and explicit Space env label)
	if pol.RequireManualForNonDev {
		if !strings.EqualFold(c.Env, "dev") {
			return "red", 0
		}
		if spEnv := strings.TrimSpace(sp.Environment); spEnv != "" && !strings.EqualFold(spEnv, "dev") && !strings.EqualFold(spEnv, "development") && spEnv != "开发" {
			return "red", 0
		}
	}
	// Quota, NodePort, and TCP exposure always require Red manual approval
	if r.Type == "quota" || r.Type == "nodeport" || (r.Type == "route" && r.Protocol == "tcp") {
		return "red", 0
	}
	// Storage: Green if <= AutoApproveStorageMaxGi and fits inside Space Quota.StorageLimit
	if r.Type == "storage" {
		if pol.AutoApproveStorageMaxGi <= 0 {
			return "red", 0
		}
		qty, err := resource.ParseQuantity(r.Size)
		if err != nil {
			return "red", 0
		}
		maxBytes := int64(pol.AutoApproveStorageMaxGi) * 1024 * 1024 * 1024
		if qty.Value() > maxBytes {
			return "red", 0
		}
		if sp.Quota.StorageLimit != "" {
			if qLim, err := resource.ParseQuantity(sp.Quota.StorageLimit); err == nil {
				used := h.k8sMgr.GetSpaceStorageBytes(ctx, c, sp.Namespace)
				if used+qty.Value() > qLim.Value() {
					return "red", 0
				}
			}
		}
		return "green", 0
	}
	// HTTP Route in dev under baseDomain
	if r.Type == "route" && r.Protocol == "http" {
		if strings.Contains(r.Subdomain, ".") {
			// Custom external domain always requires Red manual approval
			return "red", 0
		}
		if !pol.AutoApproveDevHTTPRoute {
			return "red", 0
		}
		if r.LeaseHours > 0 {
			maxLease := pol.DefaultLeaseHours
			if maxLease <= 0 {
				maxLease = 72
			}
			hrs := r.LeaseHours
			if hrs > maxLease*3 {
				hrs = maxLease * 3
			}
			return "yellow", hrs
		}
		health := h.k8sMgr.CheckServiceHealth(ctx, c, sp.Namespace, r.ServiceName)
		if health == "healthy" {
			return "green", 0
		}
		// Service not yet ready -> Yellow temporary preview lease if DefaultLeaseHours configured
		if pol.DefaultLeaseHours > 0 {
			return "yellow", pol.DefaultLeaseHours
		}
		return "red", 0
	}
	return "red", 0
}

func (h *Handler) autoProvision(ctx context.Context, c *store.Cluster, sp *store.Space, reqObj *store.ResourceRequest) error {
	cc, err := h.k8sMgr.GetClient(c)
	if err != nil {
		return err
	}
	labels := map[string]string{
		"kubeberth.io/managed-by": "kubeberth",
		"kubeberth.io/request-id": reqObj.ID,
		"kubeberth.io/risk-tier":  reqObj.RiskTier,
		"kubeberth.io/space":      k8s.SanitizeName(sp.Name),
	}
	switch reqObj.Type {
	case "storage":
		claimName := k8s.SanitizeName(reqObj.VolumeName)
		res, err := h.providers.GetStorageProvider("k8s-pvc").ProvisionStorage(ctx, cc.Clientset, provider.StorageSpec{
			Namespace:    sp.Namespace,
			ClaimName:    claimName,
			Size:         reqObj.Size,
			StorageClass: c.DefaultStorageClass,
			Labels:       labels,
		})
		if err != nil {
			return err
		}
		reqObj.ClaimName = res.ClaimName
		reqObj.StorageClass = res.StorageClass
		reqObj.ResourceName = res.ClaimName
		_ = h.store.UpsertResourceAttribution(ctx, &store.ResourceAttribution{
			ClusterID:       c.ID,
			Namespace:       sp.Namespace,
			APIGroup:        "",
			Resource:        "persistentvolumeclaims",
			Name:            res.ClaimName,
			CreatedByUserID: reqObj.MemberID,
			CreatedByUser:   reqObj.Username,
			UpdatedByUserID: reqObj.MemberID,
			UpdatedByUser:   reqObj.Username,
		})
		return nil
	case "route":
		baseDomain := strings.TrimSpace(c.PoolConfig.BaseDomain)
		if baseDomain == "" {
			baseDomain = "dev.local"
		}
		host := fmt.Sprintf("%s.%s", reqObj.Subdomain, baseDomain)
		ok, _, err := h.k8sMgr.CheckHostAvailable(ctx, c, host)
		if err != nil || !ok {
			return fmt.Errorf("host %s unavailable", host)
		}
		routeName := fmt.Sprintf("kb-rt-%s", k8s.SanitizeName(reqObj.Subdomain))
		routeProv := h.providers.GetRouteProvider(c.PoolConfig.GatewayPlugin)
		res, err := routeProv.ProvisionRoute(ctx, cc.RestConfig, cc.Clientset, provider.RouteSpec{
			Protocol:         "http",
			Namespace:        sp.Namespace,
			Name:             routeName,
			Host:             host,
			HTTPPort:         int32(c.PoolConfig.GatewayHTTPPort),
			PublicHost:       k8s.ResolveClusterPublicHost(c, h.publicURL),
			ServiceName:      reqObj.ServiceName,
			ServicePort:      int32(reqObj.ServicePort),
			GatewayClassName: c.PoolConfig.GatewayClassName,
			GatewayName:      c.PoolConfig.GatewayName,
			GatewayNamespace: c.PoolConfig.GatewayNamespace,
			Labels:           labels,
		})
		if err != nil {
			return err
		}
		reqObj.AllocatedHost = res.Host
		reqObj.AccessURL = res.AccessURL
		reqObj.ResourceName = res.ResourceName
		reqObj.RouteProvider = res.ProviderName
		return nil
	}
	return fmt.Errorf("type %s not eligible for auto-provision", reqObj.Type)
}

// --- In-Cluster Source Builds via OpenAPI ---

func (h *Handler) handleListBuilds(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	list, err := h.store.ListBuilds(r.Context(), tc.Space.ID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	for _, b := range list {
		if b.Status == "queued" || b.Status == "running" {
			st := h.k8sMgr.SyncBuildStatus(r.Context(), tc.Cluster, b)
			if st != b.Status {
				b.Status = st
				_ = h.store.UpdateBuild(r.Context(), b)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": list})
}

func (h *Handler) handleGetBuild(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	b, err := h.store.GetBuild(r.Context(), chi.URLParam(r, "id"))
	if err != nil || b.SpaceID != tc.Space.ID {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "build not found in this space"})
		return
	}
	if b.Status == "queued" || b.Status == "running" {
		st := h.k8sMgr.SyncBuildStatus(r.Context(), tc.Cluster, b)
		if st != b.Status {
			b.Status = st
			_ = h.store.UpdateBuild(r.Context(), b)
		}
	}
	logs, _ := h.k8sMgr.GetBuildLogs(r.Context(), tc.Cluster, b)
	writeJSON(w, http.StatusOK, map[string]any{"build": b, "logs": logs})
}

func (h *Handler) handleCreateBuild(w http.ResponseWriter, r *http.Request) {
	taskID, taskErr := store.TaskIDFromRequest(r)
	if taskErr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid task identifier"})
		return
	}
	tc := getTokenCtx(r)
	reasons, checkErr := store.ProductionReasons(r.Context(), h.store, tc.Cluster, tc.Space)
	if checkErr != nil || len(reasons) > 0 {
		writeJSON(w, 403, map[string]any{"error": "Build in an authorized development space, then submit a tested version for release approval.", "nextAction": "use_development_space"})
		return
	}
	if !tc.Token.Permissions.AllowWrite || tc.Space.Frozen {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "write permission required and Space must not be frozen"})
		return
	}
	var req struct {
		AppName        string `json:"appName"`
		GitURL         string `json:"gitUrl"`
		GitRef         string `json:"gitRef"`
		ContextDir     string `json:"contextDir"`
		DockerfilePath string `json:"dockerfilePath"`
		ImageTag       string `json:"imageTag"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	req.AppName = strings.TrimSpace(req.AppName)
	if req.AppName == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "appName is required"})
		return
	}
	req.AppName = k8s.SanitizeName(req.AppName)
	gitURL, gitRef, err := store.ResolveBuildSource(tc.Space, req.GitURL, req.GitRef)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if req.DockerfilePath == "" {
		req.DockerfilePath = "Dockerfile"
	}
	tag, err := store.ValidateBuildImageTag(req.ImageTag)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if tag == "" {
		tag = time.Now().Format("20060102-150405")
	}

	reg, regPrefix, err := store.ResolveBuildRegistryPrefix(r.Context(), h.store, tc.Space)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if regPrefix == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "no Container Registry bound to this Space; ask your admin to bind a Registry in Space settings"})
		return
	}
	targetImage, err := store.ValidateBuildTargetImage(fmt.Sprintf("%s/%s:%s", regPrefix, req.AppName, tag), regPrefix)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	buildID := "bld-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	rec := &store.BuildRecord{
		TaskTokenID:    tc.Token.ID,
		TaskID:         taskID,
		ID:             buildID,
		ClusterID:      tc.Cluster.ID,
		SpaceID:        tc.Space.ID,
		Namespace:      tc.Space.Namespace,
		AppName:        req.AppName,
		GitURL:         gitURL,
		GitRef:         gitRef,
		ContextDir:     req.ContextDir,
		DockerfilePath: req.DockerfilePath,
		TargetImage:    targetImage,
		TargetArch:     tc.Cluster.Arch,
		JobName:        "kb-" + buildID,
		Status:         "running",
		TriggeredBy:    tc.Token.Username,
	}
	if err := h.k8sMgr.StartKanikoBuild(r.Context(), tc.Cluster, tc.Space, reg, rec); err != nil {
		rec.Status = "failed"
		rec.ErrorMsg = err.Error()
		_ = h.store.CreateBuild(r.Context(), rec)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "build": rec})
		return
	}
	_ = h.store.CreateBuild(r.Context(), rec)
	if h.eventBus != nil {
		h.eventBus.Publish(r.Context(), events.EventBuildStarted, rec)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"build": rec})
}

func (h *Handler) handleGetReadiness(w http.ResponseWriter, r *http.Request) {
	tc := getTokenCtx(r)
	attrs, _ := h.store.ListResourceAttributions(r.Context(), tc.Cluster.ID, tc.Space.Namespace, "")
	audits, _ := h.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: tc.Cluster.ID, Namespace: tc.Space.Namespace, OnlyExec: true, Limit: 50})
	plan, err := h.capture.InspectSpace(r.Context(), tc.Cluster, tc.Space.Namespace, attrs, audits)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	errorCount := 0
	warnCount := 0
	for _, hz := range plan.Hazards {
		if hz.Severity == "error" {
			errorCount++
		} else if hz.Severity == "warning" {
			warnCount++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ready":         errorCount == 0,
		"errorCount":    errorCount,
		"warningCount":  warnCount,
		"resourceCount": len(plan.Resources),
		"images":        plan.Images,
		"hazards":       plan.Hazards,
	})
}

func approverInfo(team *store.Team) (string, string) {
	name := "Cluster Admin"
	contact := "Contact your cluster administrator"
	if team != nil {
		if team.ApproverName != "" {
			name = team.ApproverName
		}
		if team.ApproverContact != "" {
			contact = team.ApproverContact
		}
	}
	return name, contact
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
