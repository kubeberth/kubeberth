package store_test

import (
	"errors"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func TestConcurrentGrantChanges(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		ctx := t.Context()
		grant := func(id string) *store.KubeconfigToken {
			return &store.KubeconfigToken{ID: id, MemberID: "owner", TeamID: "orders", ClusterID: "test", SpaceID: "dev", Namespace: "orders", Permissions: store.PermissionsFromPreset("deploy"), TokenHash: ext.HashToken(t.Name() + id)}
		}
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		original := grant("prior")
		must(w.CreateKubeconfigToken(ctx, original))
		// A failed insert must leave the original grant usable.
		collision := grant("duplicate")
		must(w.CreateKubeconfigToken(ctx, collision))
		if err := w.ReplaceKubeconfigToken(ctx, original, grant("duplicate")); err == nil {
			t.Fatal("accepted a duplicate")
		}
		check, err := r.GetKubeconfigToken(ctx, original.ID)
		must(err)
		if check.Revoked {
			t.Fatal("unsuccessful replacement revoked the active grant")
		}
		changed := grant("other")
		changed.Permissions = store.PermissionsFromPreset("edit")
		if err := r.ReplaceKubeconfigToken(ctx, original, changed); !errors.Is(err, store.ErrConflict) {
			t.Fatal("replacement must retain scope")
		}
		must(w.TouchKubeconfigToken(ctx, original.ID))
		first, second := grant("a"), grant("b")
		begin := make(chan struct{})
		results := make(chan error, 2)
		for _, op := range []struct {
			repo  store.Repository
			fresh *store.KubeconfigToken
		}{{w, first}, {r, second}} {
			go func() { <-begin; results <- op.repo.ReplaceKubeconfigToken(ctx, original, op.fresh) }()
		}
		close(begin)
		accepted := 0
		for i := 0; i < 2; i++ {
			err := <-results
			if err == nil {
				accepted++
			} else if !errors.Is(err, store.ErrConflict) {
				t.Fatal(err)
			}
		}
		if accepted != 1 {
			t.Fatalf("accepted %d rotations, want 1", accepted)
		}
		old, err := r.GetKubeconfigToken(ctx, original.ID)
		must(err)
		if !old.Revoked || old.LastUsedAt == nil {
			t.Fatal("old grant still active or last use lost")
		}
		grants, err := w.ListKubeconfigTokens(ctx, "owner", "dev")
		must(err)
		if len(grants) != 3 {
			t.Fatal("unexpected outstanding grants")
		}
		for _, row := range grants {
			if row.ID == "a" || row.ID == "b" {
				if row.Revoked || row.LastUsedAt != nil || row.CreatedAt.IsZero() {
					t.Fatal("invalid replacement")
				}
				if _, err = r.GetKubeconfigTokenByHash(ctx, grant(row.ID).TokenHash); err != nil {
					t.Fatal("new grant unusable")
				}
			}
		}
		// A stale permission snapshot must not be used to issue a replacement.
		must(w.UpdateKubeconfigTokenPermissions(ctx, "duplicate", store.PermissionsFromPreset("readonly")))
		if err = r.ReplaceKubeconfigToken(ctx, collision, grant("stale")); !errors.Is(err, store.ErrConflict) {
			t.Fatal("permissions restored from stale input")
		}
	})
}

func TestRevocationSurvivesActivity(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		ctx := t.Context()
		for i := 0; i < 8; i++ {
			id := string(rune('a' + i))
			grant := &store.KubeconfigToken{ID: id, MemberID: "owner", TeamID: "orders", ClusterID: "test", SpaceID: "dev", Namespace: "orders", TokenHash: ext.HashToken(t.Name() + id)}
			if err := w.CreateKubeconfigToken(ctx, grant); err != nil {
				t.Fatal(err)
			}
			start := make(chan struct{})
			done := make(chan error, 2)
			go func() { <-start; done <- w.TouchKubeconfigToken(ctx, id) }()
			go func() {
				<-start
				done <- r.UpdateKubeconfigTokenPermissions(ctx, id, store.PermissionsFromPreset("readonly"))
			}()
			close(start)
			if err := r.RevokeKubeconfigToken(ctx, id); err != nil {
				t.Fatal(err)
			}
			for j := 0; j < 2; j++ {
				if err := <-done; err != nil && !errors.Is(err, store.ErrConflict) {
					t.Fatal(err)
				}
			}
			g, err := w.GetKubeconfigToken(ctx, id)
			if err != nil || !g.Revoked {
				t.Fatal("revocation lost during concurrent access")
			}
			if err := w.TouchKubeconfigToken(ctx, id); !errors.Is(err, store.ErrConflict) {
				t.Fatal("inactive grant changed after revocation")
			}
			if err := w.RevokeKubeconfigToken(ctx, id); err != nil {
				t.Error("repeated revocation must be safe")
			}
		}
		cutoff := time.Now().Add(-time.Minute)
		g := &store.KubeconfigToken{ID: "time", ExpiresAt: &cutoff, MemberID: "owner", SpaceID: "dev", TokenHash: ext.HashToken(t.Name())}
		if err := r.CreateKubeconfigToken(ctx, g); err != nil {
			t.Fatal(err)
		}
		if err := w.UpdateKubeconfigTokenPermissions(ctx, g.ID, store.PermissionsFromPreset("edit")); !errors.Is(err, store.ErrConflict) {
			t.Fatal("expired grant permissions changed")
		}
	})
}
