package capture

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/yaml"
)

type Hazard struct {
	Severity   string `json:"severity"` // error | warning | info
	Code       string `json:"code"`
	Resource   string `json:"resource"`
	Message    string `json:"message"`
	Suggestion string `json:"suggestion"`
}

type ConfigKeyItem struct {
	ResourceID   string `json:"resourceId"` // e.g. ConfigMap/app-config
	ResourceKind string `json:"resourceKind"`
	ResourceName string `json:"resourceName"`
	Key          string `json:"key"`
	DefaultValue string `json:"defaultValue"`
	IsSecret     bool   `json:"isSecret"`
	Layer        string `json:"layer"` // infra | app
}

type CandidateResource struct {
	ID                 string   `json:"id"` // Kind/Name
	Kind               string   `json:"kind"`
	APIGroup           string   `json:"apiGroup"`
	Resource           string   `json:"resource"`
	Name               string   `json:"name"`
	Images             []string `json:"images,omitempty"`
	Replicas           *int32   `json:"replicas,omitempty"`
	Ports              []string `json:"ports,omitempty"`
	StorageSize        string   `json:"storageSize,omitempty"`
	CreatedByUser      string   `json:"createdByUser,omitempty"`
	CreatedByUserID    string   `json:"createdByUserId,omitempty"`
	SuggestedOptional  bool     `json:"suggestedOptional"`
	OptionalReason     string   `json:"optionalReason,omitempty"`
	SelectedByDefault  bool     `json:"selectedByDefault"`
}

type CapturePlan struct {
	ClusterID           string              `json:"clusterId"`
	Namespace           string              `json:"namespace"`
	DefaultChartName    string              `json:"defaultChartName"`
	DefaultStorageClass string              `json:"defaultStorageClass"`
	Resources           []CandidateResource `json:"resources"`
	ConfigKeys          []ConfigKeyItem     `json:"configKeys"`
	Hazards             []Hazard            `json:"hazards"`
	Images              []string            `json:"images"`
}

type ExposedConfigSpec struct {
	ResourceKind string `json:"resourceKind"` // ConfigMap | Secret
	ResourceName string `json:"resourceName"`
	Key          string `json:"key"`
	ValueKey     string `json:"valueKey"`    // sanitized parameter key in values.yaml
	Layer        string `json:"layer"`       // infra | app
	Description  string `json:"description"` // shown in white-box form
	Required     bool   `json:"required"`
}

type ExportRequest struct {
	ChartName      string              `json:"chartName"`
	ChartVersion   string              `json:"chartVersion"`
	AppVersion     string              `json:"appVersion"`
	Description    string              `json:"description"`
	ResourceIDs    []string            `json:"resourceIds"`    // selected Kind/Name
	OptionalDepIDs []string            `json:"optionalDepIds"` // Kind/Name wrapped in dependencies.<k>.enabled
	ExposedConfigs []ExposedConfigSpec `json:"exposedConfigs"`
	ImageRegistry  string              `json:"imageRegistry"`
	StorageClass   string              `json:"storageClass"`
}

type ChartResult struct {
	ChartName    string            `json:"chartName"`
	ChartVersion string            `json:"chartVersion"`
	ChartYAML    string            `json:"chartYaml"`
	ValuesYAML   string            `json:"valuesYaml"`
	SchemaJSON   string            `json:"schemaJson"`
	Templates    map[string]string `json:"templates"`
	Images       []string          `json:"images"`
	Hazards      []Hazard          `json:"hazards"`
	ArchiveBytes []byte            `json:"-"`
}

type Engine struct {
	k8sMgr *k8s.Manager
}

func NewEngine(k8sMgr *k8s.Manager) *Engine {
	return &Engine{k8sMgr: k8sMgr}
}

type rawNamespaceSnapshot struct {
	deps []appsv1.Deployment
	sts  []appsv1.StatefulSet
	ds   []appsv1.DaemonSet
	svcs []corev1.Service
	ings []networkingv1.Ingress
	pvcs []corev1.PersistentVolumeClaim
	cms  []corev1.ConfigMap
	secs []corev1.Secret
	jobs []batchv1.Job
	cjs  []batchv1.CronJob
}

func (e *Engine) fetchSnapshot(ctx context.Context, c *store.Cluster, ns string) (*rawNamespaceSnapshot, error) {
	cc, err := e.k8sMgr.GetClient(c)
	if err != nil {
		return nil, err
	}
	snap := &rawNamespaceSnapshot{}
	var wg sync.WaitGroup
	wg.Add(10)
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.deps = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.AppsV1().StatefulSets(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.sts = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.AppsV1().DaemonSets(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.ds = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.CoreV1().Services(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.svcs = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.NetworkingV1().Ingresses(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.ings = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.CoreV1().PersistentVolumeClaims(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.pvcs = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.CoreV1().ConfigMaps(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.cms = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.CoreV1().Secrets(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.secs = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.BatchV1().Jobs(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.jobs = l.Items
		}
	}()
	go func() {
		defer wg.Done()
		if l, err := cc.Clientset.BatchV1().CronJobs(ns).List(ctx, metav1.ListOptions{}); err == nil {
			snap.cjs = l.Items
		}
	}()
	wg.Wait()
	return snap, nil
}

// InspectSpace scans a Space namespace and returns top-level exportable resources, config keys, and delivery hazards.
func (e *Engine) InspectSpace(
	ctx context.Context,
	c *store.Cluster,
	ns string,
	attrs []*store.ResourceAttribution,
	audits []*store.AuditEvent,
) (*CapturePlan, error) {
	snap, err := e.fetchSnapshot(ctx, c, ns)
	if err != nil {
		return nil, err
	}

	attrMap := map[string]*store.ResourceAttribution{}
	for _, a := range attrs {
		attrMap[fmt.Sprintf("%s/%s/%s", a.APIGroup, a.Resource, a.Name)] = a
	}

	plan := &CapturePlan{
		ClusterID:           c.ID,
		Namespace:           ns,
		DefaultChartName:    sanitizeHelmName(ns),
		DefaultStorageClass: c.DefaultStorageClass,
		Resources:           []CandidateResource{},
		ConfigKeys:          []ConfigKeyItem{},
		Hazards:             []Hazard{},
	}
	imgSet := map[string]struct{}{}
	addImg := func(img string) {
		if img != "" {
			imgSet[img] = struct{}{}
		}
	}

	attachAttr := func(cr *CandidateResource) {
		if a := attrMap[fmt.Sprintf("%s/%s/%s", cr.APIGroup, cr.Resource, cr.Name)]; a != nil {
			cr.CreatedByUser = a.CreatedByUser
			cr.CreatedByUserID = a.CreatedByUserID
		}
	}

	checkPodSpec := func(resID string, spec corev1.PodSpec) []string {
		var imgs []string
		for _, ctr := range append(append([]corev1.Container{}, spec.InitContainers...), spec.Containers...) {
			imgs = append(imgs, ctr.Image)
			addImg(ctr.Image)
			if isUnpinnedImage(ctr.Image) {
				plan.Hazards = append(plan.Hazards, Hazard{
					Severity:   "warning",
					Code:       "IMAGE_LATEST_TAG",
					Resource:   resID,
					Message:    fmt.Sprintf("容器 %s 使用了未锁定版本的镜像 %q", ctr.Name, ctr.Image),
					Suggestion: "建议锁定具体版本号（如 :1.27.0），避免测试/生产/离线交付时镜像不一致。",
				})
			}
		}
		for _, ctr := range spec.Containers {
			if ctr.ReadinessProbe == nil && ctr.LivenessProbe == nil {
				plan.Hazards = append(plan.Hazards, Hazard{
					Severity:   "info",
					Code:       "MISSING_PROBES",
					Resource:   resID,
					Message:    fmt.Sprintf("容器 %s 未配置 readinessProbe / livenessProbe", ctr.Name),
					Suggestion: "建议补全健康探针，便于交付验收自动判断服务是否真正就绪。",
				})
			}
		}
		for _, vol := range spec.Volumes {
			if vol.HostPath != nil {
				plan.Hazards = append(plan.Hazards, Hazard{
					Severity:   "error",
					Code:       "HOSTPATH_VOLUME",
					Resource:   resID,
					Message:    fmt.Sprintf("卷 %s 挂载了宿主机 hostPath (%s)", vol.Name, vol.HostPath.Path),
					Suggestion: "离线客户集群通常不允许或不存在该宿主机路径，请改用 PersistentVolumeClaim。",
				})
			}
		}
		return imgs
	}

	for _, d := range snap.deps {
		id := "Deployment/" + d.Name
		imgs := checkPodSpec(id, d.Spec.Template.Spec)
		opt, reason := detectOptionalMiddleware(d.Name, imgs)
		if opt && !hasPVCVolume(d.Spec.Template.Spec.Volumes) {
			plan.Hazards = append(plan.Hazards, Hazard{
				Severity:   "warning",
				Code:       "STATEFUL_NO_PVC",
				Resource:   id,
				Message:    fmt.Sprintf("疑似中间件组件 %s 未挂载 PVC，重建后数据将丢失", d.Name),
				Suggestion: "生产交付建议标记为可选内置依赖（默认连客户外部库），或挂载 PVC 持久化。",
			})
		}
		cr := CandidateResource{
			ID: id, Kind: "Deployment", APIGroup: "apps", Resource: "deployments", Name: d.Name,
			Images: imgs, Replicas: d.Spec.Replicas, SuggestedOptional: opt, OptionalReason: reason, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, s := range snap.sts {
		id := "StatefulSet/" + s.Name
		imgs := checkPodSpec(id, s.Spec.Template.Spec)
		opt, reason := detectOptionalMiddleware(s.Name, imgs)
		cr := CandidateResource{
			ID: id, Kind: "StatefulSet", APIGroup: "apps", Resource: "statefulsets", Name: s.Name,
			Images: imgs, Replicas: s.Spec.Replicas, SuggestedOptional: opt, OptionalReason: reason, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, d := range snap.ds {
		id := "DaemonSet/" + d.Name
		imgs := checkPodSpec(id, d.Spec.Template.Spec)
		cr := CandidateResource{
			ID: id, Kind: "DaemonSet", APIGroup: "apps", Resource: "daemonsets", Name: d.Name,
			Images: imgs, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, s := range snap.svcs {
		id := "Service/" + s.Name
		var ports []string
		for _, p := range s.Spec.Ports {
			ports = append(ports, fmt.Sprintf("%d/%s", p.Port, p.Protocol))
		}
		opt, reason := detectOptionalMiddleware(s.Name, nil)
		cr := CandidateResource{
			ID: id, Kind: "Service", APIGroup: "", Resource: "services", Name: s.Name,
			Ports: ports, SuggestedOptional: opt, OptionalReason: reason, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, ig := range snap.ings {
		id := "Ingress/" + ig.Name
		var hosts []string
		for _, r := range ig.Spec.Rules {
			if r.Host != "" {
				hosts = append(hosts, r.Host)
			}
		}
		cr := CandidateResource{
			ID: id, Kind: "Ingress", APIGroup: "networking.k8s.io", Resource: "ingresses", Name: ig.Name,
			Ports: hosts, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, p := range snap.pvcs {
		// Skip PVCs owned by StatefulSets (volumeClaimTemplates already handle them).
		if len(p.OwnerReferences) > 0 {
			continue
		}
		id := "PersistentVolumeClaim/" + p.Name
		sz := ""
		if qty, ok := p.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
			sz = qty.String()
		}
		cr := CandidateResource{
			ID: id, Kind: "PersistentVolumeClaim", APIGroup: "", Resource: "persistentvolumeclaims", Name: p.Name,
			StorageSize: sz, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, cm := range snap.cms {
		if cm.Name == "kube-root-ca.crt" {
			continue
		}
		id := "ConfigMap/" + cm.Name
		cr := CandidateResource{
			ID: id, Kind: "ConfigMap", APIGroup: "", Resource: "configmaps", Name: cm.Name, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)

		keys := make([]string, 0, len(cm.Data))
		for k := range cm.Data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			val := cm.Data[k]
			if len(val) > 200 {
				continue // skip huge multi-line files from scalar env extraction
			}
			plan.ConfigKeys = append(plan.ConfigKeys, ConfigKeyItem{
				ResourceID: id, ResourceKind: "ConfigMap", ResourceName: cm.Name,
				Key: k, DefaultValue: val, IsSecret: false, Layer: guessConfigLayer(k),
			})
		}
	}

	for _, sc := range snap.secs {
		if sc.Type == corev1.SecretTypeServiceAccountToken ||
			strings.HasPrefix(string(sc.Type), "helm.sh/release") ||
			sc.Name == "kubeberth-registry-cred" {
			continue
		}
		id := "Secret/" + sc.Name
		cr := CandidateResource{
			ID: id, Kind: "Secret", APIGroup: "", Resource: "secrets", Name: sc.Name, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)

		keys := make([]string, 0, len(sc.Data))
		for k := range sc.Data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			plan.ConfigKeys = append(plan.ConfigKeys, ConfigKeyItem{
				ResourceID: id, ResourceKind: "Secret", ResourceName: sc.Name,
				Key: k, DefaultValue: "", IsSecret: true, Layer: guessConfigLayer(k),
			})
		}
	}

	for _, j := range snap.jobs {
		if len(j.OwnerReferences) > 0 {
			continue // skip CronJob-spawned jobs
		}
		id := "Job/" + j.Name
		imgs := checkPodSpec(id, j.Spec.Template.Spec)
		cr := CandidateResource{
			ID: id, Kind: "Job", APIGroup: "batch", Resource: "jobs", Name: j.Name,
			Images: imgs, SelectedByDefault: false,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	for _, cj := range snap.cjs {
		id := "CronJob/" + cj.Name
		imgs := checkPodSpec(id, cj.Spec.JobTemplate.Spec.Template.Spec)
		cr := CandidateResource{
			ID: id, Kind: "CronJob", APIGroup: "batch", Resource: "cronjobs", Name: cj.Name,
			Images: imgs, SelectedByDefault: true,
		}
		attachAttr(&cr)
		plan.Resources = append(plan.Resources, cr)
	}

	// Flag recorded manual kubectl exec calls in this namespace!
	execCount := 0
	execPods := map[string]struct{}{}
	for _, ev := range audits {
		if ev.IsExec && ev.Namespace == ns {
			execCount++
			if ev.Name != "" {
				execPods[ev.Name] = struct{}{}
			}
		}
	}
	if execCount > 0 {
		podList := make([]string, 0, len(execPods))
		for p := range execPods {
			podList = append(podList, p)
		}
		sort.Strings(podList)
		plan.Hazards = append(plan.Hazards, Hazard{
			Severity:   "warning",
			Code:       "MANUAL_EXEC_DETECTED",
			Resource:   strings.Join(podList, ", "),
			Message:    fmt.Sprintf("审计日志检测到该泊位曾发生 %d 次手工 kubectl exec 操作", execCount),
			Suggestion: "手工在容器内执行的建表/改文件操作不会自动进入 Helm Chart，请确认是否需要固化为 InitContainer 或 Helm Hook Job。",
		})
	}

	for img := range imgSet {
		plan.Images = append(plan.Images, img)
	}
	sort.Strings(plan.Images)

	return plan, nil
}

// ExportChart generates a clean, standard, white-box Helm v3 Chart (.tgz) + values.schema.json.
func (e *Engine) ExportChart(
	ctx context.Context,
	c *store.Cluster,
	ns string,
	req ExportRequest,
	audits []*store.AuditEvent,
) (*ChartResult, error) {
	snap, err := e.fetchSnapshot(ctx, c, ns)
	if err != nil {
		return nil, err
	}
	plan, _ := e.InspectSpace(ctx, c, ns, nil, audits)

	req.ChartName = sanitizeHelmName(req.ChartName)
	if req.ChartName == "" {
		req.ChartName = sanitizeHelmName(ns)
	}
	if strings.TrimSpace(req.Description) == "" {
		req.Description = fmt.Sprintf("Exported by KubeBerth from berth namespace %s", ns)
	}
	return buildChart(snap, req, plan, map[string]string{
		"kubeberth.io/exported-from": ns,
		"kubeberth.io/exported-at":   time.Now().UTC().Format(time.RFC3339),
	})
}

// buildChart only serializes the supplied snapshot. Market drafts use a
// separate, minimal snapshot and omit source annotations.
func buildChart(snap *rawNamespaceSnapshot, req ExportRequest, plan *CapturePlan, annotations map[string]string) (*ChartResult, error) {
	chartName := req.ChartName
	chartVersion := strings.TrimSpace(req.ChartVersion)
	if chartVersion == "" {
		chartVersion = "0.1.0"
	}
	appVersion := strings.TrimSpace(req.AppVersion)
	if appVersion == "" {
		appVersion = "1.0.0"
	}

	selected := map[string]bool{}
	for _, id := range req.ResourceIDs {
		selected[id] = true
	}
	selectAll := len(selected) == 0

	optDeps := map[string]bool{}
	for _, id := range req.OptionalDepIDs {
		optDeps[id] = true
	}

	exposedByRes := map[string][]ExposedConfigSpec{}
	for _, ec := range req.ExposedConfigs {
		resID := ec.ResourceKind + "/" + ec.ResourceName
		exposedByRes[resID] = append(exposedByRes[resID], ec)
	}

	// Structured values.yaml model (cleanly separated into global/infra, workloads, services, ingresses, storage, dependencies, config, secrets)
	values := map[string]any{
		"global": map[string]any{
			"imageRegistry": strings.TrimRight(strings.TrimSpace(req.ImageRegistry), "/"),
			"storageClass":  strings.TrimSpace(req.StorageClass),
		},
	}
	workloadsVal := map[string]any{}
	servicesVal := map[string]any{}
	ingressesVal := map[string]any{}
	storageVal := map[string]any{}
	depsVal := map[string]any{}
	configVal := map[string]any{}
	secretsVal := map[string]any{}

	// Build values.schema.json with x-kubeberth-layer annotations (infra vs app)
	schemaProps := map[string]any{
		"global": map[string]any{
			"type":            "object",
			"title":           "全局环境底座 (Infra)",
			"x-kubeberth-layer": "infra",
			"properties": map[string]any{
				"imageRegistry": map[string]any{
					"type":        "string",
					"title":       "私有镜像仓库前缀",
					"description": "离线/私仓交付时填写（如 harbor.customer.local/app），留空则保持默认镜像地址",
				},
				"storageClass": map[string]any{
					"type":        "string",
					"title":       "默认 StorageClass",
					"description": "覆盖所有 PVC 的存储类，留空使用集群默认",
				},
			},
		},
	}
	workloadSchemaProps := map[string]any{}
	serviceSchemaProps := map[string]any{}
	ingressSchemaProps := map[string]any{}
	storageSchemaProps := map[string]any{}
	depSchemaProps := map[string]any{}
	configSchemaProps := map[string]any{}
	secretSchemaProps := map[string]any{}

	templates := map[string]string{
		"_helpers.tpl": buildHelpersTemplate(chartName),
	}
	imgSet := map[string]struct{}{}

	// Helper to replace image literals in marshaled pod spec with clean Helm template expressions.
	parameterizeWorkload := func(kind, name string, replicas *int32, podSpec *corev1.PodSpec, rawObj any) error {
		key := sanitizeValueKey(name)
		wVal := map[string]any{}
		wSchema := map[string]any{}
		replacements := map[string]string{}

		if replicas != nil {
			wVal["replicas"] = *replicas
			wSchema["replicas"] = map[string]any{"type": "integer", "title": "副本数", "minimum": 0}
		}

		// Parameterize first container image cleanly (multi-container uses containers map).
		if len(podSpec.Containers) == 1 {
			origImg := podSpec.Containers[0].Image
			imgSet[origImg] = struct{}{}
			repo, tag := splitImageRepoTag(origImg)
			wVal["image"] = map[string]any{"repository": repo, "tag": tag}
			wSchema["image"] = map[string]any{
				"type":  "object",
				"title": "容器镜像",
				"properties": map[string]any{
					"repository": map[string]any{"type": "string", "title": "镜像仓库/名"},
					"tag":        map[string]any{"type": "string", "title": "镜像标签"},
				},
			}
			placeholder := fmt.Sprintf("__KB_IMG_%s__", key)
			podSpec.Containers[0].Image = placeholder
			replacements[placeholder] = fmt.Sprintf(`{{ include "%s.image" (dict "global" .Values.global "image" .Values.workloads.%s.image) }}`, chartName, key)
		} else if len(podSpec.Containers) > 1 {
			ctrsVal := map[string]any{}
			ctrsSchema := map[string]any{}
			for i := range podSpec.Containers {
				cKey := sanitizeValueKey(podSpec.Containers[i].Name)
				origImg := podSpec.Containers[i].Image
				imgSet[origImg] = struct{}{}
				repo, tag := splitImageRepoTag(origImg)
				ctrsVal[cKey] = map[string]any{"repository": repo, "tag": tag}
				ctrsSchema[cKey] = map[string]any{
					"type":  "object",
					"title": podSpec.Containers[i].Name,
					"properties": map[string]any{
						"repository": map[string]any{"type": "string", "title": "镜像仓库/名"},
						"tag":        map[string]any{"type": "string", "title": "镜像标签"},
					},
				}
				placeholder := fmt.Sprintf("__KB_IMG_%s_%s__", key, cKey)
				podSpec.Containers[i].Image = placeholder
				replacements[placeholder] = fmt.Sprintf(`{{ include "%s.image" (dict "global" .Values.global "image" .Values.workloads.%s.containers.%s) }}`, chartName, key, cKey)
			}
			wVal["containers"] = ctrsVal
			wSchema["containers"] = map[string]any{"type": "object", "title": "容器镜像组", "properties": ctrsSchema}
		}

		for _, ic := range podSpec.InitContainers {
			imgSet[ic.Image] = struct{}{}
		}

		workloadsVal[key] = wVal
		workloadSchemaProps[key] = map[string]any{
			"type":              "object",
			"title":             fmt.Sprintf("%s (%s)", name, kind),
			"x-kubeberth-layer": "infra",
			"properties":        wSchema,
		}

		rendered, err := marshalCleanK8sObject(rawObj)
		if err != nil {
			return err
		}
		// Replace image placeholders.
		for ph, expr := range replacements {
			rendered = strings.ReplaceAll(rendered, ph, expr)
		}
		// Replace replicas line cleanly if present.
		if replicas != nil {
			rendered = replaceFirstYAMLField(rendered, "replicas:", fmt.Sprintf("{{ .Values.workloads.%s.replicas }}", key))
		}

		id := kind + "/" + name
		if optDeps[id] {
			depsVal[key] = map[string]any{"enabled": true}
			depSchemaProps[key] = map[string]any{
				"type":              "object",
				"title":             fmt.Sprintf("内置依赖: %s", name),
				"x-kubeberth-layer": "infra",
				"properties": map[string]any{
					"enabled": map[string]any{
						"type":        "boolean",
						"title":       "启用内置实例（关闭后可改连外部已有中间件）",
						"default":     true,
					},
				},
			}
			rendered = fmt.Sprintf("{{- if .Values.dependencies.%s.enabled }}\n%s{{- end }}\n", key, rendered)
		}

		fileName := fmt.Sprintf("%s-%s.yaml", strings.ToLower(kind), sanitizeHelmName(name))
		templates[fileName] = rendered
		return nil
	}

	// Process Deployments
	for _, item := range snap.deps {
		id := "Deployment/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "apps/v1"
		cp.Kind = "Deployment"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Status = appsv1.DeploymentStatus{}
		if err := parameterizeWorkload("Deployment", cp.Name, cp.Spec.Replicas, &cp.Spec.Template.Spec, cp); err != nil {
			return nil, err
		}
	}

	// Process StatefulSets
	for _, item := range snap.sts {
		id := "StatefulSet/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "apps/v1"
		cp.Kind = "StatefulSet"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Status = appsv1.StatefulSetStatus{}
		if err := parameterizeWorkload("StatefulSet", cp.Name, cp.Spec.Replicas, &cp.Spec.Template.Spec, cp); err != nil {
			return nil, err
		}
	}

	// Process DaemonSets
	for _, item := range snap.ds {
		id := "DaemonSet/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "apps/v1"
		cp.Kind = "DaemonSet"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Status = appsv1.DaemonSetStatus{}
		if err := parameterizeWorkload("DaemonSet", cp.Name, nil, &cp.Spec.Template.Spec, cp); err != nil {
			return nil, err
		}
	}

	// Process Services
	for _, item := range snap.svcs {
		id := "Service/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "v1"
		cp.Kind = "Service"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Spec.ClusterIP = ""
		cp.Spec.ClusterIPs = nil
		cp.Status = corev1.ServiceStatus{}

		key := sanitizeValueKey(cp.Name)
		svcType := string(cp.Spec.Type)
		if svcType == "" {
			svcType = "ClusterIP"
		}
		servicesVal[key] = map[string]any{"type": svcType}
		serviceSchemaProps[key] = map[string]any{
			"type":              "object",
			"title":             fmt.Sprintf("Service: %s", cp.Name),
			"x-kubeberth-layer": "infra",
			"properties": map[string]any{
				"type": map[string]any{
					"type":  "string",
					"title": "暴露类型",
					"enum":  []string{"ClusterIP", "NodePort", "LoadBalancer"},
				},
			},
		}
		cp.Spec.Type = corev1.ServiceType("__KB_SVCTYPE__")
		rendered, err := marshalCleanK8sObject(cp)
		if err != nil {
			return nil, err
		}
		rendered = strings.ReplaceAll(rendered, "__KB_SVCTYPE__", fmt.Sprintf("{{ .Values.services.%s.type }}", key))
		if optDeps[id] {
			if _, ok := depsVal[key]; !ok {
				depsVal[key] = map[string]any{"enabled": true}
				depSchemaProps[key] = map[string]any{
					"type": "object", "title": fmt.Sprintf("内置依赖: %s", cp.Name), "x-kubeberth-layer": "infra",
					"properties": map[string]any{"enabled": map[string]any{"type": "boolean", "title": "启用内置实例", "default": true}},
				}
			}
			rendered = fmt.Sprintf("{{- if .Values.dependencies.%s.enabled }}\n%s{{- end }}\n", key, rendered)
		}
		templates["service-"+sanitizeHelmName(cp.Name)+".yaml"] = rendered
	}

	// Process Ingresses
	for _, item := range snap.ings {
		id := "Ingress/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "networking.k8s.io/v1"
		cp.Kind = "Ingress"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Status = networkingv1.IngressStatus{}

		key := sanitizeValueKey(cp.Name)
		firstHost := ""
		if len(cp.Spec.Rules) > 0 && cp.Spec.Rules[0].Host != "" {
			firstHost = cp.Spec.Rules[0].Host
			cp.Spec.Rules[0].Host = "__KB_ING_HOST__"
		}
		ingressesVal[key] = map[string]any{"host": firstHost}
		ingressSchemaProps[key] = map[string]any{
			"type":              "object",
			"title":             fmt.Sprintf("Ingress: %s", cp.Name),
			"x-kubeberth-layer": "infra",
			"properties": map[string]any{
				"host": map[string]any{"type": "string", "title": "访问域名"},
			},
		}
		rendered, err := marshalCleanK8sObject(cp)
		if err != nil {
			return nil, err
		}
		rendered = strings.ReplaceAll(rendered, "__KB_ING_HOST__", fmt.Sprintf("{{ .Values.ingresses.%s.host }}", key))
		templates["ingress-"+sanitizeHelmName(cp.Name)+".yaml"] = rendered
	}

	// Process PVCs
	for _, item := range snap.pvcs {
		if len(item.OwnerReferences) > 0 {
			continue
		}
		id := "PersistentVolumeClaim/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "v1"
		cp.Kind = "PersistentVolumeClaim"
		cleanObjectMeta(&cp.ObjectMeta)
		delete(cp.Annotations, "pv.kubernetes.io/bind-completed")
		delete(cp.Annotations, "pv.kubernetes.io/bound-by-controller")
		delete(cp.Annotations, "volume.beta.kubernetes.io/storage-provisioner")
		delete(cp.Annotations, "volume.kubernetes.io/storage-provisioner")
		cp.Spec.VolumeName = ""
		cp.Status = corev1.PersistentVolumeClaimStatus{}

		key := sanitizeValueKey(cp.Name)
		size := "10Gi"
		if qty, ok := cp.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
			size = qty.String()
		}
		scName := ""
		if cp.Spec.StorageClassName != nil {
			scName = *cp.Spec.StorageClassName
		}
		storageVal[key] = map[string]any{"size": size, "storageClass": scName}
		storageSchemaProps[key] = map[string]any{
			"type":              "object",
			"title":             fmt.Sprintf("存储卷: %s", cp.Name),
			"x-kubeberth-layer": "infra",
			"properties": map[string]any{
				"size":         map[string]any{"type": "string", "title": "容量 (如 20Gi)"},
				"storageClass": map[string]any{"type": "string", "title": "存储类 (留空沿用全局)"},
			},
		}
		scPH := "__KB_PVC_SC__"
		cp.Spec.StorageClassName = &scPH
		rendered, err := marshalCleanK8sObject(cp)
		if err != nil {
			return nil, err
		}
		rendered = strings.ReplaceAll(rendered, scPH, fmt.Sprintf("{{ .Values.storage.%s.storageClass | default .Values.global.storageClass }}", key))
		rendered = replaceFirstYAMLField(rendered, "storage:", fmt.Sprintf("{{ .Values.storage.%s.size | quote }}", key))
		templates["pvc-"+sanitizeHelmName(cp.Name)+".yaml"] = rendered
	}

	// Process ConfigMaps
	for _, item := range snap.cms {
		if item.Name == "kube-root-ca.crt" {
			continue
		}
		id := "ConfigMap/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "v1"
		cp.Kind = "ConfigMap"
		cleanObjectMeta(&cp.ObjectMeta)

		repls := map[string]string{}
		for _, ec := range exposedByRes[id] {
			if orig, ok := cp.Data[ec.Key]; ok {
				vKey := ec.ValueKey
				if vKey == "" {
					vKey = sanitizeValueKey(ec.ResourceName + "_" + ec.Key)
				}
				configVal[vKey] = orig
				layer := ec.Layer
				if layer == "" {
					layer = "app"
				}
				configSchemaProps[vKey] = map[string]any{
					"type":              "string",
					"title":             ec.Key,
					"description":       ec.Description,
					"x-kubeberth-layer": layer,
				}
				ph := fmt.Sprintf("__KB_CFG_%s__", vKey)
				cp.Data[ec.Key] = ph
				repls[ph] = fmt.Sprintf("{{ .Values.config.%s | quote }}", vKey)
			}
		}
		rendered, err := marshalCleanK8sObject(cp)
		if err != nil {
			return nil, err
		}
		for ph, expr := range repls {
			rendered = strings.ReplaceAll(rendered, `"`+ph+`"`, expr)
			rendered = strings.ReplaceAll(rendered, ph, expr)
		}
		templates["configmap-"+sanitizeHelmName(cp.Name)+".yaml"] = rendered
	}

	// Process Secrets
	for _, item := range snap.secs {
		if item.Type == corev1.SecretTypeServiceAccountToken ||
			strings.HasPrefix(string(item.Type), "helm.sh/release") ||
			item.Name == "kubeberth-registry-cred" {
			continue
		}
		id := "Secret/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "v1"
		cp.Kind = "Secret"
		cleanObjectMeta(&cp.ObjectMeta)

		// Convert Secret to stringData for exposed keys so values.yaml holds readable values and Helm b64enc encodes them.
		repls := map[string]string{}
		if cp.StringData == nil {
			cp.StringData = map[string]string{}
		}
		for _, ec := range exposedByRes[id] {
			if _, ok := cp.Data[ec.Key]; ok {
				vKey := ec.ValueKey
				if vKey == "" {
					vKey = sanitizeValueKey(ec.ResourceName + "_" + ec.Key)
				}
				secretsVal[vKey] = "CHANGE_ME"
				layer := ec.Layer
				if layer == "" {
					layer = "infra"
				}
				secretSchemaProps[vKey] = map[string]any{
					"type":              "string",
					"title":             ec.Key + " (密钥)",
					"description":       ec.Description,
					"format":            "password",
					"x-kubeberth-layer": layer,
				}
				delete(cp.Data, ec.Key)
				ph := fmt.Sprintf("__KB_SEC_%s__", vKey)
				cp.StringData[ec.Key] = ph
				repls[ph] = fmt.Sprintf("{{ .Values.secrets.%s | quote }}", vKey)
			}
		}
		if len(cp.StringData) == 0 {
			cp.StringData = nil
		}
		rendered, err := marshalCleanK8sObject(cp)
		if err != nil {
			return nil, err
		}
		for ph, expr := range repls {
			rendered = strings.ReplaceAll(rendered, `"`+ph+`"`, expr)
			rendered = strings.ReplaceAll(rendered, ph, expr)
		}
		templates["secret-"+sanitizeHelmName(cp.Name)+".yaml"] = rendered
	}

	// Process standalone Jobs & CronJobs
	for _, item := range snap.jobs {
		if len(item.OwnerReferences) > 0 {
			continue
		}
		id := "Job/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "batch/v1"
		cp.Kind = "Job"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Spec.Selector = nil
		if cp.Spec.Template.Labels != nil {
			delete(cp.Spec.Template.Labels, "controller-uid")
			delete(cp.Spec.Template.Labels, "batch.kubernetes.io/controller-uid")
			delete(cp.Spec.Template.Labels, "job-name")
			delete(cp.Spec.Template.Labels, "batch.kubernetes.io/job-name")
		}
		cp.Status = batchv1.JobStatus{}
		if err := parameterizeWorkload("Job", cp.Name, nil, &cp.Spec.Template.Spec, cp); err != nil {
			return nil, err
		}
	}

	for _, item := range snap.cjs {
		id := "CronJob/" + item.Name
		if !selectAll && !selected[id] {
			continue
		}
		cp := item.DeepCopy()
		cp.APIVersion = "batch/v1"
		cp.Kind = "CronJob"
		cleanObjectMeta(&cp.ObjectMeta)
		cp.Status = batchv1.CronJobStatus{}
		if err := parameterizeWorkload("CronJob", cp.Name, nil, &cp.Spec.JobTemplate.Spec.Template.Spec, cp); err != nil {
			return nil, err
		}
	}

	if len(workloadsVal) > 0 {
		values["workloads"] = workloadsVal
		schemaProps["workloads"] = map[string]any{"type": "object", "title": "工作负载配置 (Infra)", "x-kubeberth-layer": "infra", "properties": workloadSchemaProps}
	}
	if len(servicesVal) > 0 {
		values["services"] = servicesVal
		schemaProps["services"] = map[string]any{"type": "object", "title": "服务入口 (Infra)", "x-kubeberth-layer": "infra", "properties": serviceSchemaProps}
	}
	if len(ingressesVal) > 0 {
		values["ingresses"] = ingressesVal
		schemaProps["ingresses"] = map[string]any{"type": "object", "title": "域名路由 (Infra)", "x-kubeberth-layer": "infra", "properties": ingressSchemaProps}
	}
	if len(storageVal) > 0 {
		values["storage"] = storageVal
		schemaProps["storage"] = map[string]any{"type": "object", "title": "持久化存储 (Infra)", "x-kubeberth-layer": "infra", "properties": storageSchemaProps}
	}
	if len(depsVal) > 0 {
		values["dependencies"] = depsVal
		schemaProps["dependencies"] = map[string]any{"type": "object", "title": "可选内置中间件开关 (Infra)", "x-kubeberth-layer": "infra", "properties": depSchemaProps}
	}
	if len(configVal) > 0 {
		values["config"] = configVal
		schemaProps["config"] = map[string]any{"type": "object", "title": "应用业务配置 (App)", "x-kubeberth-layer": "app", "properties": configSchemaProps}
	}
	if len(secretsVal) > 0 {
		values["secrets"] = secretsVal
		schemaProps["secrets"] = map[string]any{"type": "object", "title": "密钥与连接凭证 (Infra)", "x-kubeberth-layer": "infra", "properties": secretSchemaProps}
	}

	metadata := map[string]any{
		"apiVersion":  "v2",
		"name":        chartName,
		"description": strings.TrimSpace(req.Description),
		"type":        "application",
		"version":     chartVersion,
		"appVersion":  appVersion,
	}
	if len(annotations) != 0 {
		metadata["annotations"] = annotations
	}
	chartYAMLBytes, err := yaml.Marshal(metadata)
	if err != nil {
		return nil, err
	}
	valuesYAMLBytes, err := yaml.Marshal(values)
	if err != nil {
		return nil, err
	}
	schemaObj := map[string]any{
		"$schema":    "https://json-schema.org/draft-07/schema#",
		"type":       "object",
		"title":      chartName + " 配置契约",
		"properties": schemaProps,
	}
	schemaBytes, err := json.MarshalIndent(schemaObj, "", "  ")
	if err != nil {
		return nil, err
	}

	archiveBytes, err := packChartTGZ(chartName, string(chartYAMLBytes), string(valuesYAMLBytes), string(schemaBytes), templates)
	if err != nil {
		return nil, err
	}

	images := make([]string, 0, len(imgSet))
	for im := range imgSet {
		images = append(images, im)
	}
	sort.Strings(images)

	var hazards []Hazard
	if plan != nil {
		hazards = plan.Hazards
	}

	return &ChartResult{
		ChartName:    chartName,
		ChartVersion: chartVersion,
		ChartYAML:    string(chartYAMLBytes),
		ValuesYAML:   string(valuesYAMLBytes),
		SchemaJSON:   string(schemaBytes),
		Templates:    templates,
		Images:       images,
		Hazards:      hazards,
		ArchiveBytes: archiveBytes,
	}, nil
}

func buildHelpersTemplate(chartName string) string {
	return fmt.Sprintf(`{{- define "%s.image" -}}
{{- $registry := .global.imageRegistry | default "" -}}
{{- $repo := .image.repository -}}
{{- $tag := .image.tag | default "latest" -}}
{{- if $registry -}}
{{- $parts := splitList "/" $repo -}}
{{- $base := last $parts -}}
{{- printf "%%s/%%s:%%s" (trimSuffix "/" $registry) $base $tag -}}
{{- else -}}
{{- printf "%%s:%%s" $repo $tag -}}
{{- end -}}
{{- end -}}
`, chartName)
}

func packChartTGZ(chartName, chartYAML, valuesYAML, schemaJSON string, templates map[string]string) ([]byte, error) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	now := time.Now().UTC()

	writeFile := func(relPath, content string) error {
		data := []byte(content)
		hdr := &tar.Header{
			Name:    chartName + "/" + relPath,
			Mode:    0o644,
			Size:    int64(len(data)),
			ModTime: now,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}

	if err := writeFile("Chart.yaml", chartYAML); err != nil {
		return nil, err
	}
	if err := writeFile("values.yaml", valuesYAML); err != nil {
		return nil, err
	}
	if err := writeFile("values.schema.json", schemaJSON); err != nil {
		return nil, err
	}

	names := make([]string, 0, len(templates))
	for n := range templates {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if err := writeFile("templates/"+n, templates[n]); err != nil {
			return nil, err
		}
	}

	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func cleanObjectMeta(m *metav1.ObjectMeta) {
	m.Namespace = ""
	m.UID = ""
	m.ResourceVersion = ""
	m.Generation = 0
	m.CreationTimestamp = metav1.Time{}
	m.ManagedFields = nil
	m.SelfLink = ""
	m.OwnerReferences = nil
	if m.Annotations != nil {
		delete(m.Annotations, "kubectl.kubernetes.io/last-applied-configuration")
		delete(m.Annotations, "deployment.kubernetes.io/revision")
		if len(m.Annotations) == 0 {
			m.Annotations = nil
		}
	}
}

func marshalCleanK8sObject(obj any) (string, error) {
	b, err := yaml.Marshal(obj)
	if err != nil {
		return "", err
	}
	// Strip noisy zero status/creationTimestamp lines produced by Go struct serialization.
	lines := strings.Split(string(b), "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		trim := strings.TrimSpace(line)
		if trim == "creationTimestamp: null" || trim == "status: {}" || trim == "status:" {
			continue
		}
		out = append(out, line)
	}
	return strings.TrimSpace(strings.Join(out, "\n")) + "\n", nil
}

func replaceFirstYAMLField(doc, fieldPrefix, expr string) string {
	lines := strings.Split(doc, "\n")
	for i, line := range lines {
		trimmed := strings.TrimLeft(line, " ")
		if strings.HasPrefix(trimmed, fieldPrefix) {
			indent := line[:len(line)-len(trimmed)]
			lines[i] = fmt.Sprintf("%s%s %s", indent, fieldPrefix, expr)
			break
		}
	}
	return strings.Join(lines, "\n")
}

func splitImageRepoTag(img string) (string, string) {
	// Handle digest or tag carefully (port in registry host like localhost:5000/app:1.0).
	lastSlash := strings.LastIndex(img, "/")
	lastColon := strings.LastIndex(img, ":")
	if lastColon > lastSlash {
		return img[:lastColon], img[lastColon+1:]
	}
	return img, "latest"
}

func isUnpinnedImage(img string) bool {
	if strings.Contains(img, "@sha256:") {
		return false
	}
	_, tag := splitImageRepoTag(img)
	return tag == "" || tag == "latest"
}

func detectOptionalMiddleware(name string, imgs []string) (bool, string) {
	targets := append([]string{strings.ToLower(name)}, imgs...)
	keywords := map[string]string{
		"mysql": "MySQL 数据库", "mariadb": "MariaDB 数据库", "postgres": "PostgreSQL 数据库",
		"redis": "Redis 缓存", "mongo": "MongoDB 数据库", "minio": "MinIO 对象存储",
		"rabbit": "RabbitMQ 消息队列", "kafka": "Kafka 消息队列", "milvus": "Milvus 向量库",
		"qdrant": "Qdrant 向量库", "elasticsearch": "Elasticsearch", "nacos": "Nacos 注册中心",
	}
	for _, t := range targets {
		lt := strings.ToLower(t)
		for kw, desc := range keywords {
			if strings.Contains(lt, kw) {
				return true, desc
			}
		}
	}
	return false, ""
}

func hasPVCVolume(vols []corev1.Volume) bool {
	for _, v := range vols {
		if v.PersistentVolumeClaim != nil {
			return true
		}
	}
	return false
}

func guessConfigLayer(key string) string {
	lk := strings.ToLower(key)
	infraHints := []string{"host", "url", "addr", "port", "db_", "database", "redis", "mysql", "pg_", "secret", "password", "pass", "token", "key", "endpoint", "domain", "s3", "oss", "minio"}
	for _, h := range infraHints {
		if strings.Contains(lk, h) {
			return "infra"
		}
	}
	return "app"
}

func sanitizeHelmName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "app"
	}
	if len(out) > 48 {
		out = strings.TrimRight(out[:48], "-")
	}
	return out
}

func sanitizeValueKey(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		return "item"
	}
	if out[0] >= '0' && out[0] <= '9' {
		out = "v_" + out
	}
	return out
}
