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

	"github.com/Masterminds/semver/v3"
	"github.com/kubeberth/kubeberth/internal/store"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"sigs.k8s.io/yaml"
)

const (
	gatewayAPIGroup               = "gateway.networking.k8s.io"
	traefikGatewayControllerToken = "traefik.io"
	minTraefikGatewayAPIVersion   = "v1.7.0"
)

var requiredGatewayAPICRDs = []struct {
	name     string
	versions []string // any served version satisfies compatibility (e.g. referencegrants v1 or v1beta1)
}{
	{name: "gatewayclasses.gateway.networking.k8s.io", versions: []string{"v1"}},
	{name: "gateways.gateway.networking.k8s.io", versions: []string{"v1"}},
	{name: "httproutes.gateway.networking.k8s.io", versions: []string{"v1"}},
	{name: "referencegrants.gateway.networking.k8s.io", versions: []string{"v1", "v1beta1"}},
}

const optionalTCPRouteCRDName = "tcproutes.gateway.networking.k8s.io"

var (
	crdGVR = schema.GroupVersionResource{
		Group:    "apiextensions.k8s.io",
		Version:  "v1",
		Resource: "customresourcedefinitions",
	}
	deploymentGVR = schema.GroupVersionResource{
		Group:    "apps",
		Version:  "v1",
		Resource: "deployments",
	}
	serviceGVR = schema.GroupVersionResource{
		Group:    "",
		Version:  "v1",
		Resource: "services",
	}
	gatewayClassGVR = schema.GroupVersionResource{
		Group:    gatewayAPIGroup,
		Version:  "v1",
		Resource: "gatewayclasses",
	}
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
		client := &http.Client{Timeout: 5 * time.Second}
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
		const maxEntryBytes = 16 << 20
		content, err := io.ReadAll(io.LimitReader(tr, maxEntryBytes+1))
		if err != nil {
			return nil, err
		}
		if len(content) > maxEntryBytes {
			return nil, fmt.Errorf("plugin archive entry %s exceeds %d bytes limit", rel, maxEntryBytes)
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

// ApplyYAMLManifests applies arbitrary multi-document Kubernetes YAML safely via dynamic client.
// Before performing any write it validates all CRD documents, checks existing CRD versions,
// channels, and ownership, reuses compatible shared CRDs untouched, avoids duplicate Envoy
// Gateway installs, and never forces ownership or disables safe-upgrades protections.
func ApplyYAMLManifests(ctx context.Context, restCfg *rest.Config, rawYAML, defaultNamespace string) ([]string, error) {
	dc, err := discovery.NewDiscoveryClientForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("create discovery client: %w", err)
	}
	dyn, err := dynamic.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("create dynamic client: %w", err)
	}
	return applyYAMLManifestsWithClients(ctx, dc, dyn, rawYAML, defaultNamespace)
}

func applyYAMLManifestsWithClients(ctx context.Context, dc discovery.DiscoveryInterface, dyn dynamic.Interface, rawYAML, defaultNamespace string) ([]string, error) {
	docs, err := parseManifestDocs(rawYAML)
	if err != nil {
		return nil, err
	}
	if len(docs) == 0 {
		return []string{}, nil
	}
	// Reject Ingress/IngressClass platform-wide BEFORE preflight, discovery, or any cluster write.
	for _, doc := range docs {
		switch strings.ToLower(strings.TrimSpace(doc.GetKind())) {
		case "ingress", "ingressclass":
			return nil, fmt.Errorf("plugin manifest rejected: Kubernetes %s is disabled platform-wide; use Gateway API HTTPRoute/TCPRoute instead", doc.GetKind())
		}
	}

	skipIndex, reusedNotes, err := preflightManifestDocs(ctx, dyn, docs, defaultNamespace)
	if err != nil {
		return nil, err
	}
	if reusedNotes != nil && skipIndex == nil {
		// Entire plugin install is already satisfied (e.g. existing Envoy Gateway controller).
		return reusedNotes, nil
	}

	groupResources, err := restmapper.GetAPIGroupResources(dc)
	if err != nil {
		return nil, fmt.Errorf("discover api resources: %w", err)
	}
	mapper := restmapper.NewDiscoveryRESTMapper(groupResources)

	applied := make([]string, 0, len(docs)+len(reusedNotes))
	applied = append(applied, reusedNotes...)

	for i, u := range docs {
		if skipIndex[i] {
			continue
		}
		gvk := u.GroupVersionKind()
		mapping, err := mapper.RESTMapping(gvk.GroupKind(), gvk.Version)
		if err != nil {
			// Re-discover once in case an earlier document in the same YAML installed a new CRD.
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

		// Never patch/overwrite/force-own shared CRDs or admission policies; only create when absent.
		if isCreateOnlyKind(u.GetKind()) {
			obj := u
			if _, cErr := ri.Create(ctx, &obj, metav1.CreateOptions{FieldManager: "kubeberth-plugin"}); cErr != nil {
				return applied, fmt.Errorf("create %s/%s: %w", u.GetKind(), u.GetName(), cErr)
			}
			applied = append(applied, fmt.Sprintf("%s/%s", u.GetKind(), u.GetName()))
			continue
		}

		// Preserve existing Namespaces and PVCs cleanly without overwriting.
		if u.GetKind() == "Namespace" || u.GetKind() == "PersistentVolumeClaim" {
			if _, gErr := ri.Get(ctx, u.GetName(), metav1.GetOptions{}); gErr == nil {
				applied = append(applied, fmt.Sprintf("reused:%s/%s", u.GetKind(), u.GetName()))
				continue
			} else if !apierrors.IsNotFound(gErr) {
				return applied, fmt.Errorf("inspect %s/%s: %w", u.GetKind(), u.GetName(), gErr)
			}
			obj := u
			if _, cErr := ri.Create(ctx, &obj, metav1.CreateOptions{FieldManager: "kubeberth-plugin"}); cErr != nil {
				return applied, fmt.Errorf("create %s/%s: %w", u.GetKind(), u.GetName(), cErr)
			}
			applied = append(applied, fmt.Sprintf("%s/%s", u.GetKind(), u.GetName()))
			continue
		}

		jsonBytes, err := json.Marshal(u.Object)
		if err != nil {
			return applied, err
		}
		force := false
		_, err = ri.Patch(ctx, u.GetName(), types.ApplyPatchType, jsonBytes, metav1.PatchOptions{
			FieldManager: "kubeberth-plugin",
			Force:        &force,
		})
		if err != nil {
			if _, gErr := ri.Get(ctx, u.GetName(), metav1.GetOptions{}); apierrors.IsNotFound(gErr) {
				obj := u
				if _, cErr := ri.Create(ctx, &obj, metav1.CreateOptions{FieldManager: "kubeberth-plugin"}); cErr != nil {
					return applied, fmt.Errorf("create %s/%s: %w", u.GetKind(), u.GetName(), cErr)
				}
			} else {
				return applied, fmt.Errorf("apply %s/%s without forcing ownership: %w", u.GetKind(), u.GetName(), err)
			}
		}
		applied = append(applied, fmt.Sprintf("%s/%s", u.GetKind(), u.GetName()))
	}
	return applied, nil
}

func hasNonCommentContent(doc string) bool {
	for _, line := range strings.Split(doc, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && !strings.HasPrefix(trimmed, "#") {
			return true
		}
	}
	return false
}

func parseManifestDocs(rawYAML string) ([]unstructured.Unstructured, error) {
	rawDocs := splitDocs(rawYAML)
	out := make([]unstructured.Unstructured, 0, len(rawDocs))
	for _, doc := range rawDocs {
		if !hasNonCommentContent(doc) {
			continue
		}
		var u unstructured.Unstructured
		if err := yaml.Unmarshal([]byte(doc), &u.Object); err != nil {
			if strings.Contains(doc, "CustomResourceDefinition") {
				return nil, fmt.Errorf("unsupported or malformed CRD manifest structure; no resources applied")
			}
			return nil, fmt.Errorf("invalid YAML manifest document; no resources applied: %w", err)
		}
		if len(u.Object) == 0 {
			continue
		}
		if u.GetKind() == "List" && strings.Contains(doc, "CustomResourceDefinition") {
			return nil, fmt.Errorf("unsupported CRD manifest structure (List wrapper); no resources applied")
		}
		if u.GetKind() == "" || u.GetName() == "" {
			if strings.Contains(doc, "CustomResourceDefinition") {
				return nil, fmt.Errorf("CRD manifest document missing kind or metadata.name; no resources applied")
			}
			return nil, fmt.Errorf("manifest document missing kind or metadata.name; no resources applied")
		}
		out = append(out, u)
	}
	return out, nil
}

func hasTraefikGatewayClass(docs []unstructured.Unstructured) bool {
	for _, u := range docs {
		if u.GetKind() != "GatewayClass" {
			continue
		}
		ctrl, _, _ := unstructured.NestedString(u.Object, "spec", "controllerName")
		if strings.Contains(strings.ToLower(ctrl), traefikGatewayControllerToken) {
			return true
		}
	}
	return false
}

func fetchRequiredGatewayAPICRDs(ctx context.Context, dyn dynamic.Interface) (map[string]unstructured.Unstructured, error) {
	found := make(map[string]unstructured.Unstructured, len(requiredGatewayAPICRDs))
	for _, req := range requiredGatewayAPICRDs {
		obj, err := dyn.Resource(crdGVR).Get(ctx, req.name, metav1.GetOptions{})
		if err != nil {
			if apierrors.IsNotFound(err) {
				continue
			}
			return nil, fmt.Errorf("cannot inspect required Gateway API CRD %s; refusing installation before any write: %w", req.name, err)
		}
		if obj != nil {
			found[req.name] = *obj
		}
	}
	return found, nil
}

func verifyTraefikGatewayAPIv17(existingCRDs map[string]unstructured.Unstructured) error {
	minCompat, _ := semver.NewVersion(strings.TrimPrefix(minTraefikGatewayAPIVersion, "v"))
	var missing []string
	var badChannel []string
	var tooOld []string
	for _, req := range requiredGatewayAPICRDs {
		crd, ok := existingCRDs[req.name]
		if !ok {
			missing = append(missing, req.name+"/"+strings.Join(req.versions, "|"))
			continue
		}
		ann := crd.GetAnnotations()
		bver := ann["gateway.networking.k8s.io/bundle-version"]
		chanName := ann["gateway.networking.k8s.io/channel"]
		owner := crdOwnerHint(crd)
		if chanName != "" && chanName != "standard" && chanName != "experimental" {
			badChannel = append(badChannel, fmt.Sprintf("%s(channel=%s,version=%s,owner=%s)", req.name, chanName, bver, owner))
		}
		served := crdServedVersions(crd.Object)
		matched := false
		for _, v := range req.versions {
			if containsString(served, v) {
				matched = true
				break
			}
		}
		if !matched {
			missing = append(missing, req.name+"/"+strings.Join(req.versions, "|"))
		}
		if bver == "" {
			tooOld = append(tooOld, fmt.Sprintf("%s(version=unknown,owner=%s)", req.name, owner))
		} else if minCompat != nil {
			parsed, err := semver.NewVersion(strings.TrimPrefix(strings.TrimSpace(bver), "v"))
			if err != nil || parsed.LessThan(minCompat) {
				tooOld = append(tooOld, fmt.Sprintf("%s(version=%s,owner=%s)", req.name, bver, owner))
			}
		}
	}
	if len(badChannel) > 0 {
		return fmt.Errorf("Traefik requires valid Gateway API %s+ standard shared CRDs, but found unrecognized channel: %s; refusing installation before any write. Install or repair Gateway API v1.7+ standard CRDs manually without disabling safe-upgrades", minTraefikGatewayAPIVersion, strings.Join(badChannel, " "))
	}
	if len(missing) > 0 {
		return fmt.Errorf("Traefik does not bundle CRDs and requires Gateway API %s+ standard shared CRDs (missing: %s); refusing installation before any write. Ask the cluster administrator to install Gateway API v1.7+ standard CRDs first, then retry", minTraefikGatewayAPIVersion, strings.Join(missing, " "))
	}
	if len(tooOld) > 0 {
		return fmt.Errorf("Traefik requires Gateway API %s+ standard shared CRDs, but existing CRDs are older or unversioned: %s; refusing installation before any write. Upgrade Gateway API CRDs to v1.7+ (or reuse a compatible controller) without forcing ownership or disabling safe-upgrades", minTraefikGatewayAPIVersion, strings.Join(tooOld, " "))
	}
	return nil
}

func isKubeBerthManagedObject(u unstructured.Unstructured) bool {
	lbl := u.GetLabels()
	if lbl["kubeberth.io/managed-by"] == "kubeberth-plugin" {
		return true
	}
	for _, mf := range u.GetManagedFields() {
		if mf.Manager == "kubeberth-plugin" {
			return true
		}
	}
	return false
}

func preflightManifestDocs(ctx context.Context, dyn dynamic.Interface, docs []unstructured.Unstructured, defaultNamespace string) (map[int]bool, []string, error) {
	skip := make(map[int]bool)
	var reused []string

	hasCRD := false
	hasEnvoyDeployment := false
	hasGatewayClass := false
	isTraefik := hasTraefikGatewayClass(docs)
	for _, u := range docs {
		switch u.GetKind() {
		case "CustomResourceDefinition":
			hasCRD = true
		case "Deployment":
			if u.GetName() == "envoy-gateway" && (u.GetNamespace() == "envoy-gateway-system" || u.GetNamespace() == "") {
				hasEnvoyDeployment = true
			}
		case "GatewayClass":
			hasGatewayClass = true
		}
	}

	// 1. Check existing GatewayClass controller ownership (and foreign owner for Traefik) before any write.
	if hasGatewayClass {
		for i, u := range docs {
			if u.GetKind() != "GatewayClass" {
				continue
			}
			existing, err := dyn.Resource(gatewayClassGVR).Get(ctx, u.GetName(), metav1.GetOptions{})
			if err != nil && !apierrors.IsNotFound(err) {
				return nil, nil, fmt.Errorf("cannot inspect existing GatewayClass %s; refusing changes before any write: %w", u.GetName(), err)
			}
			if existing == nil {
				continue
			}
			wantCtrl, _, _ := unstructured.NestedString(u.Object, "spec", "controllerName")
			haveCtrl, _, _ := unstructured.NestedString(existing.Object, "spec", "controllerName")
			if wantCtrl != "" && haveCtrl != wantCtrl {
				return nil, nil, fmt.Errorf("existing GatewayClass %s uses controller %q (expected %q); refusing overwrite before any write", u.GetName(), haveCtrl, wantCtrl)
			}
			if isTraefik && !isKubeBerthManagedObject(*existing) {
				owner := crdOwnerHint(*existing)
				return nil, nil, fmt.Errorf("existing GatewayClass %s is owned by %s (not kubeberth-plugin); refusing to take ownership before any write", u.GetName(), owner)
			}
			skip[i] = true
			reused = append(reused, fmt.Sprintf("reused:GatewayClass/%s", u.GetName()))
		}
	}

	// 1b. Traefik bundles no CRDs: require Gateway API v1.7+ standard CRDs via targeted Gets (no full CRD List),
	// and refuse to adopt existing same-name Deployment or Service.
	if isTraefik && !hasCRD {
		gwCRDs, err := fetchRequiredGatewayAPICRDs(ctx, dyn)
		if err != nil {
			return nil, nil, err
		}
		if err := verifyTraefikGatewayAPIv17(gwCRDs); err != nil {
			return nil, nil, err
		}
		reused = append(reused, "reused:GatewayAPI-v1.7+-standard")
		for _, u := range docs {
			if u.GetKind() != "Deployment" && u.GetKind() != "Service" {
				continue
			}
			ns := u.GetNamespace()
			if ns == "" {
				ns = defaultNamespace
				if ns == "" {
					ns = "kubeberth-system"
				}
			}
			gvr := deploymentGVR
			if u.GetKind() == "Service" {
				gvr = serviceGVR
			}
			existing, err := dyn.Resource(gvr).Namespace(ns).Get(ctx, u.GetName(), metav1.GetOptions{})
			if err != nil && !apierrors.IsNotFound(err) {
				return nil, nil, fmt.Errorf("cannot inspect existing %s %s/%s; refusing changes before any write: %w", u.GetKind(), ns, u.GetName(), err)
			}
			if existing != nil {
				owner := crdOwnerHint(*existing)
				if u.GetKind() == "Deployment" {
					return nil, nil, fmt.Errorf("existing Deployment %s/%s detected (owner=%s, status=%s); refusing to adopt or overwrite before any write", ns, u.GetName(), owner, deploymentReadinessSummary(existing.Object))
				}
				return nil, nil, fmt.Errorf("existing Service %s/%s detected (owner=%s); refusing to adopt or overwrite before any write", ns, u.GetName(), owner)
			}
		}
	}

	// 2. Check existing CRDs (versions, channel, bundle-version, owner) before any writes.
	if hasCRD {
		existingList, err := dyn.Resource(crdGVR).List(ctx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, nil, fmt.Errorf("cannot inspect existing CRDs; refusing installation before any write: %w", err)
		}
		existingCRDs := map[string]unstructured.Unstructured{}
		hasExistingGatewayAPI := false
		if existingList != nil {
			for _, item := range existingList.Items {
				existingCRDs[item.GetName()] = item
				if strings.HasSuffix(item.GetName(), "."+gatewayAPIGroup) {
					hasExistingGatewayAPI = true
				}
			}
		}

		manifestHasGatewayAPI := false
		for _, u := range docs {
			if u.GetKind() == "CustomResourceDefinition" && crdGroup(u.Object) == gatewayAPIGroup {
				manifestHasGatewayAPI = true
				break
			}
		}

		if manifestHasGatewayAPI && hasExistingGatewayAPI {
			notes, err := verifyExistingGatewayAPICRDs(existingCRDs)
			if err != nil {
				return nil, nil, err
			}
			for i, u := range docs {
				if isGatewayAPISharedResource(u) {
					skip[i] = true
				}
			}
			reused = append(reused, "reused:GatewayAPI-CRDs-and-policies")
			reused = append(reused, notes...)
		}

		// Protect any existing ValidatingAdmissionPolicy / Binding independently so it is never overwritten.
		for i, u := range docs {
			if skip[i] || (u.GetKind() != "ValidatingAdmissionPolicy" && u.GetKind() != "ValidatingAdmissionPolicyBinding") {
				continue
			}
			gvr := admissionPolicyGVR(u.GetKind())
			existing, err := dyn.Resource(gvr).Get(ctx, u.GetName(), metav1.GetOptions{})
			if err != nil && !apierrors.IsNotFound(err) {
				return nil, nil, fmt.Errorf("cannot inspect existing %s %s; refusing changes before any write: %w", u.GetKind(), u.GetName(), err)
			}
			if existing != nil {
				skip[i] = true
				reused = append(reused, fmt.Sprintf("reused:%s/%s", u.GetKind(), u.GetName()))
			}
		}

		for i, u := range docs {
			if u.GetKind() != "CustomResourceDefinition" || skip[i] {
				continue
			}
			existing, ok := existingCRDs[u.GetName()]
			if !ok {
				continue
			}
			wantVersions := crdServedVersions(u.Object)
			haveVersions := crdServedVersions(existing.Object)
			owner := crdOwnerHint(existing)
			if len(haveVersions) == 0 {
				return nil, nil, fmt.Errorf("existing CRD %s (owner=%s) has no readable served versions; refusing changes before any write", u.GetName(), owner)
			}
			var missing []string
			for _, w := range wantVersions {
				if !containsString(haveVersions, w) {
					missing = append(missing, w)
				}
			}
			if len(missing) > 0 {
				return nil, nil, fmt.Errorf("existing CRD %s (owner=%s, served=%s) is missing required served versions %s; refusing overwrite before any write", u.GetName(), owner, strings.Join(haveVersions, ","), strings.Join(missing, ","))
			}
			skip[i] = true
			reused = append(reused, fmt.Sprintf("reused:CustomResourceDefinition/%s", u.GetName()))
		}
	}

	// 3. After full CRD and GatewayClass preflight, refuse to adopt or overwrite an existing Envoy Gateway Deployment.
	if hasEnvoyDeployment {
		existingEG, err := dyn.Resource(deploymentGVR).Namespace("envoy-gateway-system").Get(ctx, "envoy-gateway", metav1.GetOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, nil, fmt.Errorf("cannot inspect existing Envoy Gateway deployment; refusing changes: %w", err)
		}
		if existingEG != nil {
			owner := crdOwnerHint(*existingEG)
			readiness := deploymentReadinessSummary(existingEG.Object)
			return nil, nil, fmt.Errorf("existing Envoy Gateway deployment envoy-gateway-system/envoy-gateway detected (owner=%s, status=%s); refusing to overwrite or claim managed ownership", owner, readiness)
		}
	}

	return skip, reused, nil
}

func deploymentReadinessSummary(obj map[string]any) string {
	readyReplicas, _, _ := unstructured.NestedInt64(obj, "status", "readyReplicas")
	conds, _, _ := unstructured.NestedSlice(obj, "status", "conditions")
	for _, raw := range conds {
		cm, ok := raw.(map[string]any)
		if !ok || cm["type"] != "Available" {
			continue
		}
		if cm["status"] == "True" && readyReplicas > 0 {
			return fmt.Sprintf("available(readyReplicas=%d)", readyReplicas)
		}
		return fmt.Sprintf("not-available(status=%v,readyReplicas=%d)", cm["status"], readyReplicas)
	}
	return fmt.Sprintf("unknown(readyReplicas=%d)", readyReplicas)
}

func isCreateOnlyKind(kind string) bool {
	return kind == "CustomResourceDefinition" ||
		kind == "ValidatingAdmissionPolicy" ||
		kind == "ValidatingAdmissionPolicyBinding"
}

func isGatewayAPISharedResource(u unstructured.Unstructured) bool {
	switch u.GetKind() {
	case "CustomResourceDefinition":
		return crdGroup(u.Object) == gatewayAPIGroup
	case "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding":
		return strings.HasSuffix(u.GetName(), "."+gatewayAPIGroup)
	default:
		return false
	}
}

func admissionPolicyGVR(kind string) schema.GroupVersionResource {
	res := "validatingadmissionpolicies"
	if kind == "ValidatingAdmissionPolicyBinding" {
		res = "validatingadmissionpolicybindings"
	}
	return schema.GroupVersionResource{
		Group:    "admissionregistration.k8s.io",
		Version:  "v1",
		Resource: res,
	}
}

func verifyExistingGatewayAPICRDs(existingCRDs map[string]unstructured.Unstructured) ([]string, error) {
	maxCompat, _ := semver.NewVersion(strings.TrimPrefix(BuiltinEnvoyGatewayAPIVersion, "v"))
	var missing []string
	var badChannel []string
	var incompatible []string
	var info string
	for _, req := range requiredGatewayAPICRDs {
		crd, ok := existingCRDs[req.name]
		if !ok {
			missing = append(missing, req.name+"/"+strings.Join(req.versions, "|"))
			continue
		}
		ann := crd.GetAnnotations()
		bver := ann["gateway.networking.k8s.io/bundle-version"]
		chanName := ann["gateway.networking.k8s.io/channel"]
		owner := crdOwnerHint(crd)
		if info == "" && (bver != "" || chanName != "") {
			if bver == "" {
				bver = "unknown"
			}
			if chanName == "" {
				chanName = "unknown"
			}
			info = fmt.Sprintf("version=%s channel=%s owner=%s", bver, chanName, owner)
		}
		if bver != "" && maxCompat != nil {
			if parsed, err := semver.NewVersion(strings.TrimPrefix(strings.TrimSpace(bver), "v")); err == nil {
				if parsed.GreaterThan(maxCompat) {
					incompatible = append(incompatible, fmt.Sprintf("%s(version=%s,channel=%s,owner=%s)", req.name, bver, chanName, owner))
				}
			}
		}
		if chanName != "" && chanName != "experimental" && chanName != "standard" {
			badChannel = append(badChannel, fmt.Sprintf("%s(channel=%s,version=%s,owner=%s)", req.name, chanName, bver, owner))
		}
		served := crdServedVersions(crd.Object)
		matched := false
		for _, v := range req.versions {
			if containsString(served, v) {
				matched = true
				break
			}
		}
		if !matched {
			missing = append(missing, req.name+"/"+strings.Join(req.versions, "|"))
		}
	}
	if len(incompatible) > 0 {
		return nil, fmt.Errorf("existing Gateway API CRDs exceed Envoy Gateway %s official compatibility matrix (max %s): %s; refusing installation before any write. Reuse the existing or a compatible gateway; do not downgrade Gateway API CRDs or disable safe-upgrades", BuiltinEnvoyControllerVersion, BuiltinEnvoyGatewayAPIVersion, strings.Join(incompatible, " "))
	}
	if len(badChannel) > 0 {
		return nil, fmt.Errorf("existing Gateway API CRDs have unrecognized channel: %s; refusing changes before any write. Do not disable safe-upgrades, downgrade Gateway API CRDs, or force ownership", strings.Join(badChannel, " "))
	}
	if len(missing) > 0 {
		prefix := "existing Gateway API CRDs"
		if info != "" {
			prefix += " (" + info + ")"
		}
		return nil, fmt.Errorf("%s are missing required core served versions: %s; refusing changes before any write. Do not disable safe-upgrades, downgrade Gateway API CRDs, or force ownership", prefix, strings.Join(missing, " "))
	}
	var notes []string
	tcpCRD, hasTCP := existingCRDs[optionalTCPRouteCRDName]
	if !hasTCP || !containsString(crdServedVersions(tcpCRD.Object), "v1alpha2") {
		notes = append(notes, "note:optional-tcproutes-v1alpha2-absent")
	}
	return notes, nil
}

func crdGroup(obj map[string]any) string {
	g, _, _ := unstructured.NestedString(obj, "spec", "group")
	return g
}

func crdServedVersions(obj map[string]any) []string {
	versions, ok, _ := unstructured.NestedSlice(obj, "spec", "versions")
	if !ok {
		return nil
	}
	var out []string
	for _, raw := range versions {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		served, _ := m["served"].(bool)
		name, _ := m["name"].(string)
		if served && name != "" {
			out = append(out, name)
		}
	}
	return out
}

func crdOwnerHint(u unstructured.Unstructured) string {
	ann := u.GetAnnotations()
	if rel := strings.TrimSpace(ann["meta.helm.sh/release-name"]); rel != "" {
		return "helm:" + rel
	}
	lbl := u.GetLabels()
	if mb := strings.TrimSpace(lbl["app.kubernetes.io/managed-by"]); mb != "" {
		return mb
	}
	if mf := u.GetManagedFields(); len(mf) > 0 && strings.TrimSpace(mf[0].Manager) != "" {
		return mf[0].Manager
	}
	return "unknown"
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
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
