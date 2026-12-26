package server

import (
	"context"
	"fmt"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/kubeberth/kubeberth/internal/store"
)

// checkTeamQuotaBudget enforces a team's aggregate resource budget and optional space count cap
// across all spaces in the team.
// Any empty or non-positive team quota field is treated as unlimited for that dimension.
// Whenever a team sets a positive budget on a dimension, every space created or updated under that
// team must specify a positive quota on that dimension so blank/zero values cannot bypass the cap.
func (s *Server) checkTeamQuotaBudget(ctx context.Context, teamID, excludeSpaceID string, next store.ResourceQuotaSpec) error {
	if strings.TrimSpace(teamID) == "" {
		return nil
	}
	team, err := s.store.GetTeam(ctx, teamID)
	if err != nil || team == nil {
		return nil
	}

	limitCPU, hasCPU, err := parsePositiveQuota(team.Quota.CPULimit, "CPU")
	if err != nil {
		return err
	}
	limitMem, hasMem, err := parsePositiveQuota(team.Quota.MemoryLimit, "memory")
	if err != nil {
		return err
	}
	limitStorage, hasStorage, err := parsePositiveQuota(team.Quota.StorageLimit, "storage")
	if err != nil {
		return err
	}
	hasPods := team.Quota.MaxPods > 0
	hasSpaces := team.Quota.MaxSpaces > 0
	if !hasCPU && !hasMem && !hasStorage && !hasPods && !hasSpaces {
		return nil
	}

	spaces, err := s.store.ListSpaces(ctx, "", teamID)
	if err != nil {
		return fmt.Errorf("list team spaces: %w", err)
	}

	var usedCPU, usedMem, usedStorage resource.Quantity
	usedPods := 0
	existingSpaces := 0
	for _, sp := range spaces {
		if sp == nil || sp.ID == excludeSpaceID {
			continue
		}
		existingSpaces++
		if hasCPU && strings.TrimSpace(sp.Quota.CPULimit) != "" {
			if q, qErr := resource.ParseQuantity(strings.TrimSpace(sp.Quota.CPULimit)); qErr == nil {
				usedCPU.Add(q)
			}
		}
		if hasMem && strings.TrimSpace(sp.Quota.MemoryLimit) != "" {
			if q, qErr := resource.ParseQuantity(strings.TrimSpace(sp.Quota.MemoryLimit)); qErr == nil {
				usedMem.Add(q)
			}
		}
		if hasStorage && strings.TrimSpace(sp.Quota.StorageLimit) != "" {
			if q, qErr := resource.ParseQuantity(strings.TrimSpace(sp.Quota.StorageLimit)); qErr == nil {
				usedStorage.Add(q)
			}
		}
		if hasPods && sp.Quota.MaxPods > 0 {
			usedPods += sp.Quota.MaxPods
		}
	}

	// Enforce team-level space count cap on space creation or transfer into this team.
	if hasSpaces && excludeSpaceID == "" && existingSpaces+1 > team.Quota.MaxSpaces {
		return fmt.Errorf("team space count limit reached: already have %d spaces (team limit %d)", existingSpaces, team.Quota.MaxSpaces)
	}

	if hasCPU {
		raw := strings.TrimSpace(next.CPULimit)
		if raw == "" {
			return fmt.Errorf("CPU quota is required because team %q enforces a CPU budget (%s)", team.Name, limitCPU.String())
		}
		addCPU, err := resource.ParseQuantity(raw)
		if err != nil {
			return fmt.Errorf("invalid CPU quota %q: %w", next.CPULimit, err)
		}
		if addCPU.Sign() <= 0 {
			return fmt.Errorf("CPU quota must be greater than 0 because team %q enforces a CPU budget (%s)", team.Name, limitCPU.String())
		}
		total := usedCPU.DeepCopy()
		total.Add(addCPU)
		if total.Cmp(limitCPU) > 0 {
			return fmt.Errorf("team CPU budget exceeded: already allocated %s, requested %s (total %s > team limit %s)", usedCPU.String(), addCPU.String(), total.String(), limitCPU.String())
		}
	}

	if hasMem {
		raw := strings.TrimSpace(next.MemoryLimit)
		if raw == "" {
			return fmt.Errorf("memory quota is required because team %q enforces a memory budget (%s)", team.Name, limitMem.String())
		}
		addMem, err := resource.ParseQuantity(raw)
		if err != nil {
			return fmt.Errorf("invalid memory quota %q: %w", next.MemoryLimit, err)
		}
		if addMem.Sign() <= 0 {
			return fmt.Errorf("memory quota must be greater than 0 because team %q enforces a memory budget (%s)", team.Name, limitMem.String())
		}
		total := usedMem.DeepCopy()
		total.Add(addMem)
		if total.Cmp(limitMem) > 0 {
			return fmt.Errorf("team memory budget exceeded: already allocated %s, requested %s (total %s > team limit %s)", usedMem.String(), addMem.String(), total.String(), limitMem.String())
		}
	}

	if hasStorage {
		raw := strings.TrimSpace(next.StorageLimit)
		if raw == "" {
			return fmt.Errorf("storage quota is required because team %q enforces a storage budget (%s)", team.Name, limitStorage.String())
		}
		addStorage, err := resource.ParseQuantity(raw)
		if err != nil {
			return fmt.Errorf("invalid storage quota %q: %w", next.StorageLimit, err)
		}
		if addStorage.Sign() <= 0 {
			return fmt.Errorf("storage quota must be greater than 0 because team %q enforces a storage budget (%s)", team.Name, limitStorage.String())
		}
		total := usedStorage.DeepCopy()
		total.Add(addStorage)
		if total.Cmp(limitStorage) > 0 {
			return fmt.Errorf("team storage budget exceeded: already allocated %s, requested %s (total %s > team limit %s)", usedStorage.String(), addStorage.String(), total.String(), limitStorage.String())
		}
	}

	if hasPods {
		if next.MaxPods <= 0 {
			return fmt.Errorf("pod quota must be greater than 0 because team %q enforces a pod budget (%d)", team.Name, team.Quota.MaxPods)
		}
		totalPods := usedPods + next.MaxPods
		if totalPods > team.Quota.MaxPods {
			return fmt.Errorf("team pod budget exceeded: already allocated %d, requested %d (total %d > team limit %d)", usedPods, next.MaxPods, totalPods, team.Quota.MaxPods)
		}
	}

	return nil
}

// checkTeamQuotaDownsize prevents lowering a team's budget or space count cap below
// what has already been allocated across existing spaces in that team.
func (s *Server) checkTeamQuotaDownsize(ctx context.Context, teamID string, next store.ResourceQuotaSpec) error {
	if strings.TrimSpace(teamID) == "" {
		return nil
	}
	limitCPU, hasCPU, err := parsePositiveQuota(next.CPULimit, "CPU")
	if err != nil {
		return err
	}
	limitMem, hasMem, err := parsePositiveQuota(next.MemoryLimit, "memory")
	if err != nil {
		return err
	}
	limitStorage, hasStorage, err := parsePositiveQuota(next.StorageLimit, "storage")
	if err != nil {
		return err
	}
	hasPods := next.MaxPods > 0
	hasSpaces := next.MaxSpaces > 0
	if !hasCPU && !hasMem && !hasStorage && !hasPods && !hasSpaces {
		return nil
	}

	spaces, err := s.store.ListSpaces(ctx, "", teamID)
	if err != nil {
		return fmt.Errorf("list team spaces: %w", err)
	}
	if hasSpaces && len(spaces) > next.MaxSpaces {
		return fmt.Errorf("team space count limit (%d) cannot be lower than existing %d spaces", next.MaxSpaces, len(spaces))
	}

	var usedCPU, usedMem, usedStorage resource.Quantity
	usedPods := 0
	for _, sp := range spaces {
		if sp == nil {
			continue
		}
		if hasCPU && strings.TrimSpace(sp.Quota.CPULimit) != "" {
			if q, qErr := resource.ParseQuantity(strings.TrimSpace(sp.Quota.CPULimit)); qErr == nil {
				usedCPU.Add(q)
			}
		}
		if hasMem && strings.TrimSpace(sp.Quota.MemoryLimit) != "" {
			if q, qErr := resource.ParseQuantity(strings.TrimSpace(sp.Quota.MemoryLimit)); qErr == nil {
				usedMem.Add(q)
			}
		}
		if hasStorage && strings.TrimSpace(sp.Quota.StorageLimit) != "" {
			if q, qErr := resource.ParseQuantity(strings.TrimSpace(sp.Quota.StorageLimit)); qErr == nil {
				usedStorage.Add(q)
			}
		}
		if hasPods && sp.Quota.MaxPods > 0 {
			usedPods += sp.Quota.MaxPods
		}
	}

	if hasCPU && usedCPU.Cmp(limitCPU) > 0 {
		return fmt.Errorf("team CPU budget (%s) cannot be lower than already allocated spaces total (%s)", limitCPU.String(), usedCPU.String())
	}
	if hasMem && usedMem.Cmp(limitMem) > 0 {
		return fmt.Errorf("team memory budget (%s) cannot be lower than already allocated spaces total (%s)", limitMem.String(), usedMem.String())
	}
	if hasStorage && usedStorage.Cmp(limitStorage) > 0 {
		return fmt.Errorf("team storage budget (%s) cannot be lower than already allocated spaces total (%s)", limitStorage.String(), usedStorage.String())
	}
	if hasPods && usedPods > next.MaxPods {
		return fmt.Errorf("team pod budget (%d) cannot be lower than already allocated spaces total (%d)", next.MaxPods, usedPods)
	}
	return nil
}

func parsePositiveQuota(raw, label string) (resource.Quantity, bool, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "0" {
		return resource.Quantity{}, false, nil
	}
	q, err := resource.ParseQuantity(raw)
	if err != nil {
		return resource.Quantity{}, false, fmt.Errorf("invalid team %s limit %q: %w", label, raw, err)
	}
	if q.Sign() <= 0 {
		return resource.Quantity{}, false, nil
	}
	return q, true, nil
}
