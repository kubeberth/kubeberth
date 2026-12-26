package store

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxAuditDetailRunes    = 512
	maxAuditUserAgentRunes = 256
	maxAuditIdentRunes     = 256
)

var (
	auditURLCredRe        = regexp.MustCompile(`(https?://)([^/\s@:]+:[^/\s@]+)@`)
	auditURLQueryRe       = regexp.MustCompile(`((?:https?://[^\s?]+|/(?:api|apis|k8s-proxy|openapi|mcp)[^\s?]*))\?(?:\[REDACTED\]|[^\s"'` + "`" + `)]+)`)
	auditGenericQueryRe   = regexp.MustCompile(`\?[A-Za-z0-9_.-]+=[^\s"'` + "`" + `)\]]+`)
	auditRawQueryListRe   = regexp.MustCompile(`\b[A-Za-z0-9_.-]+=[^&\s"'` + "`" + `)\]]+(?:&[A-Za-z0-9_.-]+=[^&\s"'` + "`" + `)\]]+)+`)
	auditCommandParamRe   = regexp.MustCompile(`(?i)\b(command|cmd|args|argv|rawquery|raw_query|query|params|parameters|arguments|payload|body|request_body|requestbody|exec_cmd)\s*([:=])\s*(?:'[^']*'|"[^"]*"|\[[^\]]*\]|\{[^}]*\}|[^\s;,&|]+)`)
	auditShellCmdRe       = regexp.MustCompile(`(?i)\b(?:(?:/usr)?/bin/)?(?:ba|da|z|a|k)?sh\s+-[a-z]*c\b.*$`)
	auditKubectlExecRe    = regexp.MustCompile(`(?i)\bkubectl\s+(?:exec|attach)\b.*$`)
	auditExecDashArgsRe   = regexp.MustCompile(`(?i)(\b(?:exec|attach)\b[^-]*?)\s+--\s+.*$`)
	auditAuthHeaderFullRe = regexp.MustCompile(`(?i)\b(authorization\s*[:=]\s*)(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	auditAuthHeaderRe     = regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	auditTokenPrefixRe    = regexp.MustCompile(`(?i)\b(?:kbtok_|kbsess_|sk-|ghp_|gho_|glpat-|xoxb-|xoxp-|akia)[A-Za-z0-9._-]{4,}`)
	auditJWTRe            = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
	auditSecretJSONPairRe = regexp.MustCompile(`(?i)("(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|credential|kubeconfig|session[_-]?id)"\s*:\s*)"[^"]*"`)
	auditSecretKVRe       = regexp.MustCompile(`(?i)((?:--)?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|credential|kubeconfig|session[_-]?id)\s*(?:=|:)\s*)(?:'[^']*'|"[^"]*"|\[[^\]]*\]|[^\s,;)"']+)`)
	auditSecretFlagRe     = regexp.MustCompile(`(?i)(--(?:password|passwd|secret|token|api-key|kubeconfig)\s+)(?:'[^']*'|"[^"]*"|\[[^\]]*\]|[^\s,;]+)`)
)

// SanitizedAuditEvent returns a sanitized shallow copy of e suitable for
// persistence, API responses, audit sinks, and CSV export.
func SanitizedAuditEvent(e *AuditEvent) *AuditEvent {
	if e == nil {
		return nil
	}
	cp := *e
	SanitizeAuditEvent(&cp)
	return &cp
}

// SanitizeAuditEvents returns a new slice containing sanitized shallow copies.
func SanitizeAuditEvents(items []*AuditEvent) []*AuditEvent {
	if items == nil {
		return []*AuditEvent{}
	}
	out := make([]*AuditEvent, 0, len(items))
	for _, ev := range items {
		if ev != nil {
			out = append(out, SanitizedAuditEvent(ev))
		}
	}
	return out
}

// SanitizeAuditEvent enforces audit data minimization in place:
//   - Never retains raw execution commands, URL query strings, full request parameter
//     payloads, or credentials/tokens in stored, displayed, or exported events.
//   - Preserves safe troubleshooting metadata (actor, verb, resource, namespace,
//     object name, status code, denial policy reason, request/task correlation).
func SanitizeAuditEvent(e *AuditEvent) {
	if e == nil {
		return
	}
	isExec := e.IsExec || strings.EqualFold(strings.TrimSpace(e.Verb), "exec")
	isMCP := strings.EqualFold(strings.TrimSpace(e.Source), "mcp")

	e.Namespace = sanitizeAuditIdentifier(e.Namespace, false)
	e.Resource = sanitizeAuditIdentifier(e.Resource, false)
	e.Subresource = sanitizeAuditIdentifier(e.Subresource, true)
	e.Name = sanitizeAuditIdentifier(e.Name, isExec || isMCP)
	e.TokenName = sanitizeAuditIdentifier(e.TokenName, false)
	e.UserAgent = sanitizeAuditUserAgent(e.UserAgent)
	e.Detail = sanitizeAuditDetail(e.Detail, isExec, isMCP, e.Denied, e.StatusCode)
}

func collapseControlWhitespace(s string) string {
	if s == "" {
		return ""
	}
	// Zero-alloc fast path for already-normalized printable strings (common case).
	if s[0] > ' ' && s[len(s)-1] > ' ' {
		clean := true
		prevSpace := false
		for i := 0; i < len(s); i++ {
			b := s[i]
			if b < 0x20 || b == 0x7f || b >= 0x80 {
				clean = false
				break
			}
			if b == ' ' {
				if prevSpace {
					clean = false
					break
				}
				prevSpace = true
			} else {
				prevSpace = false
			}
		}
		if clean {
			return s
		}
	}
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := false
	for _, r := range s {
		if r == '\r' || r == '\n' || r == '\t' || unicode.IsControl(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = (r == ' ')
	}
	return strings.TrimSpace(b.String())
}

// containsFoldASCII checks whether s contains the lowercase ASCII needle
// case-insensitively without heap allocations.
func containsFoldASCII(s, needle string) bool {
	n := len(needle)
	if n == 0 {
		return true
	}
	if len(s) < n {
		return false
	}
	first := needle[0]
	firstUpper := first
	if first >= 'a' && first <= 'z' {
		firstUpper = first - ('a' - 'A')
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		c := s[i]
		if c != first && c != firstUpper {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			b := s[i+j]
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != needle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func truncateRunes(s string, max int) string {
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= max-3 {
			break
		}
		b.WriteRune(r)
		count++
	}
	b.WriteString("...")
	return b.String()
}

func sanitizeAuditIdentifier(raw string, singleToken bool) string {
	s := collapseControlWhitespace(raw)
	if s == "" {
		return ""
	}
	if idx := strings.IndexByte(s, '?'); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if singleToken {
		if idx := strings.IndexByte(s, ' '); idx >= 0 {
			s = s[:idx]
		}
	}
	s = scrubAuditCredentials(s)
	return truncateRunes(s, maxAuditIdentRunes)
}

func sanitizeAuditUserAgent(raw string) string {
	s := collapseControlWhitespace(raw)
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") && strings.Contains(s, "@") {
		s = auditURLCredRe.ReplaceAllString(s, `${1}[REDACTED]@`)
	}
	if strings.Contains(s, "?") {
		s = auditURLQueryRe.ReplaceAllString(s, `${1}?[REDACTED]`)
		s = auditGenericQueryRe.ReplaceAllString(s, `?[REDACTED]`)
	}
	s = scrubAuditCredentials(s)
	return truncateRunes(s, maxAuditUserAgentRunes)
}

func isBuiltinKubeBerthDetail(s string) bool {
	for _, prefix := range []string{
		"KubeBerth guard:",
		"KubeBerth guardrail:",
		"KubeBerth Secret Vault guard:",
		"KubeBerth security guardrail:",
		"KubeBerth workload guardrail:",
		"KubeBerth Production Lock:",
	} {
		if strings.HasPrefix(s, prefix) {
			return true
		}
	}
	return false
}

func scrubAuditCredentials(s string) string {
	if strings.Contains(s, "://") && strings.Contains(s, "@") {
		s = auditURLCredRe.ReplaceAllString(s, `${1}[REDACTED]@`)
	}
	hasColonOrEq := strings.ContainsAny(s, "=:")
	if hasColonOrEq && containsFoldASCII(s, "authorization") {
		s = auditAuthHeaderFullRe.ReplaceAllString(s, `${1}[REDACTED]`)
	}
	if strings.ContainsAny(s, " \t\n\r") && (containsFoldASCII(s, "bearer") || containsFoldASCII(s, "basic")) {
		s = auditAuthHeaderRe.ReplaceAllString(s, `${1} [REDACTED]`)
	}
	if len(s) >= 7 && (strings.ContainsAny(s, "_-") || containsFoldASCII(s, "akia")) {
		s = auditTokenPrefixRe.ReplaceAllString(s, `[REDACTED]`)
	}
	if strings.Contains(s, "eyJ") {
		s = auditJWTRe.ReplaceAllString(s, `[REDACTED]`)
	}
	if strings.Contains(s, `"`) && strings.Contains(s, ":") {
		s = auditSecretJSONPairRe.ReplaceAllString(s, `${1}"[REDACTED]"`)
	}
	if hasColonOrEq {
		s = auditSecretKVRe.ReplaceAllString(s, `${1}[REDACTED]`)
	}
	if strings.Contains(s, "--") {
		s = auditSecretFlagRe.ReplaceAllString(s, `${1}[REDACTED]`)
	}
	return s
}

func redactJSONObjects(s string) string {
	if !strings.Contains(s, "{") || !strings.Contains(s, `"`) || !strings.Contains(s, ":") {
		return s
	}
	var out strings.Builder
	out.Grow(len(s))
	i := 0
	for i < len(s) {
		if s[i] != '{' {
			out.WriteByte(s[i])
			i++
			continue
		}
		depth := 0
		inStr := false
		escaped := false
		end := -1
		for j := i; j < len(s); j++ {
			ch := s[j]
			if inStr {
				if escaped {
					escaped = false
					continue
				}
				if ch == '\\' {
					escaped = true
				} else if ch == '"' {
					inStr = false
				}
				continue
			}
			switch ch {
			case '"':
				inStr = true
			case '{':
				depth++
			case '}':
				depth--
				if depth == 0 {
					end = j
				}
			}
			if end != -1 {
				break
			}
		}
		if end != -1 {
			frag := s[i : end+1]
			if strings.Contains(frag, `"`) && strings.Contains(frag, ":") {
				out.WriteString("[request parameters redacted]")
				i = end + 1
				continue
			}
		}
		out.WriteByte(s[i])
		i++
	}
	return out.String()
}

func sanitizeAuditDetail(raw string, isExec, isMCP, denied bool, statusCode int) string {
	s := collapseControlWhitespace(raw)
	if s == "" {
		return ""
	}
	// By MCP audit contract, tool calls never persist or export request parameters/content.
	if isMCP {
		return "[mcp parameters redacted]"
	}
	// Non-denied exec/attach events must never expose raw command arguments.
	if isExec && !denied {
		return "[exec command redacted]"
	}

	builtin := isBuiltinKubeBerthDetail(s)
	if strings.Contains(s, "://") && strings.Contains(s, "@") {
		s = auditURLCredRe.ReplaceAllString(s, `${1}[REDACTED]@`)
	}
	if strings.Contains(s, "?") {
		s = auditURLQueryRe.ReplaceAllString(s, `${1}?[REDACTED]`)
		s = auditGenericQueryRe.ReplaceAllString(s, `?[REDACTED]`)
	}
	if strings.Contains(s, "=") && strings.Contains(s, "&") {
		s = auditRawQueryListRe.ReplaceAllString(s, `[query params redacted]`)
	}
	if !builtin {
		s = redactJSONObjects(s)
	}
	if strings.ContainsAny(s, ":=") {
		s = auditCommandParamRe.ReplaceAllString(s, `${1}${2}[REDACTED]`)
	}
	if strings.Contains(s, "-") && containsFoldASCII(s, "sh") {
		s = auditShellCmdRe.ReplaceAllString(s, `[exec command redacted]`)
	}
	if containsFoldASCII(s, "kubectl") {
		s = auditKubectlExecRe.ReplaceAllString(s, `kubectl exec [redacted]`)
	}
	if strings.Contains(s, "--") {
		s = auditExecDashArgsRe.ReplaceAllString(s, `${1} -- [redacted]`)
	}
	s = scrubAuditCredentials(s)
	return truncateRunes(s, maxAuditDetailRunes)
}
