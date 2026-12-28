package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/kubeberth/kubeberth/internal/store"
)

const (
	registryGuardLockScope       = "kb:registries"
	autoRegisteredZotDescription = "Auto-registered by KubeBerth local-registry (Zot) plugin"
	zotRegistryHostPrefix        = "kubeberth-registry."
	zotRegistryHostSuffix        = ".svc.cluster.local"
)

func parseAutoRegisteredZotNamespace(rawURL string) (string, bool) {
	if rawURL == "" || strings.ContainsAny(rawURL, "/?#@ \t\r\n") {
		return "", false
	}
	parts := strings.Split(rawURL, ":")
	if len(parts) != 2 {
		return "", false
	}
	host, portStr := parts[0], parts[1]
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return "", false
	}
	if !strings.HasPrefix(host, zotRegistryHostPrefix) || !strings.HasSuffix(host, zotRegistryHostSuffix) {
		return "", false
	}
	ns := strings.TrimSuffix(strings.TrimPrefix(host, zotRegistryHostPrefix), zotRegistryHostSuffix)
	if ns == "" || len(ns) > 63 || strings.Contains(ns, ".") {
		return "", false
	}
	for i := 0; i < len(ns); i++ {
		c := ns[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		if isLower || isDigit {
			continue
		}
		if c == '-' && i > 0 && i < len(ns)-1 {
			continue
		}
		return "", false
	}
	return ns, true
}

func pluginTargetNamespace(p *store.Plugin) string {
	if p == nil || p.Config == nil {
		return ""
	}
	if ns := strings.TrimSpace(p.Config["targetNamespace"]); ns != "" {
		return ns
	}
	return strings.TrimSpace(p.Config["namespace"])
}

type localRegistryCleanupPlan struct {
	ownedDeleteIDs []string
}

// planLocalRegistryCleanup runs BEFORE any K8s deletion, PVC deletion, or plugin
// record removal while holding registryGuardLockScope. It conservatively protects
// manual registries and ambiguous multi-cluster records that lack explicit
// clusterId/pluginId ownership metadata in RegistryConfig.
func (s *Server) planLocalRegistryCleanup(ctx context.Context, p *store.Plugin) (localRegistryCleanupPlan, int, string) {
	var plan localRegistryCleanupPlan
	if p == nil || p.Name != "local-registry" {
		return plan, 0, ""
	}
	clusterID := ""
	if p.Config != nil {
		clusterID = strings.TrimSpace(p.Config["clusterId"])
	}
	if clusterID == "" {
		// Cannot determine which cluster this plugin belongs to; never delete registries.
		return plan, 0, ""
	}

	allPlugins, err := s.store.ListPlugins(ctx, "")
	if err != nil {
		return plan, http.StatusInternalServerError, "failed to verify local-registry plugin ownership"
	}
	localRegPlugins := 0
	foundSelf := false
	for _, pl := range allPlugins {
		if pl.Name == "local-registry" {
			localRegPlugins++
			if pl.ID == p.ID {
				foundSelf = true
			}
		}
	}
	if !foundSelf {
		return plan, 0, ""
	}

	allRegs, err := s.store.ListRegistries(ctx)
	if err != nil {
		return plan, http.StatusInternalServerError, "failed to load registries before plugin cleanup"
	}
	expectedNS := pluginTargetNamespace(p)
	var candidates []*store.RegistryConfig
	for _, rg := range allRegs {
		if rg.Description != autoRegisteredZotDescription {
			continue
		}
		ns, ok := parseAutoRegisteredZotNamespace(rg.URL)
		if !ok {
			continue
		}
		if expectedNS != "" && ns != expectedNS {
			continue
		}
		candidates = append(candidates, rg)
	}
	if len(candidates) == 0 {
		return plan, 0, ""
	}

	allSpaces, err := s.store.ListSpaces(ctx, "", "")
	if err != nil {
		return plan, http.StatusInternalServerError, "failed to check space registry references"
	}
	allTemplates, err := s.store.ListSpaceTemplates(ctx, "")
	if err != nil {
		return plan, http.StatusInternalServerError, "failed to check space template registry references"
	}

	ambiguous := localRegPlugins > 1
	for _, rg := range candidates {
		totalSpaces := 0
		clusterSpaces := 0
		for _, sp := range allSpaces {
			if sp.RegistryID == rg.ID {
				totalSpaces++
				if sp.ClusterID == clusterID {
					clusterSpaces++
				}
			}
		}
		totalTemplates := 0
		clusterTemplates := 0
		for _, tpl := range allTemplates {
			if tpl.RegistryID == rg.ID {
				totalTemplates++
				if tpl.ClusterID == clusterID {
					clusterTemplates++
				}
			}
		}

		if ambiguous {
			// Ownership across clusters cannot be proven on legacy RegistryConfig records.
			// Block if this cluster's workloads still reference the candidate; never auto-delete it.
			if clusterSpaces > 0 || clusterTemplates > 0 {
				return plan, http.StatusConflict, fmt.Sprintf(
					"cannot uninstall local-registry plugin with cleanupK8s: registry %q is still referenced by %d space(s) and %d space template(s) on this cluster; unbind or reassign them first",
					rg.Name, clusterSpaces, clusterTemplates,
				)
			}
			continue
		}

		if totalSpaces > 0 || totalTemplates > 0 {
			return plan, http.StatusConflict, fmt.Sprintf(
				"cannot uninstall local-registry plugin with cleanupK8s: auto-registered registry %q is still referenced by %d space(s) and %d space template(s); unbind or reassign them first",
				rg.Name, totalSpaces, totalTemplates,
			)
		}
		// Only auto-delete when ownership is unambiguous: single local-registry plugin
		// and either an exact targetNamespace match or a single matching candidate.
		if expectedNS != "" || len(candidates) == 1 {
			plan.ownedDeleteIDs = append(plan.ownedDeleteIDs, rg.ID)
		}
	}
	return plan, 0, ""
}

func (s *Server) lockRegistries(ctx context.Context) (func(), error) {
	return store.LockResourceOperations(ctx, s.store, registryGuardLockScope)
}

func (s *Server) requireExistingRegistry(ctx context.Context, registryID string) (*store.RegistryConfig, int, string) {
	reg, err := s.store.GetRegistry(ctx, registryID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, http.StatusNotFound, "registry not found"
		}
		return nil, http.StatusInternalServerError, "failed to look up registry"
	}
	return reg, 0, ""
}

func (s *Server) registryUsageCounts(ctx context.Context, registryID string) (spaces int, templates int, err error) {
	allSpaces, err := s.store.ListSpaces(ctx, "", "")
	if err != nil {
		return 0, 0, fmt.Errorf("list spaces: %w", err)
	}
	for _, sp := range allSpaces {
		if sp.RegistryID == registryID {
			spaces++
		}
	}
	allTemplates, err := s.store.ListSpaceTemplates(ctx, "")
	if err != nil {
		return 0, 0, fmt.Errorf("list space templates: %w", err)
	}
	for _, tpl := range allTemplates {
		if tpl.RegistryID == registryID {
			templates++
		}
	}
	return spaces, templates, nil
}

func (s *Server) teamSourceRepositoryCount(ctx context.Context, teamID string) (int, error) {
	items, err := s.loadSourceRepositories(ctx)
	if err != nil {
		return 0, err
	}
	count := 0
	for _, it := range items {
		if it.TeamID == teamID {
			count++
		}
	}
	return count, nil
}

func writeOperationLockErr(w http.ResponseWriter, err error) {
	if errors.Is(err, store.ErrConflict) {
		writeErr(w, http.StatusConflict, "another operation is in progress; please retry")
		return
	}
	writeErr(w, http.StatusInternalServerError, "failed to acquire operation lock")
}
