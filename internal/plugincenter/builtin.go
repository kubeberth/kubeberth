package plugincenter

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"sync"

	"github.com/Masterminds/semver/v3"
)

// Bundled Envoy Gateway package metadata. The embedded 0.1.2 tarball packages
// Envoy Gateway controller v1.10.1 and matched Gateway API v1.6.1 CRDs (including
// safe-upgrades admission policy/binding). Official compatibility covers up to
// Gateway API v1.6.1; clusters running v1.7+ are blocked before any write.
const (
	BuiltinEnvoyGatewayPackageVersion = "0.1.2"
	BuiltinEnvoyControllerVersion     = "v1.10.1"
	BuiltinEnvoyGatewayAPIVersion     = "v1.6.1"
)

//go:embed builtin/*.tgz
var builtinFS embed.FS

type builtinAsset struct {
	entry PluginCatalogEntry
	raw   []byte
}

var (
	builtinOnce   sync.Once
	builtinAssets []builtinAsset
	builtinErr    error
)

func initBuiltins() {
	builtinOnce.Do(func() {
		entries, err := fs.Glob(builtinFS, "builtin/*.tgz")
		if err != nil {
			builtinErr = err
			return
		}
		sort.Strings(entries)
		for _, p := range entries {
			raw, err := builtinFS.ReadFile(p)
			if err != nil {
				builtinErr = fmt.Errorf("read embedded plugin %s: %w", p, err)
				return
			}
			parsed, err := ParseTGZ(raw)
			if err != nil {
				builtinErr = fmt.Errorf("parse embedded plugin %s: %w", p, err)
				return
			}
			sum := sha256.Sum256(raw)
			entry := parsed.Entry
			entry.SHA256 = hex.EncodeToString(sum[:])
			entry.SizeBytes = int64(len(raw))
			entry.Builtin = true
			entry.Source = "builtin"
			builtinAssets = append(builtinAssets, builtinAsset{entry: entry, raw: raw})
		}
	})
}

// BuiltinEntries returns metadata for all cluster components embedded directly
// inside the KubeBerth binary (zero external storage or download needed).
func BuiltinEntries() []PluginCatalogEntry {
	initBuiltins()
	if builtinErr != nil {
		return nil
	}
	out := make([]PluginCatalogEntry, 0, len(builtinAssets))
	for _, a := range builtinAssets {
		out = append(out, a.entry)
	}
	return out
}

// LoadBuiltinPackage parses and returns an embedded plugin package by ID or name.
func LoadBuiltinPackage(id string) (*ParsedPackage, bool, error) {
	initBuiltins()
	if builtinErr != nil {
		return nil, false, builtinErr
	}
	want := strings.TrimSpace(id)
	for _, a := range builtinAssets {
		if a.entry.ID == want || a.entry.Name == want {
			parsed, err := ParseTGZ(a.raw)
			if err != nil {
				return nil, true, err
			}
			parsed.Entry.SHA256 = a.entry.SHA256
			parsed.Entry.SizeBytes = a.entry.SizeBytes
			parsed.Entry.Builtin = true
			parsed.Entry.Source = "builtin"
			return parsed, true, nil
		}
	}
	return nil, false, nil
}

// MergeCatalogWithBuiltins combines embedded offline packages with an optional
// remote catalog index. Built-ins always remain available even when offline, and
// a remote entry only supersedes a built-in when its SemVer is strictly newer.
func MergeCatalogWithBuiltins(remote *PluginIndex) *PluginIndex {
	merged := &PluginIndex{
		APIVersion: "kubeberth.io/v1alpha1",
		Repository: "https://github.com/kubeberth/plugins",
		Plugins:    []PluginCatalogEntry{},
	}
	if remote != nil {
		if remote.APIVersion != "" {
			merged.APIVersion = remote.APIVersion
		}
		if remote.GeneratedAt != "" {
			merged.GeneratedAt = remote.GeneratedAt
		}
		if remote.Repository != "" {
			merged.Repository = remote.Repository
		}
	}

	builtins := BuiltinEntries()
	builtinByID := make(map[string]PluginCatalogEntry, len(builtins))
	for _, b := range builtins {
		builtinByID[b.ID] = b
	}

	remoteWins := map[string]bool{}
	var extras []PluginCatalogEntry
	if remote != nil {
		for _, entry := range remote.Plugins {
			if entry.Source == "" {
				entry.Source = "remote"
			}
			if b, ok := builtinByID[entry.ID]; ok {
				if isNewerSemver(entry.Version, b.Version) {
					remoteWins[entry.ID] = true
					extras = append(extras, entry)
				}
				continue
			}
			extras = append(extras, entry)
		}
	}

	for _, b := range builtins {
		if !remoteWins[b.ID] {
			merged.Plugins = append(merged.Plugins, b)
		}
	}
	merged.Plugins = append(merged.Plugins, extras...)
	return merged
}

func isNewerSemver(candidate, baseline string) bool {
	cand, err1 := semver.NewVersion(strings.TrimPrefix(strings.TrimSpace(candidate), "v"))
	base, err2 := semver.NewVersion(strings.TrimPrefix(strings.TrimSpace(baseline), "v"))
	if err1 != nil || err2 != nil {
		return false
	}
	return cand.GreaterThan(base)
}
