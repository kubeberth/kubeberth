package server

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
	"golang.org/x/crypto/bcrypt"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
)

// --- 1. Self-Service Change Password (v1.0) ---

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if me == nil || me.UserID == "" {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if len(req.NewPassword) < 6 {
		writeErr(w, http.StatusBadRequest, "new password must be at least 6 characters")
		return
	}
	m, err := s.store.GetMemberByID(r.Context(), me.UserID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	if m.PasswordHash != "" {
		if err := bcrypt.CompareHashAndPassword([]byte(m.PasswordHash), []byte(req.CurrentPassword)); err != nil {
			writeErr(w, http.StatusBadRequest, "current password is incorrect")
			return
		}
	}
	hash, err := ext.HashPassword(req.NewPassword)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	m.PasswordHash = hash
	m.CanLogin = true
	if err := s.store.UpdateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Revoke all previous sessions and issue a fresh one for this caller.
	_ = s.store.DeleteSessionsByMemberID(r.Context(), m.ID)
	rawSess := "kbsess_" + ext.RandomHex(24)
	if err := s.store.CreateSession(r.Context(), ext.HashToken(rawSess), m.ID, time.Now().UTC().Add(7*24*time.Hour)); err == nil {
		http.SetCookie(w, &http.Cookie{
			Name:     "kb_session",
			Value:    rawSess,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
			MaxAge:   7 * 24 * 3600,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated": true, "token": rawSess})
}

// --- 2. Enterprise Audit Log CSV Export (v1.0 Compliance) ---

// User-supplied reasons may begin with spreadsheet formula characters.
func auditCSVText(text string) string {
	value := strings.TrimSpace(text)
	if value != "" && strings.ContainsAny(value[:1], "=+-@") {
		return "'" + text
	}
	return text
}

func (s *Server) handleExportAuditCSV(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) || (isTeamLead(me) && len(me.ManagedTeamIDs()) == 0) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	q := r.URL.Query()
	teamID := strings.TrimSpace(q.Get("teamId"))
	var managedTeamIDs []string
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if teamID != "" {
			if !me.IsLeadOf(teamID) {
				writeErr(w, http.StatusForbidden, "team audit access denied")
				return
			}
		} else if len(managed) == 1 {
			teamID = managed[0]
		} else {
			managedTeamIDs = managed
		}
	}
	filter, err := s.parseAuditFilter(r, teamID, 2000)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(managedTeamIDs) > 0 {
		filter.TeamIDs = managedTeamIDs
	}
	onlyDenied := filter.OnlyDenied
	items, err := s.store.ListAuditEvents(r.Context(), filter)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if len(managedTeamIDs) > 0 {
		scoped := make([]*store.AuditEvent, 0, len(items))
		for _, ev := range items {
			if ev != nil && me.IsLeadOf(ev.TeamID) {
				scoped = append(scoped, ev)
			}
		}
		items = scoped
	}

	var buf bytes.Buffer
	// UTF-8 BOM so Excel opens Chinese characters cleanly without mojibake
	buf.Write([]byte{0xEF, 0xBB, 0xBF})
	cw := csv.NewWriter(&buf)
	_ = cw.Write([]string{
		"Timestamp", "Username", "TokenName", "ClusterID", "Namespace",
		"Verb", "Resource", "Name", "StatusCode", "Denied", "IsExec", "DurationMs", "Detail", "SpaceID", "CredentialID", "TaskID", "Source", "RequestID",
	})
	for _, rawEv := range items {
		ev := store.SanitizedAuditEvent(rawEv)
		if ev == nil || (onlyDenied && !ev.Denied) {
			continue
		}
		_ = cw.Write([]string{
			ev.CreatedAt.Format(time.RFC3339),
			auditCSVText(ev.Username),
			auditCSVText(ev.TokenName),
			auditCSVText(ev.ClusterID),
			auditCSVText(ev.Namespace),
			auditCSVText(ev.Verb),
			auditCSVText(ev.Resource),
			auditCSVText(ev.Name),
			fmt.Sprintf("%d", ev.StatusCode),
			fmt.Sprintf("%v", ev.Denied),
			fmt.Sprintf("%v", ev.IsExec),
			fmt.Sprintf("%d", ev.DurationMs),
			auditCSVText(ev.Detail),
			auditCSVText(ev.SpaceID),
			auditCSVText(ev.TokenID),
			auditCSVText(ev.TaskID),
			auditCSVText(ev.Source),
			auditCSVText(ev.RequestID),
		})
	}
	cw.Flush()

	fname := fmt.Sprintf("kubeberth-audit-%s.csv", time.Now().Format("20060102-1504"))
	if len(items) >= 2000 {
		w.Header().Set("X-Audit-Truncated", "true")
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", fname))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

// --- 3. Real Enterprise SSO OAuth2 / OIDC Login & Callback (Feishu / DingTalk / WeCom / Generic OIDC) ---

type oidcDiscovery struct {
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	UserinfoEndpoint      string `json:"userinfo_endpoint"`
}

func resolveOIDCEndpoints(ctx context.Context, issuer string) oidcDiscovery {
	base := strings.TrimRight(strings.TrimSpace(issuer), "/")
	disc := oidcDiscovery{
		AuthorizationEndpoint: base + "/authorize",
		TokenEndpoint:         base + "/token",
		UserinfoEndpoint:      base + "/userinfo",
	}
	if base == "" {
		return disc
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/.well-known/openid-configuration", nil)
	if err != nil {
		return disc
	}
	client := &http.Client{Timeout: 6 * time.Second}
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode >= 400 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return disc
	}
	defer resp.Body.Close()
	var parsed oidcDiscovery
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err == nil {
		if parsed.AuthorizationEndpoint != "" {
			disc.AuthorizationEndpoint = parsed.AuthorizationEndpoint
		}
		if parsed.TokenEndpoint != "" {
			disc.TokenEndpoint = parsed.TokenEndpoint
		}
		if parsed.UserinfoEndpoint != "" {
			disc.UserinfoEndpoint = parsed.UserinfoEndpoint
		}
	}
	return disc
}

func (s *Server) handleSSOLogin(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.GetSSOConfig(r.Context())
	if err != nil || !cfg.Enabled || cfg.Provider == "" || cfg.Provider == "disabled" {
		writeErr(w, http.StatusBadRequest, "SSO is not enabled on this KubeBerth instance")
		return
	}
	if cfg.ClientID == "" {
		writeErr(w, http.StatusBadRequest, "SSO Client ID is not configured")
		return
	}

	state := "kbsso_" + ext.RandomHex(16)
	http.SetCookie(w, &http.Cookie{
		Name:     "kb_sso_state",
		Value:    state,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   600,
	})
	callbackURL := s.resolvePublicURL(r) + "/api/v1/auth/sso/callback"

	var authURL string
	switch cfg.Provider {
	case "feishu":
		base := strings.TrimRight(cfg.IssuerURL, "/")
		if base == "" {
			base = "https://open.feishu.cn/open-apis/authen/v1"
		}
		authURL = fmt.Sprintf("%s/authorize?app_id=%s&redirect_uri=%s&state=%s",
			base, url.QueryEscape(cfg.ClientID), url.QueryEscape(callbackURL), url.QueryEscape(state))
	case "oidc": // generic oidc
		disc := resolveOIDCEndpoints(r.Context(), cfg.IssuerURL)
		authURL = fmt.Sprintf("%s?client_id=%s&redirect_uri=%s&response_type=code&scope=%s&state=%s",
			disc.AuthorizationEndpoint, url.QueryEscape(cfg.ClientID), url.QueryEscape(callbackURL),
			url.QueryEscape("openid profile email"), url.QueryEscape(state))
	default:
		writeErr(w, http.StatusBadRequest, "SSO provider is not supported yet; use 'feishu' or 'oidc'")
		return
	}

	if r.URL.Query().Get("json") == "true" {
		writeJSON(w, http.StatusOK, map[string]any{"authUrl": authURL, "provider": cfg.Provider, "callbackUrl": callbackURL})
		return
	}
	http.Redirect(w, r, authURL, http.StatusFound)
}

func (s *Server) handleSSOCallback(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.GetSSOConfig(r.Context())
	if err != nil || !cfg.Enabled || cfg.Provider == "" || cfg.Provider == "disabled" {
		http.Redirect(w, r, "/#/?sso_error=sso_disabled", http.StatusFound)
		return
	}
	code := strings.TrimSpace(r.URL.Query().Get("code"))
	state := strings.TrimSpace(r.URL.Query().Get("state"))
	stateCookie, err := r.Cookie("kb_sso_state")
	if code == "" || err != nil || stateCookie.Value != state {
		http.Redirect(w, r, "/#/?sso_error=invalid_state", http.StatusFound)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "kb_sso_state", Value: "", Path: "/", MaxAge: -1})

	callbackURL := s.resolvePublicURL(r) + "/api/v1/auth/sso/callback"
	username, displayName, err := exchangeSSOCode(r.Context(), cfg, code, callbackURL)
	if err != nil || username == "" {
		http.Redirect(w, r, "/#/?sso_error="+url.QueryEscape("sso_exchange_failed"), http.StatusFound)
		return
	}

	member, err := s.store.GetMemberByUsername(r.Context(), username)
	if err != nil {
		if !cfg.AutoCreate {
			http.Redirect(w, r, "/#/?sso_error=user_not_provisioned", http.StatusFound)
			return
		}
		teamID := cfg.DefaultTeamID
		if teamID == "" {
			teamID = "default"
		}
		if displayName == "" {
			displayName = username
		}
		member = &store.Member{
			ID:          uuid.NewString(),
			Username:    username,
			DisplayName: displayName,
			TeamID:      teamID,
			Role:        "dev", // SSO auto-created users start as dev (portal access, never auto-admin!)
			CanLogin:    true,
		}
		if err := s.store.CreateMember(r.Context(), member); err != nil {
			http.Redirect(w, r, "/#/?sso_error=create_member_failed", http.StatusFound)
			return
		}
	}
	if member.Disabled {
		http.Redirect(w, r, "/#/?sso_error=account_disabled", http.StatusFound)
		return
	}
	if !member.CanLogin {
		http.Redirect(w, r, "/#/?sso_error=login_disabled", http.StatusFound)
		return
	}

	rawSess := "kbsess_" + ext.RandomHex(24)
	if err := s.store.CreateSession(r.Context(), ext.HashToken(rawSess), member.ID, time.Now().UTC().Add(7*24*time.Hour)); err != nil {
		http.Redirect(w, r, "/#/?sso_error=session_failed", http.StatusFound)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "kb_session",
		Value:    rawSess,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   7 * 24 * 3600,
	})

	if member.Role == "admin" || member.Role == "ops" || member.Role == "lead" {
		http.Redirect(w, r, "/#/overview", http.StatusFound)
	} else {
		http.Redirect(w, r, "/#/portal", http.StatusFound)
	}
}

func exchangeSSOCode(ctx context.Context, cfg *store.SSOConfig, code, callbackURL string) (string, string, error) {
	client := &http.Client{Timeout: 10 * time.Second}
	switch cfg.Provider {
	case "feishu":
		// 1. Exchange code for user access token via Feishu v1/oidc/access_token
		appTokBody, _ := json.Marshal(map[string]string{"app_id": cfg.ClientID, "app_secret": cfg.ClientSecret})
		rApp, _ := http.NewRequestWithContext(ctx, http.MethodPost, "https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal", bytes.NewReader(appTokBody))
		rApp.Header.Set("Content-Type", "application/json")
		respApp, err := client.Do(rApp)
		if err != nil {
			return "", "", err
		}
		defer respApp.Body.Close()
		var appTok struct {
			AppAccessToken string `json:"app_access_token"`
		}
		_ = json.NewDecoder(respApp.Body).Decode(&appTok)

		uBody, _ := json.Marshal(map[string]string{"grant_type": "authorization_code", "code": code})
		rUser, _ := http.NewRequestWithContext(ctx, http.MethodPost, "https://open.feishu.cn/open-apis/authen/v1/oidc/access_token", bytes.NewReader(uBody))
		rUser.Header.Set("Content-Type", "application/json")
		rUser.Header.Set("Authorization", "Bearer "+appTok.AppAccessToken)
		respUser, err := client.Do(rUser)
		if err != nil {
			return "", "", err
		}
		defer respUser.Body.Close()
		var tokResp struct {
			Data struct {
				AccessToken string `json:"access_token"`
			} `json:"data"`
		}
		_ = json.NewDecoder(respUser.Body).Decode(&tokResp)
		if tokResp.Data.AccessToken == "" {
			return "", "", fmt.Errorf("feishu empty user access token")
		}
		rInfo, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://open.feishu.cn/open-apis/authen/v1/user_info", nil)
		rInfo.Header.Set("Authorization", "Bearer "+tokResp.Data.AccessToken)
		respInfo, err := client.Do(rInfo)
		if err != nil {
			return "", "", err
		}
		defer respInfo.Body.Close()
		var info struct {
			Data struct {
				Email  string `json:"email"`
				Name   string `json:"name"`
				OpenID string `json:"open_id"`
			} `json:"data"`
		}
		_ = json.NewDecoder(respInfo.Body).Decode(&info)
		uname := strings.Split(info.Data.Email, "@")[0]
		if uname == "" {
			uname = "fs-" + info.Data.OpenID
		}
		return strings.ToLower(uname), info.Data.Name, nil

	default: // Generic OIDC standard Authorization Code + UserInfo
		disc := resolveOIDCEndpoints(ctx, cfg.IssuerURL)
		form := url.Values{}
		form.Set("grant_type", "authorization_code")
		form.Set("code", code)
		form.Set("redirect_uri", callbackURL)
		form.Set("client_id", cfg.ClientID)
		form.Set("client_secret", cfg.ClientSecret)

		rTok, err := http.NewRequestWithContext(ctx, http.MethodPost, disc.TokenEndpoint, strings.NewReader(form.Encode()))
		if err != nil {
			return "", "", err
		}
		rTok.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		respTok, err := client.Do(rTok)
		if err != nil {
			return "", "", err
		}
		defer respTok.Body.Close()
		if respTok.StatusCode >= 400 {
			b, _ := io.ReadAll(io.LimitReader(respTok.Body, 512))
			return "", "", fmt.Errorf("oidc token endpoint %d: %s", respTok.StatusCode, string(b))
		}
		var tok struct {
			AccessToken string `json:"access_token"`
		}
		_ = json.NewDecoder(respTok.Body).Decode(&tok)
		if tok.AccessToken == "" {
			return "", "", fmt.Errorf("empty oidc access_token")
		}

		rUI, _ := http.NewRequestWithContext(ctx, http.MethodGet, disc.UserinfoEndpoint, nil)
		rUI.Header.Set("Authorization", "Bearer "+tok.AccessToken)
		respUI, err := client.Do(rUI)
		if err != nil {
			return "", "", err
		}
		defer respUI.Body.Close()
		var ui struct {
			Sub               string `json:"sub"`
			PreferredUsername string `json:"preferred_username"`
			Email             string `json:"email"`
			Name              string `json:"name"`
		}
		_ = json.NewDecoder(respUI.Body).Decode(&ui)
		uname := strings.TrimSpace(ui.PreferredUsername)
		if uname == "" && ui.Email != "" {
			uname = strings.Split(ui.Email, "@")[0]
		}
		if uname == "" {
			uname = ui.Sub
		}
		return strings.ToLower(uname), ui.Name, nil
	}
}

// --- 4. Plugin Real K8s Resource Uninstall (v1.0) ---

func (s *Server) cleanupPluginK8sResources(ctx context.Context, p *store.Plugin, deletePVC bool) []string {
	cleaned := []string{}
	if p == nil {
		return cleaned
	}
	clusterID := ""
	if p.Config != nil {
		clusterID = strings.TrimSpace(p.Config["clusterId"])
	}
	if clusterID == "" {
		// Never guess cls[0] — could delete resources on the wrong cluster!
		return cleaned
	}
	cl, err := s.store.GetCluster(ctx, clusterID)
	if err != nil {
		return cleaned
	}
	cc, err := s.k8sMgr.GetClient(cl)
	if err != nil {
		return cleaned
	}

	sel := metav1.ListOptions{LabelSelector: "kubeberth.io/plugin-id=" + p.Name}
	if deps, err := cc.Clientset.AppsV1().Deployments("").List(ctx, sel); err == nil {
		for _, d := range deps.Items {
			if err := cc.Clientset.AppsV1().Deployments(d.Namespace).Delete(ctx, d.Name, metav1.DeleteOptions{}); err == nil {
				cleaned = append(cleaned, "Deployment/"+d.Name)
			}
		}
	}
	if svcs, err := cc.Clientset.CoreV1().Services("").List(ctx, sel); err == nil {
		for _, sv := range svcs.Items {
			if err := cc.Clientset.CoreV1().Services(sv.Namespace).Delete(ctx, sv.Name, metav1.DeleteOptions{}); err == nil {
				cleaned = append(cleaned, "Service/"+sv.Name)
			}
		}
	}
	if cms, err := cc.Clientset.CoreV1().ConfigMaps("").List(ctx, sel); err == nil {
		for _, cm := range cms.Items {
			if err := cc.Clientset.CoreV1().ConfigMaps(cm.Namespace).Delete(ctx, cm.Name, metav1.DeleteOptions{}); err == nil {
				cleaned = append(cleaned, "ConfigMap/"+cm.Name)
			}
		}
	}
	if sas, err := cc.Clientset.CoreV1().ServiceAccounts("").List(ctx, sel); err == nil {
		for _, sa := range sas.Items {
			if err := cc.Clientset.CoreV1().ServiceAccounts(sa.Namespace).Delete(ctx, sa.Name, metav1.DeleteOptions{}); err == nil {
				cleaned = append(cleaned, "ServiceAccount/"+sa.Name)
			}
		}
	}
	if crs, err := cc.Clientset.RbacV1().ClusterRoles().List(ctx, sel); err == nil {
		for _, cr := range crs.Items {
			if err := cc.Clientset.RbacV1().ClusterRoles().Delete(ctx, cr.Name, metav1.DeleteOptions{}); err == nil {
				cleaned = append(cleaned, "ClusterRole/"+cr.Name)
			}
		}
	}
	if crbs, err := cc.Clientset.RbacV1().ClusterRoleBindings().List(ctx, sel); err == nil {
		for _, crb := range crbs.Items {
			if err := cc.Clientset.RbacV1().ClusterRoleBindings().Delete(ctx, crb.Name, metav1.DeleteOptions{}); err == nil {
				cleaned = append(cleaned, "ClusterRoleBinding/"+crb.Name)
			}
		}
	}
	if deletePVC {
		if pvcs, err := cc.Clientset.CoreV1().PersistentVolumeClaims("").List(ctx, sel); err == nil {
			for _, pvc := range pvcs.Items {
				if err := cc.Clientset.CoreV1().PersistentVolumeClaims(pvc.Namespace).Delete(ctx, pvc.Name, metav1.DeleteOptions{}); err == nil {
					cleaned = append(cleaned, "PVC/"+pvc.Name)
				}
			}
		}
	}
	if p.Name == "envoy-gateway" {
		// Best-effort cleanup of GatewayClass labeled with plugin-id
		gvr := schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gatewayclasses"}
		if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
			if list, err := dyn.Resource(gvr).List(ctx, sel); err == nil {
				for _, gc := range list.Items {
					if err := dyn.Resource(gvr).Delete(ctx, gc.GetName(), metav1.DeleteOptions{}); err == nil {
						cleaned = append(cleaned, "GatewayClass/"+gc.GetName())
					}
				}
			}
		}
		if cl.PoolConfig.GatewayPlugin == "envoy-gateway" {
			cl.PoolConfig.GatewayPlugin = "none"
			cl.PoolConfig.RouteProvider = "none"
			_ = s.store.UpdateClusterMeta(ctx, cl)
		}
	}

	// If local-registry uninstalled, only remove auto-registered Zot Registry matching this cluster's host/url
	if p.Name == "local-registry" {
		if regs, err := s.store.ListRegistries(ctx); err == nil {
			regHost := strings.TrimSpace(p.Config["publicHost"])
			if regHost == "" {
				regHost = strings.TrimSpace(cl.PoolConfig.PublicHost)
			}
			for _, rg := range regs {
				if strings.Contains(rg.URL, "kubeberth-registry.") && (regHost == "" || strings.Contains(rg.URL, regHost) || strings.Contains(rg.Description, cl.Name)) {
					_ = s.store.DeleteRegistry(ctx, rg.ID)
					cleaned = append(cleaned, "Registry/"+rg.Name)
				}
			}
		}
	}
	return cleaned
}
