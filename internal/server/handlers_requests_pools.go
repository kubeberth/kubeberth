package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
)

// --- Cluster Pool Settings & Global Resource Pool Ledgers ---

func (s *Server) handleUpdateClusterPoolConfig(w http.ResponseWriter, r *http.Request) {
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
	var cfg store.ClusterPoolConfig
	if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	c.PoolConfig = normalizePoolConfig(cfg)
	if err := s.store.UpdateClusterMeta(r.Context(), c); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Sync default LimitRange across existing spaces in this cluster.
	if spaces, err := s.store.ListSpaces(r.Context(), c.ID, ""); err == nil {
		for _, sp := range spaces {
			_ = s.k8sMgr.SyncSpaceLimitRange(r.Context(), c, sp.Namespace, c.PoolConfig)
		}
	}
	// If Gateway plugin is active and HTTP port changed, sync the Gateway's HTTP listener port best-effort.
	if c.PoolConfig.GatewayPlugin != "" && c.PoolConfig.GatewayHTTPPort > 0 {
		if cc, err := s.k8sMgr.GetClient(c); err == nil {
			_ = provider.EnsureGateway(r.Context(), cc.RestConfig, cc.Clientset, c.PoolConfig.GatewayNamespace, c.PoolConfig.GatewayName, "", 0, int32(c.PoolConfig.GatewayHTTPPort))
		}
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleClusterGateways(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	adapters, classes, gateways, err := s.k8sMgr.DetectClusterGateways(r.Context(), c)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"activeGatewayPlugin":    c.PoolConfig.GatewayPlugin,
		"gatewayName":            c.PoolConfig.GatewayName,
		"gatewayNamespace":       c.PoolConfig.GatewayNamespace,
		"allowEmergencyNodePort": c.PoolConfig.AllowEmergencyNodePort,
		"gatewayClasses":         classes,
		"gateways":               gateways,
		"adapters":               adapters,
	})
}

// handleAllocateSpaceVolume lets admins proactively allocate a storage volume to a Space
// without waiting for an AI request (dynamic SC or binding an existing Available Static PV).
func (s *Server) handleAllocateSpaceVolume(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	spaceID := chi.URLParam(r, "id")
	sp, err := s.store.GetSpace(r.Context(), spaceID)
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
		ClaimName    string `json:"claimName"`
		Size         string `json:"size"`
		StorageClass string `json:"storageClass"`
		StaticPVName string `json:"staticPvName"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.ClaimName = k8s.SanitizeName(req.ClaimName)
	if req.ClaimName == "" || req.ClaimName == "default" {
		writeErr(w, http.StatusBadRequest, "claimName is required")
		return
	}
	if strings.TrimSpace(req.Size) == "" {
		req.Size = "10Gi"
	}
	if strings.TrimSpace(req.StorageClass) == "" && strings.TrimSpace(req.StaticPVName) == "" {
		req.StorageClass = c.DefaultStorageClass
	}
	cc, err := s.k8sMgr.GetClient(c)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	res, err := s.providers.GetStorageProvider("k8s-pvc").ProvisionStorage(r.Context(), cc.Clientset, provider.StorageSpec{
		Namespace:    sp.Namespace,
		ClaimName:    req.ClaimName,
		Size:         strings.TrimSpace(req.Size),
		StorageClass: strings.TrimSpace(req.StorageClass),
		StaticPVName: strings.TrimSpace(req.StaticPVName),
		Labels: map[string]string{
			"kubeberth.io/managed-by": "kubeberth",
			"kubeberth.io/space":      k8s.SanitizeName(sp.Name),
		},
	})
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	_ = s.store.UpsertResourceAttribution(r.Context(), &store.ResourceAttribution{
		ClusterID:       c.ID,
		Namespace:       sp.Namespace,
		APIGroup:        "",
		Resource:        "persistentvolumeclaims",
		Name:            res.ClaimName,
		CreatedByUserID: me.UserID,
		CreatedByUser:   me.Username,
		UpdatedByUserID: me.UserID,
		UpdatedByUser:   me.Username,
	})
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleClusterStoragePool(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	c, err := s.store.GetCluster(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	teamID := ""
	if isTeamLead(me) {
		teamID = me.TeamID
	}
	spaces, _ := s.store.ListSpaces(r.Context(), c.ID, teamID)
	s.enrichSpaceNames(r, spaces)
	items, err := s.k8sMgr.ListClusterStorageLedger(r.Context(), c, spaces)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	scs, _ := s.k8sMgr.ListStorageClasses(r.Context(), c)
	var staticPVs any = []any{}
	if isGlobalAdmin(me) {
		staticPVs, _ = s.k8sMgr.ListAvailableStaticPVs(r.Context(), c)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":               items,
		"defaultStorageClass": c.DefaultStorageClass,
		"storageClasses":      scs,
		"availableStaticPVs":  staticPVs,
	})
}

func (s *Server) handleClusterPortPool(w http.ResponseWriter, r *http.Request) {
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
	spaces, _ := s.store.ListSpaces(r.Context(), c.ID, "")
	s.enrichSpaceNames(r, spaces)
	items, err := s.k8sMgr.ListClusterPortLedger(r.Context(), c, spaces)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	nextPort, _ := s.k8sMgr.AllocateNextNodePort(r.Context(), c, 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"items":             items,
		"poolConfig":        c.PoolConfig,
		"nextAvailablePort": nextPort,
	})
}

func (s *Server) handleClusterRoutePool(w http.ResponseWriter, r *http.Request) {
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
	spaces, _ := s.store.ListSpaces(r.Context(), c.ID, "")
	s.enrichSpaceNames(r, spaces)
	items, err := s.k8sMgr.ListClusterRouteLedger(r.Context(), c, spaces)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":               items,
		"baseDomain":          c.PoolConfig.BaseDomain,
		"gatewayPlugin":       c.PoolConfig.GatewayPlugin,
		"routeProvider":       c.PoolConfig.GatewayPlugin,
		"defaultIngressClass": c.DefaultIngressClass,
	})
}

func (s *Server) enrichSpaceNames(r *http.Request, spaces []*store.Space) {
	teams, _ := s.store.ListTeams(r.Context())
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
	}
	for _, sp := range spaces {
		sp.TeamName = teamNames[sp.TeamID]
	}
}

// --- Resource Requests & Approval Workflow (AI OpenAPI -> Admin Console) ---

func (s *Server) handleListRequests(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	q := r.URL.Query()
	items, err := s.store.ListResourceRequests(r.Context(), q.Get("clusterId"), q.Get("spaceId"), q.Get("status"))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if isTeamLead(me) {
		scoped := make([]*store.ResourceRequest, 0, len(items))
		for _, it := range items {
			if it.TeamID == me.TeamID {
				scoped = append(scoped, it)
			}
		}
		items = scoped
	}
	if items == nil {
		items = []*store.ResourceRequest{}
	}
	if !isAdminOrOps(me) {
		own := make([]*store.ResourceRequest, 0)
		for _, it := range items {
			if me.UserID != "" && it.MemberID == me.UserID {
				own = append(own, it)
			}
		}
		items = own
	}
	if q.Get("withHealth") == "true" {
		clusterCache := map[string]*store.Cluster{}
		for _, reqObj := range items {
			if reqObj.Status != "pending" || reqObj.ServiceName == "" {
				continue
			}
			c, ok := clusterCache[reqObj.ClusterID]
			if !ok {
				c, _ = s.store.GetCluster(r.Context(), reqObj.ClusterID)
				clusterCache[reqObj.ClusterID] = c
			}
			if c != nil {
				reqObj.TargetServiceHealth = s.k8sMgr.CheckServiceHealth(r.Context(), c, reqObj.Namespace, reqObj.ServiceName)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleAdminCreateRequest(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var body struct {
		SpaceID     string                  `json:"spaceId"`
		Type        string                  `json:"type"`
		Reason      string                  `json:"reason"`
		VolumeName  string                  `json:"volumeName"`
		Size        string                  `json:"size"`
		ServiceName string                  `json:"serviceName"`
		ServicePort int                     `json:"servicePort"`
		Subdomain   string                  `json:"subdomain"`
		TargetQuota store.ResourceQuotaSpec `json:"targetQuota"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), body.SpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !canViewTeam(me, sp.TeamID) {
		writeErr(w, 403, "space access denied")
		return
	}
	if !isGlobalAdmin(me) {
		p, err := s.protected(r.Context(), sp)
		if err != nil || p {
			writeErr(w, 403, "use a production change request")
			return
		}
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	teamName := sp.TeamName
	if t, err := s.store.GetTeam(r.Context(), sp.TeamID); err == nil {
		teamName = t.Name
	}
	reqObj := &store.ResourceRequest{
		ID:          "req-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Type:        strings.ToLower(strings.TrimSpace(body.Type)),
		Status:      "pending",
		ClusterID:   c.ID,
		ClusterName: c.Name,
		TeamID:      sp.TeamID,
		TeamName:    teamName,
		SpaceID:     sp.ID,
		SpaceName:   sp.Name,
		Namespace:   sp.Namespace,
		MemberID:    me.UserID,
		Username:    me.Username,
		Reason:      strings.TrimSpace(body.Reason),
		VolumeName:  k8s.SanitizeName(body.VolumeName),
		Size:        strings.TrimSpace(body.Size),
		ServiceName: strings.TrimSpace(body.ServiceName),
		ServicePort: body.ServicePort,
		Subdomain:   strings.ToLower(strings.TrimSpace(body.Subdomain)),
		TargetQuota: body.TargetQuota,
	}
	unlock, err := store.LockResourceOperations(r.Context(), s.store, c.ID)
	if err != nil {
		writeErr(w, http.StatusConflict, "resource operation in progress; retry later")
		return
	}
	defer unlock()
	existing, err := s.store.ListResourceRequests(r.Context(), c.ID, sp.ID, "")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot check existing requests")
		return
	}
	for _, ex := range existing {
		if (ex.Status == "pending" || ex.Status == "approved") && store.SameRequestTarget(ex, reqObj) {
			writeJSON(w, http.StatusOK, ex)
			return
		}
	}
	if err := s.store.CreateResourceRequest(r.Context(), reqObj); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestCreated, reqObj)
	}
	writeJSON(w, http.StatusCreated, reqObj)
}

func (s *Server) handleApproveRequest(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	initial, lockErr := s.store.GetResourceRequest(r.Context(), id)
	if lockErr != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	unlock, lockErr := store.LockResourceOperations(r.Context(), s.store, initial.ClusterID)
	if lockErr != nil {
		writeErr(w, http.StatusConflict, "resource operation in progress; retry later")
		return
	}
	defer unlock()

	reqObj, err := s.store.GetResourceRequest(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	if (reqObj.Type == productionRequest || reqObj.Type == "release_prod") && !isGlobalAdmin(me) {
		writeErr(w, 403, "production review requires administrator or operations role")
		return
	}
	if reqObj.Status != "pending" {
		writeErr(w, http.StatusBadRequest, "request is already "+reqObj.Status)
		return
	}
	if isTeamLead(me) && reqObj.TeamID != me.TeamID {
		writeErr(w, http.StatusForbidden, "team lead can only approve requests in their own team")
		return
	}

	if reqObj.Type == productionRequest {
		s.approveProduction(w, r, reqObj)
		return
	}
	var opts struct {
		// Storage options
		ClaimName    string `json:"claimName"`
		Size         string `json:"size"`
		StorageClass string `json:"storageClass"`
		StaticPVName string `json:"staticPvName"`
		// NodePort options
		NodePort    int    `json:"nodePort"`
		ServiceName string `json:"serviceName"`
		// Route options
		Host         string `json:"host"`
		IngressClass string `json:"ingressClass"`
		// Quota options
		TargetQuota *store.ResourceQuotaSpec `json:"targetQuota"`
	}
	_ = json.NewDecoder(r.Body).Decode(&opts)

	c, err := s.store.GetCluster(r.Context(), reqObj.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), reqObj.SpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}

	if sp.ClusterID != reqObj.ClusterID || sp.TeamID != reqObj.TeamID || sp.Namespace != reqObj.Namespace {
		writeErr(w, 409, "request scope changed, resubmit for review")
		return
	}
	if !isGlobalAdmin(me) {
		protected, err := s.protected(r.Context(), sp)
		if err != nil || protected {
			writeErr(w, 403, "production approval requires an administrator or operator")
			return
		}
	}
	// An approved allocation belongs to its original request/member. Do not let
	// an AlreadyExists response silently transfer its attribution to another user.
	if reqObj.Type == "storage" || reqObj.Type == "nodeport" {
		allocated, err := s.store.ListResourceRequests(r.Context(), c.ID, sp.ID, "approved")
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "cannot check existing allocations")
			return
		}
		candidate := *reqObj
		if reqObj.Type == "storage" && strings.TrimSpace(opts.ClaimName) != "" {
			candidate.VolumeName = k8s.SanitizeName(opts.ClaimName)
		}
		if reqObj.Type == "nodeport" && strings.TrimSpace(opts.ServiceName) != "" {
			candidate.ServiceName = strings.TrimSpace(opts.ServiceName)
		}
		for _, ex := range allocated {
			previous := *ex
			previous.MemberID = candidate.MemberID
			if previous.Type == "storage" && previous.ClaimName != "" {
				previous.VolumeName = previous.ClaimName
			}
			if store.SameRequestTarget(&previous, &candidate) {
				writeErr(w, http.StatusConflict, "resource already allocated by another request")
				return
			}
		}
	}
	cc, err := s.k8sMgr.GetClient(c)
	if err != nil && reqObj.Type != "quota" && reqObj.Type != "release_prod" {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}

	commonLabels := map[string]string{
		"kubeberth.io/managed-by": "kubeberth",
		"kubeberth.io/request-id": reqObj.ID,
		"kubeberth.io/space":      k8s.SanitizeName(sp.Name),
	}

	switch reqObj.Type {
	case "storage":
		claimName := strings.TrimSpace(opts.ClaimName)
		if claimName == "" {
			claimName = k8s.SanitizeName(reqObj.VolumeName)
		}
		size := strings.TrimSpace(opts.Size)
		if size == "" {
			size = reqObj.Size
		}
		if size == "" {
			size = "10Gi"
		}
		scName := strings.TrimSpace(opts.StorageClass)
		if scName == "" && opts.StaticPVName == "" {
			scName = c.DefaultStorageClass
		}
		res, err := s.providers.GetStorageProvider("k8s-pvc").ProvisionStorage(r.Context(), cc.Clientset, provider.StorageSpec{
			Namespace:    sp.Namespace,
			ClaimName:    claimName,
			Size:         size,
			StorageClass: scName,
			StaticPVName: strings.TrimSpace(opts.StaticPVName),
			Labels:       commonLabels,
		})
		if err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("provision storage: %v", err))
			return
		}
		reqObj.ClaimName = res.ClaimName
		reqObj.Size = size
		reqObj.StorageClass = res.StorageClass
		reqObj.StaticPVName = res.StaticPVName
		reqObj.ResourceName = res.ClaimName

		// Attribute the created PVC back to the requesting member for accurate usage accounting!
		_ = s.store.UpsertResourceAttribution(r.Context(), &store.ResourceAttribution{
			ClusterID:       c.ID,
			Namespace:       sp.Namespace,
			APIGroup:        "",
			Resource:        "persistentvolumeclaims",
			Name:            res.ClaimName,
			CreatedByUserID: reqObj.MemberID,
			CreatedByUser:   reqObj.Username,
			UpdatedByUserID: me.UserID,
			UpdatedByUser:   me.Username,
		})

	case "nodeport":
		allocatedPort, err := s.k8sMgr.AllocateNextNodePort(r.Context(), c, opts.NodePort)
		if err != nil {
			writeErr(w, http.StatusConflict, err.Error())
			return
		}
		targetSvc := strings.TrimSpace(opts.ServiceName)
		if targetSvc == "" {
			targetSvc = reqObj.ServiceName
		}
		svcName := fmt.Sprintf("kb-np-%s-%d", k8s.SanitizeName(targetSvc), reqObj.ServicePort)
		resName, actualPort, accessURL, err := s.k8sMgr.ProvisionNodePortService(
			r.Context(), c, sp.Namespace, svcName, targetSvc, reqObj.ServicePort, allocatedPort, commonLabels,
		)
		if err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("provision nodeport: %v", err))
			return
		}
		reqObj.AllocatedPort = actualPort
		reqObj.AccessURL = accessURL
		reqObj.ResourceName = resName

	case "route":
		if c.PoolConfig.GatewayPlugin == "" {
			writeErr(w, http.StatusBadRequest, "no Gateway plugin enabled on this cluster; enable one in Clusters & Plugins first")
			return
		}
		proto := strings.ToLower(strings.TrimSpace(reqObj.Protocol))
		if proto == "" {
			proto = "http"
		}
		routeProv := s.providers.GetRouteProvider(c.PoolConfig.GatewayPlugin)
		var host string
		var tcpPort int
		if proto == "tcp" {
			if !routeProv.SupportsTCP() {
				writeErr(w, http.StatusBadRequest, fmt.Sprintf("gateway plugin %q does not support TCP routes", routeProv.Name()))
				return
			}
			allocatedPort, err := s.k8sMgr.AllocateNextNodePort(r.Context(), c, opts.NodePort)
			if err != nil {
				writeErr(w, http.StatusConflict, err.Error())
				return
			}
			tcpPort = allocatedPort
		} else {
			host = strings.ToLower(strings.TrimSpace(opts.Host))
			if host == "" {
				baseDomain := strings.TrimSpace(c.PoolConfig.BaseDomain)
				if baseDomain == "" {
					baseDomain = "dev.local"
				}
				if strings.Contains(reqObj.Subdomain, ".") {
					host = reqObj.Subdomain
				} else {
					host = fmt.Sprintf("%s.%s", reqObj.Subdomain, baseDomain)
				}
			}
			ok, conflict, err := s.k8sMgr.CheckHostAvailable(r.Context(), c, host)
			if err != nil {
				writeErr(w, http.StatusBadGateway, err.Error())
				return
			}
			if !ok {
				writeErr(w, http.StatusConflict, fmt.Sprintf("domain host %q is already claimed by %s", host, conflict))
				return
			}
		}
		routeName := fmt.Sprintf("kb-rt-%s", k8s.SanitizeName(reqObj.Subdomain))
		if proto == "tcp" {
			routeName = fmt.Sprintf("kb-tcp-%s-%d", k8s.SanitizeName(reqObj.ServiceName), reqObj.ServicePort)
		}
		res, err := routeProv.ProvisionRoute(r.Context(), cc.RestConfig, cc.Clientset, provider.RouteSpec{
			Protocol:         proto,
			Namespace:        sp.Namespace,
			Name:             routeName,
			Host:             host,
			HTTPPort:         int32(c.PoolConfig.GatewayHTTPPort),
			TCPPort:          int32(tcpPort),
			PublicHost:       k8s.ResolveClusterPublicHost(c, s.cfg.PublicURL),
			ServiceName:      reqObj.ServiceName,
			ServicePort:      int32(reqObj.ServicePort),
			GatewayName:      c.PoolConfig.GatewayName,
			GatewayNamespace: c.PoolConfig.GatewayNamespace,
			Labels:           commonLabels,
		})
		if err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("provision route: %v", err))
			return
		}
		reqObj.Protocol = proto
		reqObj.AllocatedHost = res.Host
		reqObj.AllocatedPort = res.AllocatedPort
		reqObj.AccessURL = res.AccessURL
		reqObj.ResourceName = res.ResourceName
		reqObj.RouteProvider = res.ProviderName

	case "quota":
		newQuota := reqObj.TargetQuota
		if opts.TargetQuota != nil {
			newQuota = *opts.TargetQuota
		}
		proposed := sp.Quota
		if newQuota.CPULimit != "" {
			proposed.CPULimit = newQuota.CPULimit
		}
		if newQuota.MemoryLimit != "" {
			proposed.MemoryLimit = newQuota.MemoryLimit
		}
		if newQuota.StorageLimit != "" {
			proposed.StorageLimit = newQuota.StorageLimit
		}
		if newQuota.MaxPods > 0 {
			proposed.MaxPods = newQuota.MaxPods
		}
		if err := s.checkTeamQuotaBudget(r.Context(), sp.TeamID, sp.ID, proposed); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		sp.Quota = proposed
		if cc != nil {
			if err := s.k8sMgr.SyncSpaceQuota(r.Context(), c, sp.Namespace, sp.Quota); err != nil {
				writeErr(w, http.StatusBadGateway, fmt.Sprintf("sync space quota: %v", err))
				return
			}
		}
		if err := s.store.UpdateSpace(r.Context(), sp); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		reqObj.TargetQuota = sp.Quota
		reqObj.ResourceName = "kubeberth-quota"

	case "release_prod":
		if err := s.executeApprovedProdRelease(r.Context(), reqObj, me.Username); err != nil {
			writeErr(w, http.StatusBadGateway, fmt.Sprintf("deploy prod release: %v", err))
			return
		}

	default:
		writeErr(w, http.StatusBadRequest, "unsupported request type: "+reqObj.Type)
		return
	}

	now := time.Now().UTC()
	reqObj.Status = "approved"
	reqObj.ReviewedBy = me.Username
	reqObj.ReviewedAt = &now
	if err := s.store.UpdateResourceRequest(r.Context(), reqObj); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestApproved, reqObj)
	}
	writeJSON(w, http.StatusOK, reqObj)
}

func (s *Server) handleRejectRequest(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	initial, lockErr := s.store.GetResourceRequest(r.Context(), id)
	if lockErr != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	unlock, lockErr := store.LockResourceOperations(r.Context(), s.store, initial.ClusterID)
	if lockErr != nil {
		writeErr(w, http.StatusConflict, "resource operation in progress; retry later")
		return
	}
	defer unlock()

	reqObj, err := s.store.GetResourceRequest(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	if (reqObj.Type == productionRequest || reqObj.Type == "release_prod") && !isGlobalAdmin(me) {
		writeErr(w, 403, "production review requires administrator or operations role")
		return
	}
	if reqObj.Status != "pending" {
		writeErr(w, http.StatusBadRequest, "request is already "+reqObj.Status)
		return
	}
	if isTeamLead(me) && reqObj.TeamID != me.TeamID {
		writeErr(w, http.StatusForbidden, "team lead can only reject requests in their own team")
		return
	}
	if !isGlobalAdmin(me) {
		sp, err := s.store.GetSpace(r.Context(), reqObj.SpaceID)
		if err != nil || !canViewTeam(me, sp.TeamID) {
			writeErr(w, 403, "space access denied")
			return
		}
		if prod, err := s.protected(r.Context(), sp); err != nil || prod {
			writeErr(w, 403, "production review requires administrator or operations role")
			return
		}
	}
	var body struct {
		Reason string `json:"reason"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if strings.TrimSpace(body.Reason) == "" {
		body.Reason = "Rejected by cluster administrator"
	}
	now := time.Now().UTC()
	reqObj.Status = "rejected"
	reqObj.RejectReason = strings.TrimSpace(body.Reason)
	reqObj.ReviewedBy = me.Username
	reqObj.ReviewedAt = &now
	if err := s.store.UpdateResourceRequest(r.Context(), reqObj); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if reqObj.Type == "release_prod" && reqObj.ReleaseID != "" {
		if rel, err := s.store.GetAppRelease(r.Context(), reqObj.ReleaseID); err == nil && rel.ProdApprovalRequestID == reqObj.ID && rel.ProdStatus == "approval_pending" {
			rel.ProdStatus = "pending"
			rel.ProdApprovalRequestID = ""
			_ = s.store.UpdateAppRelease(r.Context(), rel)
		}
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestRejected, reqObj)
	}
	writeJSON(w, http.StatusOK, reqObj)
}

func (s *Server) handleDeleteRequest(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	initial, lockErr := s.store.GetResourceRequest(r.Context(), id)
	if lockErr != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	unlock, lockErr := store.LockResourceOperations(r.Context(), s.store, initial.ClusterID)
	if lockErr != nil {
		writeErr(w, http.StatusConflict, "resource operation in progress; retry later")
		return
	}
	defer unlock()

	me := identityFromCtx(r.Context())
	if isTeamLead(me) && initial.TeamID != me.TeamID {
		writeErr(w, http.StatusForbidden, "team lead can only delete requests in their own team")
		return
	}
	if initial.Type == productionRequest {
		writeErr(w, 409, "production change records must be retained")
		return
	}
	if initial.Type == "release_prod" && !isGlobalAdmin(me) {
		writeErr(w, 403, "production review requires administrator or operations role")
		return
	}
	if initial.Type == "release_prod" && initial.ReleaseID != "" {
		rel, err := s.store.GetAppRelease(r.Context(), initial.ReleaseID)
		if err != nil {
			writeErr(w, http.StatusConflict, "release requires reconciliation")
			return
		}
		if rel.ProdApprovalRequestID == initial.ID && rel.ProdStatus == "approval_pending" {
			rel.ProdStatus = "pending"
			rel.ProdApprovalRequestID = ""
			if err := s.store.UpdateAppRelease(r.Context(), rel); err != nil {
				writeErr(w, http.StatusInternalServerError, "cannot clear release approval")
				return
			}
		}
	}
	if err := s.store.DeleteResourceRequest(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}
