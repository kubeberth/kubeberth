package k8s

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"testing"
	"time"
)

func TestPendingClaimUsesLatestEventForSameObject(t *testing.T) {
	oldEvent := corev1.Event{InvolvedObject: corev1.ObjectReference{UID: "one", Kind: "PersistentVolumeClaim"}, LastTimestamp: metav1.NewTime(time.Unix(2, 0)), Reason: "WaitForFirstConsumer"}
	newer := oldEvent
	newer.Reason = "ProvisioningFailed"
	newer.LastTimestamp = metav1.NewTime(time.Unix(4, 0))
	other := oldEvent
	other.InvolvedObject.UID = "other"
	reasons := claimEventReasons([]corev1.Event{newer, oldEvent, other})
	if reasons["one"] != "ProvisioningFailed" || reasons["other"] != "WaitForFirstConsumer" {
		t.Fatal("pending reason lost its scope or freshness")
	}
	newer.Reason = "Unrecognized"
	if len(claimEventReasons([]corev1.Event{oldEvent, newer})) != 0 {
		t.Fatal("reported stale cause")
	}
}
