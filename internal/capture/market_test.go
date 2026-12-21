package capture_test

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/capture"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/rest"
)

type marketSource func(*http.Request) (*http.Response, error)

func (f marketSource) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMarketCaptureRoundTrip(t *testing.T) {
	const marker = "source-only"
	meta := metav1.ObjectMeta{
		Name: marker, Namespace: marker, Labels: map[string]string{"app": marker},
		Annotations: map[string]string{"note": marker},
	}
	replicaCount := int32(2)
	deployment := appsv1.Deployment{
		ObjectMeta: meta,
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicaCount,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: meta, Spec: corev1.PodSpec{
					ServiceAccountName: marker,
					InitContainers: []corev1.Container{{
						Name: marker, Image: "busybox:1.37",
						Args: []string{marker},
						Env:  []corev1.EnvVar{{Name: "MODE", Value: marker}},
					}},
					Containers: []corev1.Container{{
						Name: marker, Image: "nginx:1.27",
						Command: []string{marker},
						Env:     []corev1.EnvVar{{Name: "MODE", Value: marker}},
						EnvFrom: []corev1.EnvFromSource{{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: marker}}}},
						Ports:   []corev1.ContainerPort{{Name: marker, ContainerPort: 8080, HostPort: 32123}},
					}, {Name: "sidecar", Image: "redis:7.2"}},
				},
			},
		},
	}
	service := corev1.Service{ObjectMeta: meta, Spec: corev1.ServiceSpec{
		Selector: meta.Labels, Type: corev1.ServiceTypeNodePort, ClusterIP: "10.0.10.1",
		Ports: []corev1.ServicePort{{Name: marker, Port: 80, TargetPort: intstr.FromString(marker), NodePort: 32123}},
	}}
	cluster := &store.Cluster{ID: marker, Name: marker, DefaultStorageClass: marker}
	manager := k8s.NewManager()
	api := marketSource(func(r *http.Request) (*http.Response, error) {
		var obj any
		switch r.Method + " " + r.URL.Path {
		case "GET /apis/apps/v1/namespaces/source-only/deployments":
			obj = appsv1.DeploymentList{Items: []appsv1.Deployment{deployment}}
		case "GET /api/v1/namespaces/source-only/services":
			obj = corev1.ServiceList{Items: []corev1.Service{service}}
		default:
			t.Fatalf("unexpected cluster request %s", r.URL.Path)
		}
		body, err := json.Marshal(obj)
		if err != nil {
			return nil, err
		}
		return &http.Response{Request: r, StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(bytes.NewReader(body))}, nil
	})
	if err := manager.RegisterRestConfig(cluster.ID, &rest.Config{Host: "https://local-test.invalid", Transport: api}); err != nil {
		t.Fatal(err)
	}
	eng := capture.NewEngine(manager)
	if _, err := eng.ExportMarketChart(t.Context(), cluster, "", "board", "1.0.0"); err == nil {
		t.Fatal("accepted cluster-wide capture")
	}
	got, err := eng.ExportMarketChart(t.Context(), cluster, marker, "board", "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	gz, err := gzip.NewReader(bytes.NewReader(got.ArchiveBytes))
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	raw, err := io.ReadAll(gz)
	if err != nil {
		t.Fatal(err)
	}
	for _, unexpected := range []string{marker, "kubeberth.io/exported-from", "10.0.10.1", "32123", "NodePort\n", "env:", "envFrom:", "command:", "args:"} {
		if bytes.Contains(raw, []byte(unexpected)) {
			t.Fatalf("found nonportable field %q", unexpected)
		}
	}
	info, err := helm.InspectMarketChart(got.ArchiveBytes, "preview", "destination")
	if err != nil {
		t.Fatal(err)
	}
	if info.Name != "board" || info.Version != "1.0.0" || len(info.Resources) != 2 || len(got.Hazards) == 0 {
		t.Fatal("market draft missing resources or warning")
	}
	if !slices.Equal(info.Images, []string{"busybox:1.37", "nginx:1.27", "redis:7.2"}) {
		t.Fatal("workload image list did not survive market inspection")
	}
	var templates string
	for _, value := range got.Templates {
		templates += value
	}
	if !strings.Contains(templates, "targetPort: port-1") || !strings.Contains(templates, "containerPort: 8080") || !strings.Contains(got.ValuesYAML, "ClusterIP") {
		t.Fatal("service or port mapping lost")
	}
}
