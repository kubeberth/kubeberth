package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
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
	prevClass := strings.TrimSpace(c.PoolConfig.GatewayClassName)
	prevPlugin := strings.TrimSpace(c.PoolConfig.GatewayPlugin)
	c.PoolConfig = normalizePoolConfig(cfg)
	c.PoolConfig.GatewayClassName = strings.TrimSpace(c.PoolConfig.GatewayClassName)
	if c.PoolConfig.GatewayClassName == "" && c.PoolConfig.GatewayPlugin != "" && c.PoolConfig.GatewayPlugin == prevPlugin {
		c.PoolConfig.GatewayClassName = prevClass
	}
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
			_ = provider.EnsureGateway(r.Context(), cc.RestConfig, cc.Clientset, c.PoolConfig.GatewayNamespace, c.PoolConfig.GatewayName, c.PoolConfig.GatewayClassName, 0, int32(c.PoolConfig.GatewayHTTPPort))
		}
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleClusterGateways(w http.ResponseWriter, r *http.Request) {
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
	adapters, classes, gateways, err := s.k8sMgr.DetectClusterGateways(r.Context(), c)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	resp := map[string]any{
		"activeGatewayPlugin":    c.PoolConfig.GatewayPlugin,
		"gatewayName":            c.PoolConfig.GatewayName,
		"gatewayNamespace":       c.PoolConfig.GatewayNamespace,
		"allowEmergencyNodePort": c.PoolConfig.AllowEmergencyNodePort,
		"gatewayClasses":         classes,
		"gateways":               gateways,
		"adapters":               adapters,
	}
	if gwAPIVersion := s.k8sMgr.DetectGatewayAPIVersion(r.Context(), c); gwAPIVersion != "" {
		resp["gatewayApiVersion"] = gwAPIVersion
	}
	writeJSON(w, http.StatusOK, resp)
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
	if !isGlobalAdmin(me) {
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
	items, err := s.k8sMgr.ListClusterStorageLedger(r.Context(), c, spaces)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	scs, _ := s.k8sMgr.ListStorageClasses(r.Context(), c)
	staticPVs, _ := s.k8sMgr.ListAvailableStaticPVs(r.Context(), c)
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

func isPendingRequestStatus(status string) bool {
	return status == "pending" || status == "executing"
}

func matchesRequestTypeFilter(reqType, typeFilter string) bool {
	switch typeFilter {
	case "", "all":
		return true
	case "release":
		return reqType == "release_prod"
	case "infra":
		return reqType == "storage" || reqType == "route" || reqType == "nodeport"
	case "ops":
		return reqType == "production_change" || reqType == "quota"
	default:
		return reqType == typeFilter
	}
}

func matchesHistoryOutcome(r *store.ResourceRequest, outcome string) bool {
	switch outcome {
	case "", "all":
		return !isPendingRequestStatus(r.Status)
	case "approved":
		return r.Status == "approved" && !r.AutoApproved
	case "auto":
		return r.Status == "approved" && r.AutoApproved
	case "rejected":
		return r.Status == "rejected"
	case "expired":
		return r.Status == "expired"
	case "failed":
		return r.Status == "failed"
	default:
		return false
	}
}

func requestTypeSearchKeywords(r *store.ResourceRequest) string {
	switch r.Type {
	case "storage":
		return "storage 存储 存储卷 pvc"
	case "route":
		if r.Protocol == "tcp" {
			return "route tcp 路由 入口 端口"
		}
		return "route http 路由 入口 域名"
	case "nodeport":
		return "nodeport 端口 外部端口"
	case "release_prod":
		return "release_prod production release 生产发布 发布"
	case "production_change":
		if r.Change != nil {
			return "production_change 生产变更 " + r.Change.Action + " " + r.Change.Kind + " " + r.Change.Name
		}
		return "production_change 生产变更"
	case "quota":
		return "quota 配额"
	default:
		return r.Type
	}
}

func (s *Server) handleListRequestHistory(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	q := r.URL.Query()
	outcome := strings.ToLower(strings.TrimSpace(q.Get("outcome")))
	switch outcome {
	case "", "all", "approved", "auto", "rejected", "expired", "failed":
	default:
		writeErr(w, http.StatusBadRequest, "invalid outcome parameter; supported: all, approved, auto, rejected, expired, failed")
		return
	}
	lp := parseListPage(r, maxOptionalPageLimit)
	if !lp.active {
		// Default history view is always bounded to page 1 so callers never pull multi-MB full history accidentally.
		lp.active = true
		lp.limit = defaultOptionalPageLimit
		lp.offset = 0
	}

	clusterID := strings.TrimSpace(q.Get("clusterId"))
	teamID := strings.TrimSpace(q.Get("teamId"))
	spaceID := strings.TrimSpace(q.Get("spaceId"))
	typeFilter := strings.ToLower(strings.TrimSpace(q.Get("type")))

	writeHistory := func(items []*store.ResourceRequest, counts store.ResourceRequestHistoryCounts, total int) {
		if items == nil {
			items = []*store.ResourceRequest{}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"items":   items,
			"total":   total,
			"limit":   lp.limit,
			"offset":  lp.offset,
			"hasMore": safeHasMore(lp.offset, len(items), total),
			"counts":  counts,
		})
	}

	var (
		rawItems []*store.ResourceRequest
		err      error
	)
	if !isAdminOrOps(me) {
		if me == nil || me.UserID == "" {
			writeHistory([]*store.ResourceRequest{}, store.ResourceRequestHistoryCounts{}, 0)
			return
		}
		rawItems, err = s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, "", me.UserID, nil, nil)
	} else if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 || (teamID != "" && !me.IsLeadOf(teamID)) {
			writeHistory([]*store.ResourceRequest{}, store.ResourceRequestHistoryCounts{}, 0)
			return
		}
		scopeTeams := managed
		if teamID != "" {
			scopeTeams = []string{teamID}
		}
		rawItems, err = s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, "", "", scopeTeams, nil)
	} else if teamID == "" && (typeFilter == "" || typeFilter == "all") && lp.query == "" {
		// Fast SQL path for platform admin history pagination + exact full-scope outcome counts.
		pageItems, counts, total, pageErr := s.store.ListResourceRequestHistoryPage(r.Context(), clusterID, spaceID, outcome, lp.limit, lp.offset)
		if pageErr != nil {
			writeErr(w, http.StatusInternalServerError, pageErr.Error())
			return
		}
		writeHistory(pageItems, counts, total)
		return
	} else if teamID != "" {
		rawItems, err = s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, "", "", []string{teamID}, nil)
	} else {
		rawItems, err = s.store.ListResourceRequests(r.Context(), clusterID, spaceID, "")
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	var memberDisplay map[string]string
	if lp.query != "" {
		if members, mErr := s.store.ListMembers(r.Context(), ""); mErr == nil {
			memberDisplay = make(map[string]string, len(members))
			for _, m := range members {
				if m != nil && m.Username != "" && m.DisplayName != "" {
					memberDisplay[m.Username] = m.DisplayName
				}
			}
		}
	}

	var counts store.ResourceRequestHistoryCounts
	matched := make([]*store.ResourceRequest, 0, len(rawItems))
	for _, it := range rawItems {
		if it == nil || isPendingRequestStatus(it.Status) {
			continue
		}
		if !isAdminOrOps(me) {
			if me == nil || me.UserID == "" || it.MemberID != me.UserID {
				continue
			}
		} else if isTeamLead(me) {
			if !me.IsLeadOf(it.TeamID) {
				continue
			}
		}
		if teamID != "" && it.TeamID != teamID {
			continue
		}
		if !matchesRequestTypeFilter(it.Type, typeFilter) {
			continue
		}
		if lp.query != "" {
			if !matchesAnyFold(
				lp.query,
				it.ID,
				it.Type,
				it.Status,
				it.Username,
				memberDisplay[it.Username],
				it.ReviewedBy,
				memberDisplay[it.ReviewedBy],
				it.SpaceID,
				it.SpaceName,
				it.Namespace,
				it.TeamName,
				it.Reason,
				it.VolumeName,
				it.ClaimName,
				it.ResourceName,
				it.ServiceName,
				it.Subdomain,
				it.ReleaseVersion,
				it.TrackName,
				requestTypeSearchKeywords(it),
			) {
				continue
			}
		}
		counts.All++
		switch it.Status {
		case "approved":
			if it.AutoApproved {
				counts.Auto++
			} else {
				counts.Approved++
			}
		case "rejected":
			counts.Rejected++
		case "expired":
			counts.Expired++
		case "failed":
			counts.Failed++
		}
		if matchesHistoryOutcome(it, outcome) {
			matched = append(matched, it)
		}
	}

	pageItems, total, _ := paginateSlice(matched, lp)
	writeHistory(pageItems, counts, total)
}

type requestPendingCounts struct {
	All        int `json:"all"`
	Pending    int `json:"pending"`
	Executing  int `json:"executing"`
	Actionable int `json:"actionable"`
	Mine       int `json:"mine"`
}

func (s *Server) handleListRequestPending(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	q := r.URL.Query()
	scope := strings.ToLower(strings.TrimSpace(q.Get("scope")))
	switch scope {
	case "", "all", "actionable", "mine":
	default:
		writeErr(w, http.StatusBadRequest, "invalid scope parameter; supported: all, actionable, mine")
		return
	}
	lp := parseListPage(r, maxOptionalPageLimit)
	if !lp.active {
		lp.active = true
		lp.limit = defaultOptionalPageLimit
		lp.offset = 0
	}

	clusterID := strings.TrimSpace(q.Get("clusterId"))
	teamID := strings.TrimSpace(q.Get("teamId"))
	spaceID := strings.TrimSpace(q.Get("spaceId"))
	typeFilter := strings.ToLower(strings.TrimSpace(q.Get("type")))

	writePending := func(items []*store.ResourceRequest, counts requestPendingCounts, total int) {
		if items == nil {
			items = []*store.ResourceRequest{}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"items":   items,
			"total":   total,
			"limit":   lp.limit,
			"offset":  lp.offset,
			"hasMore": safeHasMore(lp.offset, len(items), total),
			"counts":  counts,
		})
	}

	var (
		memberFilter string
		scopeTeams   []string
	)
	if !isAdminOrOps(me) {
		if me == nil || me.UserID == "" {
			writePending([]*store.ResourceRequest{}, requestPendingCounts{}, 0)
			return
		}
		memberFilter = me.UserID
	} else if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 || (teamID != "" && !me.IsLeadOf(teamID)) {
			writePending([]*store.ResourceRequest{}, requestPendingCounts{}, 0)
			return
		}
		if teamID != "" {
			scopeTeams = []string{teamID}
		} else {
			scopeTeams = managed
		}
	} else if teamID != "" {
		scopeTeams = []string{teamID}
	}

	// Fetch executing and pending via indexed status queries without scanning history rows.
	execItems, err := s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, "executing", memberFilter, scopeTeams, nil)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	pendItems, err := s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, "pending", memberFilter, scopeTeams, nil)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	rawItems := make([]*store.ResourceRequest, 0, len(execItems)+len(pendItems))
	seen := make(map[string]bool, len(execItems)+len(pendItems))
	for _, list := range [][]*store.ResourceRequest{execItems, pendItems} {
		for _, it := range list {
			if it == nil || !isPendingRequestStatus(it.Status) || seen[it.ID] {
				continue
			}
			seen[it.ID] = true
			rawItems = append(rawItems, it)
		}
	}

	var memberDisplay map[string]string
	if lp.query != "" && len(rawItems) > 0 {
		if members, mErr := s.store.ListMembers(r.Context(), ""); mErr == nil {
			memberDisplay = make(map[string]string, len(members))
			for _, m := range members {
				if m != nil && m.Username != "" && m.DisplayName != "" {
					memberDisplay[m.Username] = m.DisplayName
				}
			}
		}
	}

	// For team leads, batch-load production protection metadata in O(1) queries only when
	// there is a non-release_prod/non-production_change pending item to evaluate.
	var (
		prodTargets store.ProductionTargets
		clusterMap  map[string]*store.Cluster
		spaceMap    map[string]*store.Space
	)
	if isTeamLead(me) {
		needProdCheck := false
		for _, it := range rawItems {
			if it.Status == "pending" && it.Type != "release_prod" && it.Type != productionRequest {
				needProdCheck = true
				break
			}
		}
		if needProdCheck {
			prodTargets, _ = store.LoadProductionTargets(r.Context(), s.store)
			if cls, cErr := s.store.ListClusters(r.Context()); cErr == nil {
				clusterMap = make(map[string]*store.Cluster, len(cls))
				for _, cl := range cls {
					if cl != nil {
						clusterMap[cl.ID] = cl
					}
				}
			}
			if sps, sErr := s.store.ListSpaces(r.Context(), clusterID, ""); sErr == nil {
				spaceMap = make(map[string]*store.Space, len(sps))
				for _, sp := range sps {
					if sp != nil {
						spaceMap[sp.ID] = sp
					}
				}
			}
		}
	}

	isProdProtected := func(it *store.ResourceRequest) bool {
		if it.Type == "release_prod" || it.Type == productionRequest {
			return true
		}
		cl := clusterMap[it.ClusterID]
		if cl != nil && store.ProductionEnv(cl.Env) {
			return true
		}
		sp := spaceMap[it.SpaceID]
		if sp != nil {
			if store.ProductionEnv(sp.Environment) || prodTargets[sp.ID] {
				return true
			}
			if cl != nil && len(prodTargets.Reasons(cl, sp)) > 0 {
				return true
			}
		}
		return false
	}
	canActOn := func(it *store.ResourceRequest) bool {
		if it.Status != "pending" {
			return false
		}
		if isGlobalAdmin(me) {
			return true
		}
		if isTeamLead(me) && me.IsLeadOf(it.TeamID) {
			return !isProdProtected(it)
		}
		return false
	}
	isSubmittedByMe := func(it *store.ResourceRequest) bool {
		if me == nil {
			return false
		}
		if me.UserID != "" && it.MemberID == me.UserID {
			return true
		}
		return me.Username != "" && it.Username == me.Username
	}

	var counts requestPendingCounts
	matched := make([]*store.ResourceRequest, 0, len(rawItems))
	for _, it := range rawItems {
		if !isAdminOrOps(me) {
			if me == nil || me.UserID == "" || it.MemberID != me.UserID {
				continue
			}
		} else if isTeamLead(me) {
			if !me.IsLeadOf(it.TeamID) {
				continue
			}
		}
		if teamID != "" && it.TeamID != teamID {
			continue
		}
		if !matchesRequestTypeFilter(it.Type, typeFilter) {
			continue
		}
		if lp.query != "" {
			if !matchesAnyFold(
				lp.query,
				it.ID,
				it.Type,
				it.Status,
				it.Username,
				memberDisplay[it.Username],
				it.ReviewedBy,
				memberDisplay[it.ReviewedBy],
				it.SpaceID,
				it.SpaceName,
				it.Namespace,
				it.TeamName,
				it.Reason,
				it.VolumeName,
				it.ClaimName,
				it.ResourceName,
				it.ServiceName,
				it.Subdomain,
				it.ReleaseVersion,
				it.TrackName,
				requestTypeSearchKeywords(it),
			) {
				continue
			}
		}

		counts.All++
		if it.Status == "executing" {
			counts.Executing++
		} else {
			counts.Pending++
		}
		act := canActOn(it)
		if act {
			counts.Actionable++
		}
		mine := isSubmittedByMe(it)
		if mine {
			counts.Mine++
		}

		switch scope {
		case "", "all":
			matched = append(matched, it)
		case "actionable":
			if act {
				matched = append(matched, it)
			}
		case "mine":
			if mine {
				matched = append(matched, it)
			}
		}
	}

	pageItems, total, _ := paginateSlice(matched, lp)
	if q.Get("withHealth") == "true" {
		healthClusterCache := map[string]*store.Cluster{}
		for _, reqObj := range pageItems {
			if reqObj.Status != "pending" || reqObj.ServiceName == "" {
				continue
			}
			c, ok := healthClusterCache[reqObj.ClusterID]
			if !ok {
				if clusterMap != nil {
					c = clusterMap[reqObj.ClusterID]
				}
				if c == nil {
					c, _ = s.store.GetCluster(r.Context(), reqObj.ClusterID)
				}
				healthClusterCache[reqObj.ClusterID] = c
			}
			if c != nil {
				reqObj.TargetServiceHealth = s.k8sMgr.CheckServiceHealth(r.Context(), c, reqObj.Namespace, reqObj.ServiceName)
			}
		}
	}
	writePending(pageItems, counts, total)
}

func (s *Server) handleListRequests(w http.ResponseWriter, r *http.Request) {
	if rawView := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("view"))); rawView != "" {
		switch rawView {
		case "pending":
			s.handleListRequestPending(w, r)
			return
		case "history":
			s.handleListRequestHistory(w, r)
			return
		default:
			writeErr(w, http.StatusBadRequest, "invalid view parameter; supported: pending, history")
			return
		}
	}
	me := identityFromCtx(r.Context())
	q := r.URL.Query()
	lp := parseListPage(r, maxOptionalPageLimit)
	clusterID := q.Get("clusterId")
	spaceID := q.Get("spaceId")
	status := q.Get("status")

	var (
		items []*store.ResourceRequest
		err   error
	)
	if !isAdminOrOps(me) {
		if me == nil || me.UserID == "" {
			writeListResponse(w, []*store.ResourceRequest{}, lp)
			return
		}
		items, err = s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, status, me.UserID, nil, nil)
	} else if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			writeListResponse(w, []*store.ResourceRequest{}, lp)
			return
		}
		items, err = s.store.ListResourceRequestsFiltered(r.Context(), clusterID, spaceID, status, "", managed, nil)
	} else if lp.active && lp.query == "" {
		pageItems, total, pageErr := s.store.ListResourceRequestsPage(r.Context(), clusterID, spaceID, status, lp.limit, lp.offset)
		if pageErr != nil {
			writeErr(w, http.StatusInternalServerError, pageErr.Error())
			return
		}
		if q.Get("withHealth") == "true" {
			clusterCache := map[string]*store.Cluster{}
			for _, reqObj := range pageItems {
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
		writeJSON(w, http.StatusOK, map[string]any{
			"items":   pageItems,
			"total":   total,
			"limit":   lp.limit,
			"offset":  lp.offset,
			"hasMore": safeHasMore(lp.offset, len(pageItems), total),
		})
		return
	} else {
		items, err = s.store.ListResourceRequests(r.Context(), clusterID, spaceID, status)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if isTeamLead(me) {
		scoped := make([]*store.ResourceRequest, 0, len(items))
		for _, it := range items {
			if me.IsLeadOf(it.TeamID) {
				scoped = append(scoped, it)
			}
		}
		items = scoped
	}
	if items == nil {
		items = []*store.ResourceRequest{}
	}
	if !isAdminOrOps(me) {
		own := make([]*store.ResourceRequest, 0, len(items))
		for _, it := range items {
			if me.UserID != "" && it.MemberID == me.UserID {
				own = append(own, it)
			}
		}
		items = own
	}
	if lp.query != "" {
		matched := make([]*store.ResourceRequest, 0, len(items))
		for _, it := range items {
			if matchesAnyFold(lp.query, it.ID, it.Type, it.Username, it.SpaceName, it.Namespace, it.TeamName, it.Reason, it.VolumeName, it.ServiceName, it.Subdomain, it.ReleaseVersion, it.TrackName) {
				matched = append(matched, it)
			}
		}
		items = matched
	}
	pageItems, total, hasMore := paginateSlice(items, lp)
	if q.Get("withHealth") == "true" {
		clusterCache := map[string]*store.Cluster{}
		for _, reqObj := range pageItems {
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
	resp := map[string]any{"items": pageItems, "total": total}
	if lp.active {
		resp["limit"] = lp.limit
		resp["offset"] = lp.offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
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
	var startWatchRelID string
	defer func() {
		if startWatchRelID != "" {
			s.startReleaseRolloutWatch(startWatchRelID)
		}
	}()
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
	if isTeamLead(me) && !me.IsLeadOf(reqObj.TeamID) {
		writeErr(w, http.StatusForbidden, "team lead can only approve requests in teams they manage")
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
			GatewayClassName: c.PoolConfig.GatewayClassName,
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
		execRes, err := s.runApprovedProdRelease(r.Context(), reqObj, me.Username)
		if err != nil {
			var qErr *quotaExceededError
			if errors.As(err, &qErr) {
				writeQuotaExceeded(w, qErr.check)
				return
			}
			if fresh, getErr := s.store.GetAppRelease(r.Context(), reqObj.ReleaseID); getErr == nil && fresh != nil {
				if fresh.ProdStatus == "deploying" {
					now := time.Now().UTC()
					reqObj.Status = "executing"
					reqObj.ReviewedBy = me.Username
					reqObj.ReviewedAt = &now
					_ = s.store.UpdateResourceRequest(r.Context(), reqObj)
					startWatchRelID = fresh.ID
					writeErr(w, http.StatusInternalServerError, err.Error())
					return
				}
				if fresh.ProdStatus == "failed" {
					now := time.Now().UTC()
					reqObj.Status = "failed"
					reqObj.RejectReason = err.Error()
					reqObj.ReviewedBy = me.Username
					reqObj.ReviewedAt = &now
					if uErr := s.store.UpdateResourceRequest(r.Context(), reqObj); uErr == nil {
						fresh.ProdApprovalRequestID = ""
						_ = s.store.UpdateAppRelease(r.Context(), fresh)
					}
				}
			}
			writeProdReleaseExecErr(w, err, "deploy prod release")
			return
		}
		if execRes == nil || (execRes.outcome != prodOutcomeDeploying && execRes.outcome != prodOutcomeDeployed) {
			writeErr(w, http.StatusInternalServerError, "unexpected production release outcome")
			return
		}
		if execRes.outcome == prodOutcomeDeploying {
			now := time.Now().UTC()
			reqObj.Status = "executing"
			reqObj.ReviewedBy = me.Username
			reqObj.ReviewedAt = &now
			if err := s.store.UpdateResourceRequest(r.Context(), reqObj); err != nil {
				if execRes.release != nil {
					startWatchRelID = execRes.release.ID
				}
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
			if execRes.release != nil {
				startWatchRelID = execRes.release.ID
			}
			s.recordApprovalAudit(r.Context(), me, reqObj, "approve", "")
			writeJSON(w, http.StatusOK, reqObj)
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
		if execRes.release != nil && execRes.release.ProdApprovalRequestID != "" {
			execRes.release.ProdApprovalRequestID = ""
			_ = s.store.UpdateAppRelease(r.Context(), execRes.release)
		}
		s.recordApprovalAudit(r.Context(), me, reqObj, "approve", "")
		s.publishProdReleaseDeployedEvent(r.Context(), execRes, me.Username)
		if s.eventBus != nil {
			s.eventBus.Publish(r.Context(), events.EventRequestApproved, reqObj)
		}
		writeJSON(w, http.StatusOK, reqObj)
		return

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
	s.recordApprovalAudit(r.Context(), me, reqObj, "approve", "")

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
	if isTeamLead(me) && !me.IsLeadOf(reqObj.TeamID) {
		writeErr(w, http.StatusForbidden, "team lead can only reject requests in teams they manage")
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
	s.recordApprovalAudit(r.Context(), me, reqObj, "reject", reqObj.RejectReason)
	if reqObj.Type == "release_prod" && reqObj.ReleaseID != "" {
		if rel, err := s.store.GetAppRelease(r.Context(), reqObj.ReleaseID); err == nil && rel.ProdApprovalRequestID == reqObj.ID && rel.ProdStatus == "approval_pending" {
			rel.ProdStatus = s.restoreReleaseProdStatus(r.Context(), rel)
			rel.ProdApprovalRequestID = ""
			_ = s.store.UpdateAppRelease(r.Context(), rel)
		}
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventRequestRejected, reqObj)
	}
	writeJSON(w, http.StatusOK, reqObj)
}

func (s *Server) recordApprovalAudit(ctx context.Context, reviewer *ext.Identity, reqObj *store.ResourceRequest, verb, rejectReason string) {
	if s.store == nil || reviewer == nil || reqObj == nil {
		return
	}
	target := reqObj.ID
	switch reqObj.Type {
	case "storage":
		name := reqObj.ClaimName
		if name == "" {
			name = reqObj.VolumeName
		}
		if name != "" {
			target = name
			if reqObj.Size != "" {
				target += " " + reqObj.Size
			}
		}
	case "route", "nodeport":
		if reqObj.ServiceName != "" {
			target = fmt.Sprintf("%s:%d", reqObj.ServiceName, reqObj.ServicePort)
		}
	case "release_prod":
		if reqObj.TrackName != "" || reqObj.ReleaseVersion != "" {
			target = strings.TrimSpace(reqObj.TrackName + " " + reqObj.ReleaseVersion)
		}
	case "quota":
		target = "space-quota"
	}
	applicant := reqObj.Username
	if applicant == "" {
		applicant = "unknown"
	}
	detail := fmt.Sprintf("申请人 @%s", applicant)
	if rejectReason != "" {
		detail += " · " + rejectReason
	} else if reqObj.SpaceName != "" {
		detail += " · " + reqObj.SpaceName
	}
	_ = s.store.RecordAuditEvent(ctx, &store.AuditEvent{
		Source:     "console",
		RequestID:  reqObj.ID,
		ClusterID:  reqObj.ClusterID,
		TeamID:     reqObj.TeamID,
		SpaceID:    reqObj.SpaceID,
		Namespace:  reqObj.Namespace,
		MemberID:   reviewer.UserID,
		Username:   reviewer.Username,
		Verb:       verb,
		Resource:   "requests",
		Name:       target,
		StatusCode: http.StatusOK,
		Detail:     detail,
	})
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

	// Re-read inside the cluster resource lock so concurrent approve/execute
	// transitions cannot be bypassed by a stale pre-lock snapshot.
	reqObj, err := s.store.GetResourceRequest(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "request not found")
		return
	}
	if reqObj.ClusterID != initial.ClusterID {
		writeErr(w, http.StatusConflict, "request target changed; retry later")
		return
	}

	me := identityFromCtx(r.Context())
	if isTeamLead(me) && !me.IsLeadOf(reqObj.TeamID) {
		writeErr(w, http.StatusForbidden, "team lead can only delete requests in teams they manage")
		return
	}
	if reqObj.Type == productionRequest {
		writeErr(w, 409, "production change records must be retained")
		return
	}
	if strings.EqualFold(reqObj.Type, "route") && strings.EqualFold(reqObj.Status, "approved") {
		writeErr(w, http.StatusConflict, "approved route records must be retained: deleting this record does not close the live HTTPRoute/TCPRoute entrypoint and would lose expiration tracking. An administrator must verify and explicitly reclaim the route resource first; audit records are preserved.")
		return
	}
	if reqObj.Status == "executing" {
		writeErr(w, http.StatusConflict, "cannot delete a request while rollout execution is in progress")
		return
	}
	if reqObj.Type == "release_prod" && !isGlobalAdmin(me) {
		writeErr(w, 403, "production review requires administrator or operations role")
		return
	}
	if reqObj.Type == "release_prod" && reqObj.ReleaseID != "" {
		rel, err := s.store.GetAppRelease(r.Context(), reqObj.ReleaseID)
		if err != nil {
			writeErr(w, http.StatusConflict, "release requires reconciliation")
			return
		}
		if rel.ProdApprovalRequestID == reqObj.ID && rel.ProdStatus == "approval_pending" {
			rel.ProdStatus = s.restoreReleaseProdStatus(r.Context(), rel)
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
