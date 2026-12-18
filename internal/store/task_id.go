package store

import (
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

const TaskIDHeader = "X-KubeBerth-Task-ID"

var taskIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// ValidTaskID accepts only short opaque labels. Callers must never supply sensitive data.
func ValidTaskID(id string) bool { return taskIDPattern.MatchString(id) }

// TaskIDFromRequest accepts explicit metadata only, with no inferred actor classification.
func TaskIDFromRequest(r *http.Request) (string, error) {
	id := r.Header.Get(TaskIDHeader)
	if len(r.Header.Values(TaskIDHeader)) > 1 {
		return "", fmt.Errorf("multiple task identifiers")
	}
	if id != "" && !ValidTaskID(id) {
		return "", fmt.Errorf("invalid task identifier")
	}
	for _, part := range strings.Fields(r.UserAgent()) {
		if !strings.HasPrefix(part, "kubeberth-task/") {
			continue
		}
		other := strings.TrimPrefix(part, "kubeberth-task/")
		if !ValidTaskID(other) || (id != "" && id != other) {
			return "", fmt.Errorf("invalid or conflicting task identifier")
		}
		id = other
	}
	return id, nil
}
