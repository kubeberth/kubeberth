package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/openapi"
	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
)

// --- Background Yellow-Tier Lease Sweeper ---

func (s *Server) StartLeaseSweeper(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.sweepExpiredLeases(ctx)
			}
		}
	}()
}

func (s *Server) sweepExpiredLeases(ctx context.Context) {
	reqs, err := s.store.ListResourceRequests(ctx, "", "", "approved")
	if err != nil {
		return
	}
	now := time.Now().UTC()
	for _, r := range reqs {
		if r.ExpiresAt == nil || now.Before(*r.ExpiresAt) {
			continue
		}
		if r.Type == "route" && r.ResourceName != "" {
			if c, err := s.store.GetCluster(ctx, r.ClusterID); err == nil {
				if cc, err := s.k8sMgr.GetClient(c); err == nil {
					_ = s.providers.GetRouteProvider(r.RouteProvider).DeleteRoute(ctx, cc.RestConfig, r.Protocol, r.Namespace, r.ResourceName)
					if strings.EqualFold(r.Protocol, "tcp") && r.AllocatedPort > 0 {
						_ = provider.RemoveGatewayTCPListener(ctx, cc.RestConfig, c.PoolConfig.GatewayNamespace, c.PoolConfig.GatewayName, int32(r.AllocatedPort))
					}
				}
			}
		}
		r.Status = "expired"
		_ = s.store.UpdateResourceRequest(ctx, r)
		if s.eventBus != nil {
			s.eventBus.Publish(ctx, events.EventRequestExpired, r)
		}
	}
}

// --- Gateway API Bootstrap ---

func (s *Server) handleBootstrapGateway(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	var req struct {
		GatewayPlugin    string `json:"gatewayPlugin"`
		GatewayClassName string `json:"gatewayClassName"`
		GatewayName      string `json:"gatewayName"`
		GatewayNamespace string `json:"gatewayNamespace"`
		GatewayHTTPPort  int    `json:"gatewayHttpPort"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	gwName := strings.TrimSpace(req.GatewayName)
	if gwName == "" {
		gwName = c.PoolConfig.GatewayName
	}
	gwNS := strings.TrimSpace(req.GatewayNamespace)
	if gwNS == "" {
		gwNS = c.PoolConfig.GatewayNamespace
	}
	httpPort := req.GatewayHTTPPort
	if httpPort <= 0 {
		httpPort = c.PoolConfig.GatewayHTTPPort
	}
	if httpPort <= 0 {
		httpPort = 80
	}
	cc, err := s.k8sMgr.GetClient(c)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	if err := provider.EnsureGateway(r.Context(), cc.RestConfig, cc.Clientset, gwNS, gwName, req.GatewayClassName, 0, int32(httpPort)); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	if req.GatewayPlugin != "" {
		c.PoolConfig.GatewayPlugin = req.GatewayPlugin
		c.PoolConfig.RouteProvider = req.GatewayPlugin
	}
	c.PoolConfig.GatewayName = gwName
	c.PoolConfig.GatewayNamespace = gwNS
	c.PoolConfig.GatewayHTTPPort = httpPort
	_ = s.store.UpdateClusterMeta(r.Context(), c)
	writeJSON(w, http.StatusOK, map[string]any{
		"gateway":      gwNS + "/" + gwName,
		"poolConfig":   c.PoolConfig,
		"bootstrapped": true,
	})
}

// --- Space One-Click Diagnostics ---

func (s *Server) handleSpaceDiagnose(w http.ResponseWriter, r *http.Request) {
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	diag, err := s.k8sMgr.DiagnoseSpace(r.Context(), c, sp.Namespace)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, diag)
}

// --- Space Secret Vault (Blind Reference — Never Returns Plaintext Values) ---

func (s *Server) handleListSpaceSecrets(w http.ResponseWriter, r *http.Request) {
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	items, err := s.k8sMgr.ListVaultSecrets(r.Context(), c, sp.Namespace)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleUpsertSpaceSecret(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	var req struct {
		Name        string            `json:"name"`
		Description string            `json:"description"`
		Data        map[string]string `json:"data"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	meta, err := s.k8sMgr.UpsertVaultSecret(r.Context(), c, sp.Namespace, req.Name, req.Description, req.Data)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, meta)
}

func (s *Server) handleDeleteSpaceSecret(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	if err := s.k8sMgr.DeleteVaultSecret(r.Context(), c, sp.Namespace, chi.URLParam(r, "name")); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- Space Snapshots & 1-Click Rollback ---

func (s *Server) handleListSpaceSnapshots(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListSpaceSnapshots(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateSpaceSnapshot(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	var req struct {
		Label string `json:"label"`
		Note  string `json:"note"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if strings.TrimSpace(req.Label) == "" {
		req.Label = "snap-" + time.Now().Format("0102-150405")
	}
	yml, count, err := s.k8sMgr.CaptureSpaceSnapshot(r.Context(), c, sp.Namespace)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	if count == 0 {
		writeErr(w, 409, "no configuration to snapshot")
		return
	}
	snap := &store.SpaceSnapshot{
		ID:            "snap-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8],
		SpaceID:       sp.ID,
		ClusterID:     c.ID,
		Namespace:     sp.Namespace,
		Label:         strings.TrimSpace(req.Label),
		Note:          strings.TrimSpace(req.Note),
		ResourceCount: count,
		ManifestYAML:  yml,
		CreatedBy:     me.Username,
	}
	if err := s.store.CreateSpaceSnapshot(r.Context(), snap); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap.ManifestYAML = ""
	writeJSON(w, http.StatusCreated, snap)
}

func (s *Server) handleRollbackSpaceSnapshot(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	snap, err := s.store.GetSpaceSnapshot(r.Context(), chi.URLParam(r, "snapId"))
	if err != nil || snap.SpaceID != sp.ID {
		writeErr(w, http.StatusNotFound, "snapshot not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	if !canViewTeam(identityFromCtx(r.Context()), sp.TeamID) {
		writeErr(w, 403, "space access denied")
		return
	}
	if snap.ResourceCount < 1 || snap.ClusterID != c.ID || snap.Namespace != sp.Namespace {
		writeErr(w, 409, "no matching configuration to restore")
		return
	}
	reasons, err := store.ProductionReasons(r.Context(), s.store, c, sp)
	if err != nil {
		writeErr(w, 503, "cannot verify space protection")
		return
	}
	if len(reasons) > 0 || sp.Frozen {
		if !isGlobalAdmin(identityFromCtx(r.Context())) {
			writeErr(w, 403, "production execution requires an administrator or operator")
			return
		}
		s.submitProduction(w, r, sp.ID, "", snap.ID)
		return
	}
	applied, err := s.k8sMgr.RollbackSpaceSnapshot(r.Context(), c, sp.Namespace, snap.ManifestYAML)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	if applied < 1 || applied != snap.ResourceCount {
		writeErr(w, 409, "incomplete restore")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rolledBack": true, "appliedResources": applied, "snapshotId": snap.ID})
}

func (s *Server) handleDeleteSpaceSnapshot(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	if err := s.store.DeleteSpaceSnapshot(r.Context(), chi.URLParam(r, "snapId")); err != nil {
		writeErr(w, http.StatusNotFound, "snapshot not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- Production Lock (Freeze) & Sleep / Wake Mode ---

func (s *Server) handleFreezeSpace(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	var req struct {
		Frozen bool `json:"frozen"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if !canViewTeam(identityFromCtx(r.Context()), sp.TeamID) {
		writeErr(w, 403, "space access denied")
		return
	}
	if !req.Frozen {
		prod, err := s.protected(r.Context(), sp)
		if err != nil || prod {
			writeErr(w, 409, "production protection cannot be disabled here")
			return
		}
	}
	sp.Frozen = req.Frozen
	if err := s.store.UpdateSpace(r.Context(), sp); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, sp)
}

func (s *Server) handleSleepSpace(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	if !s.requireNormalSpace(w, r, sp) {
		return
	}
	saved, err := s.k8sMgr.SleepSpace(r.Context(), c, sp.Namespace)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	sp.Sleeping = true
	if len(saved) > 0 {
		sp.SleepReplicas = saved
	}
	if err := s.store.UpdateSpace(r.Context(), sp); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, sp)
}

func (s *Server) handleWakeSpace(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	if err := s.k8sMgr.WakeSpace(r.Context(), c, sp.Namespace, sp.SleepReplicas); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	sp.Sleeping = false
	sp.SleepReplicas = nil
	if err := s.store.UpdateSpace(r.Context(), sp); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, sp)
}

// --- Container Registries ---

func (s *Server) handleListRegistries(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListRegistries(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateRegistry(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var req struct {
		Name            string `json:"name"`
		Provider        string `json:"provider"`
		URL             string `json:"url"`
		NamespacePrefix string `json:"namespacePrefix"`
		Username        string `json:"username"`
		Password        string `json:"password"`
		Insecure        bool   `json:"insecure"`
		IsDefault       bool   `json:"isDefault"`
		Description     string `json:"description"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	req.URL = strings.TrimSpace(req.URL)
	if req.Name == "" || req.URL == "" {
		writeErr(w, http.StatusBadRequest, "name and url are required")
		return
	}
	if req.Provider == "" {
		req.Provider = "custom"
	}
	reg := &store.RegistryConfig{
		ID:              "reg-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8],
		Name:            req.Name,
		Provider:        req.Provider,
		URL:             req.URL,
		NamespacePrefix: strings.TrimSpace(req.NamespacePrefix),
		Username:        strings.TrimSpace(req.Username),
		Password:        req.Password,
		Insecure:        req.Insecure,
		IsDefault:       req.IsDefault,
		Description:     strings.TrimSpace(req.Description),
	}
	if err := s.store.CreateRegistry(r.Context(), reg); err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, reg)
}

func (s *Server) handleDeleteRegistry(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	if err := s.store.DeleteRegistry(r.Context(), chi.URLParam(r, "id")); err != nil {
		writeErr(w, http.StatusNotFound, "registry not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- In-Cluster Kaniko Source Builds ---

func (s *Server) handleListSpaceBuilds(w http.ResponseWriter, r *http.Request) {
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, _ := s.store.GetCluster(r.Context(), sp.ClusterID)
	items, err := s.store.ListBuilds(r.Context(), sp.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if c != nil {
		for _, b := range items {
			if b.Status == "queued" || b.Status == "running" {
				st := s.k8sMgr.SyncBuildStatus(r.Context(), c, b)
				if st != b.Status {
					b.Status = st
					_ = s.store.UpdateBuild(r.Context(), b)
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateSpaceBuild(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	var req struct {
		AppName        string `json:"appName"`
		GitURL         string `json:"gitUrl"`
		GitRef         string `json:"gitRef"`
		ContextDir     string `json:"contextDir"`
		DockerfilePath string `json:"dockerfilePath"`
		TargetImage    string `json:"targetImage"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.AppName = k8s.SanitizeName(req.AppName)
	req.GitURL = strings.TrimSpace(req.GitURL)
	if req.AppName == "" || req.GitURL == "" {
		writeErr(w, http.StatusBadRequest, "appName and gitUrl are required")
		return
	}
	if req.GitRef == "" {
		req.GitRef = "main"
	}
	if req.DockerfilePath == "" {
		req.DockerfilePath = "Dockerfile"
	}
	var reg *store.RegistryConfig
	if sp.RegistryID != "" {
		reg, _ = s.store.GetRegistry(r.Context(), sp.RegistryID)
	}
	targetImg := strings.TrimSpace(req.TargetImage)
	if targetImg == "" {
		prefix := strings.TrimRight(sp.RegistryURL, "/")
		if reg != nil {
			prefix = strings.TrimRight(reg.URL, "/")
			if reg.NamespacePrefix != "" {
				prefix += "/" + strings.Trim(reg.NamespacePrefix, "/")
			}
		}
		if prefix == "" {
			writeErr(w, http.StatusBadRequest, "targetImage is required or bind a Container Registry to this Space")
			return
		}
		targetImg = fmt.Sprintf("%s/%s:%s", prefix, req.AppName, time.Now().Format("20060102-150405"))
	}

	buildID := "bld-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	rec := &store.BuildRecord{
		ID:             buildID,
		ClusterID:      c.ID,
		SpaceID:        sp.ID,
		Namespace:      sp.Namespace,
		AppName:        req.AppName,
		GitURL:         req.GitURL,
		GitRef:         req.GitRef,
		ContextDir:     req.ContextDir,
		DockerfilePath: req.DockerfilePath,
		TargetImage:    targetImg,
		TargetArch:     c.Arch,
		JobName:        "kb-" + buildID,
		Status:         "running",
		TriggeredBy:    me.Username,
	}
	kanikoImgOverride := ""
	if pls, err := s.store.ListPlugins(r.Context(), "builder-provider"); err == nil {
		for _, pl := range pls {
			if pl.Enabled && pl.Config != nil && strings.TrimSpace(pl.Config["executorImage"]) != "" {
				kanikoImgOverride = strings.TrimSpace(pl.Config["executorImage"])
				break
			}
		}
	}
	if err := s.k8sMgr.StartKanikoBuild(r.Context(), c, sp, reg, rec, kanikoImgOverride); err != nil {
		rec.Status = "failed"
		rec.ErrorMsg = err.Error()
		_ = s.store.CreateBuild(r.Context(), rec)
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	_ = s.store.CreateBuild(r.Context(), rec)
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventBuildStarted, rec)
	}
	writeJSON(w, http.StatusCreated, rec)
}

func (s *Server) handleGetSpaceBuildLogs(w http.ResponseWriter, r *http.Request) {
	sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	b, err := s.store.GetBuild(r.Context(), chi.URLParam(r, "buildId"))
	if err != nil || b.SpaceID != sp.ID {
		writeErr(w, http.StatusNotFound, "build not found")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	logs, err := s.k8sMgr.GetBuildLogs(r.Context(), c, b)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"logs": logs, "status": s.k8sMgr.SyncBuildStatus(r.Context(), c, b)})
}

// --- Token One-Click Rotate ---

func (s *Server) handleRotateToken(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	oldTok, err := s.store.GetKubeconfigToken(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "token not found")
		return
	}
	var req struct {
		ExpiresInDays int `json:"expiresInDays"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if req.ExpiresInDays <= 0 {
		req.ExpiresInDays = 30
	}

	member, err := s.store.GetMemberByID(r.Context(), oldTok.MemberID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	space, err := s.store.GetSpace(r.Context(), oldTok.SpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if oldTok.Revoked || oldTok.TeamID != space.TeamID || oldTok.ClusterID != space.ClusterID || oldTok.Namespace != space.Namespace {
		writeErr(w, 403, "cannot rotate a revoked or moved grant")
		return
	}
	if !s.checkGrant(w, r, space, member, oldTok.Permissions) {
		return
	}
	cluster, err := s.store.GetCluster(r.Context(), space.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	team, _ := s.store.GetTeam(r.Context(), space.TeamID)

	// Revoke old token & mint a fresh token with identical RBAC permissions
	_ = s.store.RevokeKubeconfigToken(r.Context(), oldTok.ID)

	rawToken := "kbtok_" + ext.RandomHex(24)
	exp := time.Now().UTC().Add(time.Duration(req.ExpiresInDays) * 24 * time.Hour)
	baseName := strings.TrimSuffix(oldTok.Name, "-rot")
	if baseName == "" {
		baseName = oldTok.Username
	}
	newTok := &store.KubeconfigToken{
		ID:          uuid.NewString(),
		Name:        baseName + "-rot",
		MemberID:    member.ID,
		Username:    member.Username,
		DisplayName: member.DisplayName,
		TeamID:      member.TeamID,
		TeamName:    oldTok.TeamName,
		ClusterID:   cluster.ID,
		ClusterName: cluster.Name,
		SpaceID:     space.ID,
		SpaceName:   space.Name,
		Namespace:   space.Namespace,
		Permissions: oldTok.Permissions,
		TokenHash:   ext.HashToken(rawToken),
		TokenPrefix: rawToken[:14] + "...",
		ExpiresAt:   &exp,
	}
	if err := s.store.CreateKubeconfigToken(r.Context(), newTok); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	publicURL := s.resolvePublicURL(r)
	kubeconfigYAML, _ := k8s.RenderUserKubeconfig(publicURL, cluster.ID, cluster.Name, space.Namespace, member.Username, rawToken, s.cfg.AccessPackCA)
	vaultSecrets, _ := s.k8sMgr.ListVaultSecrets(r.Context(), cluster, space.Namespace)
	var pluginTools []store.PluginAITool
	if plugins, err := s.store.ListPlugins(r.Context(), ""); err == nil {
		for _, p := range plugins {
			if p.Enabled && len(p.AITools) > 0 {
				pluginTools = append(pluginTools, p.AITools...)
			}
		}
	}
	skillCtx := openapi.SkillContext{
		Cluster:      cluster,
		Team:         team,
		Space:        space,
		Member:       member,
		Permissions:  newTok.Permissions,
		VaultSecrets: vaultSecrets,
		PluginTools:  pluginTools,
	}
	skillZH := openapi.RenderSkillMarkdown(skillCtx, "zh")
	skillEN := openapi.RenderSkillMarkdown(skillCtx, "en")
	zipBytes, _ := openapi.BuildAccessPackZip(space.Name, space.Namespace, kubeconfigYAML, skillZH, skillEN)

	writeJSON(w, http.StatusCreated, map[string]any{
		"token":           newTok,
		"rawToken":        rawToken,
		"kubeconfigYaml":  kubeconfigYAML,
		"skillMd":         skillZH,
		"skillMdEn":       skillEN,
		"aiAccessPackB64": base64.StdEncoding.EncodeToString(zipBytes),
		"openApiUrl":      publicURL + "/openapi/v1",
		"mcpUrl":          publicURL + "/mcp",
	})
}

// --- Real Metrics Time-Series Sampler (Zero Fake Sparklines) ---

func (s *Server) StartMetricsSampler(ctx context.Context) {
	go func() {
		// Record an initial point shortly after startup, then every 2 minutes
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
			s.sampleMetricsOnce(ctx)
		}
		ticker := time.NewTicker(2 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.sampleMetricsOnce(ctx)
			}
		}
	}()
}

func (s *Server) sampleMetricsOnce(ctx context.Context) {
	clusters, err := s.store.ListClusters(ctx)
	if err != nil {
		return
	}
	teams, _ := s.store.ListTeams(ctx)
	members, _ := s.store.ListMembers(ctx, "")
	spaces, _ := s.store.ListSpaces(ctx, "", "")
	pending, _ := s.store.ListResourceRequests(ctx, "", "", "pending")

	summary := s.k8sMgr.ComputeUsageSummary(ctx, "", clusters, teams, members, spaces, nil)
	cpu := summary.Total.CPURequestMilli
	if summary.HasLiveMetrics {
		cpu = summary.Total.CPUActualMilli
	}
	_ = s.store.RecordMetricPoint(ctx, &store.MetricPoint{
		ClusterID:    "",
		SpaceCount:   len(spaces),
		RunningPods:  summary.Total.RunningPods,
		TotalPods:    summary.Total.PodCount,
		StorageBytes: summary.Total.StorageBytes,
		CPUMilli:     cpu,
		PendingCount: len(pending),
	})

	for _, c := range clusters {
		cSpaces := 0
		for _, sp := range spaces {
			if sp.ClusterID == c.ID {
				cSpaces++
			}
		}
		cPending := 0
		for _, r := range pending {
			if r.ClusterID == c.ID {
				cPending++
			}
		}
		csum := s.k8sMgr.ComputeUsageSummary(ctx, c.ID, clusters, teams, members, spaces, nil)
		ccpu := csum.Total.CPURequestMilli
		if csum.HasLiveMetrics {
			ccpu = csum.Total.CPUActualMilli
		}
		_ = s.store.RecordMetricPoint(ctx, &store.MetricPoint{
			ClusterID:    c.ID,
			SpaceCount:   cSpaces,
			RunningPods:  csum.Total.RunningPods,
			TotalPods:    csum.Total.PodCount,
			StorageBytes: csum.Total.StorageBytes,
			CPUMilli:     ccpu,
			PendingCount: cPending,
		})
	}
}

func (s *Server) handleMetricsSeries(w http.ResponseWriter, r *http.Request) {
	clusterID := strings.TrimSpace(r.URL.Query().Get("clusterId"))
	items, err := s.store.ListMetricPoints(r.Context(), clusterID, 24)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleTestPlugin(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	p, err := s.store.GetPlugin(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "plugin not found")
		return
	}
	if strings.TrimSpace(p.Endpoint) == "" {
		writeErr(w, http.StatusBadRequest, "plugin endpoint is empty")
		return
	}
	code, body, err := s.eventBus.SendTest(r.Context(), p)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         code >= 200 && code < 300,
		"statusCode": code,
		"response":   body,
	})
}

func (s *Server) handleSweepLeasesNow(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	s.sweepExpiredLeases(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"swept": true})
}
