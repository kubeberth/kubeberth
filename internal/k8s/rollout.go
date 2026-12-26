package k8s

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
)

type RolloutPodStatus struct {
	Name        string `json:"name"`
	Phase       string `json:"phase"`
	Ready       bool   `json:"ready"`
	Restarts    int32  `json:"restarts"`
	StateReason string `json:"stateReason"`
	Message     string `json:"message,omitempty"`
	Image       string `json:"image"`
	CreatedAt   string `json:"createdAt"`
	Terminating bool   `json:"terminating"`
	IsNew       bool   `json:"isNew"`
}

type RolloutWorkload struct {
	Kind               string             `json:"kind"`
	Name               string             `json:"name"`
	Images             []string           `json:"images"`
	Desired            int32              `json:"desired"`
	Ready              int32              `json:"ready"`
	Updated            int32              `json:"updated"`
	Available          int32              `json:"available"`
	Generation         int64              `json:"generation"`
	ObservedGeneration int64              `json:"observedGeneration"`
	Status             string             `json:"status"` // ready | updating | not_ready | failed | stopped
	Message            string             `json:"message,omitempty"`
	Pods               []RolloutPodStatus `json:"pods"`
}

type RolloutEvent struct {
	Type     string `json:"type"`
	Reason   string `json:"reason"`
	Object   string `json:"object"`
	Message  string `json:"message"`
	LastSeen string `json:"lastSeen"`
}

type SpaceRolloutSummary struct {
	Total    int `json:"total"`
	Ready    int `json:"ready"`
	Updating int `json:"updating"`
	Failed   int `json:"failed"`
	Stopped  int `json:"stopped"`
}

type SpaceRolloutStatus struct {
	SpaceID   string              `json:"spaceId"`
	ClusterID string              `json:"clusterId"`
	Namespace string              `json:"namespace"`
	SampledAt time.Time           `json:"sampledAt"`
	Summary   SpaceRolloutSummary `json:"summary"`
	Workloads []RolloutWorkload   `json:"workloads"`
	Events    []RolloutEvent      `json:"events"`
}

func isFatalPodReason(reason string) bool {
	switch reason {
	case "ImagePullBackOff", "ErrImagePull", "CrashLoopBackOff", "CreateContainerConfigError", "CreateContainerError", "InvalidImageName", "OOMKilled", "RunContainerError":
		return true
	}
	return false
}

func buildRolloutPod(pod *corev1.Pod, isNew bool) RolloutPodStatus {
	terminating := pod.DeletionTimestamp != nil
	ready := false
	var restarts int32
	stateReason := string(pod.Status.Phase)
	stateMsg := ""
	image := ""
	if len(pod.Spec.Containers) > 0 {
		image = pod.Spec.Containers[0].Image
	}

	if terminating {
		stateReason = "Terminating"
	} else {
		allReady := len(pod.Status.ContainerStatuses) > 0
		for _, cs := range pod.Status.InitContainerStatuses {
			restarts += cs.RestartCount
			if cs.State.Waiting != nil && cs.State.Waiting.Reason != "" {
				stateReason = cs.State.Waiting.Reason
				stateMsg = cs.State.Waiting.Message
			} else if cs.State.Terminated != nil && cs.State.Terminated.ExitCode != 0 {
				stateReason = cs.State.Terminated.Reason
				if stateReason == "" {
					stateReason = "Init:Error"
				}
				stateMsg = cs.State.Terminated.Message
			}
		}
		for _, cs := range pod.Status.ContainerStatuses {
			restarts += cs.RestartCount
			if !cs.Ready {
				allReady = false
			}
			if cs.State.Waiting != nil && cs.State.Waiting.Reason != "" {
				stateReason = cs.State.Waiting.Reason
				stateMsg = cs.State.Waiting.Message
			} else if cs.State.Terminated != nil && cs.State.Terminated.Reason != "" && cs.State.Terminated.ExitCode != 0 {
				stateReason = cs.State.Terminated.Reason
				stateMsg = cs.State.Terminated.Message
			} else if cs.LastTerminationState.Terminated != nil && cs.LastTerminationState.Terminated.Reason == "OOMKilled" && !cs.Ready {
				stateReason = "OOMKilled"
				stateMsg = cs.LastTerminationState.Terminated.Message
			}
		}
		ready = allReady && pod.Status.Phase == corev1.PodRunning
		if ready {
			stateReason = "Running"
			stateMsg = ""
		} else if stateReason == "Pending" {
			for _, cond := range pod.Status.Conditions {
				if cond.Type == corev1.PodScheduled && cond.Status == corev1.ConditionFalse {
					stateReason = cond.Reason
					stateMsg = cond.Message
				}
			}
		}
	}

	return RolloutPodStatus{
		Name:        pod.Name,
		Phase:       string(pod.Status.Phase),
		Ready:       ready,
		Restarts:    restarts,
		StateReason: stateReason,
		Message:     strings.TrimSpace(stateMsg),
		Image:       image,
		CreatedAt:   pod.CreationTimestamp.UTC().Format(time.RFC3339),
		Terminating: terminating,
		IsNew:       isNew && !terminating,
	}
}

func latestOwnedReplicaSet(dep *appsv1.Deployment, rsets []appsv1.ReplicaSet) *appsv1.ReplicaSet {
	bestRev := int64(-1)
	var best *appsv1.ReplicaSet
	for i := range rsets {
		rs := &rsets[i]
		owned := false
		for _, ref := range rs.OwnerReferences {
			if ref.UID == dep.UID {
				owned = true
				break
			}
		}
		if !owned {
			continue
		}
		rev, _ := strconv.ParseInt(rs.Annotations["deployment.kubernetes.io/revision"], 10, 64)
		if best == nil || rev > bestRev || (rev == bestRev && rs.CreationTimestamp.After(best.CreationTimestamp.Time)) {
			bestRev = rev
			best = rs
		}
	}
	return best
}

func latestDeploymentTemplateHash(dep *appsv1.Deployment, rsets []appsv1.ReplicaSet) string {
	if rs := latestOwnedReplicaSet(dep, rsets); rs != nil {
		return rs.Labels["pod-template-hash"]
	}
	return ""
}

func isControllerCreateFailureEvent(ev *corev1.Event) bool {
	if ev == nil {
		return false
	}
	if ev.Reason == "FailedCreate" || ev.Reason == "QuotaExceeded" {
		return true
	}
	if strings.EqualFold(ev.Type, "Warning") && strings.Contains(strings.ToLower(ev.Message), "exceeded quota") {
		return true
	}
	return false
}

func deploymentControllerFailure(d *appsv1.Deployment, latestRS *appsv1.ReplicaSet, events []corev1.Event) (string, string) {
	if latestRS != nil {
		for _, cond := range latestRS.Status.Conditions {
			if cond.Type == appsv1.ReplicaSetReplicaFailure && cond.Status == corev1.ConditionTrue {
				reason := cond.Reason
				if reason == "" {
					reason = "ReplicaFailure"
				}
				return reason, strings.TrimSpace(cond.Message)
			}
		}
	}
	for _, cond := range d.Status.Conditions {
		if cond.Type == appsv1.DeploymentReplicaFailure && cond.Status == corev1.ConditionTrue {
			reason := cond.Reason
			if reason == "" {
				reason = "ReplicaFailure"
			}
			return reason, strings.TrimSpace(cond.Message)
		}
		if cond.Type == appsv1.DeploymentProgressing && cond.Status == corev1.ConditionFalse && cond.Reason == "ProgressDeadlineExceeded" {
			return cond.Reason, strings.TrimSpace(cond.Message)
		}
	}
	for i := range events {
		ev := &events[i]
		if !isControllerCreateFailureEvent(ev) {
			continue
		}
		switch ev.InvolvedObject.Kind {
		case "Deployment":
			if ev.InvolvedObject.Name != d.Name {
				continue
			}
		case "ReplicaSet":
			if latestRS != nil {
				if ev.InvolvedObject.Name != latestRS.Name {
					continue
				}
				if !latestRS.CreationTimestamp.IsZero() {
					if ts := eventTimestamp(ev); !ts.IsZero() && ts.Before(latestRS.CreationTimestamp.Time.Add(-2*time.Second)) {
						continue
					}
				}
			} else if !strings.HasPrefix(ev.InvolvedObject.Name, d.Name+"-") {
				continue
			}
		default:
			continue
		}
		return ev.Reason, strings.TrimSpace(ev.Message)
	}
	return "", ""
}

func statefulSetControllerFailure(s *appsv1.StatefulSet, events []corev1.Event) (string, string) {
	for i := range events {
		ev := &events[i]
		if !isControllerCreateFailureEvent(ev) {
			continue
		}
		if ev.InvolvedObject.Kind == "StatefulSet" && ev.InvolvedObject.Name == s.Name {
			return ev.Reason, strings.TrimSpace(ev.Message)
		}
	}
	return "", ""
}

func sortRolloutPods(pods []RolloutPodStatus) {
	sort.Slice(pods, func(i, j int) bool {
		if pods[i].Terminating != pods[j].Terminating {
			return !pods[i].Terminating
		}
		if pods[i].IsNew != pods[j].IsNew {
			return pods[i].IsNew
		}
		return pods[i].CreatedAt > pods[j].CreatedAt
	})
}

func computeRolloutWorkloads(deps []appsv1.Deployment, sets []appsv1.StatefulSet, rsets []appsv1.ReplicaSet, pods []corev1.Pod) ([]RolloutWorkload, SpaceRolloutSummary) {
	return computeRolloutWorkloadsWithEvents(deps, sets, rsets, pods, nil)
}

func computeRolloutWorkloadsWithEvents(deps []appsv1.Deployment, sets []appsv1.StatefulSet, rsets []appsv1.ReplicaSet, pods []corev1.Pod, events []corev1.Event) ([]RolloutWorkload, SpaceRolloutSummary) {
	out := make([]RolloutWorkload, 0, len(deps)+len(sets))
	var summary SpaceRolloutSummary

	for i := range deps {
		d := &deps[i]
		base := workload(d)
		latestRS := latestOwnedReplicaSet(d, rsets)
		latestHash := ""
		if latestRS != nil {
			latestHash = latestRS.Labels["pod-template-hash"]
		}
		sel, _ := metav1.LabelSelectorAsSelector(d.Spec.Selector)
		matched := []RolloutPodStatus{}
		hasTerminatingOld := false
		failReason := ""
		failMsg := ""
		for j := range pods {
			p := &pods[j]
			if sel == nil || !sel.Matches(labels.Set(p.Labels)) {
				continue
			}
			isNew := latestHash == "" || p.Labels["pod-template-hash"] == latestHash
			rp := buildRolloutPod(p, isNew)
			if rp.Terminating {
				hasTerminatingOld = true
			}
			if !rp.Terminating && isNew && isFatalPodReason(rp.StateReason) && failReason == "" {
				failReason = rp.StateReason
				failMsg = rp.Message
			}
			matched = append(matched, rp)
		}
		sortRolloutPods(matched)

		if failReason == "" && (base.Ready < base.Desired || base.Updated < base.Desired || base.Observed < base.Generation) {
			failReason, failMsg = deploymentControllerFailure(d, latestRS, events)
		}

		st := base.Status
		msg := ""
		if failReason != "" {
			st = "failed"
			if failMsg != "" {
				msg = fmt.Sprintf("%s: %s", failReason, failMsg)
			} else {
				msg = failReason
			}
		} else if st == "ready" && hasTerminatingOld {
			st = "updating"
		}

		out = append(out, RolloutWorkload{
			Kind:               "Deployment",
			Name:               d.Name,
			Images:             base.Images,
			Desired:            base.Desired,
			Ready:              base.Ready,
			Updated:            base.Updated,
			Available:          base.Available,
			Generation:         base.Generation,
			ObservedGeneration: base.Observed,
			Status:             st,
			Message:            msg,
			Pods:               matched,
		})
	}

	for i := range sets {
		s := &sets[i]
		base := workload(s)
		updateRev := s.Status.UpdateRevision
		sel, _ := metav1.LabelSelectorAsSelector(s.Spec.Selector)
		matched := []RolloutPodStatus{}
		hasTerminatingOld := false
		failReason := ""
		failMsg := ""
		for j := range pods {
			p := &pods[j]
			if sel == nil || !sel.Matches(labels.Set(p.Labels)) {
				continue
			}
			isNew := updateRev == "" || p.Labels["controller-revision-hash"] == updateRev
			rp := buildRolloutPod(p, isNew)
			if rp.Terminating {
				hasTerminatingOld = true
			}
			if !rp.Terminating && isNew && isFatalPodReason(rp.StateReason) && failReason == "" {
				failReason = rp.StateReason
				failMsg = rp.Message
			}
			matched = append(matched, rp)
		}
		sortRolloutPods(matched)

		if failReason == "" && (base.Ready < base.Desired || base.Updated < base.Desired || base.Observed < base.Generation) {
			failReason, failMsg = statefulSetControllerFailure(s, events)
		}

		st := base.Status
		msg := ""
		if failReason != "" {
			st = "failed"
			if failMsg != "" {
				msg = fmt.Sprintf("%s: %s", failReason, failMsg)
			} else {
				msg = failReason
			}
		} else if st == "ready" && hasTerminatingOld {
			st = "updating"
		}

		out = append(out, RolloutWorkload{
			Kind:               "StatefulSet",
			Name:               s.Name,
			Images:             base.Images,
			Desired:            base.Desired,
			Ready:              base.Ready,
			Updated:            base.Updated,
			Available:          base.Available,
			Generation:         base.Generation,
			ObservedGeneration: base.Observed,
			Status:             st,
			Message:            msg,
			Pods:               matched,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind < out[j].Kind
		}
		return out[i].Name < out[j].Name
	})

	summary.Total = len(out)
	for _, w := range out {
		switch w.Status {
		case "ready":
			summary.Ready++
		case "failed":
			summary.Failed++
		case "stopped":
			summary.Stopped++
		default:
			summary.Updating++
		}
	}
	return out, summary
}

// SpaceRolloutStatus returns live workload rollout progress, matched Pods, and recent namespace Events
// for any space (dev / test / prod) to drive real-time upgrade and rollback visibility.
func (m *Manager) SpaceRolloutStatus(ctx context.Context, c *store.Cluster, sp *store.Space) (*SpaceRolloutStatus, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	ns := sp.Namespace
	deps, err := cc.Clientset.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	sets, err := cc.Clientset.AppsV1().StatefulSets(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	rsets, err := cc.Clientset.AppsV1().ReplicaSets(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		rsets = &appsv1.ReplicaSetList{}
	}
	pods, err := cc.Clientset.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}

	var rawEvents []corev1.Event
	eventsOut := []RolloutEvent{}
	if evList, evErr := cc.Clientset.CoreV1().Events(ns).List(ctx, metav1.ListOptions{}); evErr == nil {
		rawEvents = evList.Items
		sort.Slice(rawEvents, func(i, j int) bool {
			ti := eventTimestamp(&rawEvents[i])
			tj := eventTimestamp(&rawEvents[j])
			return ti.After(tj)
		})
		for i := range rawEvents {
			ev := &rawEvents[i]
			kind := ev.InvolvedObject.Kind
			if kind != "Deployment" && kind != "ReplicaSet" && kind != "StatefulSet" && kind != "Pod" && kind != "Job" {
				continue
			}
			ts := eventTimestamp(ev)
			eventsOut = append(eventsOut, RolloutEvent{
				Type:     ev.Type,
				Reason:   ev.Reason,
				Object:   fmt.Sprintf("%s/%s", kind, ev.InvolvedObject.Name),
				Message:  strings.TrimSpace(ev.Message),
				LastSeen: ts.UTC().Format(time.RFC3339),
			})
			if len(eventsOut) >= 12 {
				break
			}
		}
	}

	workloads, summary := computeRolloutWorkloadsWithEvents(deps.Items, sets.Items, rsets.Items, pods.Items, rawEvents)

	return &SpaceRolloutStatus{
		SpaceID:   sp.ID,
		ClusterID: c.ID,
		Namespace: ns,
		SampledAt: time.Now().UTC(),
		Summary:   summary,
		Workloads: workloads,
		Events:    eventsOut,
	}, nil
}

func eventTimestamp(ev *corev1.Event) time.Time {
	if !ev.LastTimestamp.IsZero() {
		return ev.LastTimestamp.Time
	}
	if !ev.EventTime.IsZero() {
		return ev.EventTime.Time
	}
	return ev.CreationTimestamp.Time
}
