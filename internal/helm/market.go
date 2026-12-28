package helm

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"unicode"

	"github.com/Masterminds/semver/v3"
	"github.com/google/go-containerregistry/pkg/name"
	"github.com/kubeberth/kubeberth/internal/store"
	"go.yaml.in/yaml/v3"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chart/loader"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/engine"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/apimachinery/pkg/util/validation"
	k8syaml "k8s.io/apimachinery/pkg/util/yaml"
	sigsyaml "sigs.k8s.io/yaml"
)

const (
	MaxMarketChartBytes = 16 << 20
	maxMarketExpanded   = 48 << 20
	maxMarketMember     = 8 << 20
	maxMarketMembers    = 1024
	maxMarketResources  = 512
)

// MarketInspection contains only the public summary, never values, templates or manifests.
type MarketInspection struct {
	Name        string          `json:"name"`
	Version     string          `json:"version"`
	Description string          `json:"description"`
	Images      []string        `json:"images"`
	Resources   []string        `json:"resources"`
	Extension   json.RawMessage `json:"extension,omitempty"`
}

// InspectMarketChart previews a packaged application with its defaults. No Helm
// action, network client, hook execution or cluster discovery is involved.
func InspectMarketChart(data []byte, release, namespace string) (*MarketInspection, error) {
	if len(data) == 0 || len(data) > MaxMarketChartBytes {
		return nil, errors.New("expected a nonempty Helm chart of at most 16 MiB")
	}
	if release == "" {
		release = "preview"
	}
	if namespace == "" {
		namespace = "default"
	}
	if chartutil.ValidateReleaseName(release) != nil || len(validation.IsDNS1123Label(namespace)) > 0 {
		return nil, errors.New("invalid release or namespace")
	}
	budget := marketBudget{bytes: maxMarketExpanded, members: maxMarketMembers}
	files, err := budget.unpack(data, 0)
	if err != nil {
		return nil, err
	}
	ch, err := loader.LoadFiles(files)
	if err != nil || ch.Metadata.Type == "library" {
		return nil, errors.New("invalid Helm application chart or metadata")
	}
	if len(validation.IsDNS1123Label(ch.Name())) > 0 || len(ch.Metadata.Description) > 4096 {
		return nil, errors.New("chart requires a DNS label name and description of at most 4096 bytes")
	}
	if _, err := semver.StrictNewVersion(ch.Metadata.Version); err != nil || len(ch.Metadata.Version) > 128 {
		return nil, errors.New("chart version must be valid SemVer of at most 128 characters")
	}
	if err := checkMarketDependencies(ch); err != nil {
		return nil, err
	}
	if err := chartutil.ProcessDependencies(ch, nil); err != nil {
		return nil, errors.New("invalid bundled Helm dependencies")
	}
	opts := chartutil.ReleaseOptions{Name: release, Namespace: namespace, IsInstall: true, Revision: 1}
	vals, err := chartutil.ToRenderValues(ch, nil, opts, nil)
	if err != nil {
		return nil, errors.New("chart default values or values.schema.json validation failed")
	}
	// Helm errors may contain arbitrary output from fail or required.
	rendered, err := engine.Render(ch, vals)
	if err != nil {
		return nil, errors.New("local Helm rendering failed with default values")
	}
	for _, crd := range ch.CRDObjects() {
		rendered[crd.Filename] = string(crd.File.Data)
	}
	s := marketSummary{
		namespace: namespace, images: map[string]bool{}, resources: map[string]bool{},
		services: map[string]corev1.Service{}, deployments: map[string]appsv1.Deployment{},
	}
	left := maxMarketExpanded
	for key, content := range rendered {
		left -= len(content)
		if left < 0 {
			return nil, errors.New("rendered chart exceeds size limit")
		}
		if path.Base(key) == "NOTES.txt" {
			continue
		}
		if err := s.inspectFile(content); err != nil {
			return nil, err
		}
	}
	if len(s.resources) == 0 {
		return nil, errors.New("chart rendered no resources")
	}
	out := &MarketInspection{
		Name: ch.Name(), Version: ch.Metadata.Version, Description: ch.Metadata.Description,
		Images: []string{}, Resources: []string{},
	}
	for image := range s.images {
		out.Images = append(out.Images, image)
	}
	for r := range s.resources {
		out.Resources = append(out.Resources, r)
	}
	sort.Strings(out.Images)
	sort.Strings(out.Resources)
	for _, f := range ch.Files {
		if f.Name == "kubeberth.yaml" {
			out.Extension, err = s.extension(f.Data, release, vals["Values"].(chartutil.Values))
			if err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

type marketBudget struct{ bytes, members int }

// Check nested chart archives before Helm can expand them. The same budget
// covers tar headers, padding and all packed dependencies, including disabled ones.
func (b *marketBudget) unpack(data []byte, depth int) ([]*loader.BufferedFile, error) {
	if depth > 8 {
		return nil, errors.New("bundled chart nesting exceeds limit")
	}
	raw := bytes.NewReader(data)
	gz, err := gzip.NewReader(raw)
	if err != nil {
		return nil, errors.New("expected a gzip-compressed Helm chart")
	}
	defer gz.Close()
	gz.Multistream(false)
	expanded, err := io.ReadAll(io.LimitReader(gz, int64(b.bytes)+1))
	b.bytes -= len(expanded)
	if b.bytes < 0 {
		return nil, errors.New("chart exceeds expanded size limit")
	}
	if err != nil || raw.Len() != 0 || len(expanded) < 1024 || len(expanded)%512 != 0 || len(bytes.Trim(expanded[len(expanded)-1024:], "\x00")) != 0 {
		return nil, errors.New("damaged or trailing chart archive data")
	}
	buf := bytes.NewReader(expanded)
	tr := tar.NewReader(buf)
	seen := map[string]bool{}
	root := ""
	var files []*loader.BufferedFile
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, errors.New("invalid chart tar header")
		}
		b.members--
		if b.members < 0 || h.Size > maxMarketMember {
			return nil, errors.New("chart exceeds file count or member size limit")
		}
		dir := h.Typeflag == tar.TypeDir
		if (!dir && h.Typeflag != tar.TypeReg) || (dir && h.Size != 0) || h.Linkname != "" {
			return nil, errors.New("chart contains link or unsupported entry")
		}
		p := h.Name
		if dir {
			p = strings.TrimSuffix(p, "/")
		}
		if !fs.ValidPath(p) || p == "." || strings.ContainsAny(p, "\\:") || strings.IndexFunc(p, unicode.IsControl) >= 0 || len(p) > 1024 || strings.Count(p, "/") > 64 || seen[p] {
			return nil, errors.New("invalid or duplicate chart path")
		}
		seen[p] = true
		base, rel, ok := strings.Cut(p, "/")
		if root == "" {
			root = base
		}
		if base != root || (!ok && !dir) {
			return nil, errors.New("chart must have one root directory")
		}
		if dir {
			continue
		}
		if rel == "plugin.yaml" {
			return nil, errors.New("legacy plugin packages are not market charts")
		}
		content, err := io.ReadAll(tr)
		if err != nil {
			return nil, errors.New("invalid chart member")
		}
		content = bytes.TrimPrefix(content, []byte{0xef, 0xbb, 0xbf})
		// Helm silently assumes v1 when the version is missing. An uploaded
		// release must explicitly declare its format and have one identity.
		if rel == "Chart.yaml" {
			var metadata struct {
				APIVersion string `yaml:"apiVersion"`
			}
			dec := yaml.NewDecoder(bytes.NewReader(content))
			if dec.Decode(&metadata) != nil || metadata.APIVersion == "" || dec.Decode(new(any)) != io.EOF {
				return nil, errors.New("invalid Chart.yaml: expected a single document with explicit apiVersion")
			}
		}
		if path.Base(path.Dir(rel)) == "charts" && path.Ext(rel) == ".tgz" {
			if _, err = b.unpack(content, depth+1); err != nil {
				return nil, err
			}
		}
		files = append(files, &loader.BufferedFile{Name: rel, Data: content})
	}
	if len(bytes.Trim(expanded[len(expanded)-buf.Len():], "\x00")) > 0 || !seen[root+"/Chart.yaml"] {
		return nil, errors.New("expected one Helm chart with Chart.yaml")
	}
	return files, nil
}

func checkMarketDependencies(ch *chart.Chart) error {
	if ch.Metadata.APIVersion != "v1" && ch.Metadata.APIVersion != "v2" {
		return errors.New("unsupported Helm chart apiVersion")
	}
	if ch.Schema != nil {
		var doc any
		if json.Unmarshal(ch.Schema, &doc) != nil || !localMarketSchema(doc) {
			return errors.New("invalid values.schema.json or external schema reference")
		}
	}
	for _, req := range ch.Metadata.Dependencies {
		found := false
		for _, dep := range ch.Dependencies() {
			if dep.Name() == req.Name && chartutil.IsCompatibleRange(req.Version, dep.Metadata.Version) {
				found = true
				break
			}
		}
		if !found {
			return errors.New("chart dependency missing or incompatible; bundle dependencies under charts/")
		}
	}
	for _, dep := range ch.Dependencies() {
		if err := checkMarketDependencies(dep); err != nil {
			return err
		}
	}
	return nil
}

// Helm's schema loader can resolve external documents. Only allow fragment
// references and prevent a nested identifier from changing their base URI.
func localMarketSchema(v any) bool {
	switch node := v.(type) {
	case map[string]any:
		for k, child := range node {
			switch k {
			case "$ref", "$recursiveRef", "$dynamicRef":
				ref, ok := child.(string)
				if !ok || !strings.HasPrefix(ref, "#/") {
					return false
				}
			case "$id", "id":
				if id, ok := child.(string); ok && id != "" && !strings.HasPrefix(id, "#") {
					return false
				}
			}
			if !localMarketSchema(child) {
				return false
			}
		}
	case []any:
		for _, child := range node {
			if !localMarketSchema(child) {
				return false
			}
		}
	}
	return true
}

type marketSummary struct {
	namespace         string
	images, resources map[string]bool
	services          map[string]corev1.Service
	deployments       map[string]appsv1.Deployment
}

// This local screen does not replace discovery or authorization at deployment.
func marketClusterKind(kind string) bool {
	switch kind {
	case "Node", "Namespace", "PersistentVolume", "StorageClass", "VolumeAttachment", "VolumeSnapshotClass", "VolumeSnapshotContent",
		"ClusterRole", "ClusterRoleBinding", "CustomResourceDefinition", "APIService", "MutatingWebhookConfiguration",
		"ValidatingWebhookConfiguration", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding",
		"GatewayClass", "IngressClass", "PriorityClass", "RuntimeClass", "PodSecurityPolicy", "ClusterIssuer",
		"CSIDriver", "CSINode", "CertificateSigningRequest", "ClusterTrustBundle", "FlowSchema", "PriorityLevelConfiguration":
		return true
	}
	return false
}

var marketKind = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,127}$`)

func (s *marketSummary) inspectFile(content string) error {
	reader := k8syaml.NewYAMLReader(bufio.NewReader(strings.NewReader(content)))
	for {
		doc, err := reader.Read()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return errors.New("invalid rendered YAML stream")
		}
		b, err := sigsyaml.YAMLToJSONStrict(doc)
		if err != nil {
			return errors.New("invalid rendered resource YAML")
		}
		if string(b) == "null" {
			continue
		}
		var obj unstructured.Unstructured
		if json.Unmarshal(b, &obj) != nil || obj.GetAPIVersion() == "" || !marketKind.MatchString(obj.GetKind()) || len(validation.IsDNS1123Subdomain(obj.GetName())) > 0 {
			return errors.New("invalid rendered Kubernetes resource")
		}
		kind, key := obj.GetKind(), obj.GetKind()+"/"+obj.GetName()
		if isProhibitedIngressKind(kind) {
			return errors.New("Kubernetes Ingress and IngressClass management is disabled platform-wide; use Gateway API HTTPRoute/TCPRoute instead")
		}
		if marketClusterKind(kind) || strings.HasSuffix(kind, "List") {
			return errors.New("cluster-scoped resources and lists are unsupported in space charts")
		}
		if ns := obj.GetNamespace(); ns != "" && ns != s.namespace {
			return errors.New("chart targets another namespace")
		}
		if len(s.resources) >= maxMarketResources || s.resources[key] {
			return errors.New("too many or duplicate chart resources")
		}
		s.resources[key] = true
		// Review hooks as resources, never use a transient hook as a page endpoint.
		if obj.GetAnnotations()["helm.sh/hook"] == "" {
			switch obj.GetAPIVersion() + "/" + kind {
			case "v1/Service":
				var svc corev1.Service
				if json.Unmarshal(b, &svc) != nil {
					return errors.New("invalid chart Service")
				}
				s.services[svc.Name] = svc
			case "apps/v1/Deployment":
				var dep appsv1.Deployment
				if json.Unmarshal(b, &dep) != nil {
					return errors.New("invalid chart Deployment")
				}
				s.deployments[dep.Name] = dep
			}
		}
		// Inspect only PodSpec fields. Arbitrary application data (including
		// Secret.stringData.image) must never appear in the public image list.
		podPath := []string{"spec", "template", "spec"}
		switch kind {
		case "Pod":
			podPath = []string{"spec"}
		case "CronJob":
			podPath = []string{"spec", "jobTemplate", "spec", "template", "spec"}
		case "PodTemplate":
			podPath = []string{"template", "spec"}
		}
		for _, group := range []string{"containers", "initContainers", "ephemeralContainers"} {
			list, ok, err := unstructured.NestedSlice(obj.Object, append(podPath, group)...)
			if err != nil {
				return errors.New("invalid chart pod spec")
			}
			if !ok {
				continue
			}
			for _, v := range list {
				c, _ := v.(map[string]any)
				img, _ := c["image"].(string)
				if _, err := name.ParseReference(img); err != nil || len(img) > 512 {
					return errors.New("invalid workload image reference")
				}
				s.images[img] = true
				if len(s.images) > maxMarketResources {
					return errors.New("too many distinct workload images")
				}
			}
		}
	}
}

// MarketExtensionPage describes a UI slot mounted by an installed market extension.
type MarketExtensionPage struct {
	Slot    string `yaml:"slot" json:"slot"`
	Title   string `yaml:"title" json:"title"`
	Service string `yaml:"service" json:"service"`
	Port    int    `yaml:"port" json:"port"`
	Path    string `yaml:"path" json:"path"`
}

// MarketExtensionAITools declares an optional OpenAPI spec served by the extension.
type MarketExtensionAITools struct {
	OpenAPIPath string `yaml:"openapiPath" json:"openapiPath"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
}

// MarketExtension is the parsed kubeberth.yaml declaration bundled in a Helm chart.
type MarketExtension struct {
	APIVersion string `yaml:"apiVersion" json:"apiVersion"`
	Kind       string `yaml:"kind" json:"kind"`
	Spec       struct {
		DisplayName string                `yaml:"displayName" json:"displayName"`
		Scope       string                `yaml:"scope" json:"scope"`
		Pages       []MarketExtensionPage `yaml:"pages" json:"pages"`
		Images      []struct {
			ValuesKey string `yaml:"valuesKey" json:"valuesKey"`
			Usage     string `yaml:"usage" json:"usage"`
		} `yaml:"images" json:"images,omitempty"`
		Readiness struct {
			Deployment string `yaml:"deployment" json:"deployment"`
			HTTPPath   string `yaml:"httpPath" json:"httpPath"`
		} `yaml:"readiness" json:"readiness"`
		AITools *MarketExtensionAITools `yaml:"aiTools,omitempty" json:"aiTools,omitempty"`
	} `yaml:"spec" json:"spec"`
}

// ResolveMarketExtensionPages expands {{release}} templates inside a stored
// MarketExtension JSON blob into concrete service bindings for a Helm release.
func ResolveMarketExtensionPages(raw json.RawMessage, releaseName string) ([]MarketExtensionPage, string, error) {
	if len(raw) == 0 {
		return nil, "", nil
	}
	var ext MarketExtension
	if err := json.Unmarshal(raw, &ext); err != nil {
		return nil, "", err
	}
	pages := make([]MarketExtensionPage, 0, len(ext.Spec.Pages))
	for _, p := range ext.Spec.Pages {
		p.Service = strings.ReplaceAll(p.Service, "{{release}}", releaseName)
		pages = append(pages, p)
	}
	return pages, strings.TrimSpace(ext.Spec.DisplayName), nil
}

// CollectInstalledAITools surfaces AI tool declarations from enabled installed
// extensions whose scope is global or matches the developer's current space.
func CollectInstalledAITools(installs []*store.MarketInstall, spaceID string) []store.PluginAITool {
	var out []store.PluginAITool
	for _, inst := range installs {
		if inst == nil || !inst.ExtensionEnabled || inst.Status != "installed" || len(inst.Extension) == 0 {
			continue
		}
		var ext MarketExtension
		if err := json.Unmarshal(inst.Extension, &ext); err != nil || ext.Spec.AITools == nil {
			continue
		}
		if ext.Spec.Scope != "global" && inst.SpaceID != spaceID {
			continue
		}
		desc := strings.TrimSpace(ext.Spec.AITools.Description)
		if desc == "" {
			desc = fmt.Sprintf("Extension %s (%s) OpenAPI tools", inst.DisplayName, inst.ReleaseName)
		}
		out = append(out, store.PluginAITool{
			Name:        inst.DisplayName + " (" + inst.ReleaseName + ")",
			Method:      "GET",
			Path:        fmt.Sprintf("/api/v1/market/installs/%s/ui/0%s", url.PathEscape(inst.ID), ext.Spec.AITools.OpenAPIPath),
			Description: desc,
		})
	}
	return out
}

var marketPath = regexp.MustCompile(`^/[a-zA-Z0-9_./~-]*$`)

func marketHTTPPath(p string) bool {
	return len(p) <= 1024 && marketPath.MatchString(p) && !strings.Contains(p, "//") && (p == "/" || path.Clean(p) == strings.TrimSuffix(p, "/"))
}

func (s *marketSummary) extension(data []byte, release string, values chartutil.Values) (json.RawMessage, error) {
	var ext MarketExtension
	dec := yaml.NewDecoder(bytes.NewReader(data))
	dec.KnownFields(true)
	if len(data) > 64<<10 || dec.Decode(&ext) != nil || dec.Decode(new(any)) != io.EOF {
		return nil, errors.New("invalid kubeberth.yaml: unknown fields, malformed or oversized extension")
	}
	if ext.APIVersion != "market.kubeberth.io/v1alpha1" || ext.Kind != "Extension" {
		return nil, errors.New("unsupported kubeberth.yaml apiVersion or kind")
	}
	spec := ext.Spec
	if (spec.Scope != "space" && spec.Scope != "global") || strings.TrimSpace(spec.DisplayName) == "" || len(spec.Pages) == 0 {
		return nil, errors.New("extension requires space or global scope, displayName and pages")
	}
	resolve := func(ref string) string { return strings.ReplaceAll(ref, "{{release}}", release) }
	dep, ok := s.deployments[resolve(spec.Readiness.Deployment)]
	if !ok || !marketHTTPPath(spec.Readiness.HTTPPath) {
		return nil, errors.New("extension readiness must reference a rendered Deployment and valid HTTP path")
	}
	if spec.AITools != nil && !marketHTTPPath(spec.AITools.OpenAPIPath) {
		return nil, errors.New("extension aiTools.openapiPath must be a valid HTTP path")
	}
	for _, p := range spec.Pages {
		if (p.Slot != "space-tab" && p.Slot != "sidebar") || strings.TrimSpace(p.Title) == "" || !marketHTTPPath(p.Path) {
			return nil, errors.New("extension requires space-tab or sidebar slot, title and a valid page path")
		}
		svc, ok := s.services[resolve(p.Service)]
		if !ok || !marketPageTarget(&svc, p.Port, &dep) {
			return nil, errors.New("extension page must reference a rendered TCP Service port selecting the readiness Deployment")
		}
	}
	seen := map[string]bool{}
	for _, im := range spec.Images {
		v, err := values.PathValue(im.ValuesKey)
		img, _ := v.(string)
		if err != nil || im.Usage != "workload" || !s.images[img] || seen[im.ValuesKey] {
			return nil, errors.New("extension images must reference unique valuesKey fields used as workload images")
		}
		seen[im.ValuesKey] = true
	}
	return json.Marshal(ext)
}

func marketPageTarget(svc *corev1.Service, port int, dep *appsv1.Deployment) bool {
	if port < 1 || port > 65535 || svc.Spec.Type == corev1.ServiceTypeExternalName || len(svc.Spec.Selector) == 0 || len(dep.Spec.Template.Spec.Containers) == 0 {
		return false
	}
	for k, v := range svc.Spec.Selector {
		if value, ok := dep.Spec.Template.Labels[k]; !ok || value != v {
			return false
		}
	}
	for _, p := range svc.Spec.Ports {
		if int(p.Port) != port || (p.Protocol != "" && p.Protocol != corev1.ProtocolTCP) {
			continue
		}
		if p.TargetPort.Type == intstr.Int {
			return p.TargetPort.IntVal >= 0 && p.TargetPort.IntVal <= 65535
		}
		for _, container := range dep.Spec.Template.Spec.Containers {
			for _, cp := range container.Ports {
				if cp.Name != "" && cp.Name == p.TargetPort.StrVal && (cp.Protocol == "" || cp.Protocol == corev1.ProtocolTCP) {
					return true
				}
			}
		}
	}
	return false
}
