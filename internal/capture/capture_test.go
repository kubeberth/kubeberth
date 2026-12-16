package capture_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/capture"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
)

func TestExportHelmChartPassesHelmV3Render(t *testing.T) {
	rep := int32(2)
	fakeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/deployments"):
			_ = json.NewEncoder(w).Encode(appsv1.DeploymentList{
				TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DeploymentList"},
				Items: []appsv1.Deployment{
					{
						ObjectMeta: metav1.ObjectMeta{Name: "web-app", Namespace: "demo"},
						Spec: appsv1.DeploymentSpec{
							Replicas: &rep,
							Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web-app"}},
							Template: corev1.PodTemplateSpec{
								ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web-app"}},
								Spec: corev1.PodSpec{
									Containers: []corev1.Container{{Name: "web", Image: "nginx:1.27"}},
								},
							},
						},
					},
					{
						ObjectMeta: metav1.ObjectMeta{Name: "redis", Namespace: "demo"},
						Spec: appsv1.DeploymentSpec{
							Replicas: &rep,
							Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "redis"}},
							Template: corev1.PodTemplateSpec{
								ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "redis"}},
								Spec: corev1.PodSpec{
									Containers: []corev1.Container{{Name: "redis", Image: "redis:7.2"}},
								},
							},
						},
					},
				},
			})
		case strings.HasSuffix(r.URL.Path, "/services"):
			_ = json.NewEncoder(w).Encode(corev1.ServiceList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ServiceList"},
				Items: []corev1.Service{
					{
						ObjectMeta: metav1.ObjectMeta{Name: "web-svc", Namespace: "demo"},
						Spec: corev1.ServiceSpec{
							Type:      corev1.ServiceTypeClusterIP,
							ClusterIP: "10.96.0.55",
							Ports:     []corev1.ServicePort{{Port: 80}},
							Selector:  map[string]string{"app": "web-app"},
						},
					},
				},
			})
		case strings.HasSuffix(r.URL.Path, "/configmaps"):
			_ = json.NewEncoder(w).Encode(corev1.ConfigMapList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMapList"},
				Items: []corev1.ConfigMap{
					{
						ObjectMeta: metav1.ObjectMeta{Name: "app-env", Namespace: "demo"},
						Data:       map[string]string{"API_MODE": "prod", "DB_HOST": "mysql.local"},
					},
				},
			})
		default:
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer fakeAPI.Close()

	k8sMgr := k8s.NewManager()
	_ = k8sMgr.RegisterRestConfig("c1", &rest.Config{Host: fakeAPI.URL})
	cluster := &store.Cluster{ID: "c1", Name: "dev"}

	eng := capture.NewEngine(k8sMgr)
	ctx := context.Background()

	plan, err := eng.InspectSpace(ctx, cluster, "demo", nil, nil)
	if err != nil {
		t.Fatalf("InspectSpace failed: %v", err)
	}
	if len(plan.Resources) != 4 {
		t.Fatalf("expected 4 candidate resources, got %d", len(plan.Resources))
	}
	foundRedisOpt := false
	for _, r := range plan.Resources {
		if r.Name == "redis" && r.SuggestedOptional {
			foundRedisOpt = true
		}
	}
	if !foundRedisOpt {
		t.Fatalf("expected redis to be auto-flagged as optional middleware")
	}

	res, err := eng.ExportChart(ctx, cluster, "demo", capture.ExportRequest{
		ChartName:      "demo-order",
		ChartVersion:   "1.0.0",
		AppVersion:     "1.0.0",
		OptionalDepIDs: []string{"Deployment/redis"},
		ExposedConfigs: []capture.ExposedConfigSpec{
			{ResourceKind: "ConfigMap", ResourceName: "app-env", Key: "DB_HOST", ValueKey: "db_host", Layer: "infra"},
		},
	}, nil)
	if err != nil {
		t.Fatalf("ExportChart failed: %v", err)
	}
	if len(res.ArchiveBytes) == 0 {
		t.Fatalf("empty tgz archive")
	}

	// Verify Helm v3 SDK parses & dry-renders the exported archive cleanly!
	helmEng := helm.NewEngine()
	summary, err := helmEng.ParseChartArchive(res.ArchiveBytes)
	if err != nil {
		t.Fatalf("Helm v3 failed to parse exported chart: %v", err)
	}
	if summary.Name != "demo-order" || len(summary.Images) != 2 {
		t.Fatalf("unexpected chart summary: %+v", summary)
	}

	// Verify global.imageRegistry override rewrites images cleanly via _helpers.tpl!
	diff, err := helmEng.PreviewDiff(ctx, &rest.Config{Host: fakeAPI.URL}, "prod", "demo-rel", res.ArchiveBytes, "global:\n  imageRegistry: harbor.corp.local/app\ndependencies:\n  redis:\n    enabled: false\n")
	if err != nil {
		t.Fatalf("PreviewDiff render failed: %v", err)
	}
	if !strings.Contains(diff.RenderedYAML, "harbor.corp.local/app/nginx:1.27") {
		t.Fatalf("expected image registry rewrite in rendered YAML, got:\n%s", diff.RenderedYAML)
	}
	if strings.Contains(diff.RenderedYAML, "name: redis") {
		t.Fatalf("expected optional redis dependency to be omitted when disabled")
	}
}
