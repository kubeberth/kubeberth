package k8s

import (
	"maps"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestGrantOwner(t *testing.T) {
	const (
		grant    = "demo-grant-a-first"
		other    = "demo-grant-a-second"
		short    = "demogranta"
		ownerKey = "kubeberth.io/grant-id"
	)
	for _, tc := range []struct {
		name                string
		manager, label      string
		annotations         map[string]string
		deleting, wantOwned bool
	}{
		{"legacy labels only", "kubeberth", short, nil, false, true},
		{"preserve existing annotations", "kubeberth", short, map[string]string{"example.org/note": "keep"}, false, true},
		{"matching full ID", "kubeberth", short, map[string]string{ownerKey: grant}, false, true},
		{"same short label but different full ID", "kubeberth", short, map[string]string{ownerKey: other}, false, false},
		{"different short label", "kubeberth", "demograntb", map[string]string{ownerKey: grant}, false, false},
		{"externally managed", "external", short, map[string]string{ownerKey: grant}, false, false},
		{"deletion in progress", "kubeberth", short, map[string]string{ownerKey: grant}, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			meta := &metav1.ObjectMeta{
				Labels: map[string]string{
					"kubeberth.io/managed-by": tc.manager,
					"kubeberth.io/token":      tc.label,
				},
				Annotations: maps.Clone(tc.annotations),
			}
			if tc.deleting {
				now := metav1.Now()
				meta.DeletionTimestamp = &now
			}
			if got := grantOwnsRBAC(meta, grant); got != tc.wantOwned {
				t.Fatalf("grantOwnsRBAC = %t, want %t", got, tc.wantOwned)
			}
			if !tc.wantOwned {
				return
			}

			bindGrantOwner(meta, grant)
			want := make(map[string]string)
			maps.Copy(want, tc.annotations)
			want[ownerKey] = grant
			if !maps.Equal(meta.Annotations, want) {
				t.Fatal("binding must record the full grant ID and preserve existing annotations")
			}
			if !grantOwnsRBAC(meta, grant) || grantOwnsRBAC(meta, other) {
				t.Fatal("only the bound grant may own the object after refresh")
			}
		})
	}
}
