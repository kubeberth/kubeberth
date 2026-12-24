package server

import (
	"context"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

func TestCheckTeamQuotaBudget(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	srv := &Server{store: st}

	if err := st.CreateTeam(ctx, &store.Team{
		ID:   "alpha",
		Name: "Alpha Team",
		Quota: store.ResourceQuotaSpec{
			CPULimit:     "4",
			MemoryLimit:  "8Gi",
			StorageLimit: "40Gi",
			MaxPods:      20,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSpace(ctx, &store.Space{
		ID:        "sp-1",
		ClusterID: "c1",
		TeamID:    "alpha",
		Name:      "dev-a",
		Namespace: "alpha-dev-a",
		Quota: store.ResourceQuotaSpec{
			CPULimit:     "2500m",
			MemoryLimit:  "4Gi",
			StorageLimit: "20Gi",
			MaxPods:      10,
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Within budget (2500m + 1500m = 4, 4Gi + 4Gi = 8Gi, 20Gi + 20Gi = 40Gi, 10 + 10 = 20)
	err := srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{
		CPULimit:     "1500m",
		MemoryLimit:  "4Gi",
		StorageLimit: "20Gi",
		MaxPods:      10,
	})
	if err != nil {
		t.Fatalf("expected within budget to pass, got %v", err)
	}

	// Exceeds CPU
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "2", MemoryLimit: "1Gi", StorageLimit: "5Gi", MaxPods: 2})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "cpu") {
		t.Fatalf("expected CPU budget error, got %v", err)
	}

	// Exceeds Memory
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "500m", MemoryLimit: "5Gi", StorageLimit: "5Gi", MaxPods: 2})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "memory") {
		t.Fatalf("expected memory budget error, got %v", err)
	}

	// Exceeds Storage
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "500m", MemoryLimit: "1Gi", StorageLimit: "25Gi", MaxPods: 2})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "storage") {
		t.Fatalf("expected storage budget error, got %v", err)
	}

	// Exceeds MaxPods
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "500m", MemoryLimit: "1Gi", StorageLimit: "5Gi", MaxPods: 11})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "pod") {
		t.Fatalf("expected pod budget error, got %v", err)
	}

	// Blank or zero quotas cannot bypass team budget
	if err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "", MemoryLimit: "1Gi", StorageLimit: "5Gi", MaxPods: 2}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "cpu") {
		t.Fatalf("expected empty CPU quota to be rejected, got %v", err)
	}
	if err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "0", MemoryLimit: "1Gi", StorageLimit: "5Gi", MaxPods: 2}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "cpu") {
		t.Fatalf("expected zero CPU quota to be rejected, got %v", err)
	}
	if err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "500m", MemoryLimit: "", StorageLimit: "5Gi", MaxPods: 2}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "memory") {
		t.Fatalf("expected empty memory quota to be rejected, got %v", err)
	}
	if err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "500m", MemoryLimit: "1Gi", StorageLimit: "", MaxPods: 2}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "storage") {
		t.Fatalf("expected empty storage quota to be rejected, got %v", err)
	}
	if err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "500m", MemoryLimit: "1Gi", StorageLimit: "5Gi", MaxPods: 0}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "pod") {
		t.Fatalf("expected zero pod quota to be rejected, got %v", err)
	}

	// Team maxSpaces cap blocks new spaces once reached, while still allowing edits to existing spaces
	if err := st.CreateTeam(ctx, &store.Team{
		ID:    "capped",
		Name:  "Capped Team",
		Quota: store.ResourceQuotaSpec{MaxSpaces: 1},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSpace(ctx, &store.Space{ID: "sp-cap-1", ClusterID: "c1", TeamID: "capped", Name: "s1", Namespace: "cap-s1"}); err != nil {
		t.Fatal(err)
	}
	if err = srv.checkTeamQuotaBudget(ctx, "capped", "", store.ResourceQuotaSpec{}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "space count limit") {
		t.Fatalf("expected maxSpaces error, got %v", err)
	}
	if err = srv.checkTeamQuotaBudget(ctx, "capped", "sp-cap-1", store.ResourceQuotaSpec{}); err != nil {
		t.Fatalf("expected updating existing space within capped team to pass, got %v", err)
	}

	// Updating sp-1 excludes its own existing quota
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "sp-1", store.ResourceQuotaSpec{
		CPULimit:     "4",
		MemoryLimit:  "8Gi",
		StorageLimit: "40Gi",
		MaxPods:      20,
	})
	if err != nil {
		t.Fatalf("expected update excluding own space to pass, got %v", err)
	}

	// Team with empty/zero limits is unlimited
	if err := st.CreateTeam(ctx, &store.Team{ID: "open", Name: "Open Team"}); err != nil {
		t.Fatal(err)
	}
	if err := srv.checkTeamQuotaBudget(ctx, "open", "", store.ResourceQuotaSpec{
		CPULimit:     "100",
		MemoryLimit:  "256Gi",
		StorageLimit: "2Ti",
		MaxPods:      500,
	}); err != nil {
		t.Fatalf("expected unlimited team to pass, got %v", err)
	}
}
