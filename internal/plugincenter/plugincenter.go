package plugincenter

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"sigs.k8s.io/yaml"
)

const DefaultIndexURL = "https://kubeberth.github.io/plugins/index.json"

type PluginImageSpec struct {
	Name           string `json:"name" yaml:"name"`
	Upstream       string `json:"upstream" yaml:"upstream"`
	GHCRMirror     string `json:"ghcrMirror,omitempty" yaml:"ghcrMirror,omitempty"`
	ChinaMirror    string `json:"chinaMirror,omitempty" yaml:"chinaMirror,omitempty"`
	FallbackMirror string `json:"fallbackMirror,omitempty" yaml:"fallbackMirror,omitempty"`
}

type PluginManifestRef struct {
	Path     string `json:"path,omitempty" yaml:"path,omitempty"`
	URL      string `json:"url,omitempty" yaml:"url,omitempty"`
	Optional bool   `json:"optional,omitempty" yaml:"optional,omitempty"`
}

type PluginConfigField struct {
	Key      string   `json:"key" yaml:"key"`
	Label    string   `json:"label" yaml:"label"`
	LabelZh  string   `json:"labelZh,omitempty" yaml:"labelZh,omitempty"`
	Type     string   `json:"type" yaml:"type"` // string | number | boolean | select | secret
	Options  []string `json:"options,omitempty" yaml:"options,omitempty"`
	Default  any      `json:"default,omitempty" yaml:"default,omitempty"`
	Required bool     `json:"required,omitempty" yaml:"required,omitempty"`
}

type PluginCatalogEntry struct {
	ID              string               `json:"id"`
	Name            string               `json:"name"`
	DisplayName     string               `json:"displayName"`
	DisplayNameZh   string               `json:"displayNameZh,omitempty"`
	Version         string               `json:"version"`
	Category        string               `json:"category"`
	License         string               `json:"license,omitempty"`
	Homepage        string               `json:"homepage,omitempty"`
	Description     string               `json:"description"`
	DescriptionZh   string               `json:"descriptionZh,omitempty"`
	Type            string               `json:"type"`
	DisplayTier     string               `json:"displayTier"`
	GatewayKind     string               `json:"gatewayKind,omitempty"`
	InstallMode     string               `json:"installMode"` // k8s-manifest | builtin-capability | webhook-config
	TargetNamespace string               `json:"targetNamespace,omitempty"`
	UISlots         []string             `json:"uiSlots,omitempty"`
	Capabilities    []string             `json:"capabilities,omitempty"`
	AITools         []store.PluginAITool `json:"aiTools,omitempty"`
	Images          []PluginImageSpec    `json:"images,omitempty"`
	Manifests       []PluginManifestRef  `json:"manifests,omitempty"`
	ConfigSchema    []PluginConfigField  `json:"configSchema,omitempty"`
	PackageURL      string               `json:"packageUrl,omitempty"`
	SHA256          string               `json:"sha256,omitempty"`
	SizeBytes       int64                `json:"sizeBytes,omitempty"`
	Builtin         bool                 `json:"builtin,omitempty"`
	Source          string               `json:"source,omitempty"`
}

type PluginIndex struct {
	APIVersion  string               `json:"apiVersion"`
	GeneratedAt string               `json:"generatedAt"`
	Repository  string               `json:"repository"`
	Plugins     []PluginCatalogEntry `json:"plugins"`
}

type PluginPackageYAML struct {
	APIVersion string `json:"apiVersion" yaml:"apiVersion"`
	Kind       string `json:"kind" yaml:"kind"`
	Metadata   struct {
		ID            string `json:"id" yaml:"id"`
		Name          string `json:"name" yaml:"name"`
		DisplayName   string `json:"displayName" yaml:"displayName"`
		DisplayNameZh string `json:"displayNameZh,omitempty" yaml:"displayNameZh,omitempty"`
		Version       string `json:"version" yaml:"version"`
		Category      string `json:"category" yaml:"category"`
		License       string `json:"license,omitempty" yaml:"license,omitempty"`
		Homepage      string `json:"homepage,omitempty" yaml:"homepage,omitempty"`
		Description   string `json:"description" yaml:"description"`
		DescriptionZh string `json:"descriptionZh,omitempty" yaml:"descriptionZh,omitempty"`
	} `json:"metadata" yaml:"metadata"`
	Spec struct {
		Type            string               `json:"type" yaml:"type"`
		DisplayTier     string               `json:"displayTier" yaml:"displayTier"`
		GatewayKind     string               `json:"gatewayKind,omitempty" yaml:"gatewayKind,omitempty"`
		InstallMode     string               `json:"installMode" yaml:"installMode"`
		TargetNamespace string               `json:"targetNamespace,omitempty" yaml:"targetNamespace,omitempty"`
		UISlots         []string             `json:"uiSlots,omitempty" yaml:"uiSlots,omitempty"`
		Capabilities    []string             `json:"capabilities,omitempty" yaml:"capabilities,omitempty"`
		AITools         []store.PluginAITool `json:"aiTools,omitempty" yaml:"aiTools,omitempty"`
		Images          []PluginImageSpec    `json:"images,omitempty" yaml:"images,omitempty"`
		Manifests       []PluginManifestRef  `json:"manifests,omitempty" yaml:"manifests,omitempty"`
		ConfigSchema    []PluginConfigField  `json:"configSchema,omitempty" yaml:"configSchema,omitempty"`
	} `json:"spec" yaml:"spec"`
}

type ParsedPackage struct {
	Entry         PluginCatalogEntry
	ManifestFiles map[string]string // relative path e.g. "manifests/install.yaml" -> content
	Readme        string
}

type CatalogSourceConfig struct {
	IndexURL       string `json:"indexUrl"`
	AuthToken      string `json:"-"`
	HasAuthToken   bool   `json:"hasAuthToken"`
	UseChinaMirror bool   `json:"useChinaMirror"`
}

func FetchIndex(ctx context.Context, indexURL, bearerToken string) (*PluginIndex, error) {
	u := strings.TrimSpace(indexURL)
	if u == "" {
		u = DefaultIndexURL
	}
	var raw []byte
	if strings.HasPrefix(u, "file://") {
		p := strings.TrimPrefix(u, "file://")
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, fmt.Errorf("read local index %s: %w", p, err)
		}
		raw = b
	} else {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(bearerToken) != "" {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(bearerToken))
		}
		client := &http.Client{Timeout: 15 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			return nil, fmt.Errorf("fetch plugin index %s: %w", u, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("plugin index returned HTTP %d", resp.StatusCode)
		}
		raw, err = io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		if err != nil {
			return nil, err
		}
	}
	var idx PluginIndex
	if err := json.Unmarshal(raw, &idx); err != nil {
		return nil, fmt.Errorf("decode plugin index json: %w", err)
	}
	return &idx, nil
}

func DownloadPackage(ctx context.Context, packageURL, bearerToken, expectedSHA256 string) ([]byte, error) {
	var data []byte
	if strings.HasPrefix(packageURL, "file://") {
		p := strings.TrimPrefix(packageURL, "file://")
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		data = b
	} else {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, packageURL, nil)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(bearerToken) != "" {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(bearerToken))
		}
		client := &http.Client{Timeout: 30 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			return nil, fmt.Errorf("download plugin package: %w", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("download plugin package returned HTTP %d", resp.StatusCode)
		}
		var errRead error
		data, errRead = io.ReadAll(io.LimitReader(resp.Body, 20<<20))
		if errRead != nil {
			return nil, errRead
		}
	}
	if strings.TrimSpace(expectedSHA256) != "" {
		sum := sha256.Sum256(data)
		actual := hex.EncodeToString(sum[:])
		if !strings.EqualFold(actual, strings.TrimSpace(expectedSHA256)) {
			return nil, fmt.Errorf("plugin package sha256 mismatch: expected %s, got %s", expectedSHA256, actual)
		}
	}
	return data, nil
}

func ParseTGZ(tgzBytes []byte) (*ParsedPackage, error) {
	gzr, err := gzip.NewReader(bytes.NewReader(tgzBytes))
	if err != nil {
		return nil, fmt.Errorf("open gzip archive: %w", err)
	}
	defer gzr.Close()
	tr := tar.NewReader(gzr)

	var pluginYAMLBytes []byte
	manifests := map[string]string{}
	readme := ""

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read tar entry: %w", err)
		}
		if hdr.Typeflag == tar.TypeDir {
			continue
		}
		clean := path.Clean(strings.TrimPrefix(hdr.Name, "./"))
		parts := strings.SplitN(clean, "/", 2)
		rel := clean
		if len(parts) == 2 {
			rel = parts[1]
		}
		content, err := io.ReadAll(io.LimitReader(tr, 4<<20))
		if err != nil {
			return nil, err
		}
		switch {
		case rel == "plugin.yaml" || clean == "plugin.yaml":
			pluginYAMLBytes = content
		case strings.EqualFold(rel, "README.md"):
			readme = string(content)
		case strings.HasPrefix(rel, "manifests/"):
			manifests[rel] = string(content)
		}
	}

	if len(pluginYAMLBytes) == 0 {
		return nil, fmt.Errorf("invalid plugin package: missing plugin.yaml")
	}
	var spec PluginPackageYAML
	if err := yaml.Unmarshal(pluginYAMLBytes, &spec); err != nil {
		return nil, fmt.Errorf("parse plugin.yaml: %w", err)
	}
	id := strings.TrimSpace(spec.Metadata.ID)
	if id == "" {
		id = strings.TrimSpace(spec.Metadata.Name)
	}
	if id == "" {
		return nil, fmt.Errorf("plugin.yaml missing metadata.id")
	}

	entry := PluginCatalogEntry{
		ID:              id,
		Name:            spec.Metadata.Name,
		DisplayName:     spec.Metadata.DisplayName,
		DisplayNameZh:   spec.Metadata.DisplayNameZh,
		Version:         spec.Metadata.Version,
		Category:        spec.Metadata.Category,
		License:         spec.Metadata.License,
		Homepage:        spec.Metadata.Homepage,
		Description:     spec.Metadata.Description,
		DescriptionZh:   spec.Metadata.DescriptionZh,
		Type:            spec.Spec.Type,
		DisplayTier:     spec.Spec.DisplayTier,
		GatewayKind:     spec.Spec.GatewayKind,
		InstallMode:     spec.Spec.InstallMode,
		TargetNamespace: spec.Spec.TargetNamespace,
		UISlots:         spec.Spec.UISlots,
		Capabilities:    spec.Spec.Capabilities,
		AITools:         spec.Spec.AITools,
		Images:          spec.Spec.Images,
		Manifests:       spec.Spec.Manifests,
		ConfigSchema:    spec.Spec.ConfigSchema,
	}
	if entry.Name == "" {
		entry.Name = entry.ID
	}
	if entry.DisplayName == "" {
		entry.DisplayName = entry.Name
	}
	return &ParsedPackage{
		Entry:         entry,
		ManifestFiles: manifests,
		Readme:        readme,
	}, nil
}

// RewriteManifestImages replaces upstream image references with public China mirrors
// when useChinaMirror is enabled. Prefers fallbackMirror (public DaoCloud mirror, works zero-auth)
// or chinaMirror when explicitly configured.
func RewriteManifestImages(yamlText string, images []PluginImageSpec, useChinaMirror bool) string {
	if !useChinaMirror || len(images) == 0 {
		return yamlText
	}
	out := yamlText
	for _, img := range images {
		up := strings.TrimSpace(img.Upstream)
		if up == "" {
			continue
		}
		target := strings.TrimSpace(img.FallbackMirror)
		if target == "" {
			target = strings.TrimSpace(img.ChinaMirror)
		}
		// Avoid docker.1ms.run stalling on >50MB images; rewrite to docker.m.daocloud.io automatically!
		if strings.HasPrefix(target, "docker.1ms.run/") {
			target = "docker.m.daocloud.io/" + strings.TrimPrefix(target, "docker.1ms.run/")
		}
		if target == "" {
			continue
		}
		out = strings.ReplaceAll(out, up, target)
		// Also handle short docker.io names in upstream YAML (e.g. envoyproxy/gateway:v1.2.6)
		if strings.HasPrefix(up, "docker.io/") {
			short := strings.TrimPrefix(up, "docker.io/")
			out = strings.ReplaceAll(out, "image: "+short, "image: "+target)
			out = strings.ReplaceAll(out, "image: \""+short+"\"", "image: \""+target+"\"")
		}
	}
	return out
}

// ApplyConfigOverrides applies declarative configSchema form parameters onto raw K8s manifests.
func ApplyConfigOverrides(yamlText string, cfg map[string]string) string {
	out := yamlText
	if sz := strings.TrimSpace(cfg["storageSize"]); sz != "" {
		out = strings.ReplaceAll(out, "storage: 20Gi", "storage: "+sz)
	}
	if gwClass := strings.TrimSpace(cfg["gatewayClassName"]); gwClass != "" && gwClass != "eg" {
		out = strings.ReplaceAll(out, "name: eg\n", "name: "+gwClass+"\n")
	}
	return out
}

// FetchRemoteManifest downloads an external YAML manifest URL (used for CRDs / upstream releases).
func FetchRemoteManifest(ctx context.Context, url string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("fetch manifest %s returned HTTP %d", url, resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// ApplyYAMLManifests applies arbitrary multi-document Kubernetes YAML idempotently via dynamic client.
func ApplyYAMLManifests(ctx context.Context, restCfg *rest.Config, rawYAML, defaultNamespace string) ([]string, error) {
	dc, err := discovery.NewDiscoveryClientForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("create discovery client: %w", err)
	}
	groupResources, err := restmapper.GetAPIGroupResources(dc)
	if err != nil {
		return nil, fmt.Errorf("discover api resources: %w", err)
	}
	mapper := restmapper.NewDiscoveryRESTMapper(groupResources)
	dyn, err := dynamic.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("create dynamic client: %w", err)
	}

	docs := splitDocs(rawYAML)
	applied := make([]string, 0, len(docs))

	for _, doc := range docs {
		var u unstructured.Unstructured
		if err := yaml.Unmarshal([]byte(doc), &u.Object); err != nil {
			continue
		}
		if len(u.Object) == 0 || u.GetKind() == "" || u.GetName() == "" {
			continue
		}
		gvk := u.GroupVersionKind()
		mapping, err := mapper.RESTMapping(gvk.GroupKind(), gvk.Version)
		if err != nil {
			// Re-discover once in case an earlier document in the same YAML installed a new CRD!
			if gr2, err2 := restmapper.GetAPIGroupResources(dc); err2 == nil {
				mapper = restmapper.NewDiscoveryRESTMapper(gr2)
				mapping, err = mapper.RESTMapping(gvk.GroupKind(), gvk.Version)
			}
			if err != nil {
				return applied, fmt.Errorf("resolve GVK %s: %w", gvk.String(), err)
			}
		}

		var ri dynamic.ResourceInterface
		if mapping.Scope.Name() == meta.RESTScopeNameNamespace {
			ns := u.GetNamespace()
			if ns == "" {
				ns = defaultNamespace
				if ns == "" {
					ns = "kubeberth-system"
				}
				u.SetNamespace(ns)
			}
			ri = dyn.Resource(mapping.Resource).Namespace(ns)
		} else {
			ri = dyn.Resource(mapping.Resource)
		}

		jsonBytes, err := json.Marshal(u.Object)
		if err != nil {
			return applied, err
		}
		force := true
		_, err = ri.Patch(ctx, u.GetName(), types.ApplyPatchType, jsonBytes, metav1.PatchOptions{
			FieldManager: "kubeberth-plugin",
			Force:        &force,
		})
		if err != nil {
			// Fallback to Create/Update for immutable fields like PVC
			if _, gErr := ri.Get(ctx, u.GetName(), metav1.GetOptions{}); apierrors.IsNotFound(gErr) {
				if _, cErr := ri.Create(ctx, &u, metav1.CreateOptions{}); cErr != nil {
					return applied, fmt.Errorf("create %s/%s: %w", u.GetKind(), u.GetName(), cErr)
				}
			} else if gErr == nil {
				// For PVCs and Namespaces that already exist, keep existing cleanly
				if u.GetKind() != "PersistentVolumeClaim" && u.GetKind() != "Namespace" {
					if _, uErr := ri.Update(ctx, &u, metav1.UpdateOptions{}); uErr != nil {
						return applied, fmt.Errorf("update %s/%s: %w", u.GetKind(), u.GetName(), uErr)
					}
				}
			} else {
				return applied, fmt.Errorf("apply %s/%s: %w", u.GetKind(), u.GetName(), err)
			}
		}
		applied = append(applied, fmt.Sprintf("%s/%s", u.GetKind(), u.GetName()))
	}
	return applied, nil
}

func splitDocs(raw string) []string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(raw, "\n")
	var docs []string
	var cur []string
	for _, line := range lines {
		if strings.TrimSpace(line) == "---" {
			if s := strings.TrimSpace(strings.Join(cur, "\n")); s != "" {
				docs = append(docs, s)
			}
			cur = nil
			continue
		}
		cur = append(cur, line)
	}
	if s := strings.TrimSpace(strings.Join(cur, "\n")); s != "" {
		docs = append(docs, s)
	}
	return docs
}
