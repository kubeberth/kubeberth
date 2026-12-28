package store

import (
	"context"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"unicode"
)

var (
	ErrBuildSourceRequired   = errors.New("gitUrl is required when this space has no bound sourceRef")
	ErrBoundSourceInvalid    = errors.New("space bound sourceRef or sourceBranch is invalid; update the space configuration with a safe https:// URL without credentials")
	ErrInvalidImageTag       = errors.New("imageTag must match [A-Za-z0-9_][A-Za-z0-9_.-]{0,127} without path separators, credentials, or query characters")
	ErrInvalidTargetImage    = errors.New("targetImage must be a valid image reference without credentials, query parameters, fragments, or traversal segments")
	ErrTargetImageOutOfScope = errors.New("targetImage must stay within the Space's bound container registry and path prefix")
	ErrInvalidRegistryPrefix = errors.New("bound container registry URL is invalid or contains credentials, query parameters, fragments, or unsafe path segments")

	validImageTagRE = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)
)

// ResolveBuildSource resolves the effective HTTPS Git repository URL and branch/ref
// for a source build across console, OpenAPI, and MCP entrypoints.
// Error messages never echo raw inputs or credentials.
func ResolveBuildSource(sp *Space, rawGitURL, rawGitRef string) (gitURL, gitRef string, err error) {
	explicitURL := strings.TrimSpace(rawGitURL)
	explicitRef := strings.TrimSpace(rawGitRef)

	var boundURL, boundBranch string
	var boundURLErr, boundBranchErr error
	if sp != nil {
		if strings.TrimSpace(sp.SourceRef) != "" {
			boundURL, boundURLErr = ValidateSourceRef(sp.SourceRef)
		}
		if strings.TrimSpace(sp.SourceBranch) != "" {
			boundBranch, boundBranchErr = ValidateSourceBranch(sp.SourceBranch)
		}
	}

	if explicitURL != "" {
		gitURL, err = ValidateSourceRef(rawGitURL)
		if err != nil || gitURL == "" {
			return "", "", ErrInvalidSourceRef
		}
	} else {
		if boundURLErr != nil {
			return "", "", ErrBoundSourceInvalid
		}
		if boundURL == "" {
			return "", "", ErrBuildSourceRequired
		}
		gitURL = boundURL
	}

	if explicitRef != "" {
		gitRef, err = ValidateSourceBranch(rawGitRef)
		if err != nil || gitRef == "" {
			return "", "", ErrInvalidSourceBranch
		}
		return gitURL, gitRef, nil
	}

	// Only inherit the Space's bound branch when building from the exact same bound repository.
	if boundURLErr == nil && boundURL != "" && gitURL == boundURL {
		if boundBranchErr != nil {
			return "", "", ErrBoundSourceInvalid
		}
		if boundBranch != "" {
			return gitURL, boundBranch, nil
		}
	}
	return gitURL, "main", nil
}

// ResolveBuildRegistryPrefix resolves and normalizes the Space's bound Container Registry prefix
// into a valid OCI host[:port][/path] reference without an http[s]:// scheme.
// When sp.RegistryID is set, the registry record MUST exist; falling back to a stale
// sp.RegistryURL or pushing to an arbitrary registry is rejected.
// Error messages never echo raw inputs or credentials.
func ResolveBuildRegistryPrefix(ctx context.Context, repo Repository, sp *Space) (*RegistryConfig, string, error) {
	if sp == nil {
		return nil, "", errors.New("space is required")
	}
	if strings.TrimSpace(sp.RegistryID) != "" {
		reg, err := repo.GetRegistry(ctx, sp.RegistryID)
		if err != nil || reg == nil {
			return nil, "", errors.New("bound container registry not found; ask an administrator to rebind a valid registry to this Space")
		}
		prefix, err := normalizeRegistryPrefix(reg.URL, reg.NamespacePrefix)
		if err != nil {
			return nil, "", err
		}
		if prefix == "" {
			return nil, "", errors.New("bound container registry has no valid URL; ask an administrator to update the registry configuration")
		}
		return reg, prefix, nil
	}
	if strings.TrimSpace(sp.RegistryURL) == "" {
		return nil, "", nil
	}
	prefix, err := normalizeRegistryPrefix(sp.RegistryURL, "")
	if err != nil {
		return nil, "", err
	}
	return nil, prefix, nil
}

// normalizeRegistryPrefix strips an optional http:// or https:// scheme while preserving
// host[:port] and validated path segments, without altering transport security policy.
func normalizeRegistryPrefix(rawURL, rawNamespacePrefix string) (string, error) {
	if hasControlChar(rawURL) || hasControlChar(rawNamespacePrefix) {
		return "", ErrInvalidRegistryPrefix
	}
	s := strings.TrimSpace(rawURL)
	if s == "" {
		return "", nil
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return "", ErrInvalidRegistryPrefix
		}
	}
	if hasDecodedControlChar(s) || strings.ContainsAny(s, `@?#\`) {
		return "", ErrInvalidRegistryPrefix
	}

	var hostPort, basePath string
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "http://") {
		u, err := url.Parse(s)
		if err != nil || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return "", ErrInvalidRegistryPrefix
		}
		hostPort = u.Host
		basePath = strings.Trim(u.Path, "/")
	} else {
		if strings.Contains(s, "://") {
			return "", ErrInvalidRegistryPrefix
		}
		if idx := strings.IndexByte(s, '/'); idx >= 0 {
			hostPort = s[:idx]
			basePath = strings.Trim(s[idx+1:], "/")
		} else {
			hostPort = s
		}
	}
	if hostPort == "" || strings.ContainsAny(hostPort, `@?#\`) {
		return "", ErrInvalidRegistryPrefix
	}

	parts := []string{hostPort}
	appendSafeSegments := func(p string) error {
		p = strings.Trim(strings.TrimSpace(p), "/")
		if p == "" {
			return nil
		}
		if hasDecodedControlChar(p) || strings.ContainsAny(p, `@?#\:`) {
			return ErrInvalidRegistryPrefix
		}
		for _, r := range p {
			if r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
				return ErrInvalidRegistryPrefix
			}
		}
		for _, seg := range strings.Split(p, "/") {
			if seg == "" || seg == "." || seg == ".." {
				return ErrInvalidRegistryPrefix
			}
			parts = append(parts, seg)
		}
		return nil
	}
	if err := appendSafeSegments(basePath); err != nil {
		return "", err
	}
	if err := appendSafeSegments(rawNamespacePrefix); err != nil {
		return "", err
	}
	return strings.Join(parts, "/"), nil
}

// ValidateBuildImageTag validates an optional OCI/Docker image tag without echoing raw input.
func ValidateBuildImageTag(raw string) (string, error) {
	if hasControlChar(raw) {
		return "", ErrInvalidImageTag
	}
	tag := strings.TrimSpace(raw)
	if tag == "" {
		return "", nil
	}
	if !validImageTagRE.MatchString(tag) {
		return "", ErrInvalidImageTag
	}
	return tag, nil
}

// ValidateBuildTargetImage validates a console-supplied targetImage and enforces that,
// when the Space has a bound registry prefix, the image sits strictly beneath that prefix's
// host and path-segment boundary. Error messages never echo raw inputs or credentials.
func ValidateBuildTargetImage(rawTarget, boundPrefix string) (string, error) {
	if hasControlChar(rawTarget) {
		return "", ErrInvalidTargetImage
	}
	target := strings.TrimSpace(rawTarget)
	if target == "" {
		return "", ErrInvalidTargetImage
	}
	for _, r := range target {
		if r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return "", ErrInvalidTargetImage
		}
	}
	if strings.ContainsAny(target, `@?#\`) || strings.Contains(target, "://") {
		return "", ErrInvalidTargetImage
	}
	if hasDecodedControlChar(target) {
		return "", ErrInvalidTargetImage
	}
	firstSlash := strings.IndexByte(target, '/')
	lastSlash := strings.LastIndexByte(target, '/')
	if firstSlash <= 0 || lastSlash == len(target)-1 {
		return "", ErrInvalidTargetImage
	}
	repoPath := target
	if colon := strings.LastIndexByte(target, ':'); colon > firstSlash {
		if colon < lastSlash {
			return "", ErrInvalidImageTag
		}
		tag := target[colon+1:]
		if _, err := ValidateBuildImageTag(tag); err != nil || tag == "" {
			return "", ErrInvalidImageTag
		}
		repoPath = target[:colon]
	}
	// Reject empty, ".", or ".." segments anywhere in repoPath, and ':' outside host:port.
	for i, seg := range strings.Split(repoPath, "/") {
		if seg == "" || seg == "." || seg == ".." || (i > 0 && strings.Contains(seg, ":")) {
			return "", ErrInvalidTargetImage
		}
	}

	prefix := strings.TrimSpace(boundPrefix)
	if prefix != "" {
		var err error
		prefix, err = normalizeRegistryPrefix(prefix, "")
		if err != nil || prefix == "" {
			return "", ErrTargetImageOutOfScope
		}
		if !strings.HasPrefix(repoPath, prefix+"/") {
			return "", ErrTargetImageOutOfScope
		}
	}
	return target, nil
}
