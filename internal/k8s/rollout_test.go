package k8s

import (
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

func TestComputeRolloutWorkloads(t *testing.T) {
	rep2 := int32(2)
	rep1 := int32(1)
	now := metav1.NewTime(time.Now().UTC())

	depUpdating := appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "order-api", UID: types.UID("dep-1"), Generation: 3},
		Spec: appsv1.DeploymentSpec{
			Replicas: &rep2,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "order-api"}},
			Template: corev1.PodTemplateSpec{
				Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "api", Image: "nginx:1.26"}}},
			},
		},
		Status: appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 3, UpdatedReplicas: 1, ReadyReplicas: 1, AvailableReplicas: 1},
	}
	depFailed := appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "order-worker", UID: types.UID("dep-2"), Generation: 2},
		Spec: appsv1.DeploymentSpec{
			Replicas: &rep1,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "order-worker"}},
			Template: corev1.PodTemplateSpec{
				Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "worker", Image: "bad/image:nope"}}},
			},
		},
		Status: appsv1.DeploymentStatus{ObservedGeneration: 2, Replicas: 1, UpdatedReplicas: 1, ReadyReplicas: 0, AvailableReplicas: 0},
	}

	rsets := []appsv1.ReplicaSet{
		{
			ObjectMeta: metav1.ObjectMeta{
				Name:            "order-api-old",
				Labels:          map[string]string{"pod-template-hash": "oldhash"},
				Annotations:     map[string]string{"deployment.kubernetes.io/revision": "2"},
				OwnerReferences: []metav1.OwnerReference{{UID: types.UID("dep-1")}},
			},
		},
		{
			ObjectMeta: metav1.ObjectMeta{
				Name:            "order-api-new",
				Labels:          map[string]string{"pod-template-hash": "newhash"},
				Annotations:     map[string]string{"deployment.kubernetes.io/revision": "3"},
				OwnerReferences: []metav1.OwnerReference{{UID: types.UID("dep-1")}},
			},
		},
	}

	pods := []corev1.Pod{
		{
			ObjectMeta: metav1.ObjectMeta{Name: "order-api-new-1", Labels: map[string]string{"app": "order-api", "pod-template-hash": "newhash"}, CreationTimestamp: now},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "api", Image: "nginx:1.26"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "api", Ready: true}}},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "order-api-old-1", Labels: map[string]string{"app": "order-api", "pod-template-hash": "oldhash"}, DeletionTimestamp: &now, CreationTimestamp: now},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "api", Image: "nginx:1.25"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "order-worker-1", Labels: map[string]string{"app": "order-worker"}, CreationTimestamp: now},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "worker", Image: "bad/image:nope"}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodPending,
				ContainerStatuses: []corev1.ContainerStatus{{
					Name:  "worker",
					Ready: false,
					State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff", Message: "pull failed"}},
				}},
			},
		},
	}

	ws, summary := computeRolloutWorkloads([]appsv1.Deployment{depUpdating, depFailed}, nil, rsets, pods)
	if summary.Total != 2 || summary.Updating != 1 || summary.Failed != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	if ws[0].Name != "order-api" || ws[0].Status != "updating" || len(ws[0].Pods) != 2 {
		t.Fatalf("unexpected order-api workload: %+v", ws[0])
	}
	if !ws[0].Pods[0].IsNew || !ws[0].Pods[1].Terminating {
		t.Fatalf("expected new pod first and terminating pod second, got %+v", ws[0].Pods)
	}
	if ws[1].Name != "order-worker" || ws[1].Status != "failed" || ws[1].Message == "" {
		t.Fatalf("expected failed order-worker with message, got %+v", ws[1])
	}
}
