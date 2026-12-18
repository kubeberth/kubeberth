package k8s

import (
	"context"
	"github.com/kubeberth/kubeberth/internal/store"
	"testing"
)

func TestRestoreRejectsEmptyAndForeignSnapshots(t *testing.T) {
	const valid = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n  namespace: demo\n"
	for _, manifest := range []string{"", "  \n", "---", "kind: Unknown", valid + "\n---\nkind: Unexpected", valid + "\n---\n" + valid} {
		if _, err := SnapshotObjects("demo", manifest); err == nil {
			t.Errorf("invalid snapshot accepted %q", manifest)
		}
	}
	if _, err := SnapshotObjects("other", valid); err == nil {
		t.Error("cross-namespace snapshot accepted")
	}
	if objects, err := SnapshotObjects("demo", valid); err != nil || len(objects) != 1 || objects[0] != "ConfigMap/sample" {
		t.Fatalf("unexpected objects: %v %v", objects, err)
	}
	if n, err := (*Manager)(nil).RollbackSpaceSnapshot(context.Background(), &store.Cluster{}, "demo", ""); err == nil || n != 0 {
		t.Fatal("empty restore succeeded")
	}
}
