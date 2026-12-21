package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/store"
	"helm.sh/helm/v3/pkg/chartutil"
	"k8s.io/client-go/rest"
)

var (
	marketUIKeyOnce sync.Once
	marketUIKey     []byte
)

func getMarketUIKey() []byte {
	marketUIKeyOnce.Do(func() {
		marketUIKey = make([]byte, 32)
		_, _ = rand.Read(marketUIKey)
	})
	return marketUIKey
}

type marketUITokenClaims struct {
	InstallID string `json:"i"`
	PageIdx   int    `json:"p"`
	UserID    string `json:"u"`
	Username  string `json:"n"`
	Role      string `json:"r"`
	TeamID    string `json:"t,omitempty"`
	Exp       int64  `json:"e"`
}

func signMarketUIToken(c marketUITokenClaims) string {
	raw, _ := json.Marshal(c)
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, getMarketUIKey())
	_, _ = mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + sig
}

func verifyMarketUIToken(tok, installID string, pageIdx int) (*marketUITokenClaims, bool) {
	payload, sig, ok := strings.Cut(strings.TrimSpace(tok), ".")
	if !ok || payload == "" || sig == "" {
		return nil, false
	}
	mac := hmac.New(sha256.New, getMarketUIKey())
	_, _ = mac.Write([]byte(payload))
	want := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(sig), []byte(want)) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return nil, false
	}
	var c marketUITokenClaims
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, false
	}
	if c.InstallID != installID || c.PageIdx != pageIdx || c.Exp <= time.Now().Unix() {
		return nil, false
	}
	return &c, true
}

func canAccessMarketInstall(me *ext.Identity, inst *store.MarketInstall) bool {
	if me == nil || inst == nil {
		return false
	}
	if isGlobalAdmin(me) {
		return true
	}
	return canViewTeam(me, inst.TeamID)
}

// POST /api/v1/market/versions/{id}/install
func (s *Server) installMarketVersion(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SpaceID          string `json:"spaceId"`
		ReleaseName      string `json:"releaseName"`
		ValuesYAML       string `json:"valuesYaml"`
		EnableExtension  bool   `json:"enableExtension"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	in.ReleaseName = strings.TrimSpace(in.ReleaseName)
	if in.ReleaseName == "" || chartutil.ValidateReleaseName(in.ReleaseName) != nil {
		writeErr(w, 400, "valid releaseName is required")
		return
	}
	v := s.marketVersion(w, r, "install", true)
	if v == nil {
		return
	}
	sp := s.marketSpace(w, r, in.SpaceID)
	if sp == nil {
		return
	}
	if v.Visibility == "team" && sp.TeamID != v.TeamID {
		writeErr(w, 403, "team-only version cannot target another team")
		return
	}
	cl, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, 404, "cluster not found")
		return
	}
	cc, err := s.k8sMgr.GetClient(cl)
	if err != nil {
		writeErr(w, 502, "cannot connect to target cluster: "+err.Error())
		return
	}

	// Re-validate chart rendering for this concrete release name and namespace before deploying.
	if _, err := helm.InspectMarketChartIsolated(r.Context(), v.ArchiveBytes, in.ReleaseName, sp.Namespace); err != nil {
		writeErr(w, 422, err.Error())
		return
	}

	rel, err := s.helmEng.InstallOrUpgrade(r.Context(), cc.RestConfig, sp.Namespace, in.ReleaseName, v.ArchiveBytes, in.ValuesYAML)
	if err != nil {
		writeErr(w, 502, "helm install failed: "+err.Error())
		return
	}

	extPages, extDisplayName, err := helm.ResolveMarketExtensionPages(v.Extension, in.ReleaseName)
	if err != nil {
		writeErr(w, 422, "cannot resolve extension pages: "+err.Error())
		return
	}
	bindings := make([]store.MarketPageBinding, 0, len(extPages))
	for _, p := range extPages {
		bindings = append(bindings, store.MarketPageBinding{
			Slot:    p.Slot,
			Title:   p.Title,
			Service: p.Service,
			Port:    p.Port,
			Path:    p.Path,
		})
	}
	displayName := extDisplayName
	if displayName == "" {
		displayName = v.Name
	}

	me := identityFromCtx(r.Context())
	now := time.Now().UTC()
	inst := &store.MarketInstall{
		ID:               uuid.NewString(),
		VersionID:        v.ID,
		SourceID:         "local",
		SourceName:       "Local Market",
		ChartName:        v.Name,
		ChartVersion:     v.Version,
		DisplayName:      displayName,
		SHA256:           v.SHA256,
		ClusterID:        sp.ClusterID,
		SpaceID:          sp.ID,
		TeamID:           sp.TeamID,
		Namespace:        sp.Namespace,
		ReleaseName:      in.ReleaseName,
		ValuesYAML:       in.ValuesYAML,
		Status:           "installed",
		Extension:        v.Extension,
		Pages:            bindings,
		ExtensionEnabled: len(bindings) > 0 && in.EnableExtension,
		InstalledBy:      me.Username,
		CreatedAt:        now,
		UpdatedAt:        now,
	}

	// Upsert if re-deploying the same release in the same space.
	existing, _ := s.store.ListMarketInstalls(r.Context(), sp.ID)
	var updated bool
	for _, ex := range existing {
		if ex.ReleaseName == in.ReleaseName {
			inst.ID = ex.ID
			inst.CreatedAt = ex.CreatedAt
			if err := s.store.UpdateMarketInstall(r.Context(), inst); err != nil {
				writeErr(w, 500, "cannot update install record")
				return
			}
			updated = true
			break
		}
	}
	if !updated {
		if err := s.store.CreateMarketInstall(r.Context(), inst); err != nil {
			writeErr(w, 500, "cannot persist install record")
			return
		}
	}

	if s.eventBus != nil {
		s.eventBus.Publish(r.Context(), events.EventReleaseDeployed, rel)
	}
	s.recordMarketAction(r, "install", v, 201)
	writeJSON(w, 201, map[string]any{
		"install": inst,
		"release": rel,
	})
}

// GET /api/v1/market/installs
func (s *Server) listMarketInstalls(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	spaceID := strings.TrimSpace(r.URL.Query().Get("spaceId"))
	slot := strings.TrimSpace(r.URL.Query().Get("slot"))
	enabledOnly := r.URL.Query().Get("enabledOnly") == "true"

	list, err := s.store.ListMarketInstalls(r.Context(), spaceID)
	if err != nil {
		writeErr(w, 500, "cannot read market installs")
		return
	}
	out := make([]*store.MarketInstall, 0, len(list))
	for _, inst := range list {
		if !canAccessMarketInstall(me, inst) {
			continue
		}
		if enabledOnly && !inst.ExtensionEnabled {
			continue
		}
		if slot != "" {
			hasSlot := false
			for _, p := range inst.Pages {
				if p.Slot == slot {
					hasSlot = true
					break
				}
			}
			if !hasSlot {
				continue
			}
		}
		out = append(out, inst)
	}
	writeJSON(w, 200, map[string]any{"items": out})
}

// PUT /api/v1/market/installs/{id}
func (s *Server) updateMarketInstall(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	inst, err := s.store.GetMarketInstall(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, 404, "market install not found")
		} else {
			writeErr(w, 500, "cannot read market install")
		}
		return
	}
	if !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	var in struct {
		ExtensionEnabled *bool `json:"extensionEnabled"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if in.ExtensionEnabled != nil {
		if *in.ExtensionEnabled && len(inst.Pages) == 0 {
			writeErr(w, 400, "this installed app does not declare any extension UI pages")
			return
		}
		inst.ExtensionEnabled = *in.ExtensionEnabled
	}
	inst.UpdatedAt = time.Now().UTC()
	if err := s.store.UpdateMarketInstall(r.Context(), inst); err != nil {
		writeErr(w, 500, "cannot update market install")
		return
	}
	writeJSON(w, 200, inst)
}

// DELETE /api/v1/market/installs/{id}
func (s *Server) deleteMarketInstall(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	inst, err := s.store.GetMarketInstall(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, 404, "market install not found")
		} else {
			writeErr(w, 500, "cannot read market install")
		}
		return
	}
	if !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	skipHelm := r.URL.Query().Get("recordOnly") == "true"
	helmWarning := ""
	if !skipHelm {
		if cl, err := s.store.GetCluster(r.Context(), inst.ClusterID); err == nil {
			if cc, err := s.k8sMgr.GetClient(cl); err == nil {
				if err := s.helmEng.Uninstall(r.Context(), cc.RestConfig, inst.Namespace, inst.ReleaseName); err != nil {
					helmWarning = err.Error()
				}
			} else {
				helmWarning = err.Error()
			}
		}
	}
	if err := s.store.DeleteMarketInstall(r.Context(), inst.ID); err != nil {
		writeErr(w, 500, "cannot delete market install record")
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": true, "helmWarning": helmWarning})
}

// POST /api/v1/market/installs/{id}/ui-token
// Issues a short-lived token scoped strictly to one installed extension page so
// sandboxed iframes (without allow-same-origin) can securely call their own backend.
func (s *Server) issueMarketUIToken(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	inst, err := s.store.GetMarketInstall(r.Context(), chi.URLParam(r, "id"))
	if err != nil || !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	if !inst.ExtensionEnabled {
		writeErr(w, 403, "extension UI is disabled for this instance")
		return
	}
	var in struct {
		PageIdx int `json:"pageIdx"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if in.PageIdx < 0 || in.PageIdx >= len(inst.Pages) {
		writeErr(w, 404, "extension page not found")
		return
	}
	exp := time.Now().Add(30 * time.Minute)
	tok := signMarketUIToken(marketUITokenClaims{
		InstallID: inst.ID,
		PageIdx:   in.PageIdx,
		UserID:    me.UserID,
		Username:  me.Username,
		Role:      me.Role,
		TeamID:    me.TeamID,
		Exp:       exp.Unix(),
	})
	base := fmt.Sprintf("/api/v1/market/installs/%s/ui/%d/", url.PathEscape(inst.ID), in.PageIdx)
	writeJSON(w, 200, map[string]any{
		"token":     tok,
		"url":       base + "?kb_ui_token=" + url.QueryEscape(tok),
		"expiresAt": exp.UTC().Format(time.RFC3339),
	})
}

// handleMarketUIProxy handles BOTH authenticated console session requests AND
// opaque-origin sandboxed iframe requests carrying a valid instance-scoped kb_ui_token.
func (s *Server) handlePublicMarketUIProxy(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") == "null" {
		w.Header().Set("Access-Control-Allow-Origin", "null")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-KB-UI-Token")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	installID := chi.URLParam(r, "id")
	pageIdx, err := strconv.Atoi(chi.URLParam(r, "pageIdx"))
	if err != nil || pageIdx < 0 {
		writeErr(w, 400, "invalid extension page index")
		return
	}

	// Authenticate either via standard session/bearer OR single-instance signed UI token.
	var me *ext.Identity
	if tok := strings.TrimSpace(r.URL.Query().Get("kb_ui_token")); tok != "" {
		if claims, ok := verifyMarketUIToken(tok, installID, pageIdx); ok {
			me = &ext.Identity{
				UserID:   claims.UserID,
				Username: claims.Username,
				Role:     claims.Role,
				TeamID:   claims.TeamID,
			}
		}
	} else if tok := strings.TrimSpace(r.Header.Get("X-KB-UI-Token")); tok != "" {
		if claims, ok := verifyMarketUIToken(tok, installID, pageIdx); ok {
			me = &ext.Identity{
				UserID:   claims.UserID,
				Username: claims.Username,
				Role:     claims.Role,
				TeamID:   claims.TeamID,
			}
		}
	}
	if me == nil && s.registry != nil && s.registry.Auth != nil {
		if id, err := s.registry.Auth.AuthenticateRequest(r.Context(), r); err == nil {
			me = id
		}
	}
	if me == nil || !isAdminOrOps(me) {
		writeErr(w, 401, "unauthorized")
		return
	}
	s.serveMarketInstallUI(w, r, me, installID, pageIdx)
}

func (s *Server) proxyMarketInstallUI(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	installID := chi.URLParam(r, "id")
	pageIdx, err := strconv.Atoi(chi.URLParam(r, "pageIdx"))
	if err != nil || pageIdx < 0 {
		writeErr(w, 400, "invalid extension page index")
		return
	}
	s.serveMarketInstallUI(w, r, me, installID, pageIdx)
}

func (s *Server) serveMarketInstallUI(w http.ResponseWriter, r *http.Request, me *ext.Identity, installID string, pageIdx int) {
	inst, err := s.store.GetMarketInstall(r.Context(), installID)
	if err != nil || !canAccessMarketInstall(me, inst) {
		writeErr(w, 404, "market install not found")
		return
	}
	if !inst.ExtensionEnabled || inst.Status != "installed" {
		writeErr(w, 403, "extension UI is disabled for this instance")
		return
	}
	if pageIdx < 0 || pageIdx >= len(inst.Pages) {
		writeErr(w, 404, "extension page not found")
		return
	}
	page := inst.Pages[pageIdx]

	basePrefix := fmt.Sprintf("/api/v1/market/installs/%s/ui/%d", url.PathEscape(inst.ID), pageIdx)
	if r.URL.Path == basePrefix {
		target := basePrefix + "/"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusTemporaryRedirect)
		return
	}

	cl, err := s.store.GetCluster(r.Context(), inst.ClusterID)
	if err != nil {
		writeErr(w, 404, "target cluster not found")
		return
	}
	cc, err := s.k8sMgr.GetClient(cl)
	if err != nil {
		writeErr(w, 502, "cannot connect to target cluster")
		return
	}
	apiURL, err := url.Parse(cc.RestConfig.Host)
	if err != nil || apiURL.Host == "" {
		writeErr(w, 502, "invalid cluster API endpoint")
		return
	}
	rt, err := rest.TransportFor(cc.RestConfig)
	if err != nil {
		writeErr(w, 502, "cannot initialize cluster transport")
		return
	}

	suffix := strings.TrimPrefix(r.URL.Path, basePrefix)
	if suffix == "" {
		suffix = "/"
	}
	// Safely join declared page.Path with requested relative suffix.
	pageBase := page.Path
	if pageBase == "" {
		pageBase = "/"
	}
	upstreamSub := suffix
	if pageBase != "/" {
		if suffix == "/" {
			upstreamSub = pageBase
		} else {
			upstreamSub = strings.TrimRight(pageBase, "/") + "/" + strings.TrimLeft(suffix, "/")
		}
	}
	cleanSub := path.Clean("/" + upstreamSub)
	if strings.HasSuffix(upstreamSub, "/") && cleanSub != "/" {
		cleanSub += "/"
	}

	svcProxyPath := fmt.Sprintf("%s/api/v1/namespaces/%s/services/http:%s:%d/proxy%s",
		strings.TrimRight(apiURL.Path, "/"),
		url.PathEscape(inst.Namespace),
		url.PathEscape(page.Service),
		page.Port,
		cleanSub,
	)

	// Strip kb_ui_token before forwarding query parameters to the plugin Service.
	q := r.URL.Query()
	q.Del("kb_ui_token")
	rawQuery := q.Encode()

	proxy := &httputil.ReverseProxy{
		Transport: rt,
		Director: func(req *http.Request) {
			req.URL.Scheme = apiURL.Scheme
			req.URL.Host = apiURL.Host
			req.Host = apiURL.Host
			req.URL.Path = svcProxyPath
			req.URL.RawPath = ""
			req.URL.RawQuery = rawQuery

			// Never forward KubeBerth console credentials or cookies to third-party plugins.
			req.Header.Del("Cookie")
			req.Header.Del("Authorization")
			req.Header.Del("Proxy-Authorization")
			req.Header.Del("X-KB-UI-Token")

			// Inject trusted read-only platform context headers.
			req.Header.Set("X-KubeBerth-User", me.Username)
			req.Header.Set("X-KubeBerth-User-ID", me.UserID)
			req.Header.Set("X-KubeBerth-Role", me.Role)
			req.Header.Set("X-KubeBerth-Team-ID", inst.TeamID)
			req.Header.Set("X-KubeBerth-Space-ID", inst.SpaceID)
			req.Header.Set("X-KubeBerth-Cluster-ID", inst.ClusterID)
			req.Header.Set("X-KubeBerth-Namespace", inst.Namespace)
			req.Header.Set("X-KubeBerth-Release", inst.ReleaseName)
			req.Header.Set("X-KubeBerth-Base-Path", basePrefix)
		},
		ModifyResponse: func(resp *http.Response) error {
			// Prevent a plugin from planting cookies on the KubeBerth origin.
			resp.Header.Del("Set-Cookie")
			resp.Header.Del("X-Frame-Options")
			resp.Header.Set("X-Content-Type-Options", "nosniff")
			resp.Header.Set("Referrer-Policy", "no-referrer")
			resp.Header.Set("Cache-Control", "private, no-store")
			if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, "//") && !strings.HasPrefix(loc, basePrefix) {
				resp.Header.Set("Location", basePrefix+loc)
			}
			return nil
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, _ error) {
			writeErr(rw, http.StatusBadGateway, "extension service is unreachable; ensure the workload is running and ready")
		},
	}
	proxy.ServeHTTP(w, r)
}
