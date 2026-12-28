package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/plugincenter"
	"github.com/kubeberth/kubeberth/internal/store"
)

const (
	settingCatalogIndexURL = "plugin_catalog_index_url"
	settingCatalogToken    = "plugin_catalog_auth_token"
	settingCatalogMirror   = "plugin_catalog_china_mirror"
)

func (s *Server) loadCatalogSource(ctx context.Context) plugincenter.CatalogSourceConfig {
	cfg := plugincenter.CatalogSourceConfig{
		IndexURL:       plugincenter.DefaultIndexURL,
		UseChinaMirror: true,
	}
	if v, err := s.store.GetSetting(ctx, settingCatalogIndexURL); err == nil && strings.TrimSpace(v) != "" {
		cfg.IndexURL = strings.TrimSpace(v)
	}
	if v, err := s.store.GetSetting(ctx, settingCatalogToken); err == nil && strings.TrimSpace(v) != "" {
		cfg.AuthToken = strings.TrimSpace(v)
		cfg.HasAuthToken = true
	}
	if v, err := s.store.GetSetting(ctx, settingCatalogMirror); err == nil {
		cfg.UseChinaMirror = v != "false"
	}
	return cfg
}

// GET /api/v1/plugins/catalog
func (s *Server) handlePluginCatalog(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	src := s.loadCatalogSource(r.Context())
	installed, _ := s.store.ListPlugins(r.Context(), "")
	installedByName := map[string]*store.Plugin{}
	for _, p := range installed {
		installedByName[p.Name] = p
	}

	idx, fetchErr := plugincenter.FetchIndex(r.Context(), src.IndexURL, src.AuthToken)
	errStr := ""
	if fetchErr != nil {
		errStr = fetchErr.Error()
		idx = nil
	}
	merged := plugincenter.MergeCatalogWithBuiltins(idx)
	writeJSON(w, http.StatusOK, map[string]any{
		"source":          src,
		"index":           merged,
		"fetchError":      errStr,
		"installedByName": installedByName,
	})
}

// PUT /api/v1/plugins/catalog/source
func (s *Server) handleUpdatePluginCatalogSource(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	var req struct {
		IndexURL       string `json:"indexUrl"`
		AuthToken      string `json:"authToken"`
		ClearAuthToken bool   `json:"clearAuthToken"`
		UseChinaMirror *bool  `json:"useChinaMirror"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(req.IndexURL) != "" {
		_ = s.store.SaveSetting(r.Context(), settingCatalogIndexURL, strings.TrimSpace(req.IndexURL))
	}
	if req.ClearAuthToken {
		_ = s.store.SaveSetting(r.Context(), settingCatalogToken, "")
	} else if req.AuthToken != "" {
		_ = s.store.SaveSetting(r.Context(), settingCatalogToken, strings.TrimSpace(req.AuthToken))
	}
	if req.UseChinaMirror != nil {
		val := "true"
		if !*req.UseChinaMirror {
			val = "false"
		}
		_ = s.store.SaveSetting(r.Context(), settingCatalogMirror, val)
	}
	writeJSON(w, http.StatusOK, s.loadCatalogSource(r.Context()))
}

// POST /api/v1/plugins/install-catalog
func (s *Server) handleInstallCatalogPlugin(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	var req struct {
		PluginID       string            `json:"pluginId"`
		Source         string            `json:"source"`
		TargetScope    string            `json:"targetScope"`
		ClusterID      string            `json:"clusterId"`
		Config         map[string]string `json:"config"`
		UseChinaMirror *bool             `json:"useChinaMirror"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	src := s.loadCatalogSource(r.Context())
	useMirror := src.UseChinaMirror
	if req.UseChinaMirror != nil {
		useMirror = *req.UseChinaMirror
	}
	if v, ok := req.Config["useChinaMirror"]; ok {
		useMirror = v != "false"
	}

	var parsed *plugincenter.ParsedPackage
	if req.Source == "builtin" {
		pkg, ok, err := plugincenter.LoadBuiltinPackage(req.PluginID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, fmt.Sprintf("load built-in plugin: %v", err))
			return
		}
		if !ok {
			writeErr(w, http.StatusNotFound, fmt.Sprintf("built-in plugin %q not found", req.PluginID))
			return
		}
		parsed = pkg
	} else {
		remoteIdx, fetchErr := plugincenter.FetchIndex(r.Context(), src.IndexURL, src.AuthToken)
		merged := plugincenter.MergeCatalogWithBuiltins(remoteIdx)
		var entry *plugincenter.PluginCatalogEntry
		for i := range merged.Plugins {
			if merged.Plugins[i].ID == req.PluginID || merged.Plugins[i].Name == req.PluginID {
				entry = &merged.Plugins[i]
				break
			}
		}
		if entry == nil {
			if fetchErr != nil {
				writeErr(w, http.StatusBadGateway, fmt.Sprintf("fetch plugin catalog failed: %v", fetchErr))
				return
			}
			writeErr(w, http.StatusNotFound, fmt.Sprintf("plugin %q not found in catalog", req.PluginID))
			return
		}
		if entry.Builtin {
			pkg, _, err := plugincenter.LoadBuiltinPackage(entry.ID)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, fmt.Sprintf("load built-in plugin: %v", err))
				return
			}
			parsed = pkg
		} else if entry.PackageURL != "" {
			tgzBytes, err := plugincenter.DownloadPackage(r.Context(), entry.PackageURL, src.AuthToken, entry.SHA256)
			if err != nil {
				writeErr(w, http.StatusBadGateway, fmt.Sprintf("download plugin package: %v", err))
				return
			}
			parsed, err = plugincenter.ParseTGZ(tgzBytes)
			if err != nil {
				writeErr(w, http.StatusBadRequest, fmt.Sprintf("parse plugin package: %v", err))
				return
			}
		} else {
			parsed = &plugincenter.ParsedPackage{Entry: *entry, ManifestFiles: map[string]string{}}
		}
		if parsed.Entry.ID != entry.ID || parsed.Entry.Version != entry.Version || parsed.Entry.InstallMode != entry.InstallMode {
			writeErr(w, http.StatusBadRequest, "package and selected catalog entry do not match")
			return
		}
	}
	res, err := s.installParsedPlugin(r.Context(), parsed, req.TargetScope, req.ClusterID, req.Config, useMirror)
	if err != nil {
		writeErr(w, pluginInstallStatus(err), err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

// POST /api/v1/plugins/install-tgz (Offline .tgz Package Upload & Install!)
func (s *Server) handleInstallPluginTGZ(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	var (
		tgzBytes       []byte
		targetScope    string
		clusterID      string
		configMap      = map[string]string{}
		useChinaMirror = true
	)

	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(24 << 20); err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("parse multipart form: %v", err))
			return
		}
		file, _, err := r.FormFile("file")
		if err != nil {
			writeErr(w, http.StatusBadRequest, "missing 'file' field (.tgz plugin package)")
			return
		}
		defer file.Close()
		tgzBytes, err = io.ReadAll(io.LimitReader(file, 20<<20))
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		clusterID = strings.TrimSpace(r.FormValue("clusterId"))
		targetScope = r.FormValue("targetScope")
		if rawCfg := strings.TrimSpace(r.FormValue("config")); rawCfg != "" {
			_ = json.Unmarshal([]byte(rawCfg), &configMap)
		}
		if r.FormValue("useChinaMirror") == "false" || configMap["useChinaMirror"] == "false" {
			useChinaMirror = false
		}
	} else {
		var err error
		tgzBytes, err = io.ReadAll(io.LimitReader(r.Body, 20<<20))
		if err != nil || len(tgzBytes) == 0 {
			writeErr(w, http.StatusBadRequest, "empty plugin .tgz body")
			return
		}
		clusterID = strings.TrimSpace(r.URL.Query().Get("clusterId"))
		targetScope = r.URL.Query().Get("targetScope")
		if r.URL.Query().Get("useChinaMirror") == "false" {
			useChinaMirror = false
		}
	}

	parsed, err := plugincenter.ParseTGZ(tgzBytes)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := s.installParsedPlugin(r.Context(), parsed, targetScope, clusterID, configMap, useChinaMirror)
	if err != nil {
		writeErr(w, pluginInstallStatus(err), err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func pluginInstallStatus(err error) int {
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "already exists") || strings.Contains(msg, "already installed") || strings.Contains(msg, "conflict") {
		return http.StatusConflict
	}
	if strings.Contains(msg, "required") || strings.Contains(msg, "invalid") || strings.Contains(msg, "missing") || strings.Contains(msg, "must be") || strings.Contains(msg, "unsupported") {
		return http.StatusBadRequest
	}
	return http.StatusBadGateway
}

func (s *Server) installParsedPlugin(
	ctx context.Context,
	pkg *plugincenter.ParsedPackage,
	targetScope string,
	clusterID string,
	cfg map[string]string,
	useChinaMirror bool,
) (map[string]any, error) {
	if cfg == nil {
		cfg = map[string]string{}
	}
	entry := pkg.Entry
	clusterID = strings.TrimSpace(clusterID)
	switch entry.InstallMode {
	case "k8s-manifest":
		if clusterID == "" || (targetScope != "" && targetScope != "cluster") {
			return nil, fmt.Errorf("install this component from an explicitly selected cluster")
		}
	case "webhook-config", "builtin-capability":
		if targetScope != "" && targetScope != "platform" {
			return nil, fmt.Errorf("install this package from extensions and integrations")
		}
		clusterID = ""
		delete(cfg, "clusterId")
	default:
		return nil, fmt.Errorf("unsupported plugin install mode")
	}
	// Legacy installations have one record per name. Detect collisions before
	// any writes to the cluster, even when two consoles submit at once.
	release, err := store.LockResourceOperations(ctx, s.store, "legacy-plugin:"+entry.ID)
	if err != nil {
		return nil, fmt.Errorf("plugin installation in progress or lock unavailable")
	}
	defer release()
	existing, err := s.store.ListPlugins(ctx, "")
	if err != nil {
		return nil, fmt.Errorf("cannot verify current plugin registration")
	}
	var found *store.Plugin
	for _, p := range existing {
		if p.Name != entry.ID && p.Name != entry.Name {
			continue
		}
		if found != nil || p.Config["installMode"] != entry.InstallMode ||
			(entry.InstallMode == "k8s-manifest" && p.Config["clusterId"] != clusterID) {
			return nil, fmt.Errorf("existing plugin has another or unknown target; check its registration first")
		}
		found = p
	}
	if err := guardGatewayPluginVersionInstall(found, entry); err != nil {
		return nil, err
	}
	appliedResources := []string{}
	autoRegisteredRegistry := ""

	switch entry.InstallMode {
	case "k8s-manifest":
		cl, err := s.store.GetCluster(ctx, clusterID)
		if err != nil {
			return nil, fmt.Errorf("target cluster %q not found for k8s-manifest plugin", clusterID)
		}
		cc, err := s.k8sMgr.GetClient(cl)
		if err != nil {
			return nil, fmt.Errorf("connect cluster %s: %w", cl.Name, err)
		}

		registryPort := ""
		isRegistry := entry.ID == "local-registry" || entry.Name == "local-registry"
		var manifestDocs []string
		for _, mRef := range entry.Manifests {
			var rawYAML string
			if mRef.Path != "" {
				var ok bool
				rawYAML, ok = pkg.ManifestFiles[mRef.Path]
				if !ok {
					if mRef.Optional {
						continue
					}
					return nil, fmt.Errorf("manifest path %q missing in plugin package", mRef.Path)
				}
			} else if mRef.URL != "" {
				fetched, err := plugincenter.FetchRemoteManifest(ctx, mRef.URL)
				if err != nil {
					if mRef.Optional {
						continue
					}
					return nil, fmt.Errorf("fetch remote manifest %s: %w", mRef.URL, err)
				}
				rawYAML = fetched
			}
			rawYAML = plugincenter.RewriteManifestImages(rawYAML, entry.Images, useChinaMirror)
			rawYAML = plugincenter.ApplyConfigOverrides(rawYAML, cfg)
			if isRegistry && mRef.Path == "manifests/install.yaml" {
				rawYAML, registryPort, err = plugincenter.ConfigureRegistryPort(rawYAML, cfg["servicePort"])
				if err != nil {
					return nil, err
				}
			}
			if strings.TrimSpace(rawYAML) != "" {
				manifestDocs = append(manifestDocs, rawYAML)
			}
		}
		if len(manifestDocs) > 0 {
			combinedYAML := strings.Join(manifestDocs, "\n---\n")
			resList, err := plugincenter.ApplyYAMLManifests(ctx, cc.RestConfig, combinedYAML, entry.TargetNamespace)
			if err != nil {
				return nil, fmt.Errorf("apply plugin manifests: %w", err)
			}
			appliedResources = append(appliedResources, resList...)
		}

		// Auto-register in-cluster Zot Registry when `local-registry` plugin is installed!
		if isRegistry {
			if registryPort == "" {
				return nil, fmt.Errorf("registry endpoint could not be verified")
			}
			host := fmt.Sprintf("kubeberth-registry.%s.svc.cluster.local:", fallbackStr(entry.TargetNamespace, "kubeberth-system"))
			regURL := host + registryPort
			regs, err := s.store.ListRegistries(ctx)
			if err != nil {
				return nil, err
			}
			exists := false
			for _, rg := range regs {
				if rg.URL == regURL {
					exists = true
					autoRegisteredRegistry = regURL
					break
				}
				if strings.HasPrefix(rg.URL, host) && rg.Description == "Auto-registered by KubeBerth local-registry (Zot) plugin" {
					saved, err := s.store.GetRegistry(ctx, rg.ID)
					if err != nil {
						return nil, err
					}
					saved.URL = regURL
					if err := s.store.UpdateRegistry(ctx, saved); err != nil {
						return nil, err
					}
					exists = true
					autoRegisteredRegistry = regURL
					break
				}
			}
			if !exists {
				newReg := &store.RegistryConfig{
					ID:          "reg-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8],
					Name:        "In-Cluster Zot Registry",
					Provider:    "custom",
					URL:         regURL,
					Insecure:    true,
					IsDefault:   len(regs) == 0,
					Description: "Auto-registered by KubeBerth local-registry (Zot) plugin",
				}
				if err := s.store.CreateRegistry(ctx, newReg); err != nil {
					return nil, err
				}
				autoRegisteredRegistry = regURL
			}
		}

	case "webhook-config":
		if strings.TrimSpace(cfg["webhookUrl"]) == "" {
			return nil, fmt.Errorf("webhookUrl is required for webhook-config plugin %s", entry.ID)
		}

	case "builtin-capability":
		// Pure platform capability activation — no K8s manifest required
	}

	// Upsert Plugin record in KubeBerth DB
	endpoint := "builtin://" + entry.ID
	secretToken := ""
	if entry.InstallMode == "webhook-config" {
		endpoint = strings.TrimSpace(cfg["webhookUrl"])
		secretToken = strings.TrimSpace(cfg["secretToken"])
		if ch := strings.TrimSpace(cfg["provider"]); ch != "" {
			cfg["channel"] = ch
		}
	}
	cfg["version"] = entry.Version
	cfg["installMode"] = entry.InstallMode
	if img, ver := expectedControllerImageVersion(entry); img != "" {
		cfg["expectedControllerImage"] = img
		if ver != "" {
			cfg["expectedControllerVersion"] = ver
		}
		cfg["controllerVersionStatus"] = "expected"
	}
	if clusterID != "" {
		cfg["clusterId"] = clusterID
	}

	displayName := entry.DisplayNameZh
	if displayName == "" {
		displayName = entry.DisplayName
	}
	desc := entry.DescriptionZh
	if desc == "" {
		desc = entry.Description
	}

	var saved *store.Plugin
	if found != nil {
		found.DisplayName = displayName
		found.Description = desc
		found.Type = entry.Type
		found.DisplayTier = entry.DisplayTier
		found.GatewayKind = entry.GatewayKind
		found.Endpoint = endpoint
		found.UISlots = entry.UISlots
		found.Capabilities = entry.Capabilities
		found.AITools = entry.AITools
		if secretToken != "" {
			found.SecretToken = secretToken
		}
		found.Enabled = true
		found.Config = cfg
		if err := s.store.UpdatePlugin(ctx, found); err != nil {
			return nil, err
		}
		saved = found
	} else {
		p := &store.Plugin{
			ID:           uuid.NewString(),
			Name:         entry.ID,
			DisplayName:  displayName,
			Type:         entry.Type,
			DisplayTier:  entry.DisplayTier,
			GatewayKind:  entry.GatewayKind,
			Description:  desc,
			Endpoint:     endpoint,
			UISlots:      entry.UISlots,
			Capabilities: entry.Capabilities,
			AITools:      entry.AITools,
			SecretToken:  secretToken,
			Enabled:      true,
			Config:       cfg,
		}
		if err := s.store.CreatePlugin(ctx, p); err != nil {
			return nil, err
		}
		saved = p
	}

	return map[string]any{
		"plugin":                 saved,
		"installMode":            entry.InstallMode,
		"version":                entry.Version,
		"appliedResources":       appliedResources,
		"autoRegisteredRegistry": autoRegisteredRegistry,
	}, nil
}

func guardGatewayPluginVersionInstall(found *store.Plugin, entry plugincenter.PluginCatalogEntry) error {
	if found == nil {
		return nil
	}
	if entry.Type != "route-provider" && strings.TrimSpace(entry.GatewayKind) == "" {
		return nil
	}
	installedVer := strings.TrimSpace(found.Config["version"])
	wantVer := strings.TrimSpace(entry.Version)
	if installedVer == "" || wantVer == "" || installedVer == wantVer {
		return nil
	}
	return fmt.Errorf("gateway plugin %s is already installed at version %s (requested %s); ordinary install refuses silent upgrade or switching the active gateway. Perform a dedicated upgrade after reviewing compatibility and live traffic risk", entry.ID, installedVer, wantVer)
}

func expectedControllerImageVersion(entry plugincenter.PluginCatalogEntry) (string, string) {
	if entry.Type != "route-provider" && strings.TrimSpace(entry.GatewayKind) == "" {
		return "", ""
	}
	for _, img := range entry.Images {
		up := strings.TrimSpace(img.Upstream)
		if up == "" {
			continue
		}
		if idx := strings.LastIndex(up, ":"); idx > strings.LastIndex(up, "/") {
			return up, up[idx+1:]
		}
		return up, ""
	}
	return "", ""
}

func fallbackStr(v, def string) string {
	if strings.TrimSpace(v) == "" {
		return def
	}
	return strings.TrimSpace(v)
}

// --- v1.0 Background Scheduled Auto-Sleep Sweeper ---

// StartAutoSleepSweeper periodically checks Spaces with AutoSleepSchedule (e.g. "22:00")
// and automatically scales non-frozen, awake workloads to 0 during the scheduled sleep window.
func (s *Server) StartAutoSleepSweeper(ctx context.Context) {
	s.StartProdRolloutReconciler(ctx)
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.sweepAutoSleepSpaces(ctx)
			}
		}
	}()
}

func (s *Server) sweepAutoSleepSpaces(ctx context.Context) {
	spaces, err := s.store.ListSpaces(ctx, "", "")
	if err != nil {
		return
	}
	nowHM := time.Now().Format("15:04")
	for _, sp := range spaces {
		sched := strings.TrimSpace(sp.AutoSleepSchedule)
		if sched == "" || sp.Sleeping || sp.Frozen {
			continue
		}
		// Trigger when current local HH:MM is within [sched, sched+5m)
		if isWithinAutoSleepWindow(nowHM, sched) {
			cl, err := s.store.GetCluster(ctx, sp.ClusterID)
			if err != nil {
				continue
			}
			reasons, err := store.ProductionReasons(ctx, s.store, cl, sp)
			if err != nil || len(reasons) > 0 {
				continue
			}
			saved, err := s.k8sMgr.SleepSpace(ctx, cl, sp.Namespace)
			if err != nil {
				log.Printf("[autosleep] sleep space %s failed: %v", sp.Name, err)
				continue
			}
			sp.Sleeping = true
			sp.SleepReplicas = saved
			_ = s.store.UpdateSpace(ctx, sp)
			log.Printf("[autosleep] auto-slept Space %s (ns/%s) at %s", sp.Name, sp.Namespace, nowHM)
		}
	}
}

func isWithinAutoSleepWindow(nowHM, schedHM string) bool {
	parseMin := func(s string) (int, bool) {
		parts := strings.Split(s, ":")
		if len(parts) != 2 {
			return 0, false
		}
		var h, m int
		if _, err := fmt.Sscanf(parts[0], "%d", &h); err != nil {
			return 0, false
		}
		if _, err := fmt.Sscanf(parts[1], "%d", &m); err != nil {
			return 0, false
		}
		if h < 0 || h > 23 || m < 0 || m > 59 {
			return 0, false
		}
		return h*60 + m, true
	}
	cur, ok1 := parseMin(nowHM)
	tgt, ok2 := parseMin(schedHM)
	if !ok1 || !ok2 {
		return false
	}
	diff := cur - tgt
	return diff >= 0 && diff < 6
}
