package k8s

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	ktesting "k8s.io/client-go/testing"
)

func TestCheckReleaseQuotaMultiWorkloadContainerAndReplacement(t *testing.T) {
	ctx := context.Background()
	rep1 := int32(1)
	rep2 := int32(2)
	sidecarRestart := corev1.ContainerRestartPolicyAlways

	// Existing namespace has:
	// 1) Deployment/order-api (2 replicas x 1000m/1Gi = 2000m/2Gi) -> WILL BE REPLACED (must NOT double count)
	// 2) Deployment/shared-redis (1 replica x 500m/512Mi) -> RETAINED (must stay counted)
	client := fake.NewSimpleClientset(
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "order-api", Namespace: "ns-prod"},
			Spec: appsv1.DeploymentSpec{
				Replicas: &rep2,
				Template: corev1.PodTemplateSpec{
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{{
							Name: "api",
							Resources: corev1.ResourceRequirements{
								Limits: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("1000m"),
									corev1.ResourceMemory: resource.MustParse("1Gi"),
								},
							},
						}},
					},
				},
			},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "shared-redis", Namespace: "ns-prod"},
			Spec: appsv1.DeploymentSpec{
				Replicas: &rep1,
				Template: corev1.PodTemplateSpec{
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{{
							Name: "redis",
							Resources: corev1.ResourceRequirements{
								Limits: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("500m"),
									corev1.ResourceMemory: resource.MustParse("512Mi"),
								},
							},
						}},
					},
				},
			},
		},
	)

	// Rendered release has:
	// - Deployment/order-api (2 replicas, app 1000m/1Gi + native sidecar 500m/512Mi + seq init 1200m/1Gi -> per-pod 1500m/1536Mi -> 3000m/3Gi)
	// - Deployment/order-worker (1 replica, worker 1000m/1Gi -> 1000m/1Gi)
	// Release total = 4000m / 4Gi / 3 pods; Retained (shared-redis) = 500m / 512Mi / 1 pod.
	// Net target total = 4500m / 4608Mi (4.5Gi) / 4 pods (replaced old order-api 2000m/2Gi NOT double-counted!).
	workloads := []parsedWorkloadSpec{
		{
			Kind:     "Deployment",
			Name:     "order-api",
			Key:      "Deployment/order-api",
			Replicas: 2,
			Rolling:  true,
			PodSpec: corev1.PodSpec{
				InitContainers: []corev1.Container{
					{
						Name: "db-wait",
						Resources: corev1.ResourceRequirements{
							Limits: corev1.ResourceList{
								corev1.ResourceCPU:    resource.MustParse("1200m"),
								corev1.ResourceMemory: resource.MustParse("1Gi"),
							},
						},
					},
					{
						Name:          "log-sidecar",
						RestartPolicy: &sidecarRestart,
						Resources: corev1.ResourceRequirements{
							Limits: corev1.ResourceList{
								corev1.ResourceCPU:    resource.MustParse("500m"),
								corev1.ResourceMemory: resource.MustParse("512Mi"),
							},
						},
					},
				},
				Containers: []corev1.Container{{
					Name: "api",
					Resources: corev1.ResourceRequirements{
						Limits: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("1000m"),
							corev1.ResourceMemory: resource.MustParse("1Gi"),
						},
					},
				}},
			},
		},
		{
			Kind:     "Deployment",
			Name:     "order-worker",
			Key:      "Deployment/order-worker",
			Replicas: 1,
			PodSpec: corev1.PodSpec{
				Containers: []corev1.Container{{
					Name: "worker",
					Resources: corev1.ResourceRequirements{
						Limits: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("1000m"),
							corev1.ResourceMemory: resource.MustParse("1Gi"),
						},
					},
				}},
			},
		},
	}

	// 1. Space quota 5000m / 5Gi / 5 pods -> fits because old order-api (2000m) is replaced rather than double-counted!
	spFit := &store.Space{
		ID:        "sp-prod",
		Name:      "电商生产",
		Namespace: "ns-prod",
		Quota:     store.ResourceQuotaSpec{CPULimit: "5000m", MemoryLimit: "5Gi", MaxPods: 5},
	}
	resFit, err := evaluateQuotaWithClient(ctx, client, nil, spFit, workloads, nil, nil)
	if err != nil {
		t.Fatalf("evaluateQuotaWithClient failed: %v", err)
	}
	if !resFit.Allowed || resFit.RequiredCPU != "4500m" || resFit.RequiredPods != 4 {
		t.Fatalf("expected allowed with 4500m and 4 pods (without double-counting replaced order-api), got %+v", resFit)
	}
	if len(resFit.ReplacedWorkloads) != 1 || resFit.ReplacedWorkloads[0] != "Deployment/order-api" {
		t.Fatalf("expected Deployment/order-api marked replaced, got %v", resFit.ReplacedWorkloads)
	}
	if len(resFit.RetainedWorkloads) != 1 || resFit.RetainedWorkloads[0] != "Deployment/shared-redis" {
		t.Fatalf("expected Deployment/shared-redis marked retained, got %v", resFit.RetainedWorkloads)
	}

	// 2. Space quota 4000m / 4Gi / 3 pods -> must be blocked because retained shared-redis pushes total to 4500m / 4608Mi / 4 pods
	spTight := &store.Space{
		ID:        "sp-prod",
		Name:      "电商生产",
		Namespace: "ns-prod",
		Quota:     store.ResourceQuotaSpec{CPULimit: "4000m", MemoryLimit: "4Gi", MaxPods: 3},
	}
	resTight, err := evaluateQuotaWithClient(ctx, client, nil, spTight, workloads, nil, nil)
	if err != nil {
		t.Fatalf("evaluateQuotaWithClient tight failed: %v", err)
	}
	if resTight.Allowed || len(resTight.Reasons) < 3 || !strings.Contains(resTight.Summary, "4500m") {
		t.Fatalf("expected quota blocked across CPU/Mem/Pods with actionable summary, got %+v", resTight)
	}
}

func TestCheckReleaseQuotaSeparatesRequestsFromLimitsAndFailsClosedOnListError(t *testing.T) {
	ctx := context.Background()

	// Namespace ResourceQuota has requests.cpu=1000m, limits.cpu=4000m, requests.memory=1Gi, limits.memory=4Gi.
	// Workload has 3 replicas x (requests: 250m/256Mi, limits: 1000m/1Gi) -> total requests=750m/768Mi (<= 1000m/1Gi), limits=3000m/3Gi (<= 4000m/4Gi).
	// Must NOT mix requests.cpu (1000m) with limits total (3000m)!
	rq := &corev1.ResourceQuota{
		ObjectMeta: metav1.ObjectMeta{Name: "ns-quota", Namespace: "ns-prod"},
		Spec: corev1.ResourceQuotaSpec{
			Hard: corev1.ResourceList{
				corev1.ResourceRequestsCPU:    resource.MustParse("1000m"),
				corev1.ResourceLimitsCPU:      resource.MustParse("4000m"),
				corev1.ResourceRequestsMemory: resource.MustParse("1Gi"),
				corev1.ResourceLimitsMemory:   resource.MustParse("4Gi"),
			},
		},
	}
	client := fake.NewSimpleClientset(rq)
	sp := &store.Space{ID: "sp-prod", Name: "prod", Namespace: "ns-prod"}

	legalWorkloads := []parsedWorkloadSpec{{
		Kind:     "Deployment",
		Name:     "api",
		Key:      "Deployment/api",
		Replicas: 3,
		PodSpec: corev1.PodSpec{
			Containers: []corev1.Container{{
				Name: "api",
				Resources: corev1.ResourceRequirements{
					Requests: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("250m"),
						corev1.ResourceMemory: resource.MustParse("256Mi"),
					},
					Limits: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("1000m"),
						corev1.ResourceMemory: resource.MustParse("1Gi"),
					},
				},
			}},
		},
	}}

	res, err := evaluateQuotaWithClient(ctx, client, nil, sp, legalWorkloads, nil, nil)
	if err != nil {
		t.Fatalf("evaluateQuotaWithClient failed: %v", err)
	}
	if !res.Allowed {
		t.Fatalf("expected legal release (requests 750m<=1000m, limits 3000m<=4000m) to be allowed, got blocked: %+v", res)
	}

	// Now raise per-pod request to 400m (3 x 400m = 1200m > 1000m requests.cpu, while limits 3000m <= 4000m) -> must block on requests.cpu!
	overReqWorkloads := []parsedWorkloadSpec{{
		Kind:     "Deployment",
		Name:     "api",
		Key:      "Deployment/api",
		Replicas: 3,
		PodSpec: corev1.PodSpec{
			Containers: []corev1.Container{{
				Name: "api",
				Resources: corev1.ResourceRequirements{
					Requests: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("400m"),
						corev1.ResourceMemory: resource.MustParse("256Mi"),
					},
					Limits: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("1000m"),
						corev1.ResourceMemory: resource.MustParse("1Gi"),
					},
				},
			}},
		},
	}}
	resOverReq, err := evaluateQuotaWithClient(ctx, client, nil, sp, overReqWorkloads, nil, nil)
	if err != nil {
		t.Fatalf("evaluateQuotaWithClient overReq failed: %v", err)
	}
	if resOverReq.Allowed || !strings.Contains(resOverReq.Summary, "CPU Request") {
		t.Fatalf("expected requests.cpu overflow to be blocked specifically on CPU Request, got %+v", resOverReq)
	}

	// Fail-closed test: non-NotFound List error on Deployments MUST return error rather than Allowed=true!
	errClient := fake.NewSimpleClientset()
	errClient.PrependReactor("list", "deployments", func(action ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("apiserver connection timeout")
	})
	if _, err := evaluateQuotaWithClient(ctx, errClient, nil, sp, legalWorkloads, nil, nil); err == nil {
		t.Fatalf("expected non-NotFound K8s List failure during quota preflight to fail closed with error")
	}
}

func TestEvaluateReleaseRolloutBlocksHalfReadyDetectsFailedCreateAndFailsClosedOnPodListError(t *testing.T) {
	ctx := context.Background()
	rep2 := int32(2)
	started := time.Now().UTC()
	nowMeta := metav1.NewTime(started)

	targetYAML := `apiVersion: apps/v1
kind: Deployment
metadata:
  name: shop-web
  namespace: ns-prod
spec:
  replicas: 2
  selector:
    matchLabels:
      app: shop-web
  template:
    metadata:
      labels:
        app: shop-web
    spec:
      containers:
        - name: web
          image: registry.local/shop-web:v2
          resources:
            limits:
              cpu: 1000m
              memory: 1Gi`

	targets, _, _, err := parseRenderedReleaseSpecs(targetYAML)
	if err != nil || len(targets) != 1 {
		t.Fatalf("parseRenderedReleaseSpecs failed: %v", err)
	}

	depHalf := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "shop-web", Namespace: "ns-prod", UID: types.UID("uid-shop"), Generation: 2},
		Spec: appsv1.DeploymentSpec{
			Replicas: &rep2,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "shop-web"}},
			Template: corev1.PodTemplateSpec{
				Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "registry.local/shop-web:v2"}}},
			},
		},
		Status: appsv1.DeploymentStatus{
			ObservedGeneration: 2,
			Replicas:           1,
			UpdatedReplicas:    1,
			ReadyReplicas:      1,
			AvailableReplicas:  1,
		},
	}
	rsNew := &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{
			Name:              "shop-web-7d8f9",
			Namespace:         "ns-prod",
			CreationTimestamp: nowMeta,
			Labels:            map[string]string{"app": "shop-web", "pod-template-hash": "7d8f9"},
			Annotations:       map[string]string{"deployment.kubernetes.io/revision": "2"},
			OwnerReferences:   []metav1.OwnerReference{{UID: types.UID("uid-shop")}},
		},
	}
	pod1 := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:              "shop-web-7d8f9-aaa",
			Namespace:         "ns-prod",
			CreationTimestamp: nowMeta,
			Labels:            map[string]string{"app": "shop-web", "pod-template-hash": "7d8f9"},
		},
		Spec:   corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "registry.local/shop-web:v2"}}},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "web", Ready: true}}},
	}

	// 1. 1/2 Ready without errors must report deploying (NEVER ready!)
	c1 := fake.NewSimpleClientset(depHalf.DeepCopy(), rsNew.DeepCopy(), pod1.DeepCopy())
	ev1, err := evaluateReleaseRolloutWithClient(ctx, c1, "ns-prod", targets, started)
	if err != nil {
		t.Fatalf("eval 1/2 failed: %v", err)
	}
	if ev1.State != RolloutStateDeploying || !strings.Contains(ev1.Reason, "1/2") {
		t.Fatalf("expected 1/2 to remain deploying, got %+v", ev1)
	}

	// 2. 1/2 Ready + ReplicaSet FailedCreate event (exceeded quota) must immediately fail both EvaluateReleaseRollout and computeRolloutWorkloadsWithEvents
	quotaEv := &corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: "ev-quota", Namespace: "ns-prod"},
		InvolvedObject: corev1.ObjectReference{Kind: "ReplicaSet", Name: "shop-web-7d8f9", Namespace: "ns-prod"},
		Type:           "Warning",
		Reason:         "FailedCreate",
		Message:        `pods "shop-web-7d8f9-bbb" is forbidden: exceeded quota: kubeberth-quota, requested: limits.cpu=1, used: limits.cpu=1, limited: limits.cpu=1500m`,
		LastTimestamp:  nowMeta,
	}
	c2 := fake.NewSimpleClientset(depHalf.DeepCopy(), rsNew.DeepCopy(), pod1.DeepCopy(), quotaEv)
	ev2, err := evaluateReleaseRolloutWithClient(ctx, c2, "ns-prod", targets, started)
	if err != nil {
		t.Fatalf("eval FailedCreate err: %v", err)
	}
	if ev2.State != RolloutStateFailed || !strings.Contains(ev2.Reason, "FailedCreate") || !strings.Contains(ev2.Reason, "exceeded quota") {
		t.Fatalf("expected FailedCreate quota error to mark rollout failed, got %+v", ev2)
	}

	ws, summary := computeRolloutWorkloadsWithEvents([]appsv1.Deployment{*depHalf}, nil, []appsv1.ReplicaSet{*rsNew}, []corev1.Pod{*pod1}, []corev1.Event{*quotaEv})
	if summary.Failed != 1 || len(ws) != 1 || ws[0].Status != "failed" {
		t.Fatalf("expected SpaceRolloutStatus workload to mark FailedCreate 1/2 as failed, got summary=%+v ws=%+v", summary, ws)
	}

	// 3. 2/2 Ready on Deployment controller BUT Pods.List fails -> MUST return error (retryable), NOT RolloutStateReady!
	depFull := depHalf.DeepCopy()
	depFull.Status.Replicas = 2
	depFull.Status.UpdatedReplicas = 2
	depFull.Status.ReadyReplicas = 2
	depFull.Status.AvailableReplicas = 2
	cPodErr := fake.NewSimpleClientset(depFull.DeepCopy(), rsNew.DeepCopy())
	cPodErr.PrependReactor("list", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("transient pod list failure")
	})
	if _, err := evaluateReleaseRolloutWithClient(ctx, cPodErr, "ns-prod", targets, started); err == nil {
		t.Fatalf("expected Pods.List failure to return error rather than falsely evaluating ready")
	}

	// 4. latestRS exists (`rsNew`), Deployment status says 2/2, but only 1 Ready new Pod exists in PodList -> MUST remain deploying!
	cMissingPod := fake.NewSimpleClientset(depFull.DeepCopy(), rsNew.DeepCopy(), pod1.DeepCopy())
	evMissingPod, err := evaluateReleaseRolloutWithClient(ctx, cMissingPod, "ns-prod", targets, started)
	if err != nil || evMissingPod.State != RolloutStateDeploying {
		t.Fatalf("expected 1 observed Pod with ReplicaSet present to stay deploying even if status says 2/2, got err=%v res=%+v", err, evMissingPod)
	}

	// 5. 2/2 Ready with both new Pods ready transitions to RolloutStateReady
	pod2 := pod1.DeepCopy()
	pod2.Name = "shop-web-7d8f9-bbb"
	c3 := fake.NewSimpleClientset(depFull, rsNew.DeepCopy(), pod1.DeepCopy(), pod2)
	ev3, err := evaluateReleaseRolloutWithClient(ctx, c3, "ns-prod", targets, started)
	if err != nil {
		t.Fatalf("eval 2/2 err: %v", err)
	}
	if ev3.State != RolloutStateReady {
		t.Fatalf("expected 2/2 ready to settle RolloutStateReady, got %+v", ev3)
	}
}

func TestEvaluateReleaseRolloutRejectsEmptyPodOrRSListsWhenDesiredPositiveAndAllowsZeroReplicas(t *testing.T) {
	ctx := context.Background()
	rep0 := int32(0)
	rep2 := int32(2)
	started := time.Now().UTC()
	nowMeta := metav1.NewTime(started)

	// 1. Deployment desired=2 with stale/controller-only 2/2 status, EMPTY ReplicaSets & EMPTY Pods -> MUST NOT succeed!
	depTargets := []parsedWorkloadSpec{{
		Kind:     "Deployment",
		Name:     "shop-web",
		Key:      "Deployment/shop-web",
		Replicas: 2,
		PodSpec:  corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "registry.local/shop-web:v2"}}},
	}}
	depStale2 := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "shop-web", Namespace: "ns-prod", UID: types.UID("uid-shop"), Generation: 2},
		Spec: appsv1.DeploymentSpec{
			Replicas: &rep2,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "shop-web"}},
			Template: corev1.PodTemplateSpec{
				Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "registry.local/shop-web:v2"}}},
			},
		},
		Status: appsv1.DeploymentStatus{
			ObservedGeneration: 2,
			Replicas:           2,
			UpdatedReplicas:    2,
			ReadyReplicas:      2,
			AvailableReplicas:  2,
		},
	}

	evEmptyBoth, err := evaluateReleaseRolloutWithClient(ctx, fake.NewSimpleClientset(depStale2.DeepCopy()), "ns-prod", depTargets, started)
	if err != nil {
		t.Fatalf("unexpected error on empty pod/rs list: %v", err)
	}
	if evEmptyBoth.State != RolloutStateDeploying || !strings.Contains(evEmptyBoth.Reason, "0/2") {
		t.Fatalf("expected Deployment desired=2 with empty Pod/RS lists (actual 0/2, controller 2/2) to stay deploying, got %+v", evEmptyBoth)
	}

	// 2. Deployment desired=2 with Pods present BUT ReplicaSets list empty (no new RS evidence) -> MUST NOT succeed!
	pA := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "shop-web-1", Namespace: "ns-prod", CreationTimestamp: nowMeta, Labels: map[string]string{"app": "shop-web", "pod-template-hash": "old"}},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "registry.local/shop-web:v2"}}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "web", Ready: true}}},
	}
	pB := pA.DeepCopy()
	pB.Name = "shop-web-2"
	evNoRS, err := evaluateReleaseRolloutWithClient(ctx, fake.NewSimpleClientset(depStale2.DeepCopy(), pA, pB), "ns-prod", depTargets, started)
	if err != nil || evNoRS.State != RolloutStateDeploying {
		t.Fatalf("expected Deployment desired=2 without owned ReplicaSet evidence to stay deploying, got err=%v res=%+v", err, evNoRS)
	}

	// 3. StatefulSet desired=2 with controller status 2/2 and EMPTY Pods list -> MUST NOT succeed!
	stsTargets := []parsedWorkloadSpec{{
		Kind:     "StatefulSet",
		Name:     "shop-db",
		Key:      "StatefulSet/shop-db",
		Replicas: 2,
		PodSpec:  corev1.PodSpec{Containers: []corev1.Container{{Name: "db", Image: "postgres:16"}}},
	}}
	stsStale2 := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: "shop-db", Namespace: "ns-prod", UID: types.UID("uid-db"), Generation: 3},
		Spec: appsv1.StatefulSetSpec{
			Replicas: &rep2,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "shop-db"}},
			Template: corev1.PodTemplateSpec{
				Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "db", Image: "postgres:16"}}},
			},
		},
		Status: appsv1.StatefulSetStatus{
			ObservedGeneration: 3,
			Replicas:           2,
			UpdatedReplicas:    2,
			ReadyReplicas:      2,
			AvailableReplicas:  2,
			UpdateRevision:     "shop-db-rev3",
		},
	}
	evStsEmpty, err := evaluateReleaseRolloutWithClient(ctx, fake.NewSimpleClientset(stsStale2.DeepCopy()), "ns-prod", stsTargets, started)
	if err != nil {
		t.Fatalf("unexpected error on StatefulSet empty pod list: %v", err)
	}
	if evStsEmpty.State != RolloutStateDeploying || !strings.Contains(evStsEmpty.Reason, "0/2") {
		t.Fatalf("expected StatefulSet desired=2 with empty Pod list (actual 0/2, controller 2/2) to stay deploying, got %+v", evStsEmpty)
	}

	// StatefulSet desired=2 with 2 ready Pods matching UpdateRevision -> succeeds!
	stsPod0 := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "shop-db-0",
			Namespace: "ns-prod",
			Labels:    map[string]string{"app": "shop-db", "controller-revision-hash": "shop-db-rev3"},
		},
		Spec:   corev1.PodSpec{Containers: []corev1.Container{{Name: "db", Image: "postgres:16"}}},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "db", Ready: true}}},
	}
	stsPod1 := stsPod0.DeepCopy()
	stsPod1.Name = "shop-db-1"
	evStsReady, err := evaluateReleaseRolloutWithClient(ctx, fake.NewSimpleClientset(stsStale2.DeepCopy(), stsPod0, stsPod1), "ns-prod", stsTargets, started)
	if err != nil || evStsReady.State != RolloutStateReady {
		t.Fatalf("expected StatefulSet desired=2 with 2 ready new Pods to succeed, got err=%v res=%+v", err, evStsReady)
	}

	// 4. Desired replicas == 0 for both Deployment and StatefulSet with empty Pod/RS lists -> normal ready!
	zeroTargets := []parsedWorkloadSpec{
		{
			Kind:     "Deployment",
			Name:     "shop-web",
			Key:      "Deployment/shop-web",
			Replicas: 0,
			PodSpec:  corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "registry.local/shop-web:v2"}}},
		},
		{
			Kind:     "StatefulSet",
			Name:     "shop-db",
			Key:      "StatefulSet/shop-db",
			Replicas: 0,
			PodSpec:  corev1.PodSpec{Containers: []corev1.Container{{Name: "db", Image: "postgres:16"}}},
		},
	}
	depZero := depStale2.DeepCopy()
	depZero.Spec.Replicas = &rep0
	depZero.Status = appsv1.DeploymentStatus{ObservedGeneration: 2, Replicas: 0}
	stsZero := stsStale2.DeepCopy()
	stsZero.Spec.Replicas = &rep0
	stsZero.Status = appsv1.StatefulSetStatus{ObservedGeneration: 3, Replicas: 0}

	evZero, err := evaluateReleaseRolloutWithClient(ctx, fake.NewSimpleClientset(depZero, stsZero), "ns-prod", zeroTargets, started)
	if err != nil || evZero.State != RolloutStateReady {
		t.Fatalf("expected desired=0 Deployment & StatefulSet with empty Pod list to settle ready, got err=%v res=%+v", err, evZero)
	}
}

func TestInspectWorkloadChangeScaleEnforcesRetainedMaxPodsAndFailsClosedOnQuotaError(t *testing.T) {
	ctx := context.Background()
	var failQuotaList atomic.Bool
	var includeRetainedWorker atomic.Bool
	includeRetainedWorker.Store(true)

	fakeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := r.URL.Path
		if failQuotaList.Load() && strings.HasSuffix(p, "/resourcequotas") {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"quota list outage","code":500}`))
			return
		}
		switch {
		case strings.HasSuffix(p, "/deployments/web"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"online","uid":"uid-web","resourceVersion":"5","generation":1},"spec":{"replicas":1,"template":{"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}},"status":{"observedGeneration":1,"readyReplicas":1,"updatedReplicas":1,"availableReplicas":1}}`))
		case strings.HasSuffix(p, "/deployments"):
			if includeRetainedWorker.Load() {
				_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DeploymentList","items":[{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"online","uid":"uid-web","resourceVersion":"5","generation":1},"spec":{"replicas":1,"template":{"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}}},{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"worker","namespace":"online","uid":"uid-worker","resourceVersion":"6","generation":1},"spec":{"replicas":2,"template":{"spec":{"containers":[{"name":"worker","image":"nginx:1.25"}]}}}}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DeploymentList","items":[{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"online","uid":"uid-web","resourceVersion":"5","generation":1},"spec":{"replicas":1,"template":{"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}}}]}`))
		case strings.HasSuffix(p, "/statefulsets"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"StatefulSetList","items":[]}`))
		case strings.HasSuffix(p, "/daemonsets"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DaemonSetList","items":[]}`))
		case strings.HasSuffix(p, "/persistentvolumeclaims"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PersistentVolumeClaimList","items":[]}`))
		case strings.HasSuffix(p, "/limitranges"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"LimitRangeList","items":[]}`))
		case strings.HasSuffix(p, "/resourcequotas"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ResourceQuotaList","items":[]}`))
		case strings.HasSuffix(p, "/horizontalpodautoscalers"):
			_, _ = w.Write([]byte(`{"apiVersion":"autoscaling/v2","kind":"HorizontalPodAutoscalerList","items":[]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer fakeSrv.Close()

	mgr := NewManager()
	if err := mgr.RegisterRestConfig("cl-1", &rest.Config{Host: fakeSrv.URL}); err != nil {
		t.Fatal(err)
	}
	cl := &store.Cluster{ID: "cl-1"}
	// Space has ONLY MaxPods=3 (no CPULimit / MemoryLimit)
	sp := &store.Space{ID: "sp-1", Name: "online", Namespace: "online", Quota: store.ResourceQuotaSpec{MaxPods: 3}}
	scaleTo2 := store.ProductionChange{Action: "scale", Kind: "Deployment", Name: "web", Replicas: 2}

	// 1. With retained Deployment/worker (2 replicas), scaling web 1->2 demands 4 pods > MaxPods=3 -> MUST reject!
	if _, err := mgr.InspectWorkloadChange(ctx, cl, sp, scaleTo2); err == nil || !strings.Contains(err.Error(), "Pod") {
		t.Fatalf("expected MaxPods=3 scale with 2 retained pods (2+2=4) to be blocked, got err=%v", err)
	}

	// 2. Without retained worker, scaling web 1->2 demands 2 pods <= MaxPods=3 -> allowed!
	includeRetainedWorker.Store(false)
	if _, err := mgr.InspectWorkloadChange(ctx, cl, sp, scaleTo2); err != nil {
		t.Fatalf("expected MaxPods=3 scale without retained pods (2<=3) to succeed, got %v", err)
	}

	// 3. Quota list failure (qErr != nil) MUST NOT be ignored!
	failQuotaList.Store(true)
	if _, err := mgr.InspectWorkloadChange(ctx, cl, sp, scaleTo2); err == nil || !strings.Contains(err.Error(), "cannot verify space quota") {
		t.Fatalf("expected quota preflight error (qErr) to fail closed during scale, got %v", err)
	}
}
