package k8s

import (
	"strings"
	"testing"
)

func TestReleasedImageReference(t *testing.T) {
	const nginx = "nginx:1.27"
	const repo = "registry.example:5000/a/app"
	const tagged = repo + ":stable"
	digest := "sha256:" + strings.Repeat("0123456789abcdef", 4)
	nginxID := "docker-pullable://docker.io/library/nginx@" + digest

	for _, tc := range []struct {
		name, specImage, imageID, want string
	}{
		{"Docker Hub shorthand", nginx, nginxID, "nginx@" + digest},
		{"registry with port", tagged, repo + "@" + digest, repo + "@" + digest},
		{"bare digest", nginx, digest, ""},
		{"containerd digest", nginx, "containerd://" + digest, ""},
		{"different repository", tagged, "registry.example:5000/b/app@" + digest, ""},
		{"different registry port", tagged, "registry.example:5001/a/app@" + digest, ""},
		{"short digest", tagged, repo + "@" + digest[:len(digest)-1], ""},
		{"long digest", tagged, repo + "@" + digest + "0", ""},
		{"non-hexadecimal digest", tagged, repo + "@sha256:" + strings.Repeat("a", 63) + "g", ""},
		{"already pinned", repo + "@" + digest, repo + "@" + digest, ""},
		{"empty spec", "", nginxID, ""},
		{"empty image ID", nginx, "", ""},
		{"empty inputs", "", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := releasedImageReference(tc.specImage, tc.imageID); got != tc.want {
				t.Errorf("releasedImageReference(%q, %q) = %q, want %q", tc.specImage, tc.imageID, got, tc.want)
			}
		})
	}
}
