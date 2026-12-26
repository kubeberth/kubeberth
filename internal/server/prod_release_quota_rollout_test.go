package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/yaml"
)

type statefulProdClusterMock struct {
	mu            sync.Mutex
	k8sCalls      atomic.Int64
	failList      atomic.Bool
	failQuotaOnly atomic.Bool
	deployments map[string]*appsv1.Deployment // key: ns/name
	rsets       map[string][]appsv1.ReplicaSet
	pods        map[string][]corev1.Pod
	events      map[string][]corev1.Event
	configMaps  map[string]corev1.ConfigMap

	// Mode controls what happens when a Deployment is created/updated in ns-prod:
	// "ready"       -> all target replicas immediately ready
	// "half"        -> stays at 1/2 ready (deploying) until test advances it
	// "quota_event" -> 1/2 ready + ReplicaSet FailedCreate exceeded quota event
	prodMode string
}

func decodeK8sDeploymentBody(body []byte, out *appsv1.Deployment) error {
	if _, _, err := scheme.Codecs.UniversalDeserializer().Decode(body, nil, out); err == nil {
		return nil
	}
	return yaml.Unmarshal(body, out)
}

func decodeK8sConfigMapBody(body []byte, out *corev1.ConfigMap) error {
	if _, _, err := scheme.Codecs.UniversalDeserializer().Decode(body, nil, out); err == nil {
		return nil
	}
	return yaml.Unmarshal(body, out)
}

func newStatefulProdClusterMock(t *testing.T) (*statefulProdClusterMock, string) {
	t.Helper()
	m := &statefulProdClusterMock{
		deployments: map[string]*appsv1.Deployment{},
		rsets:       map[string][]appsv1.ReplicaSet{},
		pods:        map[string][]corev1.Pod{},
		events:      map[string][]corev1.Event{},
		configMaps:  map[string]corev1.ConfigMap{},
		prodMode:    "ready",
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.k8sCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		p := r.URL.Path

		if m.failList.Load() && r.Method == http.MethodGet && strings.Contains(p, "/namespaces/ns-prod/") {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"simulated k8s apiserver outage","code":503}`))
			return
		}
		if m.failQuotaOnly.Load() && r.Method == http.MethodGet && strings.Contains(p, "/namespaces/ns-prod/resourcequotas") {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"simulated quota read error","code":503}`))
			return
		}

		m.mu.Lock()
		defer m.mu.Unlock()

		// Extract namespace from /api/v1/namespaces/{ns}/... or /apis/apps/v1/namespaces/{ns}/...
		ns := ""
		if idx := strings.Index(p, "/namespaces/"); idx >= 0 {
			rest := p[idx+len("/namespaces/"):]
			parts := strings.Split(rest, "/")
			ns = parts[0]
			if len(parts) == 1 && r.Method == http.MethodGet {
				_ = json.NewEncoder(w).Encode(corev1.Namespace{
					TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Namespace"},
					ObjectMeta: metav1.ObjectMeta{Name: ns},
				})
				return
			}
		}

		switch {
		case strings.Contains(p, "/deployments"):
			parts := strings.Split(strings.TrimSuffix(p, "/"), "/")
			isList := parts[len(parts)-1] == "deployments"
			if r.Method == http.MethodGet && isList {
				list := appsv1.DeploymentList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DeploymentList"}}
				for k, d := range m.deployments {
					if strings.HasPrefix(k, ns+"/") {
						list.Items = append(list.Items, *d.DeepCopy())
					}
				}
				_ = json.NewEncoder(w).Encode(list)
				return
			}
			if r.Method == http.MethodGet && !isList {
				name := parts[len(parts)-1]
				d, ok := m.deployments[ns+"/"+name]
				if !ok {
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
					return
				}
				_ = json.NewEncoder(w).Encode(d)
				return
			}
			if r.Method == http.MethodPost || r.Method == http.MethodPut {
				body, _ := io.ReadAll(r.Body)
				var dep appsv1.Deployment
				if err := decodeK8sDeploymentBody(body, &dep); err != nil {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","message":%q,"code":400}`, err.Error())
					return
				}
				dep.TypeMeta = metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"}
				dep.Namespace = ns
				if dep.UID == "" {
					dep.UID = types.UID("uid-" + ns + "-" + dep.Name)
				}
				prev := m.deployments[ns+"/"+dep.Name]
				if prev != nil {
					dep.Generation = prev.Generation + 1
				} else {
					dep.Generation = 1
				}
				dep.ResourceVersion = fmt.Sprintf("%d", dep.Generation*10)
				desired := int32(1)
				if dep.Spec.Replicas != nil {
					desired = *dep.Spec.Replicas
				}
				if dep.Spec.Selector == nil {
					dep.Spec.Selector = &metav1.LabelSelector{MatchLabels: map[string]string{"app": dep.Name}}
				}
				m.applyDeploymentStateLocked(ns, &dep, desired)
				m.deployments[ns+"/"+dep.Name] = dep.DeepCopy()
				if r.Method == http.MethodPost {
					w.WriteHeader(http.StatusCreated)
				}
				_ = json.NewEncoder(w).Encode(dep)
				return
			}

		case r.Method == http.MethodGet && strings.HasSuffix(p, "/replicasets"):
			list := appsv1.ReplicaSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "ReplicaSetList"}, Items: m.rsets[ns]}
			_ = json.NewEncoder(w).Encode(list)
			return

		case r.Method == http.MethodGet && strings.HasSuffix(p, "/pods"):
			list := corev1.PodList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"}, Items: m.pods[ns]}
			_ = json.NewEncoder(w).Encode(list)
			return

		case r.Method == http.MethodGet && strings.HasSuffix(p, "/events"):
			list := corev1.EventList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "EventList"}, Items: m.events[ns]}
			_ = json.NewEncoder(w).Encode(list)
			return

		case strings.Contains(p, "/configmaps"):
			parts := strings.Split(strings.TrimSuffix(p, "/"), "/")
			isList := parts[len(parts)-1] == "configmaps"
			if r.Method == http.MethodGet && isList {
				list := corev1.ConfigMapList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMapList"}}
				for k, cm := range m.configMaps {
					if strings.HasPrefix(k, ns+"/") {
						list.Items = append(list.Items, cm)
					}
				}
				_ = json.NewEncoder(w).Encode(list)
				return
			}
			if r.Method == http.MethodGet && !isList {
				name := parts[len(parts)-1]
				cm, ok := m.configMaps[ns+"/"+name]
				if !ok {
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
					return
				}
				_ = json.NewEncoder(w).Encode(cm)
				return
			}
			if r.Method == http.MethodPost || r.Method == http.MethodPut {
				body, _ := io.ReadAll(r.Body)
				var cm corev1.ConfigMap
				if err := decodeK8sConfigMapBody(body, &cm); err != nil {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				cm.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"}
				cm.Namespace = ns
				if cm.ResourceVersion == "" {
					cm.ResourceVersion = "1"
				}
				m.configMaps[ns+"/"+cm.Name] = cm
				if r.Method == http.MethodPost {
					w.WriteHeader(http.StatusCreated)
				}
				_ = json.NewEncoder(w).Encode(cm)
				return
			}

		case r.Method == http.MethodGet && strings.HasSuffix(p, "/statefulsets"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"StatefulSetList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/daemonsets"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DaemonSetList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/services"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ServiceList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/ingresses"):
			_, _ = w.Write([]byte(`{"apiVersion":"networking.k8s.io/v1","kind":"IngressList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/jobs"):
			_, _ = w.Write([]byte(`{"apiVersion":"batch/v1","kind":"JobList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/cronjobs"):
			_, _ = w.Write([]byte(`{"apiVersion":"batch/v1","kind":"CronJobList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/persistentvolumeclaims"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PersistentVolumeClaimList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/resourcequotas"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ResourceQuotaList","items":[]}`))
			return
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/limitranges"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"LimitRangeList","items":[]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
	}))
	t.Cleanup(srv.Close)

	kc := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: mock
  cluster:
    server: %s
contexts:
- name: mock
  context:
    cluster: mock
    user: mock
current-context: mock
users:
- name: mock
  user:
    token: mock-token
`, srv.URL)
	return m, kc
}

func (m *statefulProdClusterMock) applyDeploymentStateLocked(ns string, dep *appsv1.Deployment, desired int32) {
	now := metav1.NewTime(time.Now().UTC())
	hash := fmt.Sprintf("h%d", dep.Generation)
	rsName := fmt.Sprintf("%s-%s", dep.Name, hash)

	mode := "ready"
	if ns == "ns-prod" {
		mode = m.prodMode
	}

	readyCount := desired
	if (mode == "half" || mode == "quota_event") && desired > 1 {
		readyCount = 1
	}

	dep.Status = appsv1.DeploymentStatus{
		ObservedGeneration: dep.Generation,
		Replicas:           readyCount,
		UpdatedReplicas:    readyCount,
		ReadyReplicas:      readyCount,
		AvailableReplicas:  readyCount,
	}

	rs := appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{
			Name:              rsName,
			Namespace:         ns,
			CreationTimestamp: now,
			Labels:            map[string]string{"app": dep.Name, "pod-template-hash": hash},
			Annotations:       map[string]string{"deployment.kubernetes.io/revision": fmt.Sprintf("%d", dep.Generation)},
			OwnerReferences:   []metav1.OwnerReference{{UID: dep.UID}},
		},
	}
	if mode == "quota_event" && desired > 1 {
		rs.Status.Conditions = []appsv1.ReplicaSetCondition{{
			Type:    appsv1.ReplicaSetReplicaFailure,
			Status:  corev1.ConditionTrue,
			Reason:  "FailedCreate",
			Message: `pods "` + rsName + `-p2" is forbidden: exceeded quota: kubeberth-quota`,
		}}
		m.events[ns] = []corev1.Event{{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-" + rsName, Namespace: ns},
			InvolvedObject: corev1.ObjectReference{Kind: "ReplicaSet", Name: rsName, Namespace: ns},
			Type:           "Warning",
			Reason:         "FailedCreate",
			Message:        `pods "` + rsName + `-p2" is forbidden: exceeded quota: kubeberth-quota`,
			LastTimestamp:  now,
		}}
	} else {
		m.events[ns] = nil
	}
	m.rsets[ns] = []appsv1.ReplicaSet{rs}

	var pods []corev1.Pod
	cName := "web"
	if len(dep.Spec.Template.Spec.Containers) > 0 && dep.Spec.Template.Spec.Containers[0].Name != "" {
		cName = dep.Spec.Template.Spec.Containers[0].Name
	}
	for i := int32(0); i < readyCount; i++ {
		pods = append(pods, corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:              fmt.Sprintf("%s-p%d", rsName, i+1),
				Namespace:         ns,
				CreationTimestamp: now,
				Labels:            map[string]string{"app": dep.Name, "pod-template-hash": hash},
			},
			Spec:   dep.Spec.Template.Spec,
			Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: cName, Ready: true}}},
		})
	}
	m.pods[ns] = pods
}

func (m *statefulProdClusterMock) markProdDeploymentAllReady(name string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.prodMode = "ready"
	if dep := m.deployments["ns-prod/"+name]; dep != nil {
		desired := int32(1)
		if dep.Spec.Replicas != nil {
			desired = *dep.Spec.Replicas
		}
		m.applyDeploymentStateLocked("ns-prod", dep, desired)
	}
}

func (m *statefulProdClusterMock) triggerProdFailedCreate(name string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.prodMode = "quota_event"
	if dep := m.deployments["ns-prod/"+name]; dep != nil {
		desired := int32(1)
		if dep.Spec.Replicas != nil {
			desired = *dep.Spec.Replicas
		}
		m.applyDeploymentStateLocked("ns-prod", dep, desired)
	}
}

func TestProdReleaseQuotaPreflightAndNonPollingRolloutConvergence(t *testing.T) {
	mockK8s, kc := newStatefulProdClusterMock(t)
	ctx := t.Context()

	repo := store.NewMemoryStore()
	defer repo.Close()

	rep1 := int32(1)
	mockK8s.mu.Lock()
	mockK8s.deployments["ns-dev/order-web"] = &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "order-web", Namespace: "ns-dev", UID: types.UID("uid-dev-web"), Generation: 1},
		Spec: appsv1.DeploymentSpec{
			Replicas: &rep1,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "order-web"}},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "order-web"}},
				Spec: corev1.PodSpec{
					Containers: []corev1.Container{{
						Name:  "web",
						Image: "registry.local/order-web:v1",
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
		Status: appsv1.DeploymentStatus{ObservedGeneration: 1, Replicas: 1, UpdatedReplicas: 1, ReadyReplicas: 1, AvailableReplicas: 1},
	}
	mockK8s.mu.Unlock()

	_ = repo.CreateTeam(ctx, &store.Team{ID: "t1", Name: "电商核心组"})
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "host", Env: "dev", KubeconfigRaw: kc})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-dev", ClusterID: "cl-1", TeamID: "t1", Name: "dev", Namespace: "ns-dev", Environment: "dev"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-test", ClusterID: "cl-1", TeamID: "t1", Name: "test", Namespace: "ns-test", Environment: "test"})
	// Start prod space with insufficient quota (1500m CPU / 2Gi Mem) for default ProdOverlay (2 replicas x 1000m/1Gi = 2000m/2Gi)!
	_ = repo.CreateSpace(ctx, &store.Space{
		ID: "sp-prod", ClusterID: "cl-1", TeamID: "t1", Name: "电商生产", Namespace: "ns-prod", Environment: "prod",
		Quota: store.ResourceQuotaSpec{CPULimit: "1500m", MemoryLimit: "2Gi", MaxPods: 4},
	})

	passHash, _ := ext.HashPassword("Pass@2026")
	_ = repo.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", DisplayName: "管理员", TeamID: "t1", Role: "admin", CanLogin: true, PasswordHash: passHash})
	_ = repo.CreateMember(ctx, &store.Member{
		ID: "m-lead", Username: "wang.lead", DisplayName: "王经理", TeamID: "t1", Role: "lead", CanLogin: true, PasswordHash: passHash,
		Memberships: []store.TeamMembership{{TeamID: "t1", Role: "lead"}},
	})

	reconcileCtx, cancelReconciler := t.Context(), func() {}
	_ = cancelReconciler
	srv := New(Config{Mode: "control"}, repo, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(repo)))
	srv.prodRolloutPoll = 25 * time.Millisecond
	srv.prodRolloutTimeout = 220 * time.Millisecond
	srv.StartProdRolloutReconciler(reconcileCtx)
	t.Cleanup(srv.WaitRolloutWatchers)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	adminTok := loginTestMember(t, ts.URL, "admin", "Pass@2026")
	leadTok := loginTestMember(t, ts.URL, "wang.lead", "Pass@2026")

	// Create release track with default production overlay: 2 replicas, 1000m CPU, 1Gi Memory per container
	resp := doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/release-tracks", adminTok, map[string]any{
		"name":            "order-service",
		"teamId":          "t1",
		"devSpaceId":      "sp-dev",
		"testSpaceId":     "sp-test",
		"prodSpaceId":     "sp-prod",
		"requireTestPass": false,
		"prodOverlay": map[string]any{
			"replicas":    2,
			"cpuLimit":    "1000m",
			"memoryLimit": "1Gi",
		},
	})
	var tr store.ReleaseTrack
	_ = json.NewDecoder(resp.Body).Decode(&tr)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create track status=%d", resp.StatusCode)
	}

	cutVer := func(ver, img string) store.AppRelease {
		mockK8s.mu.Lock()
		mockK8s.deployments["ns-dev/order-web"].Spec.Template.Spec.Containers[0].Image = img
		mockK8s.mu.Unlock()
		r := doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/release-tracks/"+tr.ID+"/cut", leadTok, map[string]any{"version": ver})
		var rel store.AppRelease
		_ = json.NewDecoder(r.Body).Decode(&rel)
		r.Body.Close()
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("cut %s failed: %d", ver, r.StatusCode)
		}
		return rel
	}

	v1 := cutVer("v1.0.0", "registry.local/order-web:v1")

	// 1. Diff preview MUST expose quotaCheck.allowed=false and actionable reason (2000m > 1500m)
	resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/releases/"+v1.ID+"/diff?stage=prod", leadTok, nil)
	var diffOut struct {
		QuotaCheck k8s.ReleaseQuotaCheck `json:"quotaCheck"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&diffOut)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || diffOut.QuotaCheck.Allowed || diffOut.QuotaCheck.RequiredCPU != "2000m" || !strings.Contains(diffOut.QuotaCheck.Summary, "1500m") {
		t.Fatalf("expected diff preview to report quota exceeded (2000m vs 1500m), got %+v", diffOut.QuotaCheck)
	}

	// 2. Both lead request AND admin direct executeNow MUST be blocked with 409 Conflict before creating requests or touching K8s
	for _, tc := range []struct {
		name string
		tok  string
		exec bool
	}{
		{"lead-request", leadTok, false},
		{"admin-direct", adminTok, true},
	} {
		r := doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", tc.tok, map[string]any{
			"reason":     "try over-quota deploy",
			"executeNow": tc.exec,
		})
		bodyBytes, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != http.StatusConflict || !strings.Contains(string(bodyBytes), "quota_exceeded") {
			t.Fatalf("%s expected 409 quota_exceeded, got %d: %s", tc.name, r.StatusCode, string(bodyBytes))
		}
	}
	if _, exists := mockK8s.deployments["ns-prod/order-web"]; exists {
		t.Fatalf("over-quota promotion must not touch K8s")
	}

	// 2b. Fail-closed quota preflight when K8s cluster is unreachable (502 Bad Gateway, never silent Allowed=true!)
	spProd, _ := repo.GetSpace(ctx, "sp-prod")
	spProd.Quota.CPULimit = "2000m"
	_ = repo.UpdateSpace(ctx, spProd)

	mockK8s.failQuotaOnly.Store(true)
	resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/releases/"+v1.ID+"/diff?stage=prod", leadTok, nil)
	diffErrBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || !strings.Contains(string(diffErrBytes), "quota_preflight_failed") || strings.Contains(string(diffErrBytes), "127.0.0.1") {
		t.Fatalf("expected 502 quota_preflight_failed with clean user-facing message on diff preflight error, got %d: %s", resp.StatusCode, string(diffErrBytes))
	}
	mockK8s.failQuotaOnly.Store(false)

	mockK8s.failList.Store(true)
	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{"reason": "ship while k8s down"})
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 fail-closed when K8s quota/workload list fails, got %d", resp.StatusCode)
	}
	mockK8s.failList.Store(false)

	// 3. Lead submits request -> shrink quota to 1500m -> admin approve blocked with 409 -> restore 2000m -> approve succeeds
	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{"reason": "ship v1"})
	var promV1 struct {
		Request store.ResourceRequest `json:"request"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&promV1)
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 after quota expansion, got %d", resp.StatusCode)
	}

	spProd.Quota.CPULimit = "1500m"
	_ = repo.UpdateSpace(ctx, spProd)
	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+promV1.Request.ID+"/approve", adminTok, map[string]any{})
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 when approving after quota reduction, got %d", resp.StatusCode)
	}

	spProd.Quota.CPULimit = "2000m"
	_ = repo.UpdateSpace(ctx, spProd)
	mockK8s.mu.Lock()
	mockK8s.prodMode = "half"
	mockK8s.mu.Unlock()

	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+promV1.Request.ID+"/approve", adminTok, map[string]any{})
	rawApprove, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve v1 expected 200, got %d: %s", resp.StatusCode, string(rawApprove))
	}
	var approvedReq store.ResourceRequest
	_ = json.Unmarshal(rawApprove, &approvedReq)

	// 4. Right after apply (1/2 ready), release MUST be `deploying` (NOT `deployed`) and request MUST be `executing`!
	if approvedReq.Status != "executing" {
		t.Fatalf("expected request status=executing while 1/2 pods ready, got %q", approvedReq.Status)
	}
	v1DB, _ := repo.GetAppRelease(ctx, v1.ID)
	if v1DB.ProdStatus != "deploying" || v1DB.ProdDeployedAt != nil {
		t.Fatalf("expected v1 prodStatus=deploying with nil ProdDeployedAt while 1/2 ready, got status=%q deployedAt=%v", v1DB.ProdStatus, v1DB.ProdDeployedAt)
	}

	// Verify GET /api/v1/release-tracks?releaseLimit=0 reports ActiveProdRelease=nil and DeployingProdRelease=v1!
	resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/release-tracks?releaseLimit=0", adminTok, nil)
	var listViews struct {
		Items []trackView `json:"items"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&listViews)
	resp.Body.Close()
	if len(listViews.Items) != 1 || listViews.Items[0].ActiveProdRelease != nil || listViews.Items[0].DeployingProdRelease == nil {
		t.Fatalf("expected ActiveProdRelease=nil and DeployingProdRelease=v1 while 1/2 ready, got %+v", listViews.Items)
	}

	// 5. Advance K8s to 2/2 ready WITHOUT calling any HTTP/browser endpoint -> background watcher must converge v1 to `deployed`!
	mockK8s.markProdDeploymentAllReady("order-web")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cur, _ := repo.GetAppRelease(ctx, v1.ID)
		rqCur, _ := repo.GetResourceRequest(ctx, promV1.Request.ID)
		if cur != nil && cur.ProdStatus == "deployed" && rqCur != nil && rqCur.Status == "approved" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	v1Settled, _ := repo.GetAppRelease(ctx, v1.ID)
	reqSettled, _ := repo.GetResourceRequest(ctx, promV1.Request.ID)
	if v1Settled.ProdStatus != "deployed" || v1Settled.ProdDeployedAt == nil || reqSettled.Status != "approved" {
		t.Fatalf("expected background convergence to deployed/approved without browser polling, got rel=%q req=%q", v1Settled.ProdStatus, reqSettled.Status)
	}

	// Confirm GET /api/v1/release-tracks makes ZERO K8s calls once watcher has settled!
	settledCalls := mockK8s.k8sCalls.Load()
	resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/release-tracks?releaseLimit=0", adminTok, nil)
	resp.Body.Close()
	if gotCalls := mockK8s.k8sCalls.Load(); gotCalls != settledCalls {
		t.Fatalf("GET /api/v1/release-tracks must make 0 K8s calls, made %d", gotCalls-settledCalls)
	}

	// 6. Replacement NOT double-counted + 1/2 ReplicaSet FailedCreate must fail v2 while preserving v1 as `deployed`!
	v2 := cutVer("v1.0.1", "registry.local/order-web:v2")
	mockK8s.mu.Lock()
	mockK8s.prodMode = "half"
	mockK8s.mu.Unlock()

	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", adminTok, map[string]any{
		"reason":     "upgrade v2 replacing existing order-web",
		"executeNow": true,
	})
	var execV2 struct {
		Deploying bool                  `json:"deploying"`
		Release   store.AppRelease      `json:"release"`
		Request   store.ResourceRequest `json:"request"`
	}
	rawExecV2, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected v2 replacement to pass quota preflight (200), got %d: %s", resp.StatusCode, string(rawExecV2))
	}
	_ = json.Unmarshal(rawExecV2, &execV2)
	if !execV2.Deploying || execV2.Release.ProdStatus != "deploying" {
		t.Fatalf("expected v2 initially deploying at 1/2, got %+v", execV2)
	}
	v1DuringV2, _ := repo.GetAppRelease(ctx, v1.ID)
	if v1DuringV2.ProdStatus != "deployed" {
		t.Fatalf("previous live v1 must remain deployed while v2 is deploying, got %q", v1DuringV2.ProdStatus)
	}

	mockK8s.triggerProdFailedCreate("order-web")
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cur, _ := repo.GetAppRelease(ctx, v2.ID)
		rqCur, _ := repo.GetResourceRequest(ctx, execV2.Request.ID)
		if cur != nil && cur.ProdStatus == "failed" && rqCur != nil && rqCur.Status == "failed" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	v2Failed, _ := repo.GetAppRelease(ctx, v2.ID)
	reqV2Failed, _ := repo.GetResourceRequest(ctx, execV2.Request.ID)
	v1Preserved, _ := repo.GetAppRelease(ctx, v1.ID)
	if v2Failed.ProdStatus != "failed" || !strings.Contains(v2Failed.ProdStatusReason, "FailedCreate") || reqV2Failed.Status != "failed" {
		t.Fatalf("expected v2 1/2 FailedCreate to converge to failed, got rel=%q(%q) req=%q", v2Failed.ProdStatus, v2Failed.ProdStatusReason, reqV2Failed.Status)
	}
	if v1Preserved.ProdStatus != "deployed" {
		t.Fatalf("expected previous live v1 preserved as deployed after v2 failure, got %q", v1Preserved.ProdStatus)
	}

	// 7. 1/2 Rollout Timeout (no FailedCreate event, just stuck at 1/2 beyond prodRolloutTimeout) -> must fail on timeout and preserve v1!
	v3 := cutVer("v1.0.2", "registry.local/order-web:v3")
	mockK8s.mu.Lock()
	mockK8s.prodMode = "half"
	mockK8s.mu.Unlock()

	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v3.ID+"/promote-prod", adminTok, map[string]any{
		"reason":     "upgrade v3 timeout at 1/2",
		"executeNow": true,
	})
	var execV3 struct {
		Request store.ResourceRequest `json:"request"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&execV3)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deploying for v3, got %d", resp.StatusCode)
	}

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cur, _ := repo.GetAppRelease(ctx, v3.ID)
		rqCur, _ := repo.GetResourceRequest(ctx, execV3.Request.ID)
		if cur != nil && cur.ProdStatus == "failed" && rqCur != nil && rqCur.Status == "failed" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	v3TimedOut, _ := repo.GetAppRelease(ctx, v3.ID)
	reqV3TimedOut, _ := repo.GetResourceRequest(ctx, execV3.Request.ID)
	if v3TimedOut.ProdStatus != "failed" || !strings.Contains(v3TimedOut.ProdStatusReason, "1/2") || reqV3TimedOut.Status != "failed" {
		t.Fatalf("expected 1/2 timeout to mark v3 failed with 1/2 reason, got rel=%q(%q) req=%q", v3TimedOut.ProdStatus, v3TimedOut.ProdStatusReason, reqV3TimedOut.Status)
	}

	// 8. Orphan `executing` request healing: if a release is already terminal (`deployed`) while a request stuck in `executing`,
	// periodic reconciler heals the request to `approved` without looping.
	_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{
		ID:        "req-orphan-exec",
		Type:      "release_prod",
		Status:    "executing",
		ClusterID: "cl-1",
		TeamID:    "t1",
		SpaceID:   "sp-prod",
		Namespace: "ns-prod",
		ReleaseID: v1.ID,
	})
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rqCur, _ := repo.GetResourceRequest(ctx, "req-orphan-exec")
		if rqCur != nil && rqCur.Status == "approved" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	healedReq, _ := repo.GetResourceRequest(ctx, "req-orphan-exec")
	if healedReq == nil || healedReq.Status != "approved" {
		t.Fatalf("expected orphan executing request on deployed release to heal to approved, got %+v", healedReq)
	}

	// 9. Rollback quota guard + Config-only release immediate completion!
	spProd, _ = repo.GetSpace(ctx, "sp-prod")
	spProd.Quota.CPULimit = "1000m"
	_ = repo.UpdateSpace(ctx, spProd)

	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{
		"reason":   "rollback v1 over shrunk quota",
		"rollback": true,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected rollback exceeding shrunk quota to be blocked with 409, got %d", resp.StatusCode)
	}

	cfgRel := &store.AppRelease{
		ID:           "rel-cfg-only",
		TrackID:      tr.ID,
		TeamID:       "t1",
		Version:      "v1.0.3-cfg",
		ManifestYAML: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app-flags\ndata:\n  FEATURE_X: \"on\"\n",
		Resources:    []string{"ConfigMap/app-flags"},
		CurrentStage: "dev",
		TestStatus:   "verified",
		ProdStatus:   "pending",
	}
	_ = repo.CreateAppRelease(ctx, cfgRel)

	resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+cfgRel.ID+"/promote-prod", adminTok, map[string]any{
		"reason":     "ship config-only release",
		"executeNow": true,
	})
	var execCfg struct {
		Deploying bool                  `json:"deploying"`
		Release   store.AppRelease      `json:"release"`
		Request   store.ResourceRequest `json:"request"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&execCfg)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || execCfg.Deploying || execCfg.Release.ProdStatus != "deployed" || execCfg.Request.Status != "approved" {
		t.Fatalf("expected config-only release to settle immediately to deployed/approved, got status=%d %+v", resp.StatusCode, execCfg)
	}
}
