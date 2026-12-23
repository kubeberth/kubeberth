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
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{CPULimit: "2"})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "cpu") {
		t.Fatalf("expected CPU budget error, got %v", err)
	}

	// Exceeds Memory
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{MemoryLimit: "5Gi"})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "memory") {
		t.Fatalf("expected memory budget error, got %v", err)
	}

	// Exceeds Storage
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{StorageLimit: "25Gi"})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "storage") {
		t.Fatalf("expected storage budget error, got %v", err)
	}

	// Exceeds MaxPods
	err = srv.checkTeamQuotaBudget(ctx, "alpha", "", store.ResourceQuotaSpec{MaxPods: 11})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "pod") {
		t.Fatalf("expected pod budget error, got %v", err)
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
