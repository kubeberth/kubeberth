package helm

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFetchRepoIndexAndDownloadChart(t *testing.T) {
	payload := []byte("fake-tgz-bytes-for-digest-check")
	sum := sha256.Sum256(payload)
	digest := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/charts/index.yaml":
			fmt.Fprintf(w, `apiVersion: v1
entries:
  team-board:
    - name: team-board
      version: 0.1.0
      description: First release
      urls:
        - team-board-0.1.0.tgz
      digest: %s
    - name: team-board
      version: 0.2.0
      description: Second release
      urls:
        - team-board-0.2.0.tgz
      digest: sha256:%s
      annotations:
        kubeberth.io/display-name: Team Board
`, digest, digest)
		case "/charts/team-board-0.2.0.tgz":
			w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	idx, err := FetchRepoIndex(t.Context(), srv.URL+"/charts", "")
	if err != nil {
		t.Fatal(err)
	}
	entries := idx.Entries["team-board"]
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(entries))
	}
	if entries[0].Version != "0.2.0" || entries[1].Version != "0.1.0" {
		t.Fatalf("expected semver descending order, got %s then %s", entries[0].Version, entries[1].Version)
	}
	wantURL := srv.URL + "/charts/team-board-0.2.0.tgz"
	if entries[0].URLs[0] != wantURL {
		t.Fatalf("expected resolved URL %s, got %s", wantURL, entries[0].URLs[0])
	}
	if entries[0].Digest != digest {
		t.Fatalf("expected normalized digest %s, got %s", digest, entries[0].Digest)
	}

	got, err := DownloadRepoChart(t.Context(), entries[0].URLs[0], "", entries[0].Digest)
	if err != nil || string(got) != string(payload) {
		t.Fatalf("download verified chart failed: err=%v len=%d", err, len(got))
	}

	if _, err := DownloadRepoChart(t.Context(), entries[0].URLs[0], "", strings.Repeat("0", 64)); err == nil {
		t.Fatal("expected digest mismatch error")
	}
	if _, err := NormalizeRepoIndexURL("file:///etc/passwd"); err == nil {
		t.Fatal("expected non-http URL rejection")
	}
}
