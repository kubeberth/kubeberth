package k8s

import (
	"context"
	"errors"
	"maps"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"sigs.k8s.io/yaml"
)

func TestObserveTestRelease(t *testing.T) {
	const deployment = `apiVersion: apps/v1
kind: Deployment
metadata: {name: orders}
spec:
  replicas: 1
  selector:
    matchLabels: {app: orders}
  template:
    metadata:
      labels: {app: orders}
    spec:
      containers:
        - {name: web, image: "registry.example/team/orders:v1"}`
	const service = `apiVersion: v1
kind: Service
metadata: {name: orders}
spec:
  selector: {app: orders}
  ports:
    - {port: 80, targetPort: 8080}`
	const rendered = deployment + "\n---\n" + service
	const ns = "acceptance"
	type liveObjects struct {
		deploy appsv1.Deployment
		svc    corev1.Service
		ep     corev1.Endpoints
	}
	var ready liveObjects
	if err := yaml.Unmarshal([]byte(deployment), &ready.deploy); err != nil {
		t.Fatal(err)
	}
	if err := yaml.Unmarshal([]byte(service), &ready.svc); err != nil {
		t.Fatal(err)
	}
	ready.deploy.Namespace, ready.svc.Namespace = ns, ns
	ready.deploy.UID, ready.deploy.Generation, ready.deploy.ResourceVersion = "orders-uid", 3, "100"
	ready.deploy.Status = appsv1.DeploymentStatus{
		ObservedGeneration: 3, Replicas: 1, UpdatedReplicas: 1, ReadyReplicas: 1, AvailableReplicas: 1,
	}
	ready.ep = corev1.Endpoints{
		ObjectMeta: metav1.ObjectMeta{Name: "orders", Namespace: ns},
		Subsets:    []corev1.EndpointSubset{{Addresses: []corev1.EndpointAddress{{IP: "192.0.2.1"}}}},
	}
	observe := func(o liveObjects, checkReady bool) (string, error) {
		client := fake.NewSimpleClientset(&o.deploy, &o.svc, &o.ep)
		return observeTestRelease(context.Background(), client, "test-cluster", ns, rendered, checkReady)
	}
	baseline, err := observe(ready, true)
	if err != nil || baseline == "" {
		t.Fatalf("ready release: revision %q, err %v", baseline, err)
	}
	for _, tc := range []struct {
		name    string
		change  func(*liveObjects)
		wantErr error
	}{
		{"no UID", func(o *liveObjects) { o.deploy.UID = "" }, ErrReleaseChanged},
		{"no generation", func(o *liveObjects) { o.deploy.Generation = 0 }, ErrReleaseChanged},
		{"generation not observed", func(o *liveObjects) { o.deploy.Status.ObservedGeneration-- }, ErrReleaseNotReady},
		{"replica not ready", func(o *liveObjects) { o.deploy.Status.ReadyReplicas = 0 }, ErrReleaseNotReady},
		{"zero replicas", func(o *liveObjects) {
			*o.deploy.Spec.Replicas = 0
			o.deploy.Status = appsv1.DeploymentStatus{ObservedGeneration: o.deploy.Generation}
		}, ErrReleaseNotReady},
		{"no backends", func(o *liveObjects) { o.ep.Subsets = nil }, ErrReleaseNotReady},
		{"unready backends only", func(o *liveObjects) {
			subset := &o.ep.Subsets[0]
			subset.NotReadyAddresses, subset.Addresses = subset.Addresses, nil
		}, ErrReleaseNotReady},
		{"changed image", func(o *liveObjects) {
			o.deploy.Spec.Template.Spec.Containers[0].Image = "registry.example/team/orders:v2"
		}, ErrReleaseChanged},
		{"changed selector", func(o *liveObjects) { o.svc.Spec.Selector["app"] = "other" }, ErrReleaseChanged},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := liveObjects{*ready.deploy.DeepCopy(), *ready.svc.DeepCopy(), *ready.ep.DeepCopy()}
			tc.change(&o)
			revision, err := observe(o, true)
			if !errors.Is(err, tc.wantErr) || revision != "" {
				t.Fatalf("revision %q, err %v, want no revision and %v", revision, err, tc.wantErr)
			}
			if tc.wantErr == ErrReleaseNotReady {
				if rev, err := observe(o, false); err != nil || rev == "" {
					t.Fatalf("observation before readiness check: revision %q, err %v", rev, err)
				} else if *o.deploy.Spec.Replicas == *ready.deploy.Spec.Replicas && rev != baseline {
					t.Fatalf("readiness alone changed revision from %q to %q", rev, baseline)
				}
			}
		})
	}
	for _, tc := range []struct {
		name     string
		change   func(*appsv1.Deployment)
		wantSame bool
	}{
		{"status and resource version only", func(d *appsv1.Deployment) {
			d.ResourceVersion = "101"
			d.Status.Conditions = []appsv1.DeploymentCondition{{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue}}
		}, true},
		{"new generation", func(d *appsv1.Deployment) {
			d.Generation++
			d.Status.ObservedGeneration = d.Generation
		}, false},
		{"replacement deployment", func(d *appsv1.Deployment) { d.UID = "replacement-uid" }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := ready
			o.deploy = *ready.deploy.DeepCopy()
			tc.change(&o.deploy)
			revision, err := observe(o, true)
			if err != nil || revision == "" || (revision == baseline) != tc.wantSame {
				t.Fatalf("revision %q, baseline %q, want same %t, err %v", revision, baseline, tc.wantSame, err)
			}
		})
	}
}

func TestSummarizeServices(t *testing.T) {
	selector := map[string]string{"app": "orders"}
	address := corev1.EndpointAddress{IP: "192.0.2.1"}
	subsets := []corev1.EndpointSubset{
		{Addresses: []corev1.EndpointAddress{address}, Ports: []corev1.EndpointPort{{Port: 8080}}},
		{
			Addresses:         []corev1.EndpointAddress{address, {IP: "192.0.2.2"}},
			NotReadyAddresses: []corev1.EndpointAddress{{IP: "192.0.2.3"}},
			Ports:             []corev1.EndpointPort{{Port: 8081}},
		},
	}
	for _, tc := range []struct {
		name    string
		spec    corev1.ServiceSpec
		subsets []corev1.EndpointSubset
		status  string
		ready   int
	}{
		{"unique ready addresses", corev1.ServiceSpec{Selector: selector}, subsets, "ready", 2},
		{"empty backends", corev1.ServiceSpec{Selector: selector}, nil, "no_backends", 0},
		{"publish unready", corev1.ServiceSpec{Selector: selector, PublishNotReadyAddresses: true}, subsets, "unknown", 0},
		{"no selector", corev1.ServiceSpec{}, subsets, "unknown", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			meta := metav1.ObjectMeta{Name: "orders"}
			got := summarizeServices([]corev1.Service{{ObjectMeta: meta, Spec: tc.spec}},
				[]corev1.Endpoints{{ObjectMeta: meta, Subsets: tc.subsets}})
			want := ServiceHealth{Name: meta.Name, Status: tc.status, Ready: tc.ready}
			if len(got) != 1 || got[0] != want {
				t.Fatalf("got %+v, want only %+v", got, want)
			}
		})
	}
}

func TestUnambiguousImages(t *testing.T) {
	const repo = "registry.example/team/orders"
	const image = repo + ":stable"
	digest := "sha256:" + strings.Repeat("a", 64)
	pinned := repo + "@" + digest
	pullable := "docker-pullable://" + pinned
	other := repo + "@sha256:" + strings.Repeat("b", 64)
	for _, tc := range []struct {
		name string
		ids  []string
		want string
	}{
		{"ready pullable", []string{pullable}, pinned},
		{"replicas agree", []string{pullable, pinned}, pinned},
		{"bare ID", []string{digest}, ""},
		{"unresolved replica", []string{pullable, digest}, ""},
		{"conflict remains ambiguous", []string{pullable, other, pullable}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var pods []corev1.Pod
			for _, id := range tc.ids {
				pods = append(pods, corev1.Pod{
					Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: image}}},
					Status: corev1.PodStatus{
						Phase:      corev1.PodRunning,
						Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}},
						ContainerStatuses: []corev1.ContainerStatus{
							{Name: "web", Image: image, ImageID: id, Ready: true},
						},
					},
				})
			}
			want := map[string]string{}
			if tc.want != "" {
				want[image] = tc.want
			}
			if got := unambiguousImages(pods); !maps.Equal(got, want) {
				t.Fatalf("got %v, want %v", got, want)
			}
		})
	}
}
