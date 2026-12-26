package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/openapi"
	"github.com/kubeberth/kubeberth/internal/store"
)

var (
	aiSlugRegex     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,62}$`)
	aiEnvKeyRegex   = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,63}$`)
	aiVarRefRegex   = regexp.MustCompile(`^\$\{[A-Z][A-Z0-9_]{1,63}\}$`)
	aiBearerRefExpr = regexp.MustCompile(`^Bearer\s+\$\{[A-Z][A-Z0-9_]{1,63}\}$`)
)

const (
	maxAISkillContentBytes = 128 << 10 // 128 KiB
	maxAICustomInstrBytes  = 4 << 10   // 4 KiB
)

func canManageTeamAIKit(me *ext.Identity, teamID string) bool {
	if me == nil {
		return false
	}
	if isGlobalAdmin(me) {
		return true
	}
	return teamID != "" && me.IsLeadOf(teamID)
}

func canViewAISkill(me *ext.Identity, sk *store.AISkill) bool {
	if me == nil || sk == nil {
		return false
	}
	if isGlobalAdmin(me) {
		return true
	}
	if sk.Scope == "builtin" || sk.Scope == "global" {
		return true
	}
	return sk.Scope == "team" && sk.TeamID != "" && me.HasTeam(sk.TeamID)
}

func canMutateAISkill(me *ext.Identity, sk *store.AISkill) bool {
	if me == nil || sk == nil {
		return false
	}
	if sk.Scope == "builtin" {
		return false
	}
	if sk.Scope == "global" {
		return isGlobalAdmin(me)
	}
	return sk.Scope == "team" && canManageTeamAIKit(me, sk.TeamID)
}

func canViewAIMCP(me *ext.Identity, srv *store.AIMCPServer) bool {
	if me == nil || srv == nil {
		return false
	}
	if isGlobalAdmin(me) {
		return true
	}
	if srv.Scope == "global" {
		return true
	}
	return srv.Scope == "team" && srv.TeamID != "" && me.HasTeam(srv.TeamID)
}

func canMutateAIMCP(me *ext.Identity, srv *store.AIMCPServer) bool {
	if me == nil || srv == nil {
		return false
	}
	if srv.Scope == "global" {
		return isGlobalAdmin(me)
	}
	return srv.Scope == "team" && canManageTeamAIKit(me, srv.TeamID)
}

func sanitizeAISkillSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "_", "-")
	s = strings.ReplaceAll(s, " ", "-")
	return s
}

func normalizeSkillCategory(cat string) string {
	switch strings.ToLower(strings.TrimSpace(cat)) {
	case "container", "k8s", "backend", "frontend", "security", "custom":
		return strings.ToLower(strings.TrimSpace(cat))
	default:
		return "custom"
	}
}

func validateAISkillInput(slug, name, content, scope, teamID string) error {
	if !aiSlugRegex.MatchString(slug) {
		return fmt.Errorf("slug must match lowercase alphanumeric/hyphen (2-63 chars)")
	}
	if slug == "kubeberth-space" {
		return fmt.Errorf("slug 'kubeberth-space' is reserved for the platform runtime skill")
	}
	if strings.TrimSpace(name) == "" {
		return fmt.Errorf("name is required")
	}
	if strings.TrimSpace(content) == "" {
		return fmt.Errorf("content (SKILL.md body) is required")
	}
	if len(content) > maxAISkillContentBytes {
		return fmt.Errorf("skill content exceeds 128KB limit")
	}
	if scope != "global" && scope != "team" {
		return fmt.Errorf("scope must be 'global' or 'team'")
	}
	if scope == "team" && strings.TrimSpace(teamID) == "" {
		return fmt.Errorf("teamId is required for team-scoped skills")
	}
	return nil
}

func looksLikePlaintextSecret(val string) bool {
	v := strings.TrimSpace(val)
	if v == "" {
		return false
	}
	if aiVarRefRegex.MatchString(v) || aiBearerRefExpr.MatchString(v) {
		return false
	}
	lower := strings.ToLower(v)
	for _, prefix := range []string{"kbtok_", "sk-", "ghp_", "gho_", "glpat-", "xoxb-", "xoxp-", "akia"} {
		if strings.Contains(lower, prefix) {
			return true
		}
	}
	if strings.HasPrefix(lower, "bearer ") && !strings.Contains(v, "${") {
		return true
	}
	return false
}

func validateAIMCPInput(srv *store.AIMCPServer) error {
	if !aiSlugRegex.MatchString(srv.Slug) {
		return fmt.Errorf("slug must match lowercase alphanumeric/hyphen (2-63 chars)")
	}
	if srv.Slug == "kubeberth" {
		return fmt.Errorf("slug 'kubeberth' is reserved for the built-in KubeBerth MCP server")
	}
	if strings.TrimSpace(srv.Name) == "" {
		return fmt.Errorf("name is required")
	}
	if srv.Scope != "global" && srv.Scope != "team" {
		return fmt.Errorf("scope must be 'global' or 'team'")
	}
	if srv.Scope == "team" && strings.TrimSpace(srv.TeamID) == "" {
		return fmt.Errorf("teamId is required for team-scoped MCP servers")
	}
	switch srv.Transport {
	case "http", "sse":
		u, err := url.Parse(strings.TrimSpace(srv.URL))
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			return fmt.Errorf("valid http/https url is required for %s MCP transport", srv.Transport)
		}
		if u.User != nil {
			return fmt.Errorf("do not embed credentials in MCP url; declare envKeys instead")
		}
	case "stdio":
		if strings.TrimSpace(srv.Command) == "" {
			return fmt.Errorf("command is required for stdio MCP transport")
		}
		for _, a := range srv.Args {
			if looksLikePlaintextSecret(a) {
				return fmt.Errorf("plaintext credentials are not allowed in MCP args; use environment variables")
			}
		}
	default:
		return fmt.Errorf("transport must be http, sse, or stdio")
	}
	switch srv.AuthMode {
	case "", "none":
		srv.AuthMode = "none"
	case "kubeberth_token", "env_bearer", "env_headers":
	default:
		return fmt.Errorf("authMode must be none, kubeberth_token, env_bearer, or env_headers")
	}
	for _, ek := range srv.EnvKeys {
		if !aiEnvKeyRegex.MatchString(strings.TrimSpace(ek.Name)) {
			return fmt.Errorf("envKey %q must be UPPER_SNAKE_CASE", ek.Name)
		}
	}
	for hk, hv := range srv.HeadersTemplate {
		if strings.TrimSpace(hk) == "" {
			return fmt.Errorf("header name cannot be empty")
		}
		if looksLikePlaintextSecret(hv) {
			return fmt.Errorf("header %q appears to contain a plaintext credential; use ${ENV_VAR} placeholder instead", hk)
		}
		hkLow := strings.ToLower(strings.TrimSpace(hk))
		if (hkLow == "authorization" || strings.Contains(hkLow, "token") || strings.Contains(hkLow, "key") || strings.Contains(hkLow, "secret")) && !strings.Contains(hv, "${") {
			return fmt.Errorf("sensitive header %q must use ${ENV_VAR} placeholder rather than a literal value", hk)
		}
	}
	return nil
}

// --- Skills CRUD ---

func (s *Server) handleListAISkills(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "console admin or team lead permission required")
		return
	}
	all, err := store.EnsureAndListBuiltinAISkills(r.Context(), s.store)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]*store.AISkill, 0, len(all))
	for _, sk := range all {
		if canViewAISkill(me, sk) {
			items = append(items, sk)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateAISkill(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "console admin or team lead permission required")
		return
	}
	var req struct {
		Slug        string   `json:"slug"`
		Name        string   `json:"name"`
		Description string   `json:"description"`
		Category    string   `json:"category"`
		Version     string   `json:"version"`
		Scope       string   `json:"scope"`
		TeamID      string   `json:"teamId"`
		SourceType  string   `json:"sourceType"`
		SourceURL   string   `json:"sourceUrl"`
		Content     string   `json:"content"`
		Tags        []string `json:"tags"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxAISkillContentBytes+16384)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json or payload too large")
		return
	}
	scope := strings.ToLower(strings.TrimSpace(req.Scope))
	if scope == "" {
		if isGlobalAdmin(me) && req.TeamID == "" {
			scope = "global"
		} else {
			scope = "team"
		}
	}
	teamID := strings.TrimSpace(req.TeamID)
	if scope == "global" {
		teamID = ""
		if !isGlobalAdmin(me) {
			writeErr(w, http.StatusForbidden, "only platform admins can publish enterprise-wide skills")
			return
		}
	} else {
		if teamID == "" {
			if managed := me.ManagedTeamIDs(); len(managed) > 0 {
				teamID = managed[0]
			}
		}
		if !canManageTeamAIKit(me, teamID) {
			writeErr(w, http.StatusForbidden, "team admin permission required for target team")
			return
		}
		if _, err := s.store.GetTeam(r.Context(), teamID); err != nil {
			writeErr(w, http.StatusNotFound, "target team not found")
			return
		}
	}

	slug := sanitizeAISkillSlug(req.Slug)
	if err := validateAISkillInput(slug, req.Name, req.Content, scope, teamID); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ver := strings.TrimSpace(req.Version)
	if ver == "" {
		ver = "1.0.0"
	}
	srcType := strings.TrimSpace(req.SourceType)
	if srcType != "url" {
		srcType = "manual"
	}
	sk := &store.AISkill{
		ID:          "skill-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12],
		Slug:        slug,
		Name:        strings.TrimSpace(req.Name),
		Description: strings.TrimSpace(req.Description),
		Category:    normalizeSkillCategory(req.Category),
		Version:     ver,
		Scope:       scope,
		TeamID:      teamID,
		SourceType:  srcType,
		SourceURL:   strings.TrimSpace(req.SourceURL),
		Content:     req.Content,
		Tags:        cleanTags(req.Tags),
		Enabled:     true,
		CreatedBy:   me.Username,
	}
	if err := s.store.CreateAISkill(r.Context(), sk); err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeErr(w, http.StatusConflict, fmt.Sprintf("skill slug %q already exists in this scope", sk.Slug))
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     sk.TeamID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "create",
		Resource:   "aiskill",
		Name:       sk.Slug,
		StatusCode: http.StatusCreated,
		Detail:     fmt.Sprintf("created %s AI skill %s v%s", sk.Scope, sk.Slug, sk.Version),
	})
	writeJSON(w, http.StatusCreated, sk)
}

func (s *Server) handleUpdateAISkill(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	ex, err := s.store.GetAISkill(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "skill not found")
		return
	}
	if !canMutateAISkill(me, ex) {
		writeErr(w, http.StatusForbidden, "cannot modify built-in or unauthorized skill")
		return
	}
	var req struct {
		Name        *string  `json:"name"`
		Description *string  `json:"description"`
		Category    *string  `json:"category"`
		Version     *string  `json:"version"`
		Content     *string  `json:"content"`
		Tags        []string `json:"tags"`
		Enabled     *bool    `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxAISkillContentBytes+16384)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json or payload too large")
		return
	}
	if req.Name != nil {
		ex.Name = strings.TrimSpace(*req.Name)
	}
	if req.Description != nil {
		ex.Description = strings.TrimSpace(*req.Description)
	}
	if req.Category != nil {
		ex.Category = normalizeSkillCategory(*req.Category)
	}
	if req.Version != nil && strings.TrimSpace(*req.Version) != "" {
		ex.Version = strings.TrimSpace(*req.Version)
	}
	if req.Content != nil {
		ex.Content = *req.Content
	}
	if req.Tags != nil {
		ex.Tags = cleanTags(req.Tags)
	}
	if req.Enabled != nil {
		ex.Enabled = *req.Enabled
	}
	if err := validateAISkillInput(ex.Slug, ex.Name, ex.Content, ex.Scope, ex.TeamID); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.store.UpdateAISkill(r.Context(), ex); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     ex.TeamID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "update",
		Resource:   "aiskill",
		Name:       ex.Slug,
		StatusCode: http.StatusOK,
		Detail:     fmt.Sprintf("updated AI skill %s v%s", ex.Slug, ex.Version),
	})
	writeJSON(w, http.StatusOK, ex)
}

func (s *Server) handleDeleteAISkill(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	ex, err := s.store.GetAISkill(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "skill not found")
		return
	}
	if !canMutateAISkill(me, ex) {
		writeErr(w, http.StatusForbidden, "cannot delete built-in or unauthorized skill")
		return
	}
	if err := s.store.DeleteAISkill(r.Context(), id); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     ex.TeamID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "delete",
		Resource:   "aiskill",
		Name:       ex.Slug,
		StatusCode: http.StatusOK,
		Detail:     fmt.Sprintf("deleted AI skill %s", ex.Slug),
	})
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

// handleImportAISkillURL fetches a SKILL.md snapshot over HTTPS with SSRF protection (rejects
// private, loopback, link-local, and metadata IPs) and parses frontmatter metadata cleanly.
func (s *Server) handleImportAISkillURL(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "console admin or team lead permission required")
		return
	}
	var req struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	targetURL, err := normalizeSkillImportURL(req.URL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	body, err := fetchPublicHTTPSMarkdown(r.Context(), targetURL)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	slug, name, desc := parseSkillMarkdownMeta(body, targetURL)
	writeJSON(w, http.StatusOK, map[string]any{
		"url":         targetURL,
		"slug":        slug,
		"name":        name,
		"description": desc,
		"content":     body,
	})
}

func normalizeSkillImportURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("url is required")
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return "", fmt.Errorf("only public https:// URLs are allowed for Skill import")
	}
	if u.User != nil {
		return "", fmt.Errorf("embedded credentials in import URL are not allowed")
	}
	// Auto-convert GitHub blob URLs to raw.githubusercontent.com
	if strings.EqualFold(u.Hostname(), "github.com") {
		parts := strings.Split(strings.Trim(u.Path, "/"), "/")
		if len(parts) >= 5 && parts[2] == "blob" {
			u.Host = "raw.githubusercontent.com"
			u.Path = "/" + parts[0] + "/" + parts[1] + "/" + strings.Join(parts[3:], "/")
		}
	}
	if isForbiddenHostName(u.Hostname()) {
		return "", fmt.Errorf("import host %q is blocked by SSRF policy", u.Hostname())
	}
	return u.String(), nil
}

func isForbiddenHostName(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return isPrivateOrSpecialIP(ip)
	}
	return false
}

func isPrivateOrSpecialIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	// Block CGNAT 100.64.0.0/10
	if ip4 := ip.To4(); ip4 != nil && ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127 {
		return true
	}
	return false
}

func fetchPublicHTTPSMarkdown(ctx context.Context, rawURL string) (string, error) {
	dialer := &net.Dialer{Timeout: 8 * time.Second}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if isForbiddenHostName(host) {
				return nil, fmt.Errorf("blocked private or local host %q", host)
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			for _, ipAddr := range ips {
				if isPrivateOrSpecialIP(ipAddr.IP) {
					return nil, fmt.Errorf("blocked private IP %s resolved for %s", ipAddr.IP.String(), host)
				}
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("no public IP resolved for %s", host)
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	}
	client := &http.Client{
		Timeout:   15 * time.Second,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 4 {
				return fmt.Errorf("too many redirects")
			}
			if req.URL.Scheme != "https" || isForbiddenHostName(req.URL.Hostname()) {
				return fmt.Errorf("redirect to disallowed URL %s", req.URL.String())
			}
			return nil
		},
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("User-Agent", "KubeBerth-Skill-Importer/1.0")
	resp, err := client.Do(httpReq)
	if err != nil {
		return "", fmt.Errorf("fetch skill url failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("remote server returned HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAISkillContentBytes+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxAISkillContentBytes {
		return "", fmt.Errorf("imported skill exceeds 128KB limit")
	}
	return string(raw), nil
}

func parseSkillMarkdownMeta(md, rawURL string) (slug, name, desc string) {
	trimmed := strings.TrimSpace(md)
	if strings.HasPrefix(trimmed, "---") {
		lines := strings.Split(trimmed, "\n")
		for i := 1; i < len(lines); i++ {
			line := strings.TrimSpace(lines[i])
			if line == "---" {
				break
			}
			if strings.HasPrefix(line, "name:") && slug == "" {
				v := strings.Trim(strings.TrimSpace(strings.TrimPrefix(line, "name:")), `"'`)
				slug = sanitizeAISkillSlug(v)
				if name == "" {
					name = v
				}
			} else if strings.HasPrefix(line, "description:") && desc == "" {
				desc = strings.Trim(strings.TrimSpace(strings.TrimPrefix(line, "description:")), `"'`)
			}
		}
	}
	for _, line := range strings.Split(trimmed, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "# ") {
			name = strings.TrimSpace(strings.TrimPrefix(line, "# "))
			break
		}
	}
	if slug == "" {
		if u, err := url.Parse(rawURL); err == nil {
			parts := strings.Split(strings.Trim(u.Path, "/"), "/")
			for i := len(parts) - 1; i >= 0; i-- {
				p := strings.TrimSuffix(strings.TrimSuffix(parts[i], ".md"), ".MD")
				if strings.EqualFold(p, "skill") || p == "" {
					continue
				}
				slug = sanitizeAISkillSlug(p)
				break
			}
		}
	}
	if name == "" {
		name = slug
	}
	return slug, name, desc
}

func cleanTags(in []string) []string {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, t := range in {
		v := strings.TrimSpace(t)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

// --- MCP Catalog CRUD ---

func (s *Server) handleListAIMCPServers(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "console admin or team lead permission required")
		return
	}
	all, err := s.store.ListAIMCPServers(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]*store.AIMCPServer, 0, len(all))
	for _, srv := range all {
		if canViewAIMCP(me, srv) {
			items = append(items, srv)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateAIMCPServer(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "console admin or team lead permission required")
		return
	}
	var req store.AIMCPServer
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Slug = sanitizeAISkillSlug(req.Slug)
	req.Scope = strings.ToLower(strings.TrimSpace(req.Scope))
	if req.Scope == "" {
		if isGlobalAdmin(me) && req.TeamID == "" {
			req.Scope = "global"
		} else {
			req.Scope = "team"
		}
	}
	req.TeamID = strings.TrimSpace(req.TeamID)
	if req.Scope == "global" {
		req.TeamID = ""
		if !isGlobalAdmin(me) {
			writeErr(w, http.StatusForbidden, "only platform admins can publish enterprise-wide MCP servers")
			return
		}
	} else {
		if req.TeamID == "" {
			if managed := me.ManagedTeamIDs(); len(managed) > 0 {
				req.TeamID = managed[0]
			}
		}
		if !canManageTeamAIKit(me, req.TeamID) {
			writeErr(w, http.StatusForbidden, "team admin permission required for target team")
			return
		}
		if _, err := s.store.GetTeam(r.Context(), req.TeamID); err != nil {
			writeErr(w, http.StatusNotFound, "target team not found")
			return
		}
	}
	req.Transport = strings.ToLower(strings.TrimSpace(req.Transport))
	if req.Transport == "" {
		req.Transport = "http"
	}
	req.AuthMode = strings.ToLower(strings.TrimSpace(req.AuthMode))
	if err := validateAIMCPInput(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	req.ID = "mcp-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	req.Name = strings.TrimSpace(req.Name)
	req.Description = strings.TrimSpace(req.Description)
	req.URL = strings.TrimSpace(req.URL)
	req.Command = strings.TrimSpace(req.Command)
	req.Enabled = true
	req.CreatedBy = me.Username

	if err := s.store.CreateAIMCPServer(r.Context(), &req); err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeErr(w, http.StatusConflict, fmt.Sprintf("MCP slug %q already exists in this scope", req.Slug))
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     req.TeamID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "create",
		Resource:   "aimcp",
		Name:       req.Slug,
		StatusCode: http.StatusCreated,
		Detail:     fmt.Sprintf("registered %s MCP server %s (%s)", req.Scope, req.Slug, req.Transport),
	})
	writeJSON(w, http.StatusCreated, &req)
}

func (s *Server) handleUpdateAIMCPServer(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	ex, err := s.store.GetAIMCPServer(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "MCP server not found")
		return
	}
	if !canMutateAIMCP(me, ex) {
		writeErr(w, http.StatusForbidden, "unauthorized to modify this MCP server")
		return
	}
	var req struct {
		Name            *string            `json:"name"`
		Description     *string            `json:"description"`
		Transport       *string            `json:"transport"`
		URL             *string            `json:"url"`
		Command         *string            `json:"command"`
		Args            []string           `json:"args"`
		AuthMode        *string            `json:"authMode"`
		EnvKeys         []store.EnvKeySpec `json:"envKeys"`
		HeadersTemplate map[string]string  `json:"headersTemplate"`
		Enabled         *bool              `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if req.Name != nil {
		ex.Name = strings.TrimSpace(*req.Name)
	}
	if req.Description != nil {
		ex.Description = strings.TrimSpace(*req.Description)
	}
	if req.Transport != nil {
		ex.Transport = strings.ToLower(strings.TrimSpace(*req.Transport))
	}
	if req.URL != nil {
		ex.URL = strings.TrimSpace(*req.URL)
	}
	if req.Command != nil {
		ex.Command = strings.TrimSpace(*req.Command)
	}
	if req.Args != nil {
		ex.Args = req.Args
	}
	if req.AuthMode != nil {
		ex.AuthMode = strings.ToLower(strings.TrimSpace(*req.AuthMode))
	}
	if req.EnvKeys != nil {
		ex.EnvKeys = req.EnvKeys
	}
	if req.HeadersTemplate != nil {
		ex.HeadersTemplate = req.HeadersTemplate
	}
	if req.Enabled != nil {
		ex.Enabled = *req.Enabled
	}
	if err := validateAIMCPInput(ex); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.store.UpdateAIMCPServer(r.Context(), ex); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     ex.TeamID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "update",
		Resource:   "aimcp",
		Name:       ex.Slug,
		StatusCode: http.StatusOK,
		Detail:     fmt.Sprintf("updated MCP server %s", ex.Slug),
	})
	writeJSON(w, http.StatusOK, ex)
}

func (s *Server) handleDeleteAIMCPServer(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	ex, err := s.store.GetAIMCPServer(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "MCP server not found")
		return
	}
	if !canMutateAIMCP(me, ex) {
		writeErr(w, http.StatusForbidden, "unauthorized to delete this MCP server")
		return
	}
	if err := s.store.DeleteAIMCPServer(r.Context(), id); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     ex.TeamID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "delete",
		Resource:   "aimcp",
		Name:       ex.Slug,
		StatusCode: http.StatusOK,
		Detail:     fmt.Sprintf("deleted MCP server %s", ex.Slug),
	})
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

// --- Team AI Kit Binding, Summary & Preview ---

func (s *Server) handleListTeamAIKitSummaries(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "console admin or team lead permission required")
		return
	}
	teams, err := s.store.ListTeams(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	summaries := map[string]openapi.AIKitSummary{}
	visible := make([]*store.Team, 0, len(teams))
	for _, tm := range teams {
		if !isGlobalAdmin(me) && !me.HasTeam(tm.ID) {
			continue
		}
		visible = append(visible, tm)
	}
	if len(visible) > 0 {
		catalog := openapi.LoadAIKitCatalog(r.Context(), s.store)
		for _, tm := range visible {
			summaries[tm.ID] = catalog.ResolveTeam(tm.ID, tm.Name).Summary()
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": summaries})
}

func (s *Server) handleGetTeamAIKit(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := chi.URLParam(r, "id")
	if !isGlobalAdmin(me) && !me.HasTeam(teamID) {
		writeErr(w, http.StatusForbidden, "team access denied")
		return
	}
	tm, err := s.store.GetTeam(r.Context(), teamID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	kit := openapi.ResolveTeamAIKit(r.Context(), s.store, tm.ID, tm.Name)
	skillIDs := make([]string, 0, len(kit.Skills))
	for _, sk := range kit.Skills {
		skillIDs = append(skillIDs, sk.ID)
	}
	mcpIDs := make([]string, 0, len(kit.MCPs))
	for _, srv := range kit.MCPs {
		mcpIDs = append(mcpIDs, srv.ID)
	}
	publicURL := s.resolvePublicURL(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"teamId":             tm.ID,
		"teamName":           tm.Name,
		"skillIds":           skillIDs,
		"mcpIds":             mcpIDs,
		"includeBuiltinMcp":  kit.IncludeBuiltinMCP,
		"customInstructions": kit.CustomInstructions,
		"kitHash":            kit.KitHash,
		"summary":            kit.Summary(),
		"skills":             kit.Skills,
		"mcps":               kit.MCPs,
		"mcpTemplateJson":    openapi.RenderMCPTemplateJSON(publicURL, kit),
		"canEdit":            canManageTeamAIKit(me, tm.ID),
	})
}

func (s *Server) handleSaveTeamAIKit(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := chi.URLParam(r, "id")
	if !canManageTeamAIKit(me, teamID) {
		writeErr(w, http.StatusForbidden, "team admin permission required")
		return
	}
	tm, err := s.store.GetTeam(r.Context(), teamID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	var req struct {
		SkillIDs           []string `json:"skillIds"`
		MCPIDs             []string `json:"mcpIds"`
		IncludeBuiltinMCP  *bool    `json:"includeBuiltinMcp"`
		CustomInstructions string   `json:"customInstructions"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if len(req.CustomInstructions) > maxAICustomInstrBytes {
		writeErr(w, http.StatusBadRequest, "customInstructions exceeds 4KB limit")
		return
	}
	_ = store.EnsureBuiltinAISkills(r.Context(), s.store)

	// Validate all referenced skill IDs belong to builtin, global, or this team.
	validSkills := make([]string, 0, len(req.SkillIDs))
	seenSkill := map[string]bool{}
	for _, sid := range req.SkillIDs {
		sid = strings.TrimSpace(sid)
		if sid == "" || seenSkill[sid] {
			continue
		}
		sk, err := s.store.GetAISkill(r.Context(), sid)
		if err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("unknown skill id %q", sid))
			return
		}
		if sk.Scope == "team" && sk.TeamID != teamID {
			writeErr(w, http.StatusForbidden, fmt.Sprintf("skill %q belongs to another team", sk.Slug))
			return
		}
		seenSkill[sid] = true
		validSkills = append(validSkills, sid)
	}

	validMCPs := make([]string, 0, len(req.MCPIDs))
	seenMCP := map[string]bool{}
	for _, mid := range req.MCPIDs {
		mid = strings.TrimSpace(mid)
		if mid == "" || seenMCP[mid] {
			continue
		}
		srv, err := s.store.GetAIMCPServer(r.Context(), mid)
		if err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("unknown MCP server id %q", mid))
			return
		}
		if srv.Scope == "team" && srv.TeamID != teamID {
			writeErr(w, http.StatusForbidden, fmt.Sprintf("MCP server %q belongs to another team", srv.Slug))
			return
		}
		seenMCP[mid] = true
		validMCPs = append(validMCPs, mid)
	}

	includeBuiltin := true
	if req.IncludeBuiltinMCP != nil {
		includeBuiltin = *req.IncludeBuiltinMCP
	}
	cfg := &store.TeamAIKitConfig{
		TeamID:             tm.ID,
		SkillIDs:           validSkills,
		MCPIDs:             validMCPs,
		IncludeBuiltinMCP:  includeBuiltin,
		CustomInstructions: strings.TrimSpace(req.CustomInstructions),
		UpdatedBy:          me.Username,
	}
	if err := s.store.SaveTeamAIKitConfig(r.Context(), cfg); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	kit := openapi.ResolveTeamAIKit(r.Context(), s.store, tm.ID, tm.Name)
	_ = s.store.RecordAuditEvent(r.Context(), &store.AuditEvent{
		Source:     "console",
		TeamID:     tm.ID,
		MemberID:   me.UserID,
		Username:   me.Username,
		Verb:       "update",
		Resource:   "teamaikit",
		Name:       tm.Name,
		StatusCode: http.StatusOK,
		Detail:     fmt.Sprintf("updated team AI kit: %d skills, %d MCPs (hash=%s)", len(kit.Skills), kit.Summary().MCPCount, kit.KitHash),
	})
	publicURL := s.resolvePublicURL(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"teamId":             tm.ID,
		"teamName":           tm.Name,
		"skillIds":           validSkills,
		"mcpIds":             validMCPs,
		"includeBuiltinMcp":  kit.IncludeBuiltinMCP,
		"customInstructions": kit.CustomInstructions,
		"kitHash":            kit.KitHash,
		"summary":            kit.Summary(),
		"skills":             kit.Skills,
		"mcps":               kit.MCPs,
		"mcpTemplateJson":    openapi.RenderMCPTemplateJSON(publicURL, kit),
		"canEdit":            true,
	})
}

func (s *Server) handlePreviewTeamAIKit(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := chi.URLParam(r, "id")
	if !isGlobalAdmin(me) && !me.HasTeam(teamID) {
		writeErr(w, http.StatusForbidden, "team access denied")
		return
	}
	tm, err := s.store.GetTeam(r.Context(), teamID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	kit := openapi.ResolveTeamAIKit(r.Context(), s.store, tm.ID, tm.Name)
	publicURL := s.resolvePublicURL(r)
	files := []string{
		"README.md",
		"manifest.json",
		"install-ai-env.sh",
		"kubeconfig.yaml (私有凭据 · 仅随授权签发)",
		"SKILL.md (空间运行时规则 · 含团队约定)",
		"skills/kubeberth-space/SKILL.md",
	}
	for _, sk := range kit.Skills {
		files = append(files, "skills/"+sk.Slug+"/SKILL.md")
	}
	files = append(files, "mcp/mcp.template.json", "mcp/clients.md")
	writeJSON(w, http.StatusOK, map[string]any{
		"teamId":          tm.ID,
		"teamName":        tm.Name,
		"kitHash":         kit.KitHash,
		"summary":         kit.Summary(),
		"files":           files,
		"mcpTemplateJson": openapi.RenderMCPTemplateJSON(publicURL, kit),
		"clientsGuideMd":  openapi.RenderClientsGuideMarkdown("<space>", "<namespace>", publicURL, kit),
	})
}

// --- Employee Portal: Read-Only AI Kit & Credential-Free Sync Download ---

func (s *Server) handlePortalGetAIKit(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teams, _ := s.store.ListTeams(r.Context())
	publicURL := s.resolvePublicURL(r)
	out := make([]map[string]any, 0)
	visible := make([]*store.Team, 0, len(teams))
	for _, tm := range teams {
		if !isGlobalAdmin(me) && !me.HasTeam(tm.ID) {
			continue
		}
		visible = append(visible, tm)
	}
	if len(visible) > 0 {
		catalog := openapi.LoadAIKitCatalog(r.Context(), s.store)
		for _, tm := range visible {
			kit := catalog.ResolveTeam(tm.ID, tm.Name)
			out = append(out, map[string]any{
				"teamId":             tm.ID,
				"teamName":           tm.Name,
				"kitHash":            kit.KitHash,
				"includeBuiltinMcp":  kit.IncludeBuiltinMCP,
				"customInstructions": kit.CustomInstructions,
				"summary":            kit.Summary(),
				"skills":             kit.Skills,
				"mcps":               kit.MCPs,
				"mcpTemplateJson":    openapi.RenderMCPTemplateJSON(publicURL, kit),
				"syncDownloadPath":   fmt.Sprintf("/api/v1/portal/teams/%s/ai-kit.zip", tm.ID),
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

func (s *Server) handlePortalDownloadAIKitZip(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := chi.URLParam(r, "id")
	if !isGlobalAdmin(me) && !me.HasTeam(teamID) {
		writeErr(w, http.StatusForbidden, "team access denied")
		return
	}
	tm, err := s.store.GetTeam(r.Context(), teamID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	kit := openapi.ResolveTeamAIKit(r.Context(), s.store, tm.ID, tm.Name)
	zipBytes, err := openapi.BuildTeamRulesSyncZip(s.resolvePublicURL(r), kit)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to build AI kit sync archive")
		return
	}
	fname := fmt.Sprintf("kubeberth-ai-kit-%s-%s.zip", sanitizeAISkillSlug(tm.ID), kit.KitHash[:8])
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", fname))
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(zipBytes)
}
