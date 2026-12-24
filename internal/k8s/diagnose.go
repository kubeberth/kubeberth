package k8s

import (
	"context"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

type PodDiagnostic struct {
	PodName       string `json:"podName"`
	Phase         string `json:"phase"`
	Issue         string `json:"issue"` // CrashLoopBackOff | ImagePullBackOff | OOMKilled | Pending | NotReady
	RestartCount  int32  `json:"restartCount"`
	ContainerName string `json:"containerName,omitempty"`
	Reason        string `json:"reason,omitempty"`
	Message       string `json:"message,omitempty"`
	RecentLogs    string `json:"recentLogs,omitempty"`
}

type WarningEventSummary struct {
	Object   string    `json:"object"`
	Reason   string    `json:"reason"`
	Message  string    `json:"message"`
	Count    int32     `json:"count"`
	LastSeen time.Time `json:"lastSeen"`
}

type ServiceDiagnostic struct {
	ServiceName string `json:"serviceName"`
	Type        string `json:"type"`
	ReadyCount  int    `json:"readyCount"`
	Healthy     bool   `json:"healthy"`
}

type SpaceDiagnosis struct {
	ClusterID      string                `json:"clusterId"`
	Namespace      string                `json:"namespace"`
	Healthy        bool                  `json:"healthy"`
	Summary        string                `json:"summary"`
	TotalPods      int                   `json:"totalPods"`
	ReadyPods      int                   `json:"readyPods"`
	UnhealthyPods  []PodDiagnostic       `json:"unhealthyPods"`
	WarningEvents  []WarningEventSummary `json:"warningEvents"`
	Services       []ServiceDiagnostic   `json:"services"`
	Hints          []string              `json:"hints"`
	DiagnosedAt    time.Time             `json:"diagnosedAt"`
}

// DiagnoseSpace aggregates unhealthy Pods (with last 50 log lines), Warning Events,
// OOM/ImagePull/CrashLoop reasons, and Service endpoint status into one AI/PM-friendly report.
func (m *Manager) DiagnoseSpace(ctx context.Context, c *store.Cluster, namespace string) (*SpaceDiagnosis, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}

	var (
		pods   *corev1.PodList
		events *corev1.EventList
		svcs   *corev1.ServiceList
		eps    *corev1.EndpointsList
		wg     sync.WaitGroup
	)
	wg.Add(4)
	go func() { defer wg.Done(); pods, _ = cc.Clientset.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); events, _ = cc.Clientset.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); svcs, _ = cc.Clientset.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{}) }()
	go func() { defer wg.Done(); eps, _ = cc.Clientset.CoreV1().Endpoints(namespace).List(ctx, metav1.ListOptions{}) }()
	wg.Wait()

	diag := &SpaceDiagnosis{
		ClusterID:     c.ID,
		Namespace:     namespace,
		Healthy:       true,
		UnhealthyPods: make([]PodDiagnostic, 0),
		WarningEvents: make([]WarningEventSummary, 0),
		Services:      make([]ServiceDiagnostic, 0),
		Hints:         make([]string, 0),
		DiagnosedAt:   time.Now().UTC(),
	}

	hintSet := map[string]bool{}
	addHint := func(h string) {
		if !hintSet[h] {
			hintSet[h] = true
			diag.Hints = append(diag.Hints, h)
		}
	}

	secretVals := m.CollectSpaceSecretValues(ctx, c, namespace)

	if pods != nil {
		for _, p := range pods.Items {
			if p.Status.Phase == corev1.PodSucceeded {
				continue
			}
			diag.TotalPods++
			podReady := p.Status.Phase == corev1.PodRunning && len(p.Status.ContainerStatuses) > 0
			var issue, ctrName, reason, msg string
			var maxRestarts int32

			for _, cs := range p.Status.ContainerStatuses {
				if cs.RestartCount > maxRestarts {
					maxRestarts = cs.RestartCount
				}
				if !cs.Ready {
					podReady = false
				}
				if cs.State.Waiting != nil && cs.State.Waiting.Reason != "" {
					issue = cs.State.Waiting.Reason
					ctrName = cs.Name
					reason = cs.State.Waiting.Reason
					msg = cs.State.Waiting.Message
				} else if cs.LastTerminationState.Terminated != nil && cs.LastTerminationState.Terminated.Reason == "OOMKilled" {
					issue = "OOMKilled"
					ctrName = cs.Name
					reason = "OOMKilled"
					msg = "Container exceeded memory limit (exit 137)"
				} else if cs.State.Terminated != nil && cs.State.Terminated.ExitCode != 0 {
					issue = cs.State.Terminated.Reason
					if issue == "" {
						issue = fmt.Sprintf("ExitCode-%d", cs.State.Terminated.ExitCode)
					}
					ctrName = cs.Name
					reason = cs.State.Terminated.Reason
					msg = cs.State.Terminated.Message
				}
			}

			if p.Status.Phase == corev1.PodPending {
				podReady = false
				if issue == "" {
					issue = "Pending"
					for _, cond := range p.Status.Conditions {
						if cond.Status == corev1.ConditionFalse && cond.Message != "" {
							reason = cond.Reason
							msg = cond.Message
							break
						}
					}
				}
			}

			if podReady {
				diag.ReadyPods++
				continue
			}

			diag.Healthy = false
			if issue == "" {
				issue = "NotReady"
			}
			pd := PodDiagnostic{
				PodName:       p.Name,
				Phase:         string(p.Status.Phase),
				Issue:         issue,
				RestartCount:  maxRestarts,
				ContainerName: ctrName,
				Reason:        reason,
				Message:       RedactValues(msg, secretVals),
			}

			switch {
			case strings.Contains(issue, "ImagePull") || strings.Contains(issue, "ErrImage"):
				addHint("Image pull failed: verify the image tag exists, matches cluster architecture (" + c.Arch + "), and that the Space has a bound Container Registry credential.")
			case issue == "OOMKilled":
				addHint("Container was OOMKilled: raise memory limits or request a Space Quota increase via POST /openapi/v1/requests.")
			case issue == "CrashLoopBackOff":
				addHint("Container is crashing on startup: inspect recentLogs below (often missing env/Secret Vault secretKeyRef or bad startup command).")
			case issue == "Pending":
				addHint("Pod is Pending: check WarningEvents for insufficient CPU/Memory, ResourceQuota limits, or unbound PVC.")
			}

			// Fetch last 50 lines of logs for up to 5 unhealthy pods
			if len(diag.UnhealthyPods) < 5 && p.Status.Phase != corev1.PodPending {
				tail := int64(50)
				logStr := fetchTailLogs(ctx, cc, namespace, p.Name, ctrName, tail, maxRestarts > 0)
				if maxRestarts > 0 && isUnusableLogResponse(logStr) {
					if current := fetchTailLogs(ctx, cc, namespace, p.Name, ctrName, tail, false); !isUnusableLogResponse(current) {
						logStr = current
					}
				}
				pd.RecentLogs = RedactValues(logStr, secretVals)
			}
			diag.UnhealthyPods = append(diag.UnhealthyPods, pd)
		}
	}

	if events != nil {
		for _, ev := range events.Items {
			if ev.Type != corev1.EventTypeWarning {
				continue
			}
			ts := ev.LastTimestamp.Time
			if ts.IsZero() {
				ts = ev.EventTime.Time
			}
			if ts.IsZero() {
				ts = ev.CreationTimestamp.Time
			}
			diag.WarningEvents = append(diag.WarningEvents, WarningEventSummary{
				Object:   ev.InvolvedObject.Kind + "/" + ev.InvolvedObject.Name,
				Reason:   ev.Reason,
				Message:  RedactValues(ev.Message, secretVals),
				Count:    ev.Count,
				LastSeen: ts,
			})
		}
		sort.Slice(diag.WarningEvents, func(i, j int) bool {
			return diag.WarningEvents[i].LastSeen.After(diag.WarningEvents[j].LastSeen)
		})
		if len(diag.WarningEvents) > 25 {
			diag.WarningEvents = diag.WarningEvents[:25]
		}
	}

	epReadyMap := map[string]int{}
	if eps != nil {
		for _, ep := range eps.Items {
			cnt := 0
			for _, sub := range ep.Subsets {
				cnt += len(sub.Addresses)
			}
			epReadyMap[ep.Name] = cnt
		}
	}
	if svcs != nil {
		for _, s := range svcs.Items {
			rc := epReadyMap[s.Name]
			diag.Services = append(diag.Services, ServiceDiagnostic{
				ServiceName: s.Name,
				Type:        string(s.Spec.Type),
				ReadyCount:  rc,
				Healthy:     rc > 0,
			})
			if rc == 0 {
				diag.Healthy = false
				addHint(fmt.Sprintf("Service %q has 0 ready endpoints: check Pod selector labels and readinessProbe.", s.Name))
			}
		}
	}

	if diag.Healthy {
		diag.Summary = fmt.Sprintf("Space is healthy: %d/%d Pods ready, %d Services active.", diag.ReadyPods, diag.TotalPods, len(diag.Services))
	} else {
		diag.Summary = fmt.Sprintf("Detected %d unhealthy Pod(s) and %d Warning event(s) in namespace %s.", len(diag.UnhealthyPods), len(diag.WarningEvents), namespace)
	}
	return diag, nil
}

func fetchTailLogs(ctx context.Context, cc *ClusterClient, ns, pod, container string, tail int64, previous bool) string {
	opts := &corev1.PodLogOptions{
		Container: container,
		TailLines: &tail,
		Previous:  previous,
	}
	stream, err := cc.Clientset.CoreV1().Pods(ns).GetLogs(pod, opts).Stream(ctx)
	if err != nil {
		return ""
	}
	defer stream.Close()
	b, err := io.ReadAll(io.LimitReader(stream, 64*1024))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func isUnusableLogResponse(s string) bool {
	low := strings.ToLower(strings.TrimSpace(s))
	return low == "" ||
		strings.Contains(low, "unable to retrieve container logs") ||
		strings.Contains(low, "previous terminated container") && strings.Contains(low, "not found")
}
