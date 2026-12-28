package plugincenter

import (
	"strings"
	"testing"
)

func TestBuiltinPackagesSelfContained(t *testing.T) {
	entries := BuiltinEntries()
	if len(entries) < 2 {
		t.Fatalf("expected at least 2 embedded built-in packages, got %d", len(entries))
	}
	want := map[string]string{
		"envoy-gateway":  "0.1.2",
		"local-registry": "0.1.0",
	}
	for id, version := range want {
		pkg, ok, err := LoadBuiltinPackage(id)
		if err != nil || !ok {
			t.Fatalf("load builtin %s: ok=%v err=%v", id, ok, err)
		}
		if pkg.Entry.Version != version || !pkg.Entry.Builtin || pkg.Entry.Source != "builtin" || pkg.Entry.SHA256 == "" {
			t.Fatalf("unexpected builtin metadata for %s: %+v", id, pkg.Entry)
		}
		if len(pkg.Entry.Manifests) == 0 {
			t.Fatalf("builtin %s has no manifests", id)
		}
		for _, m := range pkg.Entry.Manifests {
			if m.URL != "" {
				t.Fatalf("builtin %s must not require remote manifest URL %s", id, m.URL)
			}
			if strings.TrimSpace(pkg.ManifestFiles[m.Path]) == "" {
				t.Fatalf("builtin %s missing embedded manifest %s", id, m.Path)
			}
		}
		if id == "envoy-gateway" {
			for _, img := range pkg.Entry.Images {
				if img.ChinaMirror != "" || img.GHCRMirror != "" || img.FallbackMirror != "" {
					t.Fatalf("envoy-gateway %s must not bundle fake/private mirrors: %+v", version, img)
				}
			}
			install := pkg.ManifestFiles["manifests/install.yaml"]
			if !strings.Contains(install, "envoyproxy/gateway:v1.10.1") || !strings.Contains(install, "safe-upgrades.gateway.networking.k8s.io") {
				t.Fatalf("envoy-gateway %s missing expected v1.10.1 or safe-upgrades content", version)
			}
		}
	}
}

func TestMergeCatalogWithBuiltins(t *testing.T) {
	// Offline / nil remote still surfaces built-ins (including any extra built-ins such as traefik).
	offline := MergeCatalogWithBuiltins(nil)
	if len(offline.Plugins) < 2 {
		t.Fatalf("expected built-ins when offline, got %d", len(offline.Plugins))
	}

	// Older remote envoy-gateway 0.1.1 must NOT replace embedded 0.1.2.
	remote := &PluginIndex{
		Plugins: []PluginCatalogEntry{
			{ID: "envoy-gateway", Name: "envoy-gateway", Version: "0.1.1", PackageURL: "https://example.invalid/old.tgz"},
			{ID: "custom-ext", Name: "custom-ext", Version: "1.0.0"},
		},
	}
	merged := MergeCatalogWithBuiltins(remote)
	var gotEnvoy, gotCustom *PluginCatalogEntry
	for i := range merged.Plugins {
		if merged.Plugins[i].ID == "envoy-gateway" {
			gotEnvoy = &merged.Plugins[i]
		}
		if merged.Plugins[i].ID == "custom-ext" {
			gotCustom = &merged.Plugins[i]
		}
	}
	if gotEnvoy == nil || !gotEnvoy.Builtin || gotEnvoy.Version != "0.1.2" {
		t.Fatalf("expected built-in envoy-gateway 0.1.2 to win over remote 0.1.1, got %+v", gotEnvoy)
	}
	if gotCustom == nil || gotCustom.Source != "remote" {
		t.Fatalf("expected remote custom-ext to be kept, got %+v", gotCustom)
	}

	// Strictly newer remote version supersedes built-in.
	newer := &PluginIndex{
		Plugins: []PluginCatalogEntry{
			{ID: "envoy-gateway", Name: "envoy-gateway", Version: "0.2.0", PackageURL: "https://example.invalid/new.tgz"},
		},
	}
	mergedNew := MergeCatalogWithBuiltins(newer)
	for _, p := range mergedNew.Plugins {
		if p.ID == "envoy-gateway" && (p.Version != "0.2.0" || p.Builtin) {
			t.Fatalf("expected newer remote 0.2.0 to supersede built-in, got %+v", p)
		}
	}
}
