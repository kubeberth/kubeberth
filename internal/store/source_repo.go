package store

import (
	"errors"
	"net/url"
	"strings"
	"unicode"
)

const (
	maxSourceRefLen    = 512
	maxSourceBranchLen = 128
)

var (
	ErrInvalidSourceRef    = errors.New("sourceRef must be a valid https:// Git repository URL without credentials, query parameters, fragments, or control characters")
	ErrInvalidSourceBranch = errors.New("sourceBranch must be a valid Git branch or ref without spaces, control characters, or unsafe symbols")
)

// ValidateSourceRef validates an optional Git HTTPS repository URL.
// Empty input is allowed. Error messages never echo the raw input.
func ValidateSourceRef(raw string) (string, error) {
	if hasControlChar(raw) {
		return "", ErrInvalidSourceRef
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if len(s) > maxSourceRefLen {
		return "", ErrInvalidSourceRef
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return "", ErrInvalidSourceRef
		}
	}
	if hasDecodedControlChar(s) {
		return "", ErrInvalidSourceRef
	}
	if strings.ContainsAny(s, `\"'<>`+"`") {
		return "", ErrInvalidSourceRef
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", ErrInvalidSourceRef
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", ErrInvalidSourceRef
	}
	if u.User != nil || strings.Contains(u.Host, "@") {
		return "", ErrInvalidSourceRef
	}
	if u.RawQuery != "" || strings.Contains(s, "?") {
		return "", ErrInvalidSourceRef
	}
	if u.Fragment != "" || strings.Contains(s, "#") {
		return "", ErrInvalidSourceRef
	}
	if hasDecodedControlChar(u.Host) || hasDecodedControlChar(u.RawPath) || hasDecodedControlChar(u.Path) {
		return "", ErrInvalidSourceRef
	}
	host := u.Hostname()
	if host == "" || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return "", ErrInvalidSourceRef
	}
	trimmedPath := strings.Trim(u.Path, "/")
	if trimmedPath == "" {
		return "", ErrInvalidSourceRef
	}
	for _, seg := range strings.Split(trimmedPath, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrInvalidSourceRef
		}
	}
	u.Scheme = "https"
	return u.String(), nil
}

// ValidateSourceBranch validates an optional Git branch or ref name.
// Empty input is allowed. Error messages never echo the raw input.
func ValidateSourceBranch(raw string) (string, error) {
	if hasControlChar(raw) {
		return "", ErrInvalidSourceBranch
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if len(s) > maxSourceBranchLen {
		return "", ErrInvalidSourceBranch
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return "", ErrInvalidSourceBranch
		}
	}
	if hasDecodedControlChar(s) {
		return "", ErrInvalidSourceBranch
	}
	if strings.HasPrefix(s, "-") || strings.HasPrefix(s, "/") || strings.HasSuffix(s, "/") ||
		strings.HasPrefix(s, ".") || strings.HasSuffix(s, ".") || strings.HasSuffix(s, ".lock") {
		return "", ErrInvalidSourceBranch
	}
	if strings.Contains(s, "..") || strings.Contains(s, "//") || strings.Contains(s, "@{") ||
		strings.ContainsAny(s, "\\:*?[]~^'\"`;|&$<>@") {
		return "", ErrInvalidSourceBranch
	}
	return s, nil
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func hasDecodedControlChar(s string) bool {
	if s == "" {
		return false
	}
	decoded, err := url.PathUnescape(s)
	if err != nil {
		return true
	}
	return hasControlChar(decoded)
}

// SafeSourceRepoForDisplay returns only validated, non-sensitive repository URL and branch
// values suitable for AI-facing documentation such as SKILL.md.
func SafeSourceRepoForDisplay(rawURL, rawBranch string) (string, string) {
	safeURL, err := ValidateSourceRef(rawURL)
	if err != nil {
		return "", ""
	}
	if safeURL == "" {
		return "", ""
	}
	safeBranch, err := ValidateSourceBranch(rawBranch)
	if err != nil {
		safeBranch = ""
	}
	return safeURL, safeBranch
}
