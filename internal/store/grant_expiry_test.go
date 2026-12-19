package store

import (
	"testing"
	"time"
)

func TestGrantExpiryBoundary(t *testing.T) {
	cutoff := time.Unix(1000, 0).UTC()
	grant := &KubeconfigToken{ExpiresAt: &cutoff}
	for _, c := range []struct {
		label   string
		grant   *KubeconfigToken
		at      time.Time
		expired bool
	}{
		{"missing", nil, cutoff, true},
		{"permanent", &KubeconfigToken{}, cutoff, false},
		{"before", grant, cutoff.Add(-time.Nanosecond), false},
		{"at deadline", grant, cutoff, true},
		{"after", grant, cutoff.Add(time.Nanosecond), true},
	} {
		t.Run(c.label, func(t *testing.T) {
			if got := c.grant.ExpiredAt(c.at); got != c.expired {
				t.Errorf("expired = %v", got)
			}
		})
	}
}
