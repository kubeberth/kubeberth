package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateSourceRef(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   ", ""},
		{"https://github.com/org/repo.git", "https://github.com/org/repo.git"},
		{"HTTPS://git.example.com:8443/team/service", "https://git.example.com:8443/team/service"},
	}
	for _, tc := range valid {
		got, err := ValidateSourceRef(tc.in)
		if err != nil {
			t.Fatalf("ValidateSourceRef(%q) unexpected error: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("ValidateSourceRef(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	secret := "super-secret-token-value"
	invalid := []string{
		"http://github.com/org/repo.git",
		"git@github.com:org/repo.git",
		"ssh://git@github.com/org/repo.git",
		"https://user:" + secret + "@github.com/org/repo.git",
		"https://" + secret + "@github.com/org/repo.git",
		"https://github.com/org/repo.git?token=" + secret,
		"https://github.com/org/repo.git#" + secret,
		"https://github.com/org/repo.git\nX-Injected: 1",
		"\nhttps://github.com/org/repo.git",
		"https://github.com/org/repo.git\r\n",
		"https://github.com/org/repo%0a.git",
		"https://github.com/org/repo%0d%0a.git",
		"https://github.com/org/repo%00.git",
		"https://github.com/org/repo%7f.git",
		"https://github.com/org/repo.git\x00",
		"https://github.com/org/repo with space",
		"https://github.com/",
		"https://github.com/../secret",
		"https://.github.com/org/repo",
		"https://github.com/org/repo`id`",
		"https://github.com/org/repo\"onload",
		"https://github.com/" + strings.Repeat("a", 520),
	}
	for _, in := range invalid {
		if _, err := ValidateSourceRef(in); err == nil {
			t.Fatalf("ValidateSourceRef(%q) expected error, got nil", in)
		} else if strings.Contains(err.Error(), secret) {
			t.Fatalf("ValidateSourceRef error leaked secret value")
		}
	}
}

func TestValidateSourceBranch(t *testing.T) {
	valid := []string{"", "main", "release/v1.2.3", "feat_repo-guide", "hotfix/2026-12"}
	for _, in := range valid {
		got, err := ValidateSourceBranch(in)
		if err != nil {
			t.Fatalf("ValidateSourceBranch(%q) unexpected error: %v", in, err)
		}
		if got != strings.TrimSpace(in) {
			t.Fatalf("ValidateSourceBranch(%q) = %q", in, got)
		}
	}

	invalid := []string{
		"main branch",
		"main\nrm -rf /",
		"\nmain",
		"main\r\n",
		"main%0a",
		"main%0d",
		"main%00",
		"main%7f",
		"main\x00",
		"-flag",
		"/leading",
		"trailing/",
		".hidden",
		"foo.lock",
		"a..b",
		"a//b",
		"a@{0}",
		"a:b",
		"a?b",
		"a*b",
		"a[b]",
		"a~1",
		"a^1",
		"a;whoami",
		"a|cat",
		"a$HOME",
		"user@host",
		strings.Repeat("b", 129),
	}
	for _, in := range invalid {
		if _, err := ValidateSourceBranch(in); err == nil {
			t.Fatalf("ValidateSourceBranch(%q) expected error, got nil", in)
		}
	}
}

func TestSafeSourceRepoForDisplay(t *testing.T) {
	url, br := SafeSourceRepoForDisplay("https://user:pass@github.com/org/repo.git", "main")
	if url != "" || br != "" {
		t.Fatalf("expected credential-bearing repo to be suppressed, got %q / %q", url, br)
	}
	url, br = SafeSourceRepoForDisplay("https://github.com/org/repo.git", "bad branch;id")
	if url != "https://github.com/org/repo.git" || br != "" {
		t.Fatalf("expected valid url and cleared unsafe branch, got %q / %q", url, br)
	}
}

func TestSQLStorePersistsSourceBranchAndBackwardCompat(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "kb.db")
	st, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite store: %v", err)
	}
	defer st.Close()

	// New space with source repo and branch
	if err := st.CreateSpace(ctx, &Space{
		ID:           "sp-repo",
		ClusterID:    "host",
		TeamID:       "t1",
		Name:         "api",
		Namespace:    "dev-api",
		SourceRef:    "https://github.com/example/api.git",
		SourceBranch: "develop",
	}); err != nil {
		t.Fatalf("create space with repo: %v", err)
	}
	// Legacy-like space without repo/branch
	if err := st.CreateSpace(ctx, &Space{
		ID:        "sp-legacy",
		ClusterID: "host",
		TeamID:    "t1",
		Name:      "legacy",
		Namespace: "dev-legacy",
	}); err != nil {
		t.Fatalf("create legacy space: %v", err)
	}

	got, err := st.GetSpace(ctx, "sp-repo")
	if err != nil {
		t.Fatalf("get sp-repo: %v", err)
	}
	if got.SourceRef != "https://github.com/example/api.git" || got.SourceBranch != "develop" {
		t.Fatalf("unexpected repo metadata: %q / %q", got.SourceRef, got.SourceBranch)
	}

	legacy, err := st.GetSpace(ctx, "sp-legacy")
	if err != nil {
		t.Fatalf("get sp-legacy: %v", err)
	}
	if legacy.SourceRef != "" || legacy.SourceBranch != "" {
		t.Fatalf("expected empty repo metadata for legacy space, got %q / %q", legacy.SourceRef, legacy.SourceBranch)
	}
}
