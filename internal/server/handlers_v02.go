package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/k8s"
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
	if cls := strings.TrimSpace(req.GatewayClassName); cls != "" {
		c.PoolConfig.GatewayClassName = cls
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
	if qCheck, qErr := s.preflightStageQuota(r.Context(), c, sp, snap.ManifestYAML); qErr != nil {
		writeErr(w, http.StatusBadGateway, qErr.Error())
		return
	} else if qCheck != nil && !qCheck.Allowed {
		writeQuotaExceeded(w, qCheck)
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
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	items, err := s.store.ListRegistries(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []*store.RegistryConfig{}
	}
	if isTeamLead(me) {
		type leadRegistryView struct {
			ID              string    `json:"id"`
			Name            string    `json:"name"`
			Provider        string    `json:"provider"`
			URL             string    `json:"url"`
			NamespacePrefix string    `json:"namespacePrefix,omitempty"`
			IsDefault       bool      `json:"isDefault"`
			Description     string    `json:"description,omitempty"`
			CreatedAt       time.Time `json:"createdAt"`
			UpdatedAt       time.Time `json:"updatedAt"`
		}
		views := make([]leadRegistryView, 0, len(items))
		for _, reg := range items {
			views = append(views, leadRegistryView{
				ID:              reg.ID,
				Name:            reg.Name,
				Provider:        reg.Provider,
				URL:             reg.URL,
				NamespacePrefix: reg.NamespacePrefix,
				IsDefault:       reg.IsDefault,
				Description:     reg.Description,
				CreatedAt:       reg.CreatedAt,
				UpdatedAt:       reg.UpdatedAt,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": views})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateRegistry(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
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
	rawURL := req.URL
	rawPrefix := req.NamespacePrefix
	req.URL = strings.TrimSpace(req.URL)
	req.NamespacePrefix = strings.TrimSpace(req.NamespacePrefix)
	if req.Name == "" || req.URL == "" {
		writeErr(w, http.StatusBadRequest, "name and url are required")
		return
	}
	hasCtrl := func(s string) bool {
		for _, r := range s {
			if r < 0x20 || r == 0x7f {
				return true
			}
		}
		return false
	}
	hasBadPathSegment := func(raw string) bool {
		if strings.ContainsAny(raw, `\?#`) {
			return true
		}
		unesc, err := url.PathUnescape(raw)
		if err != nil || hasCtrl(unesc) || strings.ContainsAny(unesc, `\?#@`) {
			return true
		}
		for _, check := range []string{raw, unesc} {
			for _, seg := range strings.Split(check, "/") {
				if seg == "." || seg == ".." {
					return true
				}
			}
		}
		return false
	}
	validHost := func(h string) bool {
		if h == "" || len(h) > 253 || strings.ContainsAny(h, " \t\r\n/@\\%") {
			return false
		}
		if net.ParseIP(h) != nil {
			return true
		}
		if strings.Contains(h, ":") {
			return false
		}
		if strings.HasPrefix(h, ".") || strings.HasSuffix(h, ".") || strings.Contains(h, "..") {
			return false
		}
		for _, label := range strings.Split(h, ".") {
			if label == "" || len(label) > 63 || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
				return false
			}
			for i := 0; i < len(label); i++ {
				c := label[i]
				if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-') {
					return false
				}
			}
		}
		return true
	}
	validateURL := func(raw, trimmed string) bool {
		if hasCtrl(raw) || trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n\\?#@") {
			return false
		}
		parseTarget := trimmed
		if strings.Contains(trimmed, "://") {
			scheme := strings.ToLower(strings.SplitN(trimmed, "://", 2)[0])
			if scheme != "http" && scheme != "https" {
				return false
			}
		} else {
			parseTarget = "https://" + trimmed
		}
		u, err := url.Parse(parseTarget)
		if err != nil || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Host == "" {
			return false
		}
		if strings.HasSuffix(u.Host, ":") {
			return false
		}
		if !validHost(u.Hostname()) {
			return false
		}
		if p := u.Port(); p != "" {
			n, err := strconv.Atoi(p)
			if err != nil || n < 1 || n > 65535 {
				return false
			}
		}
		if u.Path != "" && hasBadPathSegment(u.EscapedPath()) {
			return false
		}
		return true
	}
	validatePrefix := func(raw, trimmed string) bool {
		if hasCtrl(raw) {
			return false
		}
		if trimmed == "" {
			return true
		}
		if strings.Contains(trimmed, "://") || strings.ContainsAny(trimmed, " \t\r\n\\?#@:") {
			return false
		}
		if hasBadPathSegment(trimmed) {
			return false
		}
		core := strings.Trim(trimmed, "/")
		if core == "" {
			return false
		}
		for _, seg := range strings.Split(core, "/") {
			if seg == "" || seg == "." || seg == ".." {
				return false
			}
			for i := 0; i < len(seg); i++ {
				c := seg[i]
				if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
					return false
				}
			}
		}
		return true
	}
	if !validateURL(rawURL, req.URL) {
		writeErr(w, http.StatusBadRequest, "invalid registry url")
		return
	}
	if !validatePrefix(rawPrefix, req.NamespacePrefix) {
		writeErr(w, http.StatusBadRequest, "invalid registry namespacePrefix")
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
		NamespacePrefix: req.NamespacePrefix,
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
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	releaseRegLock, err := s.lockRegistries(r.Context())
	if err != nil {
		writeOperationLockErr(w, err)
		return
	}
	defer releaseRegLock()
	if _, status, msg := s.requireExistingRegistry(r.Context(), id); status != 0 {
		writeErr(w, status, msg)
		return
	}
	spaces, templates, err := s.registryUsageCounts(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to check registry references")
		return
	}
	if spaces > 0 || templates > 0 {
		writeErr(w, http.StatusConflict, fmt.Sprintf("cannot delete registry: still referenced by %d space(s) and %d space template(s); unbind or reassign them first", spaces, templates))
		return
	}
	if err := s.store.DeleteRegistry(r.Context(), id); err != nil {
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
	if !s.requireNormalSpace(w, r, sp) {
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
	if req.AppName == "" {
		writeErr(w, http.StatusBadRequest, "appName is required")
		return
	}
	gitURL, gitRef, err := store.ResolveBuildSource(sp, req.GitURL, req.GitRef)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.DockerfilePath == "" {
		req.DockerfilePath = "Dockerfile"
	}
	reg, regPrefix, err := store.ResolveBuildRegistryPrefix(r.Context(), s.store, sp)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	targetImg := strings.TrimSpace(req.TargetImage)
	rawTarget := req.TargetImage
	if targetImg == "" {
		if regPrefix == "" {
			writeErr(w, http.StatusBadRequest, "targetImage is required or bind a Container Registry in Space settings")
			return
		}
		rawTarget = fmt.Sprintf("%s/%s:%s", regPrefix, req.AppName, time.Now().Format("20060102-150405"))
	}
	var valErr error
	targetImg, valErr = store.ValidateBuildTargetImage(rawTarget, regPrefix)
	if valErr != nil {
		writeErr(w, http.StatusBadRequest, valErr.Error())
		return
	}

	buildID := "bld-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	rec := &store.BuildRecord{
		ID:             buildID,
		ClusterID:      c.ID,
		SpaceID:        sp.ID,
		Namespace:      sp.Namespace,
		AppName:        req.AppName,
		GitURL:         gitURL,
		GitRef:         gitRef,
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

	baseName := strings.TrimSuffix(oldTok.Name, "-rot")
	if baseName == "" {
		baseName = oldTok.Username
	}
	pack, err := s.issueAccessPackForMember(r, member, team, cluster, space, oldTok.Permissions, baseName+"-rot", req.ExpiresInDays, oldTok)
	writeAccessPack(w, pack, err)
}

// --- Real Metrics Time-Series Sampler (Zero Fake Sparklines) ---

func (s *Server) StartMetricsSampler(ctx context.Context) {
	s.StartProdRolloutReconciler(ctx)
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
