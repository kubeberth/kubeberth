package store

import (
	"context"
	"testing"
)

func TestProductionSources(t *testing.T) {
	ctx := context.Background()
	repo := NewMemoryStore()
	defer repo.Close()
	c := &Cluster{ID: "c", Env: "dev"}
	sp := &Space{ID: "real", ClusterID: c.ID, Name: "prod", Namespace: "prod", Frozen: true}
	assert := func(want int) {
		t.Helper()
		reasons, err := ProductionReasons(ctx, repo, c, sp)
		if err != nil || len(reasons) != want {
			t.Fatalf("want %d protection reasons, got %v %v", want, reasons, err)
		}
	}
	assert(0) // names and the optional lock are independent of environment classification
	sp.Environment = "prod"
	assert(1)
	c.Env = "PROD"
	assert(2)
	if err := repo.CreateReleaseTrack(ctx, &ReleaseTrack{ID: "t", ProdSpaceID: sp.ID}); err != nil {
		t.Fatal(err)
	}
	assert(3)
	sp.Environment = "test"
	c.Env = "dev"
	assert(1)
	if err := repo.DeleteReleaseTrack(ctx, "t"); err != nil {
		t.Fatal(err)
	}
	assert(0)
	if _, err := ProductionReasons(ctx, repo, &Cluster{ID: "other"}, sp); err == nil {
		t.Fatal("mismatched target was trusted")
	}
	c.Env = "production"
	assert(1)
}
