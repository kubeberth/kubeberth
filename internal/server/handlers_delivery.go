package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/bundle"
	"github.com/kubeberth/kubeberth/internal/capture"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

// --- Usage Dashboard (Multi-Cluster + Team + Member + Space) ---

func (s *Server) handleUsageSummary(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team admin permission required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	clusterFilter := strings.TrimSpace(r.URL.Query().Get("clusterId"))
	var managedTeams []string
	if isTeamLead(me) {
		managedTeams = me.ManagedTeamIDs()
		if len(managedTeams) == 0 {
			writeErr(w, http.StatusForbidden, "team scope required")
			return
		}
	}
	clusters, _ := s.store.ListClusters(ctx)
	teams, _ := s.store.ListTeams(ctx)
	members, _ := s.store.ListMembers(ctx, "")
	spaces, _ := s.store.ListSpaces(ctx, clusterFilter, "")
	if len(managedTeams) > 0 {
		filteredTeams := make([]*store.Team, 0, len(managedTeams))
		for _, t := range teams {
			if me.IsLeadOf(t.ID) {
				filteredTeams = append(filteredTeams, t)
			}
		}
		teams = filteredTeams

		filteredMembers := make([]*store.Member, 0, len(members))
		for _, m := range members {
			for _, tid := range managedTeams {
				if m.HasTeam(tid) {
					filteredMembers = append(filteredMembers, m)
					break
				}
			}
		}
		members = filteredMembers

		filteredSpaces := make([]*store.Space, 0, len(spaces))
		for _, sp := range spaces {
			if me.IsLeadOf(sp.TeamID) {
				filteredSpaces = append(filteredSpaces, sp)
			}
		}
		spaces = filteredSpaces
	}

	neededClusters := map[string]bool{}
	for _, sp := range spaces {
		if sp.ClusterID != "" {
			neededClusters[sp.ClusterID] = true
		}
	}

	allAttrs := map[string][]*store.ResourceAttribution{}
	for _, c := range clusters {
		if clusterFilter != "" && c.ID != clusterFilter {
			continue
		}
		if !neededClusters[c.ID] {
			continue
		}
		if ctx.Err() != nil {
			break
		}
		if attrs, err := s.store.ListResourceAttributions(ctx, c.ID, "", ""); err == nil {
			allAttrs[c.ID] = attrs
		}
	}

	summary := s.k8sMgr.ComputeUsageSummary(ctx, clusterFilter, clusters, teams, members, spaces, allAttrs)
	writeJSON(w, http.StatusOK, summary)
}

// --- Space Capture, Helm Chart Export & Zero-DB Catalog Publish ---

func (s *Server) handleCapturePlan(w http.ResponseWriter, r *http.Request) {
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
	attrs, _ := s.store.ListResourceAttributions(r.Context(), c.ID, sp.Namespace, "")
	audits, _ := s.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: c.ID, Namespace: sp.Namespace, OnlyExec: true, Limit: 100})

	plan, err := s.capture.InspectSpace(r.Context(), c, sp.Namespace, attrs, audits)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, plan)
}

func (s *Server) handleCapturePreview(w http.ResponseWriter, r *http.Request) {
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
	var req capture.ExportRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	audits, _ := s.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: c.ID, Namespace: sp.Namespace, OnlyExec: true, Limit: 50})
	res, err := s.capture.ExportChart(r.Context(), c, sp.Namespace, req, audits)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"chart":      res,
		"archiveB64": base64.StdEncoding.EncodeToString(res.ArchiveBytes),
	})
}

func (s *Server) handleCaptureExportChart(w http.ResponseWriter, r *http.Request) {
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
	var req capture.ExportRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	audits, _ := s.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: c.ID, Namespace: sp.Namespace, OnlyExec: true, Limit: 50})
	res, err := s.capture.ExportChart(r.Context(), c, sp.Namespace, req, audits)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	if s.registry != nil {
		bctx := &ext.BundleContext{
			ChartName:    res.ChartName,
			ChartVersion: res.ChartVersion,
			SpaceID:      sp.ID,
			Namespace:    sp.Namespace,
			Images:       res.Images,
		}
		for _, hook := range s.registry.BundleHooks {
			_ = hook.AfterPack(r.Context(), bctx)
		}
	}

	filename := fmt.Sprintf("%s-%s.tgz", res.ChartName, res.ChartVersion)
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(res.ArchiveBytes)
}

// handleCapturePublishChart exports a Space into a Helm Chart and saves it directly
// into KubeBerth's Zero-DB Chart Catalog (KBChart CRD + Secret .tgz) for cross-cluster deployment.
func (s *Server) handleCapturePublishChart(w http.ResponseWriter, r *http.Request) {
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
	var req capture.ExportRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	audits, _ := s.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: c.ID, Namespace: sp.Namespace, OnlyExec: true, Limit: 50})
	res, err := s.capture.ExportChart(r.Context(), c, sp.Namespace, req, audits)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	appVer := req.AppVersion
	if appVer == "" {
		appVer = res.ChartVersion
	}
	rec := &store.ChartRecord{
		ID:              uuid.NewString(),
		Name:            res.ChartName,
		Version:         res.ChartVersion,
		AppVersion:      appVer,
		Description:     req.Description,
		SourceClusterID: c.ID,
		SourceSpaceID:   sp.ID,
		SourceNamespace: sp.Namespace,
		SourceRef:       sp.SourceRef,
		Images:          res.Images,
		ArchiveSize:     len(res.ArchiveBytes),
		CreatedBy:       me.Username,
		ArchiveBytes:    res.ArchiveBytes,
	}
	if err := s.store.CreateChartRecord(r.Context(), rec); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Sprintf("save chart to catalog: %v", err))
		return
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventChartPublished, rec)
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"record":     rec,
		"chart":      res,
		"archiveB64": base64.StdEncoding.EncodeToString(res.ArchiveBytes),
	})
}

func (s *Server) handleCaptureExportOffline(w http.ResponseWriter, r *http.Request) {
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
	var req capture.ExportRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	audits, _ := s.store.ListAuditEvents(r.Context(), store.AuditFilter{ClusterID: c.ID, Namespace: sp.Namespace, OnlyExec: true, Limit: 50})
	res, err := s.capture.ExportChart(r.Context(), c, sp.Namespace, req, audits)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	filename := fmt.Sprintf("%s-%s-offline.tar.gz", res.ChartName, res.ChartVersion)
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	if _, err := bundle.PackOfflineBundle(r.Context(), res.ChartName, res.ChartVersion, c.Arch, res.ArchiveBytes, res.Images, w); err != nil {
		return
	}
}

// --- Zero-DB Chart Catalog CRUD ---

func (s *Server) handleListCharts(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	items, err := s.store.ListChartRecords(r.Context(), name)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []*store.ChartRecord{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleUploadChart(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	var tgzBytes []byte
	ct := r.Header.Get("Content-Type")
	if strings.Contains(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			writeErr(w, http.StatusBadRequest, "parse multipart failed: "+err.Error())
			return
		}
		file, _, err := r.FormFile("chart")
		if err != nil {
			writeErr(w, http.StatusBadRequest, "missing chart file field")
			return
		}
		defer file.Close()
		tgzBytes, err = io.ReadAll(io.LimitReader(file, 16<<20))
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	} else {
		var req struct {
			ChartBase64 string `json:"chartBase64"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid json")
			return
		}
		var err error
		tgzBytes, err = base64.StdEncoding.DecodeString(req.ChartBase64)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid base64 chart")
			return
		}
	}

	summary, err := s.helmEng.ParseChartArchive(tgzBytes)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	rec := &store.ChartRecord{
		ID:           uuid.NewString(),
		Name:         summary.Name,
		Version:      summary.Version,
		AppVersion:   summary.AppVersion,
		Description:  summary.Description,
		Images:       summary.Images,
		ArchiveSize:  len(tgzBytes),
		CreatedBy:    me.Username,
		ArchiveBytes: tgzBytes,
	}
	if err := s.store.CreateChartRecord(r.Context(), rec); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventChartPublished, rec)
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"record":      rec,
		"summary":     summary,
		"chartBase64": base64.StdEncoding.EncodeToString(tgzBytes),
	})
}

func (s *Server) handleGetChart(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	rec, err := s.store.GetChartRecord(r.Context(), id, true)
	if err != nil {
		writeErr(w, http.StatusNotFound, "chart not found")
		return
	}
	summary, err := s.helmEng.ParseChartArchive(rec.ArchiveBytes)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"record":      rec,
		"summary":     summary,
		"chartBase64": base64.StdEncoding.EncodeToString(rec.ArchiveBytes),
	})
}

func (s *Server) handleDownloadChart(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	rec, err := s.store.GetChartRecord(r.Context(), id, true)
	if err != nil {
		writeErr(w, http.StatusNotFound, "chart not found")
		return
	}
	filename := fmt.Sprintf("%s-%s.tgz", rec.Name, rec.Version)
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(rec.ArchiveBytes)
}

func (s *Server) handleChartOfflineBundle(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	rec, err := s.store.GetChartRecord(r.Context(), id, true)
	if err != nil {
		writeErr(w, http.StatusNotFound, "chart not found")
		return
	}
	arch := "amd64"
	if rec.SourceClusterID != "" {
		if c, err := s.store.GetCluster(r.Context(), rec.SourceClusterID); err == nil && c.Arch != "" {
			arch = c.Arch
		}
	}
	filename := fmt.Sprintf("%s-%s-offline.tar.gz", rec.Name, rec.Version)
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	_, _ = bundle.PackOfflineBundle(r.Context(), rec.Name, rec.Version, arch, rec.ArchiveBytes, rec.Images, w)
}

func (s *Server) handleDeleteChart(w http.ResponseWriter, r *http.Request) {
	if !isAdminOrOps(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	if err := s.store.DeleteChartRecord(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "chart not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- Helm v3 Delivery & Release Center ---

func (s *Server) handleHelmParse(w http.ResponseWriter, r *http.Request) {
	var tgzBytes []byte
	ct := r.Header.Get("Content-Type")
	if strings.Contains(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			writeErr(w, http.StatusBadRequest, "parse upload failed: "+err.Error())
			return
		}
		file, _, err := r.FormFile("chart")
		if err != nil {
			writeErr(w, http.StatusBadRequest, "missing chart file field")
			return
		}
		defer file.Close()
		tgzBytes, err = io.ReadAll(io.LimitReader(file, 32<<20))
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	} else {
		var req struct {
			ChartBase64 string `json:"chartBase64"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid json")
			return
		}
		var err error
		tgzBytes, err = base64.StdEncoding.DecodeString(req.ChartBase64)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid base64 chart")
			return
		}
	}

	summary, err := s.helmEng.ParseChartArchive(tgzBytes)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"summary":     summary,
		"chartBase64": base64.StdEncoding.EncodeToString(tgzBytes),
	})
}

func (s *Server) handleHelmListReleases(w http.ResponseWriter, r *http.Request) {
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
	ns := r.URL.Query().Get("namespace")
	rels, err := s.helmEng.ListReleases(r.Context(), cc.RestConfig, ns)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": rels})
}

func (s *Server) handleHelmHistory(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	ns := chi.URLParam(r, "namespace")
	name := chi.URLParam(r, "name")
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
	hist, err := s.helmEng.GetReleaseHistory(r.Context(), cc.RestConfig, ns, name)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": hist})
}

func (s *Server) handleHelmPreflight(w http.ResponseWriter, r *http.Request) {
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
	var req struct {
		Namespace    string `json:"namespace"`
		StorageClass string `json:"storageClass"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	rep := s.helmEng.PreflightCheck(r.Context(), cc.RestConfig, req.Namespace, req.StorageClass)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleHelmDiff(w http.ResponseWriter, r *http.Request) {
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
	var req struct {
		Namespace   string `json:"namespace"`
		ReleaseName string `json:"releaseName"`
		ChartBase64 string `json:"chartBase64"`
		ValuesYAML  string `json:"valuesYaml"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	tgz, err := base64.StdEncoding.DecodeString(req.ChartBase64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid chart base64")
		return
	}
	diff, err := s.helmEng.PreviewDiff(r.Context(), cc.RestConfig, req.Namespace, req.ReleaseName, tgz, req.ValuesYAML)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, diff)
}

func (s *Server) handleHelmDeploy(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "Helm changes require administrator or operations role")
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
	var req struct {
		Namespace   string `json:"namespace"`
		ReleaseName string `json:"releaseName"`
		ChartBase64 string `json:"chartBase64"`
		ValuesYAML  string `json:"valuesYaml"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(req.Namespace) == "" || strings.TrimSpace(req.ReleaseName) == "" {
		writeErr(w, http.StatusBadRequest, "namespace and releaseName are required")
		return
	}
	tgz, err := base64.StdEncoding.DecodeString(req.ChartBase64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid chart base64")
		return
	}
	rel, err := s.helmEng.InstallOrUpgrade(r.Context(), cc.RestConfig, req.Namespace, req.ReleaseName, tgz, req.ValuesYAML)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventReleaseDeployed, rel)
	}
	writeJSON(w, http.StatusOK, rel)
}

func (s *Server) handleHelmRollback(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "Helm changes require administrator or operations role")
		return
	}
	id := chi.URLParam(r, "id")
	ns := chi.URLParam(r, "namespace")
	name := chi.URLParam(r, "name")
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
	var req struct {
		Revision int `json:"revision"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if err := s.helmEng.Rollback(r.Context(), cc.RestConfig, ns, name, req.Revision); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rolledBack": true})
}

func (s *Server) handleHelmUninstall(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "Helm changes require administrator or operations role")
		return
	}
	id := chi.URLParam(r, "id")
	ns := chi.URLParam(r, "namespace")
	name := chi.URLParam(r, "name")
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
	if err := s.helmEng.Uninstall(r.Context(), cc.RestConfig, ns, name); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"uninstalled": true})
}

func (s *Server) handleHelmVerify(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	ns := chi.URLParam(r, "namespace")
	name := chi.URLParam(r, "name")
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
	rep, err := s.helmEng.VerifyRelease(r.Context(), cc.RestConfig, ns, name)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

// --- Offline Delivery Mode Helpers ---

func (s *Server) handleDeliveryBundleInfo(w http.ResponseWriter, r *http.Request) {
	if s.cfg.LoadedBundle == nil {
		writeJSON(w, http.StatusOK, map[string]any{"loaded": false})
		return
	}
	summary, err := s.helmEng.ParseChartArchive(s.cfg.LoadedBundle.ChartBytes)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"loaded":      true,
		"manifest":    s.cfg.LoadedBundle.Manifest,
		"summary":     summary,
		"chartBase64": base64.StdEncoding.EncodeToString(s.cfg.LoadedBundle.ChartBytes),
	})
}

func (s *Server) handleDeliveryPushImages(w http.ResponseWriter, r *http.Request) {
	if s.cfg.LoadedBundle == nil {
		writeErr(w, http.StatusBadRequest, "no offline bundle loaded via --bundle")
		return
	}
	var req struct {
		TargetRegistry string `json:"targetRegistry"`
		Username       string `json:"username"`
		Password       string `json:"password"`
		Insecure       bool   `json:"insecure"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	results, err := bundle.PushBundleImages(r.Context(), s.cfg.LoadedBundle.BundlePath, req.TargetRegistry, req.Username, req.Password, req.Insecure)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": results})
}
