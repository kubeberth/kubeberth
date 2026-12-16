package store_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

func TestPureGoSQLitePersistence(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "kubeberth.db")

	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if st.DriverName() != "sqlite" {
		t.Fatalf("expected sqlite driver, got %s", st.DriverName())
	}

	if err := st.CreateTeam(ctx, &store.Team{ID: "t1", Name: "AI组", ApproverName: "张工", ApproverContact: "飞书 @zhang"}); err != nil {
		t.Fatalf("create team: %v", err)
	}
	if err := st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg1", Name: "阿里云ACR", Provider: "acr", URL: "registry.cn-hangzhou.aliyuncs.com", Username: "u", Password: "p"}); err != nil {
		t.Fatalf("create registry: %v", err)
	}
	if err := st.CreateSpace(ctx, &store.Space{ID: "sp1", ClusterID: "host", TeamID: "t1", Name: "demo", Namespace: "dev-demo", Frozen: true}); err != nil {
		t.Fatalf("create space: %v", err)
	}
	if err := st.CreateSpaceSnapshot(ctx, &store.SpaceSnapshot{ID: "snap1", SpaceID: "sp1", Label: "v1", ResourceCount: 3, ManifestYAML: "kind: Deployment"}); err != nil {
		t.Fatalf("create snapshot: %v", err)
	}
	for i := 0; i < 5; i++ {
		if err := st.RecordAuditEvent(ctx, &store.AuditEvent{ClusterID: "host", SpaceID: "sp1", Username: "pm", Verb: "create", Resource: "pods"}); err != nil {
			t.Fatalf("record audit: %v", err)
		}
	}
	_ = st.Close()

	// Reopen SQLite file and verify full persistence!
	st2, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer st2.Close()

	sp, err := st2.GetSpace(ctx, "sp1")
	if err != nil || !sp.Frozen {
		t.Fatalf("expected persisted frozen space, got %+v err=%v", sp, err)
	}
	snap, err := st2.GetSpaceSnapshot(ctx, "snap1")
	if err != nil || snap.ManifestYAML != "kind: Deployment" {
		t.Fatalf("expected persisted snapshot manifest, got %+v err=%v", snap, err)
	}
	reg, err := st2.GetRegistry(ctx, "reg1")
	if err != nil || reg.Password != "p" || !reg.HasAuth {
		t.Fatalf("expected persisted registry credentials, got %+v err=%v", reg, err)
	}
	audits, err := st2.ListAuditEvents(ctx, store.AuditFilter{SpaceID: "sp1", Limit: 50})
	if err != nil || len(audits) != 5 {
		t.Fatalf("expected 5 persisted audit events, got %d err=%v", len(audits), err)
	}
}
