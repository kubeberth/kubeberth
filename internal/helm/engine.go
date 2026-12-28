package helm

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"

	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chart/loader"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/engine"
	"helm.sh/helm/v3/pkg/release"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"sigs.k8s.io/yaml"
)

type ChartSummary struct {
	Name        string            `json:"name"`
	Version     string            `json:"version"`
	AppVersion  string            `json:"appVersion"`
	Description string            `json:"description"`
	ValuesYAML  string            `json:"valuesYaml"`
	SchemaJSON  string            `json:"schemaJson,omitempty"`
	Templates   []string          `json:"templates"`
	Images      []string          `json:"images"`
	Topology    []TopologyNode    `json:"topology"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

type TopologyNode struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

type ReleaseInfo struct {
	Name        string    `json:"name"`
	Namespace   string    `json:"namespace"`
	Revision    int       `json:"revision"`
	Status      string    `json:"status"`
	Chart       string    `json:"chart"`
	AppVersion  string    `json:"appVersion"`
	Description string    `json:"description"`
	Updated     time.Time `json:"updated"`
	ValuesYAML  string    `json:"valuesYaml,omitempty"`
}

type PreflightItem struct {
	Name    string `json:"name"`
	Status  string `json:"status"` // pass | warn | fail
	Message string `json:"message"`
}

type PreflightReport struct {
	Passed bool            `json:"passed"`
	Items  []PreflightItem `json:"items"`
}

type DiffResult struct {
	IsUpgrade      bool     `json:"isUpgrade"`
	CurrentRev     int      `json:"currentRevision"`
	AddedKinds     []string `json:"addedResources"`
	RemovedKinds   []string `json:"removedResources"`
	ModifiedKinds  []string `json:"modifiedResources"`
	UnifiedPreview string   `json:"unifiedPreview"`
	RenderedYAML   string   `json:"renderedYaml"`
}

type VerifyItem struct {
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Ready   bool   `json:"ready"`
	Status  string `json:"status"`
	Message string `json:"message"`
}

type VerifyReport struct {
	ReleaseName string       `json:"releaseName"`
	Namespace   string       `json:"namespace"`
	Passed      bool         `json:"passed"`
	CheckedAt   time.Time    `json:"checkedAt"`
	Summary     string       `json:"summary"`
	Items       []VerifyItem `json:"items"`
}

type Engine struct{}

func NewEngine() *Engine { return &Engine{} }

// ParseChartArchive inspects any standard Helm .tgz archive and extracts white-box metadata,
// default values, values.schema.json, topology nodes, and required container images.
func (e *Engine) ParseChartArchive(tgzBytes []byte) (*ChartSummary, error) {
	ch, err := loader.LoadArchive(bytes.NewReader(tgzBytes))
	if err != nil {
		return nil, fmt.Errorf("load helm chart archive: %w", err)
	}
	summary := &ChartSummary{
		Name:        ch.Metadata.Name,
		Version:     ch.Metadata.Version,
		AppVersion:  ch.Metadata.AppVersion,
		Description: ch.Metadata.Description,
		Annotations: ch.Metadata.Annotations,
		Templates:   make([]string, 0, len(ch.Templates)),
		Images:      []string{},
		Topology:    []TopologyNode{},
	}

	if len(ch.Schema) > 0 {
		summary.SchemaJSON = string(ch.Schema)
	}
	for _, f := range ch.Raw {
		if f.Name == "values.yaml" {
			summary.ValuesYAML = string(f.Data)
			break
		}
	}
	if summary.ValuesYAML == "" && len(ch.Values) > 0 {
		if b, err := yaml.Marshal(ch.Values); err == nil {
			summary.ValuesYAML = string(b)
		}
	}
	for _, tpl := range ch.Templates {
		summary.Templates = append(summary.Templates, tpl.Name)
	}
	sort.Strings(summary.Templates)

	// Best-effort dry-render with default values to discover topology and image list.
	if rendered, err := renderChartLocally(ch, "preview", "default", ch.Values); err == nil {
		summary.Images, summary.Topology = extractImagesAndTopology(rendered)
	}
	return summary, nil
}

func (e *Engine) ListReleases(ctx context.Context, restCfg *rest.Config, namespace string) ([]ReleaseInfo, error) {
	cfg, err := newActionConfig(restCfg, namespace)
	if err != nil {
		return nil, err
	}
	client := action.NewList(cfg)
	client.AllNamespaces = namespace == ""
	client.All = true
	client.SetStateMask()
	rels, err := client.Run()
	if err != nil {
		return nil, err
	}
	out := make([]ReleaseInfo, 0, len(rels))
	for _, r := range rels {
		out = append(out, toReleaseInfo(r, false))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Updated.After(out[j].Updated) })
	return out, nil
}

func (e *Engine) GetReleaseHistory(ctx context.Context, restCfg *rest.Config, namespace, releaseName string) ([]ReleaseInfo, error) {
	cfg, err := newActionConfig(restCfg, namespace)
	if err != nil {
		return nil, err
	}
	hist := action.NewHistory(cfg)
	hist.Max = 20
	rels, err := hist.Run(releaseName)
	if err != nil {
		return nil, err
	}
	out := make([]ReleaseInfo, 0, len(rels))
	for _, r := range rels {
		out = append(out, toReleaseInfo(r, true))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Revision > out[j].Revision })
	return out, nil
}

// PreflightCheck verifies target cluster readiness before installing/upgrading a Helm Chart.
func (e *Engine) PreflightCheck(ctx context.Context, restCfg *rest.Config, namespace, storageClass string) *PreflightReport {
	report := &PreflightReport{Passed: true, Items: []PreflightItem{}}
	cs, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		report.Passed = false
		report.Items = append(report.Items, PreflightItem{Name: "集群连接", Status: "fail", Message: err.Error()})
		return report
	}

	if ver, err := cs.Discovery().ServerVersion(); err != nil {
		report.Passed = false
		report.Items = append(report.Items, PreflightItem{Name: "API Server 连通性", Status: "fail", Message: err.Error()})
		return report
	} else {
		report.Items = append(report.Items, PreflightItem{Name: "API Server 连通性", Status: "pass", Message: "已连通 Kubernetes " + ver.GitVersion})
	}

	if nodes, err := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{}); err == nil {
		ready := 0
		for _, n := range nodes.Items {
			for _, cond := range n.Status.Conditions {
				if cond.Type == "Ready" && cond.Status == "True" {
					ready++
					break
				}
			}
		}
		if ready == 0 {
			report.Passed = false
			report.Items = append(report.Items, PreflightItem{Name: "节点健康度", Status: "fail", Message: "未检测到 Ready 状态节点"})
		} else {
			report.Items = append(report.Items, PreflightItem{Name: "节点健康度", Status: "pass", Message: fmt.Sprintf("%d/%d 节点就绪", ready, len(nodes.Items))})
		}
	}

	if namespace != "" {
		if _, err := cs.CoreV1().Namespaces().Get(ctx, namespace, metav1.GetOptions{}); err != nil {
			report.Items = append(report.Items, PreflightItem{Name: "目标命名空间", Status: "warn", Message: fmt.Sprintf("命名空间 %s 尚不存在，部署时将自动创建", namespace)})
		} else {
			report.Items = append(report.Items, PreflightItem{Name: "目标命名空间", Status: "pass", Message: fmt.Sprintf("命名空间 %s 已就绪", namespace)})
		}
	}

	if scs, err := cs.StorageV1().StorageClasses().List(ctx, metav1.ListOptions{}); err == nil {
		if storageClass != "" {
			found := false
			for _, sc := range scs.Items {
				if sc.Name == storageClass {
					found = true
					break
				}
			}
			if found {
				report.Items = append(report.Items, PreflightItem{Name: "StorageClass 检查", Status: "pass", Message: "目标存储类 " + storageClass + " 存在"})
			} else {
				report.Passed = false
				report.Items = append(report.Items, PreflightItem{Name: "StorageClass 检查", Status: "fail", Message: "集群中不存在指定的存储类 " + storageClass})
			}
		} else if len(scs.Items) == 0 {
			report.Items = append(report.Items, PreflightItem{Name: "StorageClass 检查", Status: "warn", Message: "集群未配置 StorageClass，若应用包含 PVC 可能无法绑定"})
		} else {
			report.Items = append(report.Items, PreflightItem{Name: "StorageClass 检查", Status: "pass", Message: fmt.Sprintf("检测到 %d 个可用存储类", len(scs.Items))})
		}
	}

	return report
}

// PreviewDiff dry-renders the Helm chart with the given values and compares it against the live release if upgrading.
func (e *Engine) PreviewDiff(ctx context.Context, restCfg *rest.Config, namespace, releaseName string, tgzBytes []byte, valuesYAML string) (*DiffResult, error) {
	ch, err := loader.LoadArchive(bytes.NewReader(tgzBytes))
	if err != nil {
		return nil, fmt.Errorf("load chart: %w", err)
	}
	vals, err := parseValuesYAML(valuesYAML)
	if err != nil {
		return nil, fmt.Errorf("parse values yaml: %w", err)
	}
	mergedVals, err := chartutil.CoalesceValues(ch, vals)
	if err != nil {
		return nil, fmt.Errorf("merge values: %w", err)
	}
	newManifest, err := renderChartLocally(ch, releaseName, namespace, mergedVals)
	if err != nil {
		return nil, fmt.Errorf("render helm templates: %w", err)
	}

	res := &DiffResult{
		AddedKinds:    []string{},
		RemovedKinds:  []string{},
		ModifiedKinds: []string{},
		RenderedYAML:  newManifest,
	}

	oldManifest := ""
	if cfg, err := newActionConfig(restCfg, namespace); err == nil {
		getAct := action.NewGet(cfg)
		if existing, err := getAct.Run(releaseName); err == nil && existing != nil {
			res.IsUpgrade = true
			res.CurrentRev = existing.Version
			oldManifest = existing.Manifest
		}
	}

	oldDocs := splitManifestDocs(oldManifest)
	newDocs := splitManifestDocs(newManifest)

	var diffBuf strings.Builder
	for key, newDoc := range newDocs {
		oldDoc, exists := oldDocs[key]
		if !exists {
			res.AddedKinds = append(res.AddedKinds, key)
			diffBuf.WriteString(fmt.Sprintf("+ [新增] %s\n", key))
		} else if strings.TrimSpace(oldDoc) != strings.TrimSpace(newDoc) {
			res.ModifiedKinds = append(res.ModifiedKinds, key)
			diffBuf.WriteString(fmt.Sprintf("~ [变更] %s\n", key))
			diffBuf.WriteString(simpleLineDiff(oldDoc, newDoc))
		}
	}
	for key := range oldDocs {
		if _, exists := newDocs[key]; !exists {
			res.RemovedKinds = append(res.RemovedKinds, key)
			diffBuf.WriteString(fmt.Sprintf("- [移除] %s\n", key))
		}
	}
	sort.Strings(res.AddedKinds)
	sort.Strings(res.ModifiedKinds)
	sort.Strings(res.RemovedKinds)
	if diffBuf.Len() == 0 {
		diffBuf.WriteString("(与当前线上版本无资源差异)")
	}
	res.UnifiedPreview = diffBuf.String()
	return res, nil
}

func isProhibitedIngressKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "ingress", "ingresses", "ingressclass", "ingressclasses", "ingresslist", "ingressclasslist":
		return true
	}
	return false
}

func findProhibitedIngressKindInManifest(manifest string) string {
	lines := strings.Split(strings.ReplaceAll(manifest, "\r\n", "\n"), "\n")
	var cur []string
	check := func() string {
		raw := strings.TrimSpace(strings.Join(cur, "\n"))
		cur = nil
		if raw == "" {
			return ""
		}
		var hdr struct {
			Kind string `json:"kind"`
		}
		if err := yaml.Unmarshal([]byte(raw), &hdr); err == nil && isProhibitedIngressKind(hdr.Kind) {
			return hdr.Kind
		}
		return ""
	}
	for _, ln := range lines {
		if strings.TrimSpace(ln) == "---" {
			if k := check(); k != "" {
				return k
			}
			continue
		}
		cur = append(cur, ln)
	}
	return check()
}

// InstallOrUpgrade executes a 100% standard Helm v3 install or upgrade.
func (e *Engine) InstallOrUpgrade(ctx context.Context, restCfg *rest.Config, namespace, releaseName string, tgzBytes []byte, valuesYAML string) (*ReleaseInfo, error) {
	ch, err := loader.LoadArchive(bytes.NewReader(tgzBytes))
	if err != nil {
		return nil, fmt.Errorf("load chart: %w", err)
	}
	vals, err := parseValuesYAML(valuesYAML)
	if err != nil {
		return nil, fmt.Errorf("parse values yaml: %w", err)
	}
	mergedVals, err := chartutil.CoalesceValues(ch, vals)
	if err != nil {
		return nil, fmt.Errorf("merge values: %w", err)
	}
	rendered, err := renderChartLocally(ch, releaseName, namespace, mergedVals)
	if err != nil {
		return nil, fmt.Errorf("render helm templates: %w", err)
	}
	if badKind := findProhibitedIngressKindInManifest(rendered); badKind != "" {
		return nil, fmt.Errorf("helm deploy rejected: %s is disabled platform-wide; migrate external access to Gateway API HTTPRoute/TCPRoute", badKind)
	}
	cfg, err := newActionConfig(restCfg, namespace)
	if err != nil {
		return nil, err
	}

	// Check if release already exists to choose standard Helm Upgrade vs Install.
	hist := action.NewHistory(cfg)
	hist.Max = 1
	_, histErr := hist.Run(releaseName)
	var rel *release.Release
	if histErr == nil {
		upg := action.NewUpgrade(cfg)
		upg.Namespace = namespace
		upg.Timeout = 5 * time.Minute
		upg.Install = true
		rel, err = upg.RunWithContext(ctx, releaseName, ch, vals)
	} else {
		inst := action.NewInstall(cfg)
		inst.ReleaseName = releaseName
		inst.Namespace = namespace
		inst.CreateNamespace = true
		inst.Timeout = 5 * time.Minute
		rel, err = inst.RunWithContext(ctx, ch, vals)
	}
	if err != nil {
		return nil, fmt.Errorf("helm deploy failed: %w", err)
	}
	info := toReleaseInfo(rel, true)
	return &info, nil
}

func (e *Engine) Rollback(ctx context.Context, restCfg *rest.Config, namespace, releaseName string, revision int) error {
	cfg, err := newActionConfig(restCfg, namespace)
	if err != nil {
		return err
	}
	rb := action.NewRollback(cfg)
	rb.Version = revision
	rb.Timeout = 3 * time.Minute
	return rb.Run(releaseName)
}

func (e *Engine) Uninstall(ctx context.Context, restCfg *rest.Config, namespace, releaseName string) error {
	cfg, err := newActionConfig(restCfg, namespace)
	if err != nil {
		return err
	}
	un := action.NewUninstall(cfg)
	un.Timeout = 3 * time.Minute
	_, err = un.Run(releaseName)
	return err
}

// VerifyRelease inspects live workloads & pods in the target namespace and generates a post-deploy acceptance report.
func (e *Engine) VerifyRelease(ctx context.Context, restCfg *rest.Config, namespace, releaseName string) (*VerifyReport, error) {
	cs, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return nil, err
	}
	rep := &VerifyReport{
		ReleaseName: releaseName,
		Namespace:   namespace,
		Passed:      true,
		CheckedAt:   time.Now().UTC(),
		Items:       []VerifyItem{},
	}

	if deps, err := cs.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, d := range deps.Items {
			desired := int32(1)
			if d.Spec.Replicas != nil {
				desired = *d.Spec.Replicas
			}
			ok := d.Status.ReadyReplicas >= desired
			if !ok {
				rep.Passed = false
			}
			rep.Items = append(rep.Items, VerifyItem{
				Kind: "Deployment", Name: d.Name, Ready: ok,
				Status:  fmt.Sprintf("%d/%d Ready", d.Status.ReadyReplicas, desired),
				Message: condMessage(ok, "所有副本已就绪", "仍有副本启动中或异常"),
			})
		}
	}

	if sts, err := cs.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, s := range sts.Items {
			desired := int32(1)
			if s.Spec.Replicas != nil {
				desired = *s.Spec.Replicas
			}
			ok := s.Status.ReadyReplicas >= desired
			if !ok {
				rep.Passed = false
			}
			rep.Items = append(rep.Items, VerifyItem{
				Kind: "StatefulSet", Name: s.Name, Ready: ok,
				Status:  fmt.Sprintf("%d/%d Ready", s.Status.ReadyReplicas, desired),
				Message: condMessage(ok, "有状态实例已就绪", "有状态副本尚未全部就绪"),
			})
		}
	}

	if pvcs, err := cs.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, p := range pvcs.Items {
			ok := string(p.Status.Phase) == "Bound"
			if !ok {
				rep.Passed = false
			}
			rep.Items = append(rep.Items, VerifyItem{
				Kind: "PVC", Name: p.Name, Ready: ok,
				Status:  string(p.Status.Phase),
				Message: condMessage(ok, "存储卷已绑定", "存储卷未完成绑定"),
			})
		}
	}

	if svcs, err := cs.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, s := range svcs.Items {
			rep.Items = append(rep.Items, VerifyItem{
				Kind: "Service", Name: s.Name, Ready: true,
				Status:  string(s.Spec.Type),
				Message: fmt.Sprintf("ClusterIP %s", s.Spec.ClusterIP),
			})
		}
	}

	if len(rep.Items) == 0 {
		rep.Summary = "命名空间下尚未发现运行中资源"
	} else if rep.Passed {
		rep.Summary = fmt.Sprintf("验收通过：共检查 %d 项核心交付组件，全部处于就绪状态", len(rep.Items))
	} else {
		rep.Summary = fmt.Sprintf("待收敛：共检查 %d 项组件，部分副本或存储仍在启动/异常中", len(rep.Items))
	}
	return rep, nil
}

// --- Helpers ---

func newActionConfig(restCfg *rest.Config, namespace string) (*action.Configuration, error) {
	cfg := new(action.Configuration)
	getter := &restClientGetter{cfg: rest.CopyConfig(restCfg), ns: namespace}
	if err := cfg.Init(getter, namespace, "secret", func(format string, v ...any) {}); err != nil {
		return nil, fmt.Errorf("init helm action config: %w", err)
	}
	return cfg, nil
}

type restClientGetter struct {
	cfg *rest.Config
	ns  string
}

func (r *restClientGetter) ToRESTConfig() (*rest.Config, error) { return r.cfg, nil }
func (r *restClientGetter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	dc, err := discovery.NewDiscoveryClientForConfig(r.cfg)
	if err != nil {
		return nil, err
	}
	return memory.NewMemCacheClient(dc), nil
}
func (r *restClientGetter) ToRESTMapper() (meta.RESTMapper, error) {
	dc, err := r.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	return restmapper.NewDeferredDiscoveryRESTMapper(dc), nil
}
func (r *restClientGetter) ToRawKubeConfigLoader() clientcmd.ClientConfig {
	return &staticClientConfig{ns: r.ns}
}

type staticClientConfig struct{ ns string }

func (s *staticClientConfig) RawConfig() (clientcmdapi.Config, error) {
	return *clientcmdapi.NewConfig(), nil
}
func (s *staticClientConfig) ClientConfig() (*rest.Config, error) { return nil, nil }
func (s *staticClientConfig) Namespace() (string, bool, error)    { return s.ns, s.ns != "", nil }
func (s *staticClientConfig) ConfigAccess() clientcmd.ConfigAccess {
	return clientcmd.NewDefaultClientConfigLoadingRules()
}

var _ genericclioptions.RESTClientGetter = (*restClientGetter)(nil)

func renderChartLocally(ch *chart.Chart, releaseName, namespace string, vals map[string]any) (string, error) {
	if releaseName == "" {
		releaseName = "release"
	}
	if namespace == "" {
		namespace = "default"
	}
	opts := chartutil.ReleaseOptions{
		Name:      releaseName,
		Namespace: namespace,
		IsInstall: true,
	}
	valsToRender, err := chartutil.ToRenderValues(ch, vals, opts, nil)
	if err != nil {
		return "", err
	}
	files, err := engine.Render(ch, valsToRender)
	if err != nil {
		return "", err
	}
	keys := make([]string, 0, len(files))
	for k := range files {
		if strings.HasSuffix(k, ".yaml") || strings.HasSuffix(k, ".yml") {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	var buf bytes.Buffer
	for _, k := range keys {
		content := strings.TrimSpace(files[k])
		if content == "" {
			continue
		}
		buf.WriteString("---\n# Source: " + k + "\n")
		buf.WriteString(content + "\n")
	}
	return buf.String(), nil
}

func extractImagesAndTopology(manifest string) ([]string, []TopologyNode) {
	imgSet := map[string]struct{}{}
	var topo []TopologyNode
	for _, doc := range strings.Split(manifest, "\n---") {
		doc = strings.TrimSpace(doc)
		if doc == "" {
			continue
		}
		var obj map[string]any
		if err := yaml.Unmarshal([]byte(doc), &obj); err != nil || obj == nil {
			continue
		}
		kind, _ := obj["kind"].(string)
		metaObj, _ := obj["metadata"].(map[string]any)
		name, _ := metaObj["name"].(string)
		if kind != "" && name != "" {
			topo = append(topo, TopologyNode{Kind: kind, Name: name})
		}
		walkForImages(obj, imgSet)
	}
	imgs := make([]string, 0, len(imgSet))
	for im := range imgSet {
		imgs = append(imgs, im)
	}
	sort.Strings(imgs)
	return imgs, topo
}

func walkForImages(v any, out map[string]struct{}) {
	switch cur := v.(type) {
	case map[string]any:
		if img, ok := cur["image"].(string); ok && img != "" && !strings.Contains(img, "{{") {
			out[img] = struct{}{}
		}
		for _, child := range cur {
			walkForImages(child, out)
		}
	case []any:
		for _, item := range cur {
			walkForImages(item, out)
		}
	}
}

func parseValuesYAML(raw string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		return map[string]any{}, nil
	}
	var m map[string]any
	if err := yaml.Unmarshal([]byte(raw), &m); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]any{}
	}
	return m, nil
}

func toReleaseInfo(r *release.Release, includeValues bool) ReleaseInfo {
	info := ReleaseInfo{
		Name:      r.Name,
		Namespace: r.Namespace,
		Revision:  r.Version,
	}
	if r.Info != nil {
		info.Status = string(r.Info.Status)
		info.Description = r.Info.Description
		info.Updated = r.Info.LastDeployed.Time
	}
	if r.Chart != nil && r.Chart.Metadata != nil {
		info.Chart = fmt.Sprintf("%s-%s", r.Chart.Metadata.Name, r.Chart.Metadata.Version)
		info.AppVersion = r.Chart.Metadata.AppVersion
	}
	if includeValues && len(r.Config) > 0 {
		if b, err := yaml.Marshal(r.Config); err == nil {
			info.ValuesYAML = string(b)
		}
	}
	return info
}

func splitManifestDocs(manifest string) map[string]string {
	docs := map[string]string{}
	for _, raw := range strings.Split(manifest, "\n---") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		var obj struct {
			Kind     string `json:"kind"`
			Metadata struct {
				Name string `json:"name"`
			} `json:"metadata"`
		}
		if err := yaml.Unmarshal([]byte(raw), &obj); err == nil && obj.Kind != "" && obj.Metadata.Name != "" {
			docs[obj.Kind+"/"+obj.Metadata.Name] = raw
		}
	}
	return docs
}

func simpleLineDiff(oldDoc, newDoc string) string {
	oldLines := strings.Split(oldDoc, "\n")
	newLines := strings.Split(newDoc, "\n")
	oldSet := map[string]int{}
	for _, l := range oldLines {
		oldSet[l]++
	}
	newSet := map[string]int{}
	for _, l := range newLines {
		newSet[l]++
	}
	var buf strings.Builder
	for _, l := range oldLines {
		if newSet[l] == 0 {
			buf.WriteString("  - " + l + "\n")
		}
	}
	for _, l := range newLines {
		if oldSet[l] == 0 {
			buf.WriteString("  + " + l + "\n")
		}
	}
	return buf.String()
}

func condMessage(ok bool, a, b string) string {
	if ok {
		return a
	}
	return b
}

// Discard io.Reader helper reference check.
var _ = io.EOF
