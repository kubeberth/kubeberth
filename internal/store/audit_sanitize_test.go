package store

import (
	"strings"
	"testing"
)

func TestSanitizeAuditEventRedactsCommandsParamsAndSecrets(t *testing.T) {
	cases := []struct {
		name      string
		in        AuditEvent
		wantKeep  []string
		wantGone  []string
		wantName  string
		wantSub   string
		wantEmpty bool
	}{
		{
			name: "allowed exec with empty detail stays empty",
			in: AuditEvent{
				Source:      "proxy",
				Verb:        "exec",
				Resource:    "pods",
				Namespace:   "ns-demo",
				Name:        "app-0",
				Subresource: "exec",
				IsExec:      true,
				StatusCode:  200,
			},
			wantName:  "app-0",
			wantSub:   "exec",
			wantEmpty: true,
		},
		{
			name: "synthetic allowed exec with raw command and query params",
			in: AuditEvent{
				Source:      "proxy",
				Verb:        "exec",
				Resource:    "pods",
				Namespace:   "ns-demo",
				Name:        "app-0?command=demo-arg&stdin=true",
				Subresource: "exec?tty=true&command=demo-arg",
				IsExec:      true,
				StatusCode:  200,
				Detail:      "demo-shell-verb demo-flag sample-arg-value",
			},
			wantName: "app-0",
			wantSub:  "exec",
			wantKeep: []string{"[exec command redacted]"},
			wantGone: []string{"demo-arg", "demo-shell-verb", "sample-arg-value", "stdin=true", "tty=true"},
		},
		{
			name: "denied exec with builtin guardrail message stays intact",
			in: AuditEvent{
				Source:      "proxy",
				Verb:        "exec",
				Resource:    "pods",
				Namespace:   "ns-demo",
				Name:        "app-0",
				Subresource: "exec",
				IsExec:      true,
				Denied:      true,
				StatusCode:  403,
				Detail:      "KubeBerth guard: pod exec/attach is disabled for this grant",
			},
			wantName: "app-0",
			wantSub:  "exec",
			wantKeep: []string{"KubeBerth guard: pod exec/attach is disabled for this grant"},
		},
		{
			name: "denied exec from middleware echoing query and shell invocation",
			in: AuditEvent{
				Source:      "proxy",
				Verb:        "exec",
				Resource:    "pods",
				Namespace:   "ns-demo",
				Name:        "app-0",
				Subresource: "exec",
				IsExec:      true,
				Denied:      true,
				StatusCode:  403,
				Detail:      "blocked by policy sample-guard: /api/v1/namespaces/ns-demo/pods/app-0/exec?command=sample1&command=sample2 sh -c sample-op",
			},
			wantName: "app-0",
			wantSub:  "exec",
			wantKeep: []string{"blocked by policy sample-guard:", "/api/v1/namespaces/ns-demo/pods/app-0/exec?[REDACTED]"},
			wantGone: []string{"sample1", "sample2", "sample-op"},
		},
		{
			name: "non-exec event with raw query string, nested json params, and synthetic bearer",
			in: AuditEvent{
				Source:     "proxy",
				Verb:       "patch",
				Resource:   "deployments",
				Namespace:  "ns-demo",
				Name:       "web",
				Denied:     true,
				StatusCode: 403,
				Detail:     `denied params={"nested":{"alpha":"demo-value"}} rawQuery=foo=bar&baz=qux Authorization: Bearer synthetic_demo_token_12345 token=synthetic_demo_val`,
				UserAgent:  "demo-client/1.0 https://user:demo-pass@example.invalid/path?alpha=beta",
			},
			wantName: "web",
			wantKeep: []string{"denied", "[REDACTED]"},
			wantGone: []string{"demo-value", "foo=bar", "baz=qux", "synthetic_demo_token_12345", "synthetic_demo_val"},
		},
		{
			name: "mcp event with non-empty detail redacts per mcp contract",
			in: AuditEvent{
				Source:     "mcp",
				Verb:       "call",
				Resource:   "tools",
				Name:       "request_storage?extra=1",
				StatusCode: 200,
				Detail:     `{"volumeName":"sample-vol","reason":"sample-reason"}`,
			},
			wantName: "request_storage",
			wantKeep: []string{"[mcp parameters redacted]"},
			wantGone: []string{"sample-vol", "sample-reason", "extra=1"},
		},
		{
			name: "normal console approval, market, and builtin guardrail details preserved",
			in: AuditEvent{
				Source:     "console",
				Verb:       "approve",
				Resource:   "requests",
				Namespace:  "ns-demo",
				Name:       "demo-vol 20Gi",
				StatusCode: 200,
				Detail:     "申请人 @alice.dev · 电商-开发",
			},
			wantName: "demo-vol 20Gi",
			wantKeep: []string{"申请人 @alice.dev · 电商-开发"},
		},
		{
			name: "builtin pvc guardrail guidance preserved intact",
			in: AuditEvent{
				Source:     "proxy",
				Verb:       "create",
				Resource:   "persistentvolumeclaims",
				Namespace:  "ns-demo",
				Name:       "data",
				Denied:     true,
				StatusCode: 403,
				Detail:     `KubeBerth guardrail: direct PersistentVolumeClaim creation is disabled in this Space. Request managed storage via POST https://kb.example.com/openapi/v1/requests with {"type":"storage","volumeName":"<name>","size":"20Gi","reason":"..."} and mount the approved claimName.`,
			},
			wantName: "data",
			wantKeep: []string{"KubeBerth guardrail:", "https://kb.example.com/openapi/v1/requests", `"type":"storage"`},
		},
		{
			name: "market install metadata sha256 and release preserved",
			in: AuditEvent{
				Source:     "console",
				Verb:       "market_install",
				Resource:   "marketinstalls",
				Namespace:  "ns-demo",
				Name:       "inst-1",
				StatusCode: 201,
				Detail:     "demo-chart@1.0.0 release=web sha256=0123456789abcdef revision=1",
			},
			wantName: "inst-1",
			wantKeep: []string{"demo-chart@1.0.0 release=web sha256=0123456789abcdef revision=1"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SanitizedAuditEvent(&tc.in)
			if tc.wantName != "" && got.Name != tc.wantName {
				t.Fatalf("Name=%q want=%q", got.Name, tc.wantName)
			}
			if tc.wantSub != "" && got.Subresource != tc.wantSub {
				t.Fatalf("Subresource=%q want=%q", got.Subresource, tc.wantSub)
			}
			if tc.wantEmpty && got.Detail != "" {
				t.Fatalf("expected empty Detail, got %q", got.Detail)
			}
			for _, want := range tc.wantKeep {
				if !strings.Contains(got.Detail, want) {
					t.Fatalf("expected Detail to preserve %q, got %q", want, got.Detail)
				}
			}
			for _, gone := range tc.wantGone {
				if strings.Contains(got.Detail, gone) || strings.Contains(got.Name, gone) || strings.Contains(got.Subresource, gone) {
					t.Fatalf("sanitized event still contains disallowed marker %q: %+v", gone, got)
				}
			}
			if strings.Contains(got.UserAgent, "demo-pass") || strings.Contains(got.UserAgent, "alpha=beta") {
				t.Fatalf("UserAgent was not sanitized: %q", got.UserAgent)
			}
			// Idempotency check
			twice := SanitizedAuditEvent(got)
			if twice.Detail != got.Detail || twice.Name != got.Name || twice.Subresource != got.Subresource || twice.UserAgent != got.UserAgent {
				t.Fatalf("SanitizeAuditEvent is not idempotent: once=%+v twice=%+v", got, twice)
			}
		})
	}
}
