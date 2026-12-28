package store

import (
	"context"
	"strings"
	"testing"
)

func TestResolveBuildSource(t *testing.T) {
	bound := &Space{
		SourceRef:    "https://git.example.com/org/app.git",
		SourceBranch: "release/v2",
	}

	// 1. Omit both -> inherit bound repo and branch.
	u, ref, err := ResolveBuildSource(bound, "", "")
	if err != nil || u != bound.SourceRef || ref != "release/v2" {
		t.Fatalf("omit both: got (%q, %q, %v)", u, ref, err)
	}

	// 2. Explicit same repo (scheme case difference) + omit ref -> inherit bound branch.
	u, ref, err = ResolveBuildSource(bound, "HTTPS://git.example.com/org/app.git", "")
	if err != nil || u != bound.SourceRef || ref != "release/v2" {
		t.Fatalf("same repo: got (%q, %q, %v)", u, ref, err)
	}

	// 3. Explicit different repo + omit ref -> do NOT inherit bound branch, default to main.
	u, ref, err = ResolveBuildSource(bound, "https://git.example.com/other/repo.git", "")
	if err != nil || u != "https://git.example.com/other/repo.git" || ref != "main" {
		t.Fatalf("different repo: got (%q, %q, %v)", u, ref, err)
	}

	// 4. Explicit override branch -> respected.
	u, ref, err = ResolveBuildSource(bound, "", "feat/kb14")
	if err != nil || u != bound.SourceRef || ref != "feat/kb14" {
		t.Fatalf("explicit ref: got (%q, %q, %v)", u, ref, err)
	}

	// 5. Reject credentials without echoing secret.
	secret := "glpat-super-secret-token"
	if _, _, err := ResolveBuildSource(bound, "https://oauth2:"+secret+"@git.example.com/org/app.git", ""); err == nil || strings.Contains(err.Error(), secret) {
		t.Fatalf("expected safe credential rejection, got %v", err)
	}

	// 6. Invalid legacy bound data fails safely when reused.
	badBound := &Space{SourceRef: "https://user:" + secret + "@git.example.com/org/app.git", SourceBranch: "main"}
	if _, _, err := ResolveBuildSource(badBound, "", ""); err == nil || strings.Contains(err.Error(), secret) {
		t.Fatalf("expected safe rejection of invalid legacy bound sourceRef, got %v", err)
	}

	// 7. Unbound space requires gitUrl.
	if _, _, err := ResolveBuildSource(&Space{}, "", ""); err != ErrBuildSourceRequired {
		t.Fatalf("expected ErrBuildSourceRequired, got %v", err)
	}
}

func TestResolveBuildRegistryPrefix(t *testing.T) {
	ctx := context.Background()
	st := NewMemoryStore()
	_ = st.CreateRegistry(ctx, &RegistryConfig{
		ID:              "reg-1",
		Name:            "Harbor",
		URL:             "harbor.example.com/",
		NamespacePrefix: "/team-a/",
	})

	// Valid registryId resolves from store.
	reg, prefix, err := ResolveBuildRegistryPrefix(ctx, st, &Space{RegistryID: "reg-1", RegistryURL: "stale.example.com/old"})
	if err != nil || reg == nil || prefix != "harbor.example.com/team-a" {
		t.Fatalf("valid registryId: got reg=%v prefix=%q err=%v", reg, prefix, err)
	}

	// Missing registryId must fail instead of falling back to stale RegistryURL.
	if _, _, err := ResolveBuildRegistryPrefix(ctx, st, &Space{RegistryID: "reg-deleted", RegistryURL: "stale.example.com/old"}); err == nil {
		t.Fatal("expected error for missing bound registryId")
	}

	// Empty registryId keeps compatibility with direct RegistryURL (including https:// scheme).
	reg, prefix, err = ResolveBuildRegistryPrefix(ctx, st, &Space{RegistryURL: "https://direct.example.com:8443/ns/"})
	if err != nil || reg != nil || prefix != "direct.example.com:8443/ns" {
		t.Fatalf("direct https RegistryURL: got reg=%v prefix=%q err=%v", reg, prefix, err)
	}
	// Registry with http:// scheme strips scheme cleanly and keeps host:port/path.
	_ = st.CreateRegistry(ctx, &RegistryConfig{
		ID:              "reg-https",
		Name:            "HTTPS Harbor",
		URL:             "https://harbor.example.com:5000/base/",
		NamespacePrefix: "/team-a/",
	})
	reg, prefix, err = ResolveBuildRegistryPrefix(ctx, st, &Space{RegistryID: "reg-https"})
	if err != nil || reg == nil || prefix != "harbor.example.com:5000/base/team-a" {
		t.Fatalf("scheme registryId: got reg=%v prefix=%q err=%v", reg, prefix, err)
	}
	// Invalid registry URLs (credentials, query, fragment, unsupported scheme, traversal) fail safely without echoing.
	for _, badURL := range []string{
		"https://u:topsecret@harbor.example.com/team-a",
		"https://harbor.example.com/team-a?tok=topsecret",
		"https://harbor.example.com/team-a#topsecret",
		"ftp://harbor.example.com/team-a",
		"harbor.example.com/team-a/../team-b",
	} {
		if _, _, err := ResolveBuildRegistryPrefix(ctx, st, &Space{RegistryURL: badURL}); err == nil || strings.Contains(err.Error(), "topsecret") {
			t.Fatalf("expected safe rejection for bad registry URL %q, got %v", badURL, err)
		}
	}
}

func TestValidateBuildImageTagAndTargetImage(t *testing.T) {
	for _, good := range []string{"", "v1.0.0", "20261227-120000", "sha_abc.1"} {
		if _, err := ValidateBuildImageTag(good); err != nil {
			t.Fatalf("expected valid tag %q, got %v", good, err)
		}
	}
	for _, bad := range []string{"v1/evil", "v1@sha256:abc", "v1:latest", "v1?tok=secret", "bad tag", ".hidden", "-dash"} {
		if _, err := ValidateBuildImageTag(bad); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatalf("expected safe rejection for tag %q, got %v", bad, err)
		}
	}

	// Valid under bound prefix (including host:port).
	if got, err := ValidateBuildTargetImage("harbor.example.com:5000/team-1/app:v1", "harbor.example.com:5000/team-1"); err != nil || got != "harbor.example.com:5000/team-1/app:v1" {
		t.Fatalf("expected valid targetImage under port prefix, got (%q, %v)", got, err)
	}
	// Legacy bound prefix with scheme still enforces boundary.
	if _, err := ValidateBuildTargetImage("harbor.example.com/team-1/sub/app:v2", "https://harbor.example.com/team-1/"); err != nil {
		t.Fatalf("expected valid nested targetImage under legacy scheme prefix, got %v", err)
	}
	// Unbound allows normal manual image reference.
	if _, err := ValidateBuildTargetImage("docker.io/library/app:v1", ""); err != nil {
		t.Fatalf("expected valid unbound targetImage, got %v", err)
	}
	// Prefix confusion, host confusion, traversal, credentials, query/fragment rejected without echoing.
	for _, bad := range []string{
		"harbor.example.com/team-1-evil/app:v1",
		"harbor.example.com.evil.com/team-1/app:v1",
		"harbor.example.com/team-1/../team-2/app:v1",
		"user:topsecret@harbor.example.com/team-1/app:v1",
		"harbor.example.com/team-1/app:v1?x=topsecret",
		"https://harbor.example.com/team-1/app:v1",
		"harbor.example.com/team-1/app:bad/tag",
	} {
		if _, err := ValidateBuildTargetImage(bad, "harbor.example.com/team-1"); err == nil || strings.Contains(err.Error(), "topsecret") {
			t.Fatalf("expected safe rejection for targetImage %q, got %v", bad, err)
		}
	}
}
