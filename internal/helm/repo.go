package helm

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"
	"sigs.k8s.io/yaml"
)

const maxRepoIndexBytes = 8 << 20

// RepoChartEntry represents a single chart version in a standard Helm repository index.yaml.
type RepoChartEntry struct {
	Name        string            `json:"name" yaml:"name"`
	Version     string            `json:"version" yaml:"version"`
	AppVersion  string            `json:"appVersion,omitempty" yaml:"appVersion,omitempty"`
	Description string            `json:"description,omitempty" yaml:"description,omitempty"`
	Home        string            `json:"home,omitempty" yaml:"home,omitempty"`
	Icon        string            `json:"icon,omitempty" yaml:"icon,omitempty"`
	Keywords    []string          `json:"keywords,omitempty" yaml:"keywords,omitempty"`
	URLs        []string          `json:"urls" yaml:"urls"`
	Digest      string            `json:"digest,omitempty" yaml:"digest,omitempty"`
	Created     string            `json:"created,omitempty" yaml:"created,omitempty"`
	Deprecated  bool              `json:"deprecated,omitempty" yaml:"deprecated,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty" yaml:"annotations,omitempty"`
}

// RepoIndex models a standard Helm repository index.yaml (v1).
type RepoIndex struct {
	APIVersion string                      `json:"apiVersion" yaml:"apiVersion"`
	Generated  string                      `json:"generated,omitempty" yaml:"generated,omitempty"`
	Entries    map[string][]RepoChartEntry `json:"entries" yaml:"entries"`
}

// NormalizeRepoIndexURL validates an HTTP(S) Helm repository URL and ensures it
// points to an index.yaml document.
func NormalizeRepoIndexURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("repository URL must be a valid http:// or https:// address")
	}
	u.Fragment = ""
	lowPath := strings.ToLower(u.Path)
	if !strings.HasSuffix(lowPath, ".yaml") && !strings.HasSuffix(lowPath, ".yml") {
		if u.Path == "" || u.Path == "/" {
			u.Path = "/index.yaml"
		} else {
			u.Path = strings.TrimRight(u.Path, "/") + "/index.yaml"
		}
	}
	return u.String(), nil
}

// FetchRepoIndex fetches and parses a standard Helm repository index.yaml,
// resolving relative chart URLs against the index location.
func FetchRepoIndex(ctx context.Context, rawURL, authToken string) (*RepoIndex, error) {
	indexURL, err := NormalizeRepoIndexURL(rawURL)
	if err != nil {
		return nil, err
	}
	base, err := url.Parse(indexURL)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, indexURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/x-yaml, text/yaml, application/yaml, text/plain, */*")
	if tok := strings.TrimSpace(authToken); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch repo index: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("repo index returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRepoIndexBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxRepoIndexBytes {
		return nil, errors.New("repo index exceeds 8 MiB limit")
	}

	var idx RepoIndex
	if err := yaml.Unmarshal(body, &idx); err != nil {
		return nil, fmt.Errorf("decode Helm index.yaml: %w", err)
	}
	if idx.Entries == nil {
		idx.Entries = map[string][]RepoChartEntry{}
	}

	for chartName, versions := range idx.Entries {
		cleaned := make([]RepoChartEntry, 0, len(versions))
		for _, v := range versions {
			if v.Deprecated || len(v.URLs) == 0 {
				continue
			}
			if v.Name == "" {
				v.Name = chartName
			}
			resolved := make([]string, 0, len(v.URLs))
			for _, uStr := range v.URLs {
				ref, err := url.Parse(strings.TrimSpace(uStr))
				if err != nil {
					continue
				}
				full := base.ResolveReference(ref)
				if full.Scheme != "http" && full.Scheme != "https" {
					continue
				}
				resolved = append(resolved, full.String())
			}
			if len(resolved) == 0 {
				continue
			}
			v.URLs = resolved
			v.Digest = strings.TrimPrefix(strings.TrimSpace(v.Digest), "sha256:")
			cleaned = append(cleaned, v)
		}
		sort.Slice(cleaned, func(i, j int) bool {
			vi, ei := semver.NewVersion(strings.TrimPrefix(cleaned[i].Version, "v"))
			vj, ej := semver.NewVersion(strings.TrimPrefix(cleaned[j].Version, "v"))
			if ei == nil && ej == nil && !vi.Equal(vj) {
				return vi.GreaterThan(vj)
			}
			return cleaned[i].Version > cleaned[j].Version
		})
		idx.Entries[chartName] = cleaned
	}
	return &idx, nil
}

// DownloadRepoChart downloads a Helm chart archive (.tgz) from an HTTP(S) URL
// up to MaxMarketChartBytes and verifies its SHA-256 digest when supplied.
func DownloadRepoChart(ctx context.Context, rawURL, authToken, expectedSHA256 string) ([]byte, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("chart URL must be a valid http:// or https:// address")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	if tok := strings.TrimSpace(authToken); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("download chart: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("download chart returned HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxMarketChartBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || len(data) > MaxMarketChartBytes {
		return nil, errors.New("downloaded chart is empty or exceeds 16 MiB limit")
	}
	want := strings.TrimPrefix(strings.TrimSpace(expectedSHA256), "sha256:")
	if want != "" {
		sum := sha256.Sum256(data)
		got := hex.EncodeToString(sum[:])
		if !strings.EqualFold(got, want) {
			return nil, fmt.Errorf("chart sha256 mismatch: expected %s, got %s", want, got)
		}
	}
	return data, nil
}
