package store

import (
	"context"
	"fmt"
	"strings"
)

// ProductionTargets is derived from release tracks. Do not persist it on a space:
// removing a track or changing a cluster's environment must take effect immediately.
type ProductionTargets map[string]bool

func LoadProductionTargets(ctx context.Context, repo Repository) (ProductionTargets, error) {
	tracks, err := repo.ListReleaseTracks(ctx, "")
	if err != nil {
		return nil, fmt.Errorf("load production targets: %w", err)
	}
	targets := ProductionTargets{}
	for _, tr := range tracks {
		if tr.ProdSpaceID != "" {
			targets[tr.ProdSpaceID] = true
		}
	}
	return targets, nil
}

func ProductionEnv(env string) bool {
	switch strings.ToLower(strings.TrimSpace(env)) {
	case "prod", "production", "生产":
		return true
	}
	return false
}

func (targets ProductionTargets) Reasons(c *Cluster, sp *Space) []string {
	var reasons []string
	if ProductionEnv(c.Env) {
		reasons = append(reasons, "cluster")
	}
	if ProductionEnv(sp.Environment) {
		reasons = append(reasons, "space")
	}
	if targets[sp.ID] {
		reasons = append(reasons, "track")
	}
	return reasons
}

func ProductionReasons(ctx context.Context, repo Repository, c *Cluster, sp *Space) ([]string, error) {
	if c == nil || sp == nil || sp.ClusterID != c.ID {
		return nil, fmt.Errorf("space and cluster do not match")
	}
	targets, err := LoadProductionTargets(ctx, repo)
	if err != nil {
		return nil, err
	}
	return targets.Reasons(c, sp), nil
}

// GrantMatchesSpace rejects an authorization after its space was moved. IDs
// are checked on every entry path, not only when issuing an access pack.
func GrantMatchesSpace(t *KubeconfigToken, sp *Space) bool {
	return t != nil && sp != nil && t.SpaceID != "" && sp.ID == t.SpaceID && sp.ClusterID == t.ClusterID && sp.Namespace == t.Namespace && sp.TeamID == t.TeamID
}
