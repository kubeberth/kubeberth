package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/cmd/kubeberth/version"
	"github.com/kubeberth/kubeberth/internal/bundle"
	"github.com/kubeberth/kubeberth/internal/capture"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/mcp"
	"github.com/kubeberth/kubeberth/internal/openapi"
	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/proxy"
	"github.com/kubeberth/kubeberth/internal/server/ui"
	"github.com/kubeberth/kubeberth/internal/store"
)

type ctxKey string

const identityCtxKey ctxKey = "kb_identity"

type Config struct {
	Addr         string
	AccessPackCA []byte // Public trust anchor for the public endpoint only; never the upstream cluster CA.
	PublicURL    string
	Mode         string // control | delivery
	LoadedBundle *bundle.LoadedBundle
	EventBus     *events.Bus
	Providers    *provider.Registry
}

type Server struct {
	cfg          Config
	store        store.Repository
	k8sMgr       *k8s.Manager
	registry     *ext.Registry
	eventBus     *events.Bus
	providers    *provider.Registry
	proxyH       *proxy.Handler
	openAPIH     *openapi.Handler
	mcpH         *mcp.Handler
	capture      *capture.Engine
	helmEng      *helm.Engine
	slowObserver       *slowRequestObserver
	router             chi.Router
	rolloutMu          sync.Mutex
	rolloutOnce        sync.Once
	rolloutBaseCtx     context.Context
	rolloutWatches     sync.Map
	rolloutWG          sync.WaitGroup
	prodRolloutPoll    time.Duration
	prodRolloutTimeout time.Duration
}

func New(cfg Config, st store.Repository, k8sMgr *k8s.Manager, reg *ext.Registry) *Server {
	if cfg.Mode == "" {
		cfg.Mode = "control"
	}
	bus := cfg.EventBus
	if bus == nil {
		bus = events.NewBus(st, cfg.PublicURL)
	}
	provs := cfg.Providers
	if provs == nil {
		provs = provider.NewRegistry()
	}
	capEng := capture.NewEngine(k8sMgr)
	s := &Server{
		cfg:          cfg,
		store:        st,
		k8sMgr:       k8sMgr,
		registry:     reg,
		eventBus:     bus,
		providers:    provs,
		proxyH:       proxy.NewHandler(st, k8sMgr, reg, cfg.PublicURL),
		openAPIH:     openapi.NewHandler(st, k8sMgr, capEng, provs, bus, cfg.PublicURL),
		capture:      capEng,
		helmEng:      helm.NewEngine(),
		slowObserver: newSlowRequestObserver(slowRequestConfig{}),
	}
	s.mcpH = mcp.NewHandler(st, k8sMgr, capEng, s.openAPIH.Routes())
	if st != nil {
		_ = store.EnsureBuiltinAISkills(context.Background(), st)
	}
	s.setupRoutes()
	return s
}

func (s *Server) Handler() http.Handler { return s.router }

func (s *Server) setupRoutes() {
	r := chi.NewRouter()
	r.Use(middleware.Recoverer)
	r.Use(middleware.RealIP)
	r.Use(s.corsMiddleware)
	r.Use(s.slowObserver.middleware)

	// K8s API Guardrail Proxy, AI Self-Service OpenAPI & MCP Server (Control Mode)
	if s.cfg.Mode != "delivery" {
		r.Handle("/k8s-proxy/{clusterID}/t/{token}", s.proxyH)
		r.Handle("/k8s-proxy/{clusterID}/t/{token}/*", s.proxyH)
		r.Handle("/k8s-proxy/{clusterID}", s.proxyH)
		r.Handle("/k8s-proxy/{clusterID}/*", s.proxyH)
		r.Mount("/openapi/v1", s.openAPIH.Routes())
		r.Handle("/mcp", s.mcpH)
	}

	r.Route("/api/v1", func(api chi.Router) {
		api.Get("/health", s.handleHealth)
		api.Get("/auth/status", s.handleAuthStatus)
		api.Post("/auth/setup", s.handleFirstBootSetup)
		api.Post("/auth/login", s.handleLogin)
		api.Post("/auth/logout", s.handleLogout)
		api.Get("/auth/sso/login", s.handleSSOLogin)
		api.Get("/auth/sso/callback", s.handleSSOCallback)

		// Public Employee Self-Service Invite Preview & Onboarding (v0.3 Module B)
		api.Get("/portal/invite/{code}", s.handlePortalPreviewInvite)
		api.Post("/portal/join", s.handlePortalJoin)

		// Sandboxed Extension UI Reverse Proxy (accepts session cookie, Bearer token, or instance-scoped kb_ui_token)
		if s.cfg.Mode != "delivery" {
			api.HandleFunc("/market/installs/{id}/ui/{pageIdx}", s.handlePublicMarketUIProxy)
			api.HandleFunc("/market/installs/{id}/ui/{pageIdx}/*", s.handlePublicMarketUIProxy)
		}

		api.Group(func(authed chi.Router) {
			authed.Use(s.requireAuth)

			authed.Get("/auth/me", s.handleMe)
			authed.Post("/auth/change-password", s.handleChangePassword)

			// Employee Self-Service Portal (accessible to members/leads/admins)
			authed.Get("/portal/me", s.handlePortalMe)
			authed.Post("/portal/accept-invite", s.handlePortalAcceptInvite)
			authed.Get("/portal/spaces/{id}/overview", s.handlePortalSpaceOverview)
			authed.Get("/portal/spaces/{id}/pods/{pod}/logs", s.handlePortalPodLogs)
			authed.Post("/portal/spaces", s.handlePortalVendSpace)
			authed.Post("/portal/tokens/{id}/renew", s.handlePortalRenewToken)
			authed.Get("/portal/ai-kit", s.handlePortalGetAIKit)
			authed.Get("/portal/teams/{id}/ai-kit.zip", s.handlePortalDownloadAIKitZip)

			// Usage Dashboard & Real Metrics Time-Series
			authed.Get("/usage", s.handleUsageSummary)
			authed.Get("/governance", s.handleGovernance)
			authed.Get("/metrics/series", s.handleMetricsSeries)

			// Teams
			authed.Get("/teams", s.handleListTeams)
			authed.Post("/teams", s.handleCreateTeam)
			authed.Put("/teams/{id}", s.handleUpdateTeam)
			authed.Delete("/teams/{id}", s.handleDeleteTeam)
			authed.Post("/teams/{id}/members", s.handleAddTeamMember)
			authed.Delete("/teams/{id}/members/{memberId}", s.handleRemoveTeamMember)
			authed.Get("/teams/{id}/ai-kit", s.handleGetTeamAIKit)
			authed.Put("/teams/{id}/ai-kit", s.handleSaveTeamAIKit)
			authed.Get("/teams/{id}/ai-kit/preview", s.handlePreviewTeamAIKit)

			// Team AI Kit: Skill Market & MCP Catalog
			authed.Get("/ai-kit/teams", s.handleListTeamAIKitSummaries)
			authed.Get("/ai-kit/skills", s.handleListAISkills)
			authed.Post("/ai-kit/skills", s.handleCreateAISkill)
			authed.Post("/ai-kit/skills/import", s.handleImportAISkillURL)
			authed.Put("/ai-kit/skills/{id}", s.handleUpdateAISkill)
			authed.Delete("/ai-kit/skills/{id}", s.handleDeleteAISkill)
			authed.Get("/ai-kit/mcps", s.handleListAIMCPServers)
			authed.Post("/ai-kit/mcps", s.handleCreateAIMCPServer)
			authed.Put("/ai-kit/mcps/{id}", s.handleUpdateAIMCPServer)
			authed.Delete("/ai-kit/mcps/{id}", s.handleDeleteAIMCPServer)

			// Members (Default no-login, optional console login for admins, CSV batch import & 1-click offboard)
			authed.Get("/members", s.handleListMembers)
			authed.Post("/members", s.handleCreateMember)
			authed.Post("/members/import-csv", s.handleImportMembersCSV)
			authed.Put("/members/{id}", s.handleUpdateMember)
			authed.Post("/members/{id}/offboard", s.handleOffboardMember)
			authed.Delete("/members/{id}", s.handleDeleteMember)

			// Space Templates, Team Invites & Enterprise SSO (v0.3 Module B)
			authed.Get("/space-templates", s.handleListSpaceTemplates)
			authed.Post("/space-templates", s.handleCreateSpaceTemplate)
			authed.Put("/space-templates/{id}", s.handleUpdateSpaceTemplate)
			authed.Delete("/space-templates/{id}", s.handleDeleteSpaceTemplate)
			authed.Get("/invites", s.handleListTeamInvites)
			authed.Post("/invites", s.handleCreateTeamInvite)
			authed.Delete("/invites/{id}", s.handleDeleteTeamInvite)
			authed.Get("/sso/config", s.handleGetSSOConfig)
			authed.Put("/sso/config", s.handleSaveSSOConfig)

			// Release Tracks & Immutable App Releases (v0.3 Module A: Dev -> Test -> Prod + Helm Chart Export)
			authed.Get("/release-tracks", s.handleListReleaseTracks)
			authed.Post("/release-tracks", s.handleCreateReleaseTrack)
			authed.Get("/release-tracks/{id}", s.handleGetReleaseTrack)
			authed.Put("/release-tracks/{id}", s.handleUpdateReleaseTrack)
			authed.Delete("/release-tracks/{id}", s.handleDeleteReleaseTrack)
			authed.Get("/release-tracks/{id}/releases", s.handleListTrackReleases)
			authed.Post("/release-tracks/{id}/cut", s.handleCutRelease)
			authed.Get("/releases/{id}", s.handleGetAppRelease)
			authed.Get("/releases/{id}/diff", s.handleDiffRelease)
			authed.Post("/releases/{id}/promote-test", s.handlePromoteReleaseToTest)
			authed.Post("/releases/{id}/verify-test", s.handleVerifyReleaseTest)
			authed.Post("/releases/{id}/promote-prod", s.handlePromoteReleaseToProd)
			authed.Post("/releases/{id}/rollback-prod", s.handleRollbackReleaseProd)
			authed.Get("/releases/{id}/export-helm", s.handleExportReleaseHelm)

			// Multi-Cluster Registry, Web UI Cluster Bootstrap & Pool Governance
			authed.Get("/clusters", s.handleListClusters)
			authed.Post("/clusters", s.handleCreateCluster)
			authed.Post("/clusters/bootstrap-job", s.handleStartClusterBootstrap)
			authed.Get("/clusters/bootstrap-job/{id}", s.handleGetClusterBootstrapJob)
			authed.Delete("/clusters/{id}", s.handleDeleteCluster)
			authed.Post("/clusters/{id}/refresh", s.handleRefreshCluster)
			authed.Put("/clusters/{id}/pool-config", s.handleUpdateClusterPoolConfig)
			authed.Get("/clusters/{id}/namespaces", s.handleListClusterNamespaces)
			authed.Get("/clusters/{id}/resources", s.handleListClusterResources)
			authed.Get("/clusters/{id}/pods/{namespace}/{pod}/logs", s.handlePodLogs)

			// Cluster Resource Pool Ledgers & Pure Gateway API Adapters
			authed.Get("/clusters/{id}/gateways", s.handleClusterGateways)
			authed.Post("/clusters/{id}/gateways/bootstrap", s.handleBootstrapGateway)
			authed.Get("/clusters/{id}/pools/storage", s.handleClusterStoragePool)
			authed.Get("/clusters/{id}/pools/ports", s.handleClusterPortPool)
			authed.Get("/clusters/{id}/pools/routes", s.handleClusterRoutePool)

			// Container Registries (v0.2)
			authed.Get("/registries", s.handleListRegistries)
			authed.Post("/registries", s.handleCreateRegistry)
			authed.Delete("/registries/{id}", s.handleDeleteRegistry)

			// Reusable Source Repositories Catalog (optional prefill, zero Git hosting/auth)
			authed.Get("/source-repositories", s.handleListSourceRepositories)
			authed.Post("/source-repositories", s.handleCreateSourceRepository)
			authed.Delete("/source-repositories/{id}", s.handleDeleteSourceRepository)

			// Project Spaces (项目空间)
			authed.Get("/spaces", s.handleListSpaces)
			authed.Post("/spaces", s.handleCreateSpace)
			authed.With(s.requireSpaceAccess).Put("/spaces/{id}", s.handleUpdateSpace)
			authed.With(s.requireSpaceAccess).Delete("/spaces/{id}", s.handleDeleteSpace)
			authed.Get("/spaces/{id}/production", s.handleProductionWorkloads)
			authed.Post("/spaces/{id}/production/verifications", s.handleServiceVerification)
			authed.Post("/spaces/{id}/production/preview", s.handleProductionPreview)
			authed.Post("/spaces/{id}/production/execute", s.handleProductionExecute)
			authed.Post("/spaces/{id}/production/requests", s.handleProductionRequest)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/topology", s.handleSpaceTopology)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/resources/yaml", s.handleGetSpaceResourceYAML)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/resources/yaml", s.handleApplySpaceResourceYAML)
			authed.With(s.requireSpaceAccess).Delete("/spaces/{id}/resources/yaml", s.handleDeleteSpaceResourceYAML)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/workloads/action", s.handleSpaceWorkloadAction)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/rollout-status", s.handleSpaceRolloutStatus)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/diagnose", s.handleSpaceDiagnose)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/volumes", s.handleAllocateSpaceVolume)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/secrets", s.handleListSpaceSecrets)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/secrets", s.handleUpsertSpaceSecret)
			authed.With(s.requireSpaceAccess).Delete("/spaces/{id}/secrets/{name}", s.handleDeleteSpaceSecret)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/snapshots", s.handleListSpaceSnapshots)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/snapshots", s.handleCreateSpaceSnapshot)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/snapshots/{snapId}/rollback", s.handleRollbackSpaceSnapshot)
			authed.With(s.requireSpaceAccess).Delete("/spaces/{id}/snapshots/{snapId}", s.handleDeleteSpaceSnapshot)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/freeze", s.handleFreezeSpace)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/sleep", s.handleSleepSpace)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/wake", s.handleWakeSpace)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/builds", s.handleListSpaceBuilds)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/builds", s.handleCreateSpaceBuild)
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/builds/{buildId}/logs", s.handleGetSpaceBuildLogs)

			// Helm Chart Export & Catalog Publish from Space
			authed.With(s.requireSpaceAccess).Get("/spaces/{id}/capture/plan", s.handleCapturePlan)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/capture/preview", s.handleCapturePreview)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/capture/export", s.handleCaptureExportChart)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/capture/publish", s.handleCapturePublishChart)
			authed.With(s.requireSpaceAccess).Post("/spaces/{id}/capture/export-offline", s.handleCaptureExportOffline)

			// Resource Requests & Approvals (AI OpenAPI -> Admin Console)
			authed.Get("/requests", s.handleListRequests)
			authed.Post("/requests", s.handleAdminCreateRequest)
			authed.Post("/requests/sweep", s.handleSweepLeasesNow)
			authed.Post("/requests/{id}/approve", s.handleApproveRequest)
			authed.Post("/requests/{id}/reject", s.handleRejectRequest)
			authed.Delete("/requests/{id}", s.handleDeleteRequest)

			if s.cfg.Mode != "delivery" {
				authed.Route("/market", s.marketRoutes)
			}

			// Legacy Chart catalog. Market drafts use a separate publication store.
			authed.Get("/charts", s.handleListCharts)
			authed.Post("/charts", s.handleUploadChart)
			authed.Get("/charts/{id}", s.handleGetChart)
			authed.Get("/charts/{id}/download", s.handleDownloadChart)
			authed.Post("/charts/{id}/offline-bundle", s.handleChartOfflineBundle)
			authed.Delete("/charts/{id}", s.handleDeleteChart)

			// Kubeconfig Tokens & AI Access Packs (kubeconfig.yaml + SKILL.md)
			authed.Get("/tokens", s.handleListTokens)
			authed.Post("/tokens", s.handleIssueToken)
			authed.Put("/tokens/{id}/permissions", s.handleUpdateTokenPermissions)
			authed.Post("/tokens/{id}/rotate", s.handleRotateToken)
			authed.Post("/tokens/{id}/revoke", s.handleRevokeToken)

			// Audit Timeline & CSV Compliance Export
			authed.Get("/audit", s.handleListAudit)
			authed.Get("/audit/task", s.handleAuditTask)
			authed.Get("/audit/export", s.handleExportAuditCSV)

			// Helm v3 Delivery & Release Center
			authed.Post("/helm/parse", s.handleHelmParse)
			authed.Get("/clusters/{id}/helm/releases", s.handleHelmListReleases)
			authed.Get("/clusters/{id}/helm/releases/{namespace}/{name}/history", s.handleHelmHistory)
			authed.Post("/clusters/{id}/helm/preflight", s.handleHelmPreflight)
			authed.Post("/clusters/{id}/helm/diff", s.handleHelmDiff)
			authed.Post("/clusters/{id}/helm/deploy", s.handleHelmDeploy)
			authed.Post("/clusters/{id}/helm/releases/{namespace}/{name}/rollback", s.handleHelmRollback)
			authed.Delete("/clusters/{id}/helm/releases/{namespace}/{name}", s.handleHelmUninstall)
			authed.Get("/clusters/{id}/helm/releases/{namespace}/{name}/verify", s.handleHelmVerify)

			// Offline Delivery Mode helpers
			authed.Get("/delivery/bundle", s.handleDeliveryBundleInfo)
			authed.Post("/delivery/push-images", s.handleDeliveryPushImages)

			// Extensible Plugin Kernel & Official Plugin Center (v0.4.0)
			authed.Get("/plugins", s.handleListPlugins)
			authed.Post("/plugins", s.handleCreatePlugin)
			authed.Get("/plugins/catalog", s.handlePluginCatalog)
			authed.Put("/plugins/catalog/source", s.handleUpdatePluginCatalogSource)
			authed.Post("/plugins/install-catalog", s.handleInstallCatalogPlugin)
			authed.Post("/plugins/install-tgz", s.handleInstallPluginTGZ)
			authed.Put("/plugins/{id}", s.handleUpdatePlugin)
			authed.Post("/plugins/{id}/test", s.handleTestPlugin)
			authed.Delete("/plugins/{id}", s.handleDeletePlugin)
		})
	})

	r.NotFound(s.handleSPA)
	s.router = r
}

func (s *Server) requireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.Mode == "delivery" {
			id := &ext.Identity{UserID: "operator", Username: "operator", DisplayName: "Offline Operator", Role: "admin"}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), identityCtxKey, id)))
			return
		}
		id, err := s.registry.Auth.AuthenticateRequest(r.Context(), r)
		if err != nil {
			writeErr(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), identityCtxKey, id)))
	})
}

func identityFromCtx(ctx context.Context) *ext.Identity {
	if v, ok := ctx.Value(identityCtxKey).(*ext.Identity); ok {
		return v
	}
	return nil
}

func validHHMM(s string) bool {
	if len(s) != 5 || s[2] != ':' {
		return false
	}
	hh, err1 := strconv.Atoi(s[:2])
	mm, err2 := strconv.Atoi(s[3:])
	return err1 == nil && err2 == nil && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59
}

func isAdminOrOps(id *ext.Identity) bool {
	return isGlobalAdmin(id) || isTeamLead(id)
}

// --- Health & Auth ---

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	dbDriver := "memory"
	if s.store != nil {
		dbDriver = s.store.DriverName()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":            "ok",
		"name":              "KubeBerth",
		"version":           version.Version,
		"mode":              s.cfg.Mode,
		"dbDriver":          dbDriver,
		"encryptionEnabled": store.EncryptionEnabled(),
		"time":              time.Now().UTC(),
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Mode == "delivery" {
		id := &ext.Identity{UserID: "operator", Username: "operator", DisplayName: "Offline Operator", Role: "admin"}
		writeJSON(w, http.StatusOK, map[string]any{"token": "delivery-local", "user": id})
		return
	}
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	id, token, err := s.registry.Auth.AuthenticateCredentials(r.Context(), req.Username, req.Password)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "Invalid username or password (or console login is disabled for this member)")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "kb_session",
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   7 * 24 * 3600,
	})
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "user": id})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	raw := ext.ExtractBearerToken(r)
	if raw == "" {
		if c, err := r.Cookie("kb_session"); err == nil {
			raw = c.Value
		}
	}
	if raw != "" && s.store != nil {
		_ = s.store.DeleteSession(r.Context(), ext.HashToken(raw))
	}
	http.SetCookie(w, &http.Cookie{Name: "kb_session", Value: "", Path: "/", HttpOnly: true, MaxAge: -1})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if me != nil && len(me.Memberships) > 0 && s.store != nil {
		if teams, err := s.store.ListTeams(r.Context()); err == nil {
			names := map[string]string{}
			for _, t := range teams {
				names[t.ID] = t.Name
			}
			cp := *me
			cp.Memberships = make([]store.TeamMembership, len(me.Memberships))
			for i, tm := range me.Memberships {
				tm.TeamName = names[tm.TeamID]
				cp.Memberships[i] = tm
			}
			me = &cp
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"user":    me,
		"mode":    s.cfg.Mode,
		"version": version.Version,
	})
}

// --- Teams ---

func (s *Server) handleListTeams(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	lp := parseListPage(r, maxOptionalPageLimit)
	items, err := s.store.ListTeams(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !isGlobalAdmin(me) {
		filtered := make([]*store.Team, 0)
		for _, tm := range items {
			if tm != nil && me != nil && me.HasTeam(tm.ID) {
				filtered = append(filtered, tm)
			}
		}
		items = filtered
	}
	if lp.query != "" {
		matched := make([]*store.Team, 0, len(items))
		for _, tm := range items {
			if matchesAnyFold(lp.query, tm.Name, tm.Description, tm.ApproverName, tm.ApproverContact) {
				matched = append(matched, tm)
			}
		}
		items = matched
	}
	if items == nil {
		items = []*store.Team{}
	}
	writeListResponse(w, items, lp)
}

func (s *Server) handleCreateTeam(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	var req struct {
		Name            string                  `json:"name"`
		Description     string                  `json:"description"`
		ApproverName    string                  `json:"approverName"`
		ApproverContact string                  `json:"approverContact"`
		Quota           store.ResourceQuotaSpec `json:"quota"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		writeErr(w, http.StatusBadRequest, "team name is required")
		return
	}
	t := &store.Team{
		ID:              uuid.NewString(),
		Name:            req.Name,
		Description:     strings.TrimSpace(req.Description),
		ApproverName:    strings.TrimSpace(req.ApproverName),
		ApproverContact: strings.TrimSpace(req.ApproverContact),
		Quota:           req.Quota,
	}
	if err := s.store.CreateTeam(r.Context(), t); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("create team failed: %v", err))
		return
	}
	writeJSON(w, http.StatusCreated, t)
}

func (s *Server) handleUpdateTeam(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	t, err := s.store.GetTeam(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	var req struct {
		Name            string                  `json:"name"`
		Description     string                  `json:"description"`
		ApproverName    string                  `json:"approverName"`
		ApproverContact string                  `json:"approverContact"`
		Quota           store.ResourceQuotaSpec `json:"quota"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(req.Name) != "" {
		t.Name = strings.TrimSpace(req.Name)
	}
	t.Description = strings.TrimSpace(req.Description)
	t.ApproverName = strings.TrimSpace(req.ApproverName)
	t.ApproverContact = strings.TrimSpace(req.ApproverContact)
	if err := s.checkTeamQuotaDownsize(r.Context(), t.ID, req.Quota); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	t.Quota = req.Quota
	if err := s.store.UpdateTeam(r.Context(), t); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handleDeleteTeam(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	if id == "default" {
		writeErr(w, http.StatusBadRequest, "default team cannot be deleted")
		return
	}
	releaseLock, err := store.LockResourceOperations(r.Context(), s.store, sourceRepositoriesLockScope)
	if err != nil {
		writeOperationLockErr(w, err)
		return
	}
	defer releaseLock()
	presetCount, err := s.teamSourceRepositoryCount(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to check team source repositories")
		return
	}
	if presetCount > 0 {
		writeErr(w, http.StatusConflict, fmt.Sprintf("cannot delete team: still referenced by %d source repository preset(s); remove those presets first", presetCount))
		return
	}
	if err := s.store.DeleteTeam(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- Members (Default No-Login!) ---

func hydrateMemberTeams(m *store.Member, teamNames map[string]string) {
	m.NormalizeMemberships()
	m.TeamName = teamNames[m.TeamID]
	for i := range m.Memberships {
		m.Memberships[i].TeamName = teamNames[m.Memberships[i].TeamID]
	}
	m.HasPassword = m.PasswordHash != ""
}

func (s *Server) handleAddTeamMember(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := chi.URLParam(r, "id")
	if !canViewTeam(me, teamID) {
		writeErr(w, http.StatusForbidden, "team admin permission required")
		return
	}
	if _, err := s.store.GetTeam(r.Context(), teamID); err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	var req struct {
		Username string `json:"username"`
		MemberID string `json:"memberId"`
		Role     string `json:"role"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	var (
		m   *store.Member
		err error
	)
	if strings.TrimSpace(req.MemberID) != "" {
		m, err = s.store.GetMemberByID(r.Context(), strings.TrimSpace(req.MemberID))
	} else {
		m, err = s.store.GetMemberByUsername(r.Context(), strings.ToLower(strings.TrimSpace(req.Username)))
	}
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	role := strings.ToLower(strings.TrimSpace(req.Role))
	if role == "" {
		role = "dev"
	}
	if isTeamLead(me) && (role == "admin" || role == "ops" || role == "lead" || m.Role == "admin" || m.Role == "ops") {
		writeErr(w, http.StatusForbidden, "team admin may only assign ordinary team roles (dev/qa/pm)")
		return
	}
	if role != "lead" && role != "dev" && role != "qa" && role != "pm" {
		writeErr(w, http.StatusBadRequest, "role must be lead, dev, qa, or pm")
		return
	}
	m.NormalizeMemberships()
	updated := false
	for i := range m.Memberships {
		if m.Memberships[i].TeamID == teamID {
			m.Memberships[i].Role = role
			updated = true
			break
		}
	}
	if !updated {
		m.Memberships = append(m.Memberships, store.TeamMembership{TeamID: teamID, Role: role})
	}
	if err := s.store.UpdateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	hydrateMemberTeams(m, teamNames)
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleRemoveTeamMember(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := chi.URLParam(r, "id")
	memberID := chi.URLParam(r, "memberId")
	if !canViewTeam(me, teamID) {
		writeErr(w, http.StatusForbidden, "team admin permission required")
		return
	}
	m, err := s.store.GetMemberByID(r.Context(), memberID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	if isTeamLead(me) && (m.Role == "admin" || m.Role == "ops" || m.IsLeadOf(teamID)) {
		writeErr(w, http.StatusForbidden, "cannot remove an administrator or team lead from this team")
		return
	}
	if !m.HasTeam(teamID) {
		writeErr(w, http.StatusNotFound, "member does not belong to this team")
		return
	}
	grants, err := s.store.ListKubeconfigTokens(r.Context(), memberID, "")
	if err != nil {
		writeErr(w, 503, "cannot verify grants")
		return
	}
	for _, g := range grants {
		if !g.Revoked && g.TeamID == teamID {
			writeErr(w, 409, "revoke existing grants in this team before removing the member")
			return
		}
	}
	next := make([]store.TeamMembership, 0, len(m.Memberships))
	for _, tm := range m.Memberships {
		if tm.TeamID != teamID {
			next = append(next, tm)
		}
	}
	m.Memberships = next
	if len(next) == 0 {
		m.TeamID = ""
	}
	if err := s.store.UpdateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	hydrateMemberTeams(m, teamNames)
	writeJSON(w, http.StatusOK, map[string]any{"removed": true, "teamId": teamID, "member": m})
}

func (s *Server) handleListMembers(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	lp := parseListPage(r, maxOptionalPageLimit)
	teamID := strings.TrimSpace(r.URL.Query().Get("teamId"))
	var (
		members []*store.Member
		err     error
	)
	if isTeamLead(me) {
		if teamID != "" {
			if !me.IsLeadOf(teamID) {
				writeListResponse(w, []*store.Member{}, lp)
				return
			}
			members, err = s.store.ListMembers(r.Context(), teamID)
		} else {
			managed := me.ManagedTeamIDs()
			if len(managed) == 0 {
				writeListResponse(w, []*store.Member{}, lp)
				return
			}
			members, err = s.store.ListMembersByTeamIDs(r.Context(), managed)
		}
	} else if teamID == "" && lp.active && lp.query == "" {
		pageMembers, total, pageErr := s.store.ListMembersPage(r.Context(), lp.limit, lp.offset)
		if pageErr != nil {
			writeErr(w, http.StatusInternalServerError, pageErr.Error())
			return
		}
		teams, _ := s.store.ListTeams(r.Context())
		teamNames := map[string]string{}
		for _, t := range teams {
			teamNames[t.ID] = t.Name
		}
		for _, m := range pageMembers {
			hydrateMemberTeams(m, teamNames)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"items":   pageMembers,
			"total":   total,
			"limit":   lp.limit,
			"offset":  lp.offset,
			"hasMore": safeHasMore(lp.offset, len(pageMembers), total),
		})
		return
	} else {
		members, err = s.store.ListMembers(r.Context(), teamID)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	if lp.query != "" {
		matched := make([]*store.Member, 0, len(members))
		for _, m := range members {
			if matchesAnyFold(lp.query, m.Username, m.DisplayName, m.Role, teamNames[m.TeamID]) {
				matched = append(matched, m)
			}
		}
		members = matched
	}
	pageMembers, total, hasMore := paginateSlice(members, lp)
	for _, m := range pageMembers {
		hydrateMemberTeams(m, teamNames)
	}
	resp := map[string]any{"items": pageMembers, "total": total}
	if lp.active {
		resp["limit"] = lp.limit
		resp["offset"] = lp.offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleCreateMember(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var req struct {
		Username    string                 `json:"username"`
		DisplayName string                 `json:"displayName"`
		TeamID      string                 `json:"teamId"`
		Role        string                 `json:"role"`
		Memberships []store.TeamMembership `json:"memberships"`
		CanLogin    bool                   `json:"canLogin"`
		Password    string                 `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Username = strings.ToLower(strings.TrimSpace(req.Username))
	if req.Username == "" {
		writeErr(w, http.StatusBadRequest, "username is required")
		return
	}
	if req.DisplayName == "" {
		req.DisplayName = req.Username
	}
	req.TeamID = strings.TrimSpace(req.TeamID)
	req.Role = strings.ToLower(strings.TrimSpace(req.Role))
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			writeErr(w, http.StatusForbidden, "team admin must manage at least one team")
			return
		}
		if len(req.Memberships) > 0 {
			for _, tm := range req.Memberships {
				if !me.IsLeadOf(tm.TeamID) {
					writeErr(w, http.StatusForbidden, "team admin may only create members in teams they manage")
					return
				}
				if tm.Role == "admin" || tm.Role == "ops" || tm.Role == "lead" {
					writeErr(w, http.StatusForbidden, "team admin may only create ordinary members in their own team")
					return
				}
			}
			req.TeamID = req.Memberships[0].TeamID
		} else {
			if req.TeamID == "" {
				req.TeamID = managed[0]
			} else if !me.IsLeadOf(req.TeamID) {
				writeErr(w, http.StatusForbidden, "team admin may only create members in teams they manage")
				return
			}
			if req.Role == "admin" || req.Role == "ops" || req.Role == "lead" {
				writeErr(w, http.StatusForbidden, "team admin may only create ordinary members in their own team")
				return
			}
		}
		if req.Role == "admin" || req.Role == "ops" || req.Role == "lead" {
			writeErr(w, http.StatusForbidden, "team admin may only create ordinary members in their own team")
			return
		}
	}
	if len(req.Memberships) == 0 && req.TeamID == "" {
		req.TeamID = "default"
	}
	if req.Role == "" {
		req.Role = "dev"
	}
	var passHash string
	if req.CanLogin {
		if len(req.Password) < 6 {
			writeErr(w, http.StatusBadRequest, "password must be at least 6 characters when console login is enabled")
			return
		}
		var err error
		passHash, err = ext.HashPassword(req.Password)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	m := &store.Member{
		ID:           uuid.NewString(),
		Username:     req.Username,
		DisplayName:  req.DisplayName,
		TeamID:       req.TeamID,
		Role:         req.Role,
		Memberships:  req.Memberships,
		CanLogin:     req.CanLogin,
		PasswordHash: passHash,
	}
	m.NormalizeMemberships()
	if err := s.store.CreateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("create member failed: %v", err))
		return
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	hydrateMemberTeams(m, teamNames)
	writeJSON(w, http.StatusCreated, m)
}

func (s *Server) handleUpdateMember(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	m, err := s.store.GetMemberByID(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	var req struct {
		DisplayName string                  `json:"displayName"`
		TeamID      string                  `json:"teamId"`
		Role        string                  `json:"role"`
		Memberships *[]store.TeamMembership `json:"memberships"`
		CanLogin    bool                    `json:"canLogin"`
		Password    string                  `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	m.NormalizeMemberships()
	prevTeams := map[string]bool{}
	for _, tm := range m.Memberships {
		prevTeams[tm.TeamID] = true
	}

	if isTeamLead(me) {
		if m.Role == "admin" || m.Role == "ops" {
			writeErr(w, 403, "team lead may only manage ordinary members of their own team")
			return
		}
		// Must share at least one managed team with the target member
		sharedManaged := ""
		for _, tid := range me.ManagedTeamIDs() {
			if m.HasTeam(tid) {
				sharedManaged = tid
				break
			}
		}
		if sharedManaged == "" {
			writeErr(w, 403, "team lead may only manage ordinary members of their own team")
			return
		}
		if req.Memberships != nil {
			// Team lead can only modify roles for teams they manage; preserve member's other teams!
			incomingByTeam := map[string]string{}
			for _, tm := range *req.Memberships {
				if !me.IsLeadOf(tm.TeamID) {
					// Ignore unchanged foreign teams, reject modifying or adding foreign teams
					if m.RoleInTeam(tm.TeamID) != store.NormalizeTeamRole(tm.Role) {
						writeErr(w, 403, "team lead may only edit roles within teams they manage")
						return
					}
					continue
				}
				if tm.Role == "admin" || tm.Role == "ops" || (tm.Role == "lead" && !m.IsLeadOf(tm.TeamID)) {
					writeErr(w, 403, "team lead cannot grant admin or lead roles")
					return
				}
				incomingByTeam[tm.TeamID] = store.NormalizeTeamRole(tm.Role)
			}
			merged := make([]store.TeamMembership, 0, len(m.Memberships)+len(incomingByTeam))
			for _, tm := range m.Memberships {
				if !me.IsLeadOf(tm.TeamID) {
					merged = append(merged, tm)
				}
			}
			for tid, role := range incomingByTeam {
				merged = append(merged, store.TeamMembership{TeamID: tid, Role: role})
			}
			m.Memberships = merged
		} else {
			targetTeam := strings.TrimSpace(req.TeamID)
			if targetTeam == "" {
				targetTeam = sharedManaged
			}
			if !me.IsLeadOf(targetTeam) {
				writeErr(w, 403, "team lead may only manage ordinary members of their own team")
				return
			}
			if req.Role != "" && req.Role != "dev" && req.Role != "pm" && req.Role != "qa" && req.Role != m.RoleInTeam(targetTeam) {
				writeErr(w, 403, "team lead may only manage ordinary members of their own team")
				return
			}
			if req.Role != "" {
				found := false
				for i := range m.Memberships {
					if m.Memberships[i].TeamID == targetTeam {
						m.Memberships[i].Role = store.NormalizeTeamRole(req.Role)
						found = true
						break
					}
				}
				if !found {
					m.Memberships = append(m.Memberships, store.TeamMembership{TeamID: targetTeam, Role: store.NormalizeTeamRole(req.Role)})
				}
			}
		}
	} else {
		// Global admin / ops update
		if req.Role == "admin" || req.Role == "ops" {
			m.Role = req.Role
		} else if req.Role != "" && (m.Role == "admin" || m.Role == "ops") {
			// Demoting from platform admin to regular team member
			m.Role = store.NormalizeTeamRole(req.Role)
		}
		if req.Memberships != nil {
			m.Memberships = *req.Memberships
			if len(m.Memberships) == 0 {
				m.TeamID = ""
			}
		} else {
			if req.TeamID != "" && req.TeamID != m.TeamID {
				// Legacy single-team move
				nextRole := req.Role
				if nextRole == "" {
					nextRole = m.Role
				}
				m.TeamID = req.TeamID
				m.Memberships = []store.TeamMembership{{TeamID: req.TeamID, Role: store.NormalizeTeamRole(nextRole)}}
			} else if req.Role != "" && req.Role != "admin" && req.Role != "ops" {
				if len(m.Memberships) > 0 {
					m.Memberships[0].Role = store.NormalizeTeamRole(req.Role)
				}
				m.Role = store.NormalizeTeamRole(req.Role)
			}
		}
	}

	m.NormalizeMemberships()
	// Check active grants ONLY for teams that were actually removed from this member!
	removedTeams := map[string]bool{}
	for tid := range prevTeams {
		if !m.HasTeam(tid) {
			removedTeams[tid] = true
		}
	}
	if len(removedTeams) > 0 {
		grants, err := s.store.ListKubeconfigTokens(r.Context(), m.ID, "")
		if err != nil {
			writeErr(w, 503, "cannot verify grants")
			return
		}
		for _, g := range grants {
			if !g.Revoked && removedTeams[g.TeamID] {
				writeErr(w, 409, "revoke existing grants before removing a team membership")
				return
			}
		}
	}

	if req.DisplayName != "" {
		m.DisplayName = req.DisplayName
	}
	wasCanLogin := m.CanLogin
	if req.CanLogin && m.PasswordHash == "" && req.Password == "" {
		writeErr(w, http.StatusBadRequest, "password is required when enabling login for a member without a password")
		return
	}
	m.CanLogin = req.CanLogin
	if req.CanLogin && req.Password != "" {
		if len(req.Password) < 6 {
			writeErr(w, http.StatusBadRequest, "password must be at least 6 characters")
			return
		}
		hash, err := ext.HashPassword(req.Password)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		m.PasswordHash = hash
	}
	if err := s.store.UpdateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if wasCanLogin && !m.CanLogin {
		_ = s.store.DeleteSessionsByMemberID(r.Context(), m.ID)
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	hydrateMemberTeams(m, teamNames)
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleDeleteMember(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	if id == me.UserID {
		writeErr(w, http.StatusBadRequest, "cannot delete currently signed-in account")
		return
	}
	member, err := s.store.GetMemberByID(r.Context(), id)
	if err != nil {
		writeErr(w, 404, "member not found")
		return
	}
	member.NormalizeMemberships()

	// If a team lead deletes a member who also belongs to other teams, remove ONLY from the lead's team(s)!
	if isTeamLead(me) {
		if member.Role == "admin" || member.Role == "ops" {
			writeErr(w, 403, "member access denied")
			return
		}
		removeTeams := map[string]bool{}
		qTeam := strings.TrimSpace(r.URL.Query().Get("teamId"))
		if qTeam != "" {
			if !me.IsLeadOf(qTeam) || !member.HasTeam(qTeam) {
				writeErr(w, 403, "member access denied")
				return
			}
			removeTeams[qTeam] = true
		} else {
			for _, tid := range me.ManagedTeamIDs() {
				if member.HasTeam(tid) {
					removeTeams[tid] = true
				}
			}
		}
		if len(removeTeams) == 0 {
			writeErr(w, 403, "member access denied")
			return
		}
		grants, err := s.store.ListKubeconfigTokens(r.Context(), id, "")
		if err != nil {
			writeErr(w, 503, "cannot verify grants")
			return
		}
		for _, g := range grants {
			if !g.Revoked && removeTeams[g.TeamID] {
				writeErr(w, 409, "revoke existing grants before removing this member")
				return
			}
		}
		remaining := make([]store.TeamMembership, 0, len(member.Memberships))
		for _, tm := range member.Memberships {
			if !removeTeams[tm.TeamID] {
				remaining = append(remaining, tm)
			}
		}
		if len(remaining) > 0 {
			member.Memberships = remaining
			if err := s.store.UpdateMember(r.Context(), member); err != nil {
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"deleted": false, "removedFromTeam": true})
			return
		}
	}

	grants, err := s.store.ListKubeconfigTokens(r.Context(), id, "")
	if err != nil {
		writeErr(w, 503, "cannot verify grants")
		return
	}
	for _, g := range grants {
		if !g.Revoked {
			writeErr(w, 409, "revoke existing grants before removing this member")
			return
		}
	}
	if err := s.store.DeleteMember(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, "member not found")
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- Clusters ---

func (s *Server) handleListClusters(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	items, err := s.store.ListClusters(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []*store.Cluster{}
	}
	if isTeamLead(me) {
		type leadPoolConfig struct {
			GatewayPlugin          string `json:"gatewayPlugin"`
			RouteProvider          string `json:"routeProvider"`
			GatewayHTTPPort        int    `json:"gatewayHttpPort"`
			BaseDomain             string `json:"baseDomain"`
			DefaultContainerCPU    string `json:"defaultContainerCpu"`
			DefaultContainerMemory string `json:"defaultContainerMemory"`
		}
		type leadClusterView struct {
			ID                  string         `json:"id"`
			Name                string         `json:"name"`
			Env                 string         `json:"env"`
			Description         string         `json:"description"`
			K8sVersion          string         `json:"k8sVersion"`
			Arch                string         `json:"arch"`
			DefaultStorageClass string         `json:"defaultStorageClass"`
			HasMetricsServer    bool           `json:"hasMetricsServer"`
			PoolConfig          leadPoolConfig `json:"poolConfig"`
			Status              string         `json:"status"`
			CreatedAt           time.Time      `json:"createdAt"`
			UpdatedAt           time.Time      `json:"updatedAt"`
		}
		views := make([]leadClusterView, 0, len(items))
		for _, c := range items {
			views = append(views, leadClusterView{
				ID:                  c.ID,
				Name:                c.Name,
				Env:                 c.Env,
				Description:         c.Description,
				K8sVersion:          c.K8sVersion,
				Arch:                c.Arch,
				DefaultStorageClass: c.DefaultStorageClass,
				HasMetricsServer:    c.HasMetricsServer,
				PoolConfig: leadPoolConfig{
					GatewayPlugin:          c.PoolConfig.GatewayPlugin,
					RouteProvider:          c.PoolConfig.RouteProvider,
					GatewayHTTPPort:        c.PoolConfig.GatewayHTTPPort,
					BaseDomain:             c.PoolConfig.BaseDomain,
					DefaultContainerCPU:    c.PoolConfig.DefaultContainerCPU,
					DefaultContainerMemory: c.PoolConfig.DefaultContainerMemory,
				},
				Status:    c.Status,
				CreatedAt: c.CreatedAt,
				UpdatedAt: c.UpdatedAt,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": views})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateCluster(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var req struct {
		Name               string                   `json:"name"`
		Env                string                   `json:"env"`
		Description        string                   `json:"description"`
		Kubeconfig         string                   `json:"kubeconfig"`
		UseLocalKubeconfig bool                     `json:"useLocalKubeconfig"`
		PoolConfig         *store.ClusterPoolConfig `json:"poolConfig"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		writeErr(w, http.StatusBadRequest, "cluster name is required")
		return
	}
	if req.Env == "" {
		req.Env = "dev"
	}
	kubeRaw := strings.TrimSpace(req.Kubeconfig)
	if req.UseLocalKubeconfig && kubeRaw == "" {
		home, _ := os.UserHomeDir()
		kcPath := os.Getenv("KUBECONFIG")
		if kcPath == "" {
			kcPath = filepath.Join(home, ".kube", "config")
		}
		b, err := os.ReadFile(kcPath)
		if err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("read local kubeconfig: %v", err))
			return
		}
		kubeRaw = string(b)
	}
	if kubeRaw == "" {
		writeErr(w, http.StatusBadRequest, "kubeconfig is required")
		return
	}
	inspectCtx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	meta, err := s.k8sMgr.InspectCluster(inspectCtx, kubeRaw)
	if err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("connect cluster failed: %v", err))
		return
	}
	poolCfg := store.DefaultClusterPoolConfig()
	if req.PoolConfig != nil {
		poolCfg = normalizePoolConfig(*req.PoolConfig)
	}
	c := &store.Cluster{
		ID:                  uuid.NewString(),
		Name:                req.Name,
		Env:                 req.Env,
		Description:         req.Description,
		KubeconfigRaw:       kubeRaw,
		APIServerURL:        meta.APIServerURL,
		K8sVersion:          meta.K8sVersion,
		Arch:                meta.Arch,
		DefaultStorageClass: meta.DefaultStorageClass,
		DefaultIngressClass: meta.DefaultIngressClass,
		HasMetricsServer:    meta.HasMetricsServer,
		PoolConfig:          poolCfg,
		Status:              "connected",
	}
	if err := s.store.CreateCluster(r.Context(), c); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("save cluster failed: %v", err))
		return
	}
	writeJSON(w, http.StatusCreated, c)
}

func (s *Server) handleRefreshCluster(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	cc, err := s.k8sMgr.GetClient(c)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	inspectCtx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	meta, err := s.k8sMgr.InspectRestConfig(inspectCtx, cc.RestConfig)
	if err != nil {
		c.Status = "error"
		c.LastError = err.Error()
		_ = s.store.UpdateClusterMeta(r.Context(), c)
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	c.APIServerURL = meta.APIServerURL
	c.K8sVersion = meta.K8sVersion
	c.Arch = meta.Arch
	c.DefaultStorageClass = meta.DefaultStorageClass
	c.DefaultIngressClass = meta.DefaultIngressClass
	c.HasMetricsServer = meta.HasMetricsServer
	c.Status = "connected"
	c.LastError = ""
	_ = s.store.UpdateClusterMeta(r.Context(), c)
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleDeleteCluster(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	if id == "host" {
		writeErr(w, http.StatusBadRequest, "host cluster cannot be removed")
		return
	}
	s.k8sMgr.Invalidate(id)
	if err := s.store.DeleteCluster(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleListClusterNamespaces(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	ns, err := s.k8sMgr.ListNamespaces(r.Context(), c)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": ns})
}

func (s *Server) handleListClusterResources(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	namespace := r.URL.Query().Get("namespace")
	if !s.canReadNamespace(r, id, namespace) {
		writeErr(w, 403, "resource access denied")
		return
	}
	filterMemberID := r.URL.Query().Get("memberId")
	filterKind := r.URL.Query().Get("kind")

	attrs, _ := s.store.ListResourceAttributions(r.Context(), c.ID, namespace, "")
	items, err := s.k8sMgr.ListResources(r.Context(), c, namespace, attrs)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	filtered := make([]k8s.ResourceItem, 0, len(items))
	for _, it := range items {
		if filterMemberID != "" && it.CreatedByUserID != filterMemberID && it.UpdatedByUserID != filterMemberID {
			continue
		}
		if filterKind != "" && !strings.EqualFold(it.Kind, filterKind) {
			continue
		}
		filtered = append(filtered, it)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": filtered})
}

func (s *Server) handlePodLogs(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	ns := chi.URLParam(r, "namespace")
	if !s.canReadNamespace(r, id, ns) {
		writeErr(w, 403, "log access denied")
		return
	}
	pod := chi.URLParam(r, "pod")
	container := r.URL.Query().Get("container")
	tail, _ := strconv.ParseInt(r.URL.Query().Get("tail"), 10, 64)
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	logs, err := s.k8sMgr.GetPodLogs(r.Context(), c, ns, pod, container, tail)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"logs": logs})
}

// --- Project Spaces (项目空间) ---

func (s *Server) handleListSpaces(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	lp := parseListPage(r, maxOptionalPageLimit)
	clusterID := r.URL.Query().Get("clusterId")
	teamID := strings.TrimSpace(r.URL.Query().Get("teamId"))
	canSQLPage := lp.active && lp.query == ""
	if isTeamLead(me) {
		if teamID != "" && !me.IsLeadOf(teamID) {
			writeListResponse(w, []any{}, lp)
			return
		}
		if teamID == "" {
			if managed := me.ManagedTeamIDs(); len(managed) == 1 {
				teamID = managed[0]
			} else {
				canSQLPage = false
			}
		}
	} else if !isGlobalAdmin(me) {
		canSQLPage = false
		if teamID == "" {
			if accessible := me.AccessibleTeamIDs(); len(accessible) == 1 {
				teamID = accessible[0]
			}
		}
	}
	var (
		items   []*store.Space
		total   int
		hasMore bool
		err     error
	)
	if canSQLPage {
		items, total, err = s.store.ListSpacesPage(r.Context(), clusterID, teamID, lp.limit, lp.offset)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		hasMore = safeHasMore(lp.offset, len(items), total)
	} else {
		items, err = s.store.ListSpaces(r.Context(), clusterID, teamID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	clusters, _ := s.store.ListClusters(r.Context())
	clusterMap := map[string]*store.Cluster{}
	for _, c := range clusters {
		clusterMap[c.ID] = c
	}
	targets, err := store.LoadProductionTargets(r.Context(), s.store)
	if err != nil {
		writeErr(w, 503, "cannot load production targets")
		return
	}
	type spaceView struct {
		*store.Space
		ProductionReasons []string `json:"productionReasons"`
	}
	views := make([]spaceView, 0, len(items))
	for _, sp := range items {
		if !canViewTeam(me, sp.TeamID) && (isTeamLead(me) || me.UserID == "" || sp.OwnerMemberID != me.UserID || !me.HasTeam(sp.TeamID)) {
			continue
		}
		sp.TeamName = teamNames[sp.TeamID]
		if c, ok := clusterMap[sp.ClusterID]; ok {
			sp.ClusterName = c.Name
			sp.ClusterEnv = c.Env
		}
		if lp.query != "" && !matchesAnyFold(lp.query, sp.Name, sp.Namespace, sp.Description, sp.TeamName, sp.ClusterName, sp.OwnerUsername, sp.Environment) {
			continue
		}
		var reasons []string
		if c := clusterMap[sp.ClusterID]; c != nil {
			reasons = targets.Reasons(c, sp)
		} else {
			reasons = []string{"unknown"}
		}
		views = append(views, spaceView{sanitizeSpaceForAPI(sp), reasons})
	}
	if canSQLPage {
		writeJSON(w, http.StatusOK, map[string]any{
			"items":   views,
			"total":   total,
			"limit":   lp.limit,
			"offset":  lp.offset,
			"hasMore": hasMore,
		})
		return
	}
	writeListResponse(w, views, lp)
}

func (s *Server) handleCreateSpace(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var req struct {
		ClusterID         string                  `json:"clusterId"`
		TeamID            string                  `json:"teamId"`
		Name              string                  `json:"name"`
		Namespace         string                  `json:"namespace"`
		Description       string                  `json:"description"`
		RegistryID        string                  `json:"registryId"`
		RegistryURL       string                  `json:"registryUrl"`
		RegistryUsername  string                  `json:"registryUsername"`
		RegistryPassword  string                  `json:"registryPassword"`
		Quota             store.ResourceQuotaSpec `json:"quota"`
		Guardrails        *store.SpaceGuardrails  `json:"guardrails"`
		StrictGuardrails  *bool                   `json:"strictGuardrails"`
		TTLDays           int                     `json:"ttlDays"`
		Environment       string                  `json:"environment"`
		AutoSleepSchedule string                  `json:"autoSleepSchedule"`
		SourceRef         string                  `json:"sourceRef"`
		SourceBranch      string                  `json:"sourceBranch"`
		Annotations       map[string]string       `json:"annotations"`
		CreateNamespace   *bool                   `json:"createNamespace"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	req.Namespace = strings.TrimSpace(req.Namespace)
	if req.ClusterID == "" || req.Name == "" || req.Namespace == "" {
		writeErr(w, http.StatusBadRequest, "clusterId, name, and namespace are required")
		return
	}
	req.TeamID = strings.TrimSpace(req.TeamID)
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			writeErr(w, http.StatusForbidden, "team admin must manage at least one team")
			return
		}
		if req.TeamID == "" {
			req.TeamID = managed[0]
		} else if !me.IsLeadOf(req.TeamID) {
			writeErr(w, http.StatusForbidden, "team admin can only create spaces in teams they manage")
			return
		}
	}
	if req.TeamID == "" {
		req.TeamID = "default"
	}
	c, err := s.store.GetCluster(r.Context(), req.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}

	guardrails := store.DefaultSpaceGuardrails()
	if req.Guardrails != nil {
		guardrails = *req.Guardrails
	} else if req.StrictGuardrails != nil && !*req.StrictGuardrails {
		guardrails = store.SpaceGuardrails{}
	}
	if err := validateWorkloadGuardrails(guardrails); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	guardrails.EgressPolicyStatus = ""
	strict := guardrails.BlockDirectPVC || guardrails.BlockDirectExposure || guardrails.BlockHostPath || guardrails.BlockStatefulDelete
	createNS := true
	if req.CreateNamespace != nil {
		createNS = *req.CreateNamespace
	}

	var ttlExp *time.Time
	if req.TTLDays > 0 {
		t := time.Now().UTC().Add(time.Duration(req.TTLDays) * 24 * time.Hour)
		ttlExp = &t
	}
	req.RegistryID = strings.TrimSpace(req.RegistryID)
	regURL := strings.TrimSpace(req.RegistryURL)
	regUser := req.RegistryUsername
	regPass := req.RegistryPassword

	sourceRef, err := store.ValidateSourceRef(req.SourceRef)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	sourceBranch, err := store.ValidateSourceBranch(req.SourceBranch)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if sourceRef == "" && sourceBranch != "" {
		writeErr(w, http.StatusBadRequest, "sourceBranch requires sourceRef")
		return
	}

	if req.RegistryID != "" {
		releaseRegLock, err := s.lockRegistries(r.Context())
		if err != nil {
			writeOperationLockErr(w, err)
			return
		}
		defer releaseRegLock()
		regObj, status, msg := s.requireExistingRegistry(r.Context(), req.RegistryID)
		if status != 0 {
			writeErr(w, status, msg)
			return
		}
		regURL = strings.TrimRight(regObj.URL, "/")
		if regObj.NamespacePrefix != "" {
			regURL += "/" + strings.Trim(regObj.NamespacePrefix, "/")
		}
		if regUser == "" {
			regUser = regObj.Username
			regPass = regObj.Password
		}
	}

	sp := &store.Space{
		ID:                uuid.NewString(),
		ClusterID:         c.ID,
		ClusterName:       c.Name,
		ClusterEnv:        c.Env,
		TeamID:            req.TeamID,
		Name:              req.Name,
		Namespace:         req.Namespace,
		Description:       strings.TrimSpace(req.Description),
		RegistryID:        req.RegistryID,
		RegistryURL:       regURL,
		Quota:             req.Quota,
		Guardrails:        guardrails,
		StrictGuardrails:  strict,
		Environment:       strings.ToLower(strings.TrimSpace(req.Environment)),
		AutoSleepSchedule: strings.TrimSpace(req.AutoSleepSchedule),
		TTLExpiresAt:      ttlExp,
		SourceRef:         sourceRef,
		SourceBranch:      sourceBranch,
		Annotations:       req.Annotations,
		OwnerMemberID:     me.UserID,
		OwnerUsername:     me.Username,
	}

	if !validEnvironment(sp.Environment) {
		writeErr(w, 400, "invalid environment")
		return
	}
	if err := s.checkTeamQuotaBudget(r.Context(), sp.TeamID, "", sp.Quota); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if store.ProductionEnv(c.Env) || store.ProductionEnv(sp.Environment) {
		if !isGlobalAdmin(me) {
			writeErr(w, 403, "production space creation requires administrator or operations role")
			return
		}
		if sp.AutoSleepSchedule != "" {
			writeErr(w, 409, "production spaces cannot be scheduled to sleep")
			return
		}
	}
	if createNS {
		if err := s.k8sMgr.EnsureSpaceNamespace(r.Context(), c, sp); err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("initialize space namespace/quota/limitrange: %v", err))
			return
		}
	}
	if regURL != "" && regUser != "" && regPass != "" {
		secName, err := s.k8sMgr.EnsureRegistryPullSecret(r.Context(), c, sp.Namespace, regURL, regUser, regPass)
		if err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("configure registry pull secret: %v", err))
			return
		}
		sp.RegistrySecret = secName
	}

	if err := s.store.CreateSpace(r.Context(), sp); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("create space failed: %v", err))
		return
	}
	if sp.Guardrails.RestrictEgress {
		if err := s.persistSpaceEgress(r.Context(), c, sp); err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("submit space egress policy: %v", err))
			return
		}
	}
	writeJSON(w, http.StatusCreated, sanitizeSpaceForAPI(sp))
}

func (s *Server) handleUpdateSpace(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	sp, err := s.store.GetSpace(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	var req struct {
		Name              string                   `json:"name"`
		Description       string                   `json:"description"`
		TeamID            string                   `json:"teamId"`
		RegistryID        *string                  `json:"registryId"`
		RegistryURL       string                   `json:"registryUrl"`
		Quota             *store.ResourceQuotaSpec `json:"quota"`
		Guardrails        *json.RawMessage         `json:"guardrails"`
		StrictGuardrails  *bool                    `json:"strictGuardrails"`
		TTLDays           *int                     `json:"ttlDays"`
		Environment       *string                  `json:"environment"`
		AutoSleepSchedule *string                  `json:"autoSleepSchedule"`
		SourceRef         *string                  `json:"sourceRef"`
		SourceBranch      *string                  `json:"sourceBranch"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if !s.manageSpaceEnvironment(w, r, sp, req.Environment, req.AutoSleepSchedule, req.TeamID) {
		return
	}
	if strings.TrimSpace(req.Name) != "" {
		sp.Name = strings.TrimSpace(req.Name)
	}
	if req.Description != "" {
		sp.Description = strings.TrimSpace(req.Description)
	}
	oldTeamID := sp.TeamID
	if req.TeamID != "" {
		sp.TeamID = req.TeamID
	}
	nextReqRegistryURL := strings.TrimSpace(req.RegistryURL)
	if req.RegistryID != nil {
		nextRegistryID := strings.TrimSpace(*req.RegistryID)
		if nextRegistryID != "" {
			releaseRegLock, err := s.lockRegistries(r.Context())
			if err != nil {
				writeOperationLockErr(w, err)
				return
			}
			defer releaseRegLock()
			regObj, status, msg := s.requireExistingRegistry(r.Context(), nextRegistryID)
			if status != 0 {
				writeErr(w, status, msg)
				return
			}
			u := strings.TrimRight(regObj.URL, "/")
			if regObj.NamespacePrefix != "" {
				u += "/" + strings.Trim(regObj.NamespacePrefix, "/")
			}
			if nextReqRegistryURL != "" && strings.TrimRight(nextReqRegistryURL, "/") != strings.TrimRight(u, "/") {
				writeErr(w, http.StatusBadRequest, "registryUrl does not match the selected registryId; omit registryUrl or clear registryId")
				return
			}
			nextSecret := ""
			if regObj.Username != "" && regObj.Password != "" {
				c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
				if err != nil {
					writeErr(w, http.StatusBadGateway, "space cluster unavailable")
					return
				}
				sn, err := s.k8sMgr.EnsureRegistryPullSecret(r.Context(), c, sp.Namespace, u, regObj.Username, regObj.Password)
				if err != nil {
					writeErr(w, http.StatusBadGateway, fmt.Sprintf("sync registry pull secret failed: %v", err))
					return
				}
				nextSecret = sn
			}
			sp.RegistryID = nextRegistryID
			sp.RegistryURL = u
			sp.RegistrySecret = nextSecret
		} else {
			sp.RegistryID = ""
			sp.RegistrySecret = ""
			if nextReqRegistryURL != "" {
				sp.RegistryURL = nextReqRegistryURL
			} else {
				sp.RegistryURL = ""
			}
		}
	} else if nextReqRegistryURL != "" {
		if strings.TrimRight(nextReqRegistryURL, "/") != strings.TrimRight(sp.RegistryURL, "/") {
			sp.RegistrySecret = ""
		}
		sp.RegistryURL = nextReqRegistryURL
	}
	if req.TTLDays != nil {
		if *req.TTLDays > 0 {
			t := time.Now().UTC().Add(time.Duration(*req.TTLDays) * 24 * time.Hour)
			sp.TTLExpiresAt = &t
		} else {
			sp.TTLExpiresAt = nil
		}
	}
	previousEgress := sp.Guardrails.RestrictEgress
	previousEgressStatus := sp.Guardrails.EgressPolicyStatus
	if req.Guardrails != nil {
		nextGuardrails := sp.Guardrails
		if err := json.Unmarshal(*req.Guardrails, &nextGuardrails); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid guardrails")
			return
		}
		if err := validateWorkloadGuardrails(nextGuardrails); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		sp.Guardrails = nextGuardrails
		sp.Guardrails.EgressPolicyStatus = previousEgressStatus
		sp.StrictGuardrails = sp.Guardrails.BlockDirectPVC || sp.Guardrails.BlockDirectExposure || sp.Guardrails.BlockHostPath || sp.Guardrails.BlockStatefulDelete
	} else if req.StrictGuardrails != nil {
		sp.StrictGuardrails = *req.StrictGuardrails
		sp.Guardrails.BlockDirectPVC = *req.StrictGuardrails
		sp.Guardrails.BlockDirectExposure = *req.StrictGuardrails
		sp.Guardrails.BlockHostPath = *req.StrictGuardrails
		sp.Guardrails.BlockStatefulDelete = *req.StrictGuardrails
	}
	if (req.Guardrails != nil || req.StrictGuardrails != nil) && (previousEgress || sp.Guardrails.RestrictEgress || previousEgressStatus == "submission-failed") {
		c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
		if err != nil {
			writeErr(w, http.StatusBadGateway, "space cluster unavailable")
			return
		}
		if err := s.persistSpaceEgress(r.Context(), c, sp); err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("submit space egress policy: %v", err))
			return
		}
	}
	if req.SourceRef != nil || req.SourceBranch != nil {
		if req.SourceRef != nil {
			cleanRef, err := store.ValidateSourceRef(*req.SourceRef)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			sp.SourceRef = cleanRef
			if cleanRef == "" && req.SourceBranch == nil {
				sp.SourceBranch = ""
			}
		}
		if req.SourceBranch != nil {
			cleanBranch, err := store.ValidateSourceBranch(*req.SourceBranch)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			sp.SourceBranch = cleanBranch
		}
		if sp.SourceRef == "" && sp.SourceBranch != "" {
			writeErr(w, http.StatusBadRequest, "sourceBranch requires sourceRef")
			return
		}
	}
	if req.AutoSleepSchedule != nil {
		sched := strings.TrimSpace(*req.AutoSleepSchedule)
		if sched != "" && !validHHMM(sched) {
			writeErr(w, http.StatusBadRequest, "autoSleepSchedule must be in HH:MM 24-hour format (e.g. 22:00)")
			return
		}
		sp.AutoSleepSchedule = sched
	}
	teamChanged := sp.TeamID != oldTeamID
	if req.Quota != nil || teamChanged {
		targetQuota := sp.Quota
		if req.Quota != nil {
			targetQuota = *req.Quota
		}
		excludeID := sp.ID
		if teamChanged {
			excludeID = ""
		}
		if err := s.checkTeamQuotaBudget(r.Context(), sp.TeamID, excludeID, targetQuota); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if req.Quota != nil {
			sp.Quota = *req.Quota
			if c, err := s.store.GetCluster(r.Context(), sp.ClusterID); err == nil {
				_ = s.k8sMgr.SyncSpaceQuota(r.Context(), c, sp.Namespace, sp.Quota)
			}
		}
	}
	if err := s.store.UpdateSpace(r.Context(), sp); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, sanitizeSpaceForAPI(sp))
}

// sanitizeSpaceForAPI returns a shallow copy of sp whose sourceRef/sourceBranch
// are cleared if they fail non-sensitive validation, without mutating stored data.
func sanitizeSpaceForAPI(sp *store.Space) *store.Space {
	if sp == nil {
		return nil
	}
	safeRef, safeBranch := store.SafeSourceRepoForDisplay(sp.SourceRef, sp.SourceBranch)
	if safeRef == sp.SourceRef && safeBranch == sp.SourceBranch {
		return sp
	}
	cp := *sp
	cp.SourceRef = safeRef
	cp.SourceBranch = safeBranch
	return &cp
}

func (s *Server) handleDeleteSpace(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	sp, err := s.store.GetSpace(r.Context(), id)
	if err != nil {
		writeErr(w, 404, "space not found")
		return
	}
	if !s.requireNormalSpace(w, r, sp) {
		return
	}
	if tracks, err := s.store.ListReleaseTracks(r.Context(), ""); err == nil {
		for _, tr := range tracks {
			if tr.DevSpaceID == id || tr.TestSpaceID == id || tr.ProdSpaceID == id {
				writeErr(w, http.StatusConflict, fmt.Sprintf("space is still linked to release track %q; unlink or delete the track first", tr.Name))
				return
			}
		}
	}
	// Automatically revoke all issued AI tokens bound to this Space and remove their K8s RBAC.
	if toks, err := s.store.ListKubeconfigTokens(r.Context(), "", id); err == nil {
		for _, tk := range toks {
			if !tk.Revoked {
				_ = s.store.RevokeKubeconfigToken(r.Context(), tk.ID)
			}
			_ = s.cleanupGrantRBAC(r.Context(), tk)
		}
	}
	// Clean stale resource attributions so recreating a Space with the same namespace starts fresh.
	if attrs, err := s.store.ListResourceAttributions(r.Context(), sp.ClusterID, sp.Namespace, ""); err == nil {
		for _, a := range attrs {
			_ = s.store.DeleteResourceAttribution(r.Context(), a.ClusterID, a.Namespace, a.APIGroup, a.Resource, a.Name)
		}
	}
	if err := s.store.DeleteSpace(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleSpaceTopology(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	sp, err := s.store.GetSpace(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	attrs, _ := s.store.ListResourceAttributions(r.Context(), c.ID, sp.Namespace, "")
	topo, err := s.k8sMgr.BuildSpaceTopology(r.Context(), c, sp.Namespace, attrs)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, topo)
}

// --- Kubeconfig Tokens & AI Access Packs ---

func (s *Server) handleListTokens(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	summaryMode := r.URL.Query().Get("summary") == "1" || strings.EqualFold(r.URL.Query().Get("summary"), "true")
	clusterID := strings.TrimSpace(r.URL.Query().Get("clusterId"))
	lp := parseListPage(r, maxOptionalPageLimit)
	memberID := r.URL.Query().Get("memberId")
	spaceID := r.URL.Query().Get("spaceId")
	var (
		items []*store.KubeconfigToken
		err   error
	)
	if !isAdminOrOps(me) {
		memberID = me.UserID
		if !summaryMode && lp.active && lp.query == "" {
			pageItems, total, pageErr := s.store.ListKubeconfigTokensPage(r.Context(), memberID, spaceID, lp.limit, lp.offset)
			if pageErr != nil {
				writeErr(w, http.StatusInternalServerError, pageErr.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"items":   pageItems,
				"total":   total,
				"limit":   lp.limit,
				"offset":  lp.offset,
				"hasMore": safeHasMore(lp.offset, len(pageItems), total),
			})
			return
		}
		items, err = s.store.ListKubeconfigTokens(r.Context(), memberID, spaceID)
	} else if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			if summaryMode {
				writeJSON(w, http.StatusOK, buildTokenSummary(nil, clusterID, time.Now().UTC()))
				return
			}
			writeListResponse(w, []*store.KubeconfigToken{}, lp)
			return
		}
		items, err = s.store.ListKubeconfigTokensByTeamIDs(r.Context(), managed, memberID, spaceID)
	} else if !summaryMode && lp.active && lp.query == "" {
		pageItems, total, pageErr := s.store.ListKubeconfigTokensPage(r.Context(), memberID, spaceID, lp.limit, lp.offset)
		if pageErr != nil {
			writeErr(w, http.StatusInternalServerError, pageErr.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"items":   pageItems,
			"total":   total,
			"limit":   lp.limit,
			"offset":  lp.offset,
			"hasMore": safeHasMore(lp.offset, len(pageItems), total),
		})
		return
	} else {
		items, err = s.store.ListKubeconfigTokens(r.Context(), memberID, spaceID)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if isTeamLead(me) {
		scoped := make([]*store.KubeconfigToken, 0, len(items))
		for _, tk := range items {
			if me.IsLeadOf(tk.TeamID) {
				scoped = append(scoped, tk)
			}
		}
		items = scoped
	}
	if summaryMode {
		writeJSON(w, http.StatusOK, buildTokenSummary(items, clusterID, time.Now().UTC()))
		return
	}
	if lp.query != "" {
		matched := make([]*store.KubeconfigToken, 0, len(items))
		for _, tk := range items {
			if matchesAnyFold(lp.query, tk.Name, tk.Username, tk.DisplayName, tk.SpaceName, tk.Namespace, tk.TeamName, tk.TokenPrefix) {
				matched = append(matched, tk)
			}
		}
		items = matched
	}
	if items == nil {
		items = []*store.KubeconfigToken{}
	}
	writeListResponse(w, items, lp)
}

type tokenSpaceSummary struct {
	SpaceID      string `json:"spaceId"`
	TeamID       string `json:"teamId,omitempty"`
	ClusterID    string `json:"clusterId,omitempty"`
	Total        int    `json:"total"`
	Active       int    `json:"active"`
	ExpiringSoon int    `json:"expiringSoon"`
}

type tokenExpiringSample struct {
	SpaceID   string `json:"spaceId,omitempty"`
	TeamID    string `json:"teamId,omitempty"`
	Name      string `json:"name,omitempty"`
	SpaceName string `json:"spaceName,omitempty"`
	Username  string `json:"username,omitempty"`
	ExpiresAt string `json:"expiresAt,omitempty"`
}

type tokenSummaryResponse struct {
	Summary         bool                  `json:"summary"`
	Total           int                   `json:"total"`
	Active          int                   `json:"active"`
	ExpiringSoon    int                   `json:"expiringSoon"`
	ExpiringDays    int                   `json:"expiringDays"`
	Spaces          []tokenSpaceSummary   `json:"spaces"`
	ExpiringSamples []tokenExpiringSample `json:"expiringSamples"`
	ExpiringTeamIDs []string              `json:"expiringTeamIds"`
	GeneratedAt     time.Time             `json:"generatedAt"`
}

func buildTokenSummary(items []*store.KubeconfigToken, clusterID string, now time.Time) tokenSummaryResponse {
	const expiringDays = 7
	const maxSamples = 10
	soonCutoff := now.Add(expiringDays * 24 * time.Hour)
	bySpace := make(map[string]*tokenSpaceSummary)
	spaceOrder := make([]string, 0)
	expiringTeamSet := make(map[string]struct{})
	samples := make([]tokenExpiringSample, 0, maxSamples)

	resp := tokenSummaryResponse{
		Summary:         true,
		ExpiringDays:    expiringDays,
		Spaces:          make([]tokenSpaceSummary, 0),
		ExpiringSamples: make([]tokenExpiringSample, 0),
		ExpiringTeamIDs: make([]string, 0),
		GeneratedAt:     now,
	}
	for _, tk := range items {
		if tk == nil {
			continue
		}
		if clusterID != "" && tk.ClusterID != clusterID {
			continue
		}
		resp.Total++
		key := tk.SpaceID
		row, ok := bySpace[key]
		if !ok {
			row = &tokenSpaceSummary{
				SpaceID:   tk.SpaceID,
				TeamID:    tk.TeamID,
				ClusterID: tk.ClusterID,
			}
			bySpace[key] = row
			spaceOrder = append(spaceOrder, key)
		}
		row.Total++
		if !tk.Revoked && !tk.ExpiredAt(now) {
			resp.Active++
			row.Active++
			if tk.ExpiresAt != nil && !tk.ExpiresAt.After(soonCutoff) {
				resp.ExpiringSoon++
				row.ExpiringSoon++
				if tk.TeamID != "" {
					expiringTeamSet[tk.TeamID] = struct{}{}
				}
				if len(samples) < maxSamples {
					samples = append(samples, tokenExpiringSample{
						SpaceID:   tk.SpaceID,
						TeamID:    tk.TeamID,
						Name:      tk.Name,
						SpaceName: tk.SpaceName,
						Username:  tk.Username,
						ExpiresAt: tk.ExpiresAt.UTC().Format(time.RFC3339),
					})
				}
			}
		}
	}
	sort.Strings(spaceOrder)
	for _, key := range spaceOrder {
		resp.Spaces = append(resp.Spaces, *bySpace[key])
	}
	resp.ExpiringSamples = samples
	for tid := range expiringTeamSet {
		resp.ExpiringTeamIDs = append(resp.ExpiringTeamIDs, tid)
	}
	sort.Strings(resp.ExpiringTeamIDs)
	return resp
}

func (s *Server) handleIssueToken(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var req struct {
		Name          string             `json:"name"`
		MemberID      string             `json:"memberId"`
		SpaceID       string             `json:"spaceId"`
		Permissions   *store.Permissions `json:"permissions"`
		Preset        string             `json:"preset"`
		ExpiresInDays int                `json:"expiresInDays"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if req.MemberID == "" || req.SpaceID == "" {
		writeErr(w, http.StatusBadRequest, "memberId and spaceId are required")
		return
	}
	var perms store.Permissions
	if req.Permissions != nil {
		perms = *req.Permissions
	} else {
		perms = store.PermissionsFromPreset(req.Preset)
	}
	if req.Name == "" {
		req.Name = fmt.Sprintf("ai-%s", time.Now().Format("0102-1504"))
	}

	member, err := s.store.GetMemberByID(r.Context(), req.MemberID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	space, err := s.store.GetSpace(r.Context(), req.SpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !s.checkGrant(w, r, space, member, perms) {
		return
	}
	cluster, err := s.store.GetCluster(r.Context(), space.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	team, _ := s.store.GetTeam(r.Context(), space.TeamID)
	if err := s.k8sMgr.EnsureSpaceNamespace(r.Context(), cluster, space); err != nil {
		writeErr(w, http.StatusBadGateway, "could not prepare the target namespace")
		return
	}
	pack, err := s.issueAccessPackForMember(r, member, team, cluster, space, perms, req.Name, req.ExpiresInDays, nil)
	writeAccessPack(w, pack, err)
}

func (s *Server) handleUpdateTokenPermissions(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	tok, err := s.store.GetKubeconfigToken(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "token not found")
		return
	}
	var perms store.Permissions
	if err := json.NewDecoder(r.Body).Decode(&perms); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	sp, spaceErr := s.store.GetSpace(r.Context(), tok.SpaceID)
	member, memberErr := s.store.GetMemberByID(r.Context(), tok.MemberID)
	if spaceErr != nil || memberErr != nil || tok == nil || tok.Revoked || !store.GrantMatchesSpace(tok, sp) || tok.ExpiredAt(time.Now()) {
		writeErr(w, 409, "authorization is inactive or no longer matches the target")
		return
	}
	if !s.checkGrant(w, r, sp, member, perms) {
		return
	}
	cluster, err := s.store.GetCluster(r.Context(), tok.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	if err := s.k8sMgr.EnsureTokenSpaceRBAC(r.Context(), cluster, tok.Namespace, tok.Username, tok.ID, perms); err != nil {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("sync K8s per-token RBAC: %v", err))
		return
	}
	if err := s.store.UpdateKubeconfigTokenPermissions(r.Context(), id, perms); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated": true, "permissions": perms})
}

func (s *Server) handleRevokeToken(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	tok, _ := s.store.GetKubeconfigToken(r.Context(), id)
	if tok == nil || !canViewTeam(identityFromCtx(r.Context()), tok.TeamID) {
		writeErr(w, 403, "grant access denied")
		return
	}
	if err := s.store.RevokeKubeconfigToken(r.Context(), id); err != nil {
		writeErr(w, http.StatusServiceUnavailable, "revocation not confirmed; refresh grants and retry")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revoked": true, "rbacCleanupPending": !s.cleanupGrantRBAC(r.Context(), tok)})
}

// --- Audit ---

func (s *Server) parseAuditFilter(r *http.Request, teamID string, limit int) (store.AuditFilter, error) {
	q := r.URL.Query()
	if id := q.Get("taskId"); id != "" && !store.ValidTaskID(id) {
		return store.AuditFilter{}, fmt.Errorf("invalid task identifier")
	}
	usernameQuery := strings.TrimSpace(q.Get("username"))
	var verbs []string
	if rawVerbs := strings.TrimSpace(q.Get("verbs")); rawVerbs != "" {
		for _, part := range strings.Split(rawVerbs, ",") {
			if v := strings.TrimSpace(part); v != "" {
				verbs = append(verbs, v)
			}
		}
	}
	var since *time.Time
	if rawSince := strings.TrimSpace(q.Get("since")); rawSince != "" {
		if parsed, err := time.Parse(time.RFC3339, rawSince); err == nil {
			t := parsed.UTC()
			since = &t
		}
	} else if rawHours := strings.TrimSpace(q.Get("hours")); rawHours != "" {
		if hours, err := strconv.Atoi(rawHours); err == nil && hours > 0 {
			t := time.Now().UTC().Add(-time.Duration(hours) * time.Hour)
			since = &t
		}
	}
	return store.AuditFilter{
		TaskID:     q.Get("taskId"),
		TokenID:    q.Get("tokenId"),
		OnlyDenied: q.Get("onlyDenied") == "true",
		OnlyFailed: q.Get("onlyFailed") == "true",
		ClusterID:  q.Get("clusterId"),
		TeamID:     teamID,
		SpaceID:    q.Get("spaceId"),
		Namespace:  q.Get("namespace"),
		MemberID:   q.Get("memberId"),
		Username:   usernameQuery,
		Usernames:  s.resolveFuzzyAuditUsernames(r.Context(), teamID, usernameQuery),
		Verb:       q.Get("verb"),
		Verbs:      verbs,
		Source:     q.Get("source"),
		OnlyExec:   q.Get("onlyExec") == "true",
		Since:      since,
		Limit:      limit,
	}, nil
}

func (s *Server) handleListAudit(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && len(me.ManagedTeamIDs()) == 0) {
		writeErr(w, http.StatusForbidden, "audit permission required")
		return
	}
	q := r.URL.Query()
	rawLimit := strings.TrimSpace(q.Get("limit"))
	if rawLimit == "" {
		rawLimit = strings.TrimSpace(q.Get("pageSize"))
	}
	effectiveLimit := parsePositiveIntClamped(rawLimit, 200, 2000)
	rawOffset := strings.TrimSpace(q.Get("offset"))
	rawPage := strings.TrimSpace(q.Get("page"))
	includeTotal := q.Get("includeTotal") == "true"
	paginated := rawOffset != "" || rawPage != "" || includeTotal
	offset := parseSafeOffset(rawOffset, rawPage, effectiveLimit)

	teamID := strings.TrimSpace(q.Get("teamId"))
	var managedTeamIDs []string
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if teamID != "" {
			if !me.IsLeadOf(teamID) {
				writeErr(w, http.StatusForbidden, "team audit access denied")
				return
			}
		} else if len(managed) == 1 {
			teamID = managed[0]
		} else {
			managedTeamIDs = managed
		}
	}
	filter, err := s.parseAuditFilter(r, teamID, effectiveLimit)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	filter.Offset = offset
	if len(managedTeamIDs) > 0 {
		filter.TeamIDs = managedTeamIDs
	}

	queryFilter := filter
	lookahead := paginated && !includeTotal && effectiveLimit < 2000
	if lookahead {
		queryFilter.Limit = effectiveLimit + 1
	}

	items, err := s.store.ListAuditEvents(r.Context(), queryFilter)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	hasMore := false
	if lookahead && len(items) > effectiveLimit {
		hasMore = true
		items = items[:effectiveLimit]
	}
	if len(managedTeamIDs) > 0 {
		scoped := make([]*store.AuditEvent, 0, len(items))
		for _, ev := range items {
			if ev != nil && me.IsLeadOf(ev.TeamID) {
				scoped = append(scoped, ev)
			}
		}
		items = scoped
	}
	items = store.SanitizeAuditEvents(items)
	resp := map[string]any{"items": items}
	if includeTotal {
		if total, countErr := s.store.CountAuditEvents(r.Context(), filter); countErr == nil {
			resp["total"] = total
			hasMore = safeHasMore(offset, len(items), total)
		}
	}
	if paginated {
		resp["limit"] = effectiveLimit
		resp["offset"] = offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) resolveFuzzyAuditUsernames(ctx context.Context, teamID, rawQuery string) []string {
	q := strings.ToLower(strings.TrimSpace(rawQuery))
	if q == "" {
		return nil
	}
	members, err := s.store.ListMembers(ctx, teamID)
	if err != nil || len(members) == 0 {
		return nil
	}
	out := make([]string, 0)
	for _, m := range members {
		if m == nil || m.Username == "" {
			continue
		}
		nameMatch := strings.Contains(strings.ToLower(m.DisplayName), q) || strings.Contains(strings.ToLower(m.Username), q)
		if !nameMatch && strings.Contains("平台管理员", q) && (strings.EqualFold(m.DisplayName, "Platform Admin") || m.Role == "admin") {
			nameMatch = true
		}
		if !nameMatch && strings.Contains("platform admin", q) && (m.DisplayName == "平台管理员" || m.Role == "admin") {
			nameMatch = true
		}
		if nameMatch {
			out = append(out, m.Username)
		}
	}
	return out
}

// --- Plugins (KBPlugin CRDs) ---

func (s *Server) handleListPlugins(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	items, err := s.store.ListPlugins(r.Context(), r.URL.Query().Get("type"))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []*store.Plugin{}
	}
	if isTeamLead(me) {
		type leadPluginView struct {
			ID           string               `json:"id"`
			Name         string               `json:"name"`
			DisplayName  string               `json:"displayName"`
			Type         string               `json:"type"`
			DisplayTier  string               `json:"displayTier,omitempty"`
			GatewayKind  string               `json:"gatewayKind,omitempty"`
			Description  string               `json:"description"`
			UISlots      []string             `json:"uiSlots,omitempty"`
			Capabilities []string             `json:"capabilities,omitempty"`
			AITools      []store.PluginAITool `json:"aiTools,omitempty"`
			Enabled      bool                 `json:"enabled"`
			CreatedAt    time.Time            `json:"createdAt"`
			UpdatedAt    time.Time            `json:"updatedAt"`
		}
		views := make([]leadPluginView, 0, len(items))
		for _, p := range items {
			views = append(views, leadPluginView{
				ID:           p.ID,
				Name:         p.Name,
				DisplayName:  p.DisplayName,
				Type:         p.Type,
				DisplayTier:  p.DisplayTier,
				GatewayKind:  p.GatewayKind,
				Description:  p.Description,
				UISlots:      p.UISlots,
				Capabilities: p.Capabilities,
				AITools:      p.AITools,
				Enabled:      p.Enabled,
				CreatedAt:    p.CreatedAt,
				UpdatedAt:    p.UpdatedAt,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": views})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreatePlugin(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var req struct {
		Name         string               `json:"name"`
		DisplayName  string               `json:"displayName"`
		Type         string               `json:"type"`
		DisplayTier  string               `json:"displayTier"`
		GatewayKind  string               `json:"gatewayKind"`
		Description  string               `json:"description"`
		Endpoint     string               `json:"endpoint"`
		UISlots      []string             `json:"uiSlots"`
		Capabilities []string             `json:"capabilities"`
		AITools      []store.PluginAITool `json:"aiTools"`
		SecretToken  string               `json:"secretToken"`
		Enabled      bool                 `json:"enabled"`
		Config       map[string]string    `json:"config"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	req.Endpoint = strings.TrimSpace(req.Endpoint)
	if req.Name == "" || req.Type == "" || req.Endpoint == "" {
		writeErr(w, http.StatusBadRequest, "name, type, and endpoint are required")
		return
	}
	if req.DisplayName == "" {
		req.DisplayName = req.Name
	}
	if req.DisplayTier == "" {
		req.DisplayTier = inferPluginDisplayTier(req.Type, req.UISlots)
	}
	p := &store.Plugin{
		ID:           uuid.NewString(),
		Name:         req.Name,
		DisplayName:  req.DisplayName,
		Type:         req.Type,
		DisplayTier:  req.DisplayTier,
		GatewayKind:  req.GatewayKind,
		Description:  req.Description,
		Endpoint:     req.Endpoint,
		UISlots:      req.UISlots,
		Capabilities: req.Capabilities,
		AITools:      req.AITools,
		SecretToken:  req.SecretToken,
		Enabled:      req.Enabled,
		Config:       req.Config,
	}
	if err := s.store.CreatePlugin(r.Context(), p); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, p)
}

func (s *Server) handleUpdatePlugin(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	p, err := s.store.GetPlugin(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "plugin not found")
		return
	}
	var req struct {
		DisplayName  string               `json:"displayName"`
		DisplayTier  string               `json:"displayTier"`
		GatewayKind  string               `json:"gatewayKind"`
		Description  string               `json:"description"`
		Endpoint     string               `json:"endpoint"`
		UISlots      []string             `json:"uiSlots"`
		Capabilities []string             `json:"capabilities"`
		AITools      []store.PluginAITool `json:"aiTools"`
		SecretToken  string               `json:"secretToken"`
		Enabled      *bool                `json:"enabled"`
		Config       map[string]string    `json:"config"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if req.DisplayName != "" {
		p.DisplayName = req.DisplayName
	}
	if req.DisplayTier != "" {
		p.DisplayTier = req.DisplayTier
	}
	if req.GatewayKind != "" {
		p.GatewayKind = req.GatewayKind
	}
	if req.Description != "" {
		p.Description = req.Description
	}
	if req.Endpoint != "" {
		p.Endpoint = req.Endpoint
	}
	if req.UISlots != nil {
		p.UISlots = req.UISlots
	}
	if req.Capabilities != nil {
		p.Capabilities = req.Capabilities
	}
	if req.AITools != nil {
		p.AITools = req.AITools
	}
	if req.SecretToken != "" {
		p.SecretToken = req.SecretToken
	}
	if req.Enabled != nil {
		p.Enabled = *req.Enabled
	}
	if req.Config != nil {
		p.Config = req.Config
	}
	if err := s.store.UpdatePlugin(r.Context(), p); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handleDeletePlugin(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	pl, _ := s.store.GetPlugin(r.Context(), id)
	var cleaned []string
	if pl != nil && r.URL.Query().Get("cleanupK8s") == "true" {
		deletePVC := r.URL.Query().Get("deletePvc") == "true"
		if pl.Name == "local-registry" {
			releaseRegLock, err := s.lockRegistries(r.Context())
			if err != nil {
				writeOperationLockErr(w, err)
				return
			}
			defer releaseRegLock()
			plan, status, msg := s.planLocalRegistryCleanup(r.Context(), pl)
			if status != 0 {
				writeErr(w, status, msg)
				return
			}
			cleaned = s.cleanupPluginK8sResources(r.Context(), pl, deletePVC, plan.ownedDeleteIDs)
		} else {
			cleaned = s.cleanupPluginK8sResources(r.Context(), pl, deletePVC, nil)
		}
	}
	if err := s.store.DeletePlugin(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "plugin not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "cleanedResources": cleaned})
}

// --- Embedded SPA ---

func (s *Server) handleSPA(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/openapi/") {
		writeErr(w, http.StatusNotFound, "api endpoint not found")
		return
	}
	dist, err := ui.DistFS()
	if err != nil {
		http.Error(w, "ui assets missing", http.StatusInternalServerError)
		return
	}
	clean := strings.TrimPrefix(filepath.Clean(r.URL.Path), "/")
	if clean == "" || clean == "." {
		clean = "index.html"
	}
	if clean == "index.html" {
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	}
	if f, err := dist.Open(clean); err == nil {
		_ = f.Close()
		if strings.HasPrefix(clean, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		http.FileServer(http.FS(dist)).ServeHTTP(w, r)
		return
	}
	if strings.HasPrefix(clean, "assets/") {
		w.Header().Set("Cache-Control", "no-store")
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	indexBytes, err := fs.ReadFile(dist, "index.html")
	if err != nil {
		http.Error(w, "index.html missing", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(indexBytes)
}

func (s *Server) resolvePublicURL(r *http.Request) string {
	if s.cfg.PublicURL != "" {
		return strings.TrimRight(s.cfg.PublicURL, "/")
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return fmt.Sprintf("%s://%s", scheme, r.Host)
}

func normalizePoolConfig(cfg store.ClusterPoolConfig) store.ClusterPoolConfig {
	def := store.DefaultClusterPoolConfig()
	if cfg.NodePortStart < 30000 || cfg.NodePortStart > 32767 {
		cfg.NodePortStart = def.NodePortStart
	}
	if cfg.NodePortEnd < cfg.NodePortStart || cfg.NodePortEnd > 32767 {
		cfg.NodePortEnd = def.NodePortEnd
		if cfg.NodePortEnd < cfg.NodePortStart {
			cfg.NodePortEnd = 32767
		}
	}
	if strings.TrimSpace(cfg.BaseDomain) == "" {
		cfg.BaseDomain = def.BaseDomain
	}
	if strings.TrimSpace(cfg.GatewayName) == "" {
		cfg.GatewayName = def.GatewayName
	}
	if strings.TrimSpace(cfg.GatewayNamespace) == "" {
		cfg.GatewayNamespace = def.GatewayNamespace
	}
	if cfg.GatewayHTTPPort <= 0 || cfg.GatewayHTTPPort > 65535 {
		cfg.GatewayHTTPPort = 80
	}
	cfg.GatewayPlugin = strings.TrimSpace(cfg.GatewayPlugin)
	if cfg.GatewayPlugin == "" && strings.TrimSpace(cfg.RouteProvider) != "" {
		cfg.GatewayPlugin = strings.TrimSpace(cfg.RouteProvider)
	}
	cfg.RouteProvider = cfg.GatewayPlugin
	if strings.TrimSpace(cfg.DefaultContainerCPU) == "" {
		cfg.DefaultContainerCPU = def.DefaultContainerCPU
	}
	if strings.TrimSpace(cfg.DefaultContainerMemory) == "" {
		cfg.DefaultContainerMemory = def.DefaultContainerMemory
	}
	return cfg
}

func inferPluginDisplayTier(pluginType string, uiSlots []string) string {
	for _, sl := range uiSlots {
		if sl == "sidebar" {
			return "global"
		}
		if sl == "space-tab" {
			return "space"
		}
	}
	switch pluginType {
	case "builder-provider", "pipeline-provider", "delivery-provider":
		return "space"
	case "ui-page":
		return "global"
	default:
		return "infrastructure"
	}
}

func (s *Server) corsMiddleware(next http.Handler) http.Handler {
	allowedPublic := strings.TrimRight(strings.TrimSpace(s.cfg.PublicURL), "/")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin != "" {
			allowed := false
			if allowedPublic != "" && strings.EqualFold(origin, allowedPublic) {
				allowed = true
			}
			// Allow same-host origin (http/https matching r.Host) and local dev servers
			if strings.EqualFold(origin, "http://"+r.Host) || strings.EqualFold(origin, "https://"+r.Host) ||
				strings.HasPrefix(origin, "http://localhost:") || strings.HasPrefix(origin, "http://127.0.0.1:") {
				allowed = true
			}
			if r.URL.Path == "/mcp" {
				expected := allowedPublic
				if expected == "" {
					expected = "http://" + r.Host
					if r.TLS != nil {
						expected = "https://" + r.Host
					}
				}
				if !strings.EqualFold(origin, expected) || len(r.Header.Values("Origin")) != 1 {
					writeErr(w, http.StatusForbidden, "MCP origin not allowed")
					return
				}
				allowed = true
			}
			if allowed {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Vary", "Origin")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]any{"error": msg})
}
