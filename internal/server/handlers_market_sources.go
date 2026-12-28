package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/helm"
)

const (
	settingMarketSources          = "market_helm_sources_json"
	settingMarketAllowSelfPublish = "market_allow_self_publish"

	marketSourceStatusUnpublished = "unpublished"
	unpublishedOfficialErrMsg     = "this Helm repository URL points to an unpublished official charts/index.yaml source (plugins/index.json is a different format); configure a custom/private Helm repository or upload a local .tgz chart instead"
)

var unpublishedBuiltinMarketSourceURLs = map[string]struct{}{
	"https://kubeberth.github.io/plugins/charts/index.yaml":               {},
	"https://cnb.cool/kubeberth/plugins/-/git/raw/main/charts/index.yaml": {},
}

func canonicalRepoIndexURL(raw string) (string, error) {
	normalized, err := helm.NormalizeRepoIndexURL(raw)
	if err != nil {
		return "", err
	}
	u, err := url.Parse(normalized)
	if err != nil {
		return "", err
	}
	u.Scheme = strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") || port == "" {
		u.Host = host
	} else {
		u.Host = host + ":" + port
	}
	u.Fragment = ""
	return u.String(), nil
}

func isUnpublishedOfficialHelmURL(raw string) bool {
	canonical, err := canonicalRepoIndexURL(raw)
	if err != nil {
		return false
	}
	_, ok := unpublishedBuiltinMarketSourceURLs[strings.ToLower(canonical)]
	return ok
}

func isUnpublishedMarketSource(src MarketSource) bool {
	return isUnpublishedOfficialHelmURL(src.URL)
}

// MarketSource represents an external Helm Chart Repository (index.yaml)
// hosted by KubeBerth official mirrors or third-party plugin authors ($0 central storage).
type MarketSource struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	URL         string    `json:"url"`
	Region      string    `json:"region"` // "global" | "cn" | "custom"
	Trust       string    `json:"trust"`  // "official" | "community" | "private"
	Enabled     bool      `json:"enabled"`
	AuthToken   string    `json:"authToken,omitempty"`
	Builtin     bool      `json:"builtin,omitempty"`
	Description string    `json:"description,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
}

type marketSourceView struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	URL           string    `json:"url"`
	Region        string    `json:"region"`
	Trust         string    `json:"trust"`
	Enabled       bool      `json:"enabled"`
	HasToken      bool      `json:"hasToken"`
	Builtin       bool      `json:"builtin,omitempty"`
	Available     bool      `json:"available"`
	Status        string    `json:"status,omitempty"`
	LegacyEnabled bool      `json:"legacyEnabled,omitempty"`
	Description   string    `json:"description,omitempty"`
	CreatedAt     time.Time `json:"createdAt"`
}

func toMarketSourceView(s MarketSource) marketSourceView {
	unpublished := isUnpublishedMarketSource(s)
	view := marketSourceView{
		ID:          s.ID,
		Name:        s.Name,
		URL:         s.URL,
		Region:      s.Region,
		Trust:       s.Trust,
		Enabled:     s.Enabled && !unpublished,
		HasToken:    strings.TrimSpace(s.AuthToken) != "",
		Builtin:     s.Builtin,
		Available:   !unpublished,
		Description: s.Description,
		CreatedAt:   s.CreatedAt,
	}
	if unpublished {
		view.Status = marketSourceStatusUnpublished
		if s.Enabled {
			view.LegacyEnabled = true
		}
	}
	return view
}

func defaultMarketSources() []MarketSource {
	return []MarketSource{
		{
			ID:          "official-global",
			Name:        "KubeBerth 官方源（国际 / GitHub Pages）",
			URL:         "https://kubeberth.github.io/plugins/charts/index.yaml",
			Region:      "global",
			Trust:       "official",
			Enabled:     false,
			Builtin:     true,
			Description: "暂未发布 charts/index.yaml。",
		},
		{
			ID:          "official-cn",
			Name:        "KubeBerth 官方国内源（CNB）",
			URL:         "https://cnb.cool/kubeberth/plugins/-/git/raw/main/charts/index.yaml",
			Region:      "cn",
			Trust:       "official",
			Enabled:     false,
			Builtin:     true,
			Description: "暂未发布 charts/index.yaml。",
		},
	}
}

func (s *Server) loadMarketSources(ctx context.Context) []MarketSource {
	raw, err := s.store.GetSetting(ctx, settingMarketSources)
	if err != nil || strings.TrimSpace(raw) == "" {
		return defaultMarketSources()
	}
	var list []MarketSource
	if err := json.Unmarshal([]byte(raw), &list); err != nil || len(list) == 0 {
		return defaultMarketSources()
	}
	return list
}

func (s *Server) saveMarketSources(ctx context.Context, list []MarketSource) error {
	raw, err := json.Marshal(list)
	if err != nil {
		return err
	}
	return s.store.SaveSetting(ctx, settingMarketSources, string(raw))
}

func (s *Server) getMarketSettings(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"allowSelfPublish": s.marketAllowSelfPublish(r.Context()),
	})
}

func (s *Server) updateMarketSettings(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "global platform admin permission required")
		return
	}
	var in struct {
		AllowSelfPublish *bool `json:"allowSelfPublish"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if in.AllowSelfPublish != nil {
		val := "false"
		if *in.AllowSelfPublish {
			val = "true"
		}
		if err := s.store.SaveSetting(r.Context(), settingMarketAllowSelfPublish, val); err != nil {
			writeErr(w, 500, "cannot save market settings")
			return
		}
	}
	writeJSON(w, 200, map[string]any{
		"allowSelfPublish": s.marketAllowSelfPublish(r.Context()),
	})
}

func (s *Server) listMarketSources(w http.ResponseWriter, r *http.Request) {
	list := s.loadMarketSources(r.Context())
	views := make([]marketSourceView, 0, len(list))
	for _, src := range list {
		views = append(views, toMarketSourceView(src))
	}
	writeJSON(w, 200, map[string]any{"items": views})
}

func (s *Server) createMarketSource(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "global platform admin permission required")
		return
	}
	var in struct {
		Name        string `json:"name"`
		URL         string `json:"url"`
		Region      string `json:"region"`
		Trust       string `json:"trust"`
		AuthToken   string `json:"authToken"`
		Description string `json:"description"`
		Enabled     *bool  `json:"enabled"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || len([]rune(name)) > 80 {
		writeErr(w, 400, "source name is required (up to 80 characters)")
		return
	}
	normalizedURL, err := canonicalRepoIndexURL(in.URL)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	region := strings.TrimSpace(in.Region)
	if region == "" {
		region = "custom"
	}
	trust := strings.TrimSpace(in.Trust)
	if trust != "community" && trust != "private" {
		trust = "community"
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	list := s.loadMarketSources(r.Context())
	for _, existing := range list {
		existingCanonical, err := canonicalRepoIndexURL(existing.URL)
		if (err == nil && existingCanonical == normalizedURL) || existing.URL == normalizedURL {
			writeErr(w, 409, "a source with this repository URL already exists")
			return
		}
	}
	if enabled && isUnpublishedOfficialHelmURL(normalizedURL) {
		writeErr(w, 409, unpublishedOfficialErrMsg)
		return
	}
	created := MarketSource{
		ID:          "src-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Name:        name,
		URL:         normalizedURL,
		Region:      region,
		Trust:       trust,
		Enabled:     enabled,
		AuthToken:   strings.TrimSpace(in.AuthToken),
		Description: strings.TrimSpace(in.Description),
		CreatedAt:   time.Now().UTC(),
	}
	list = append(list, created)
	if err := s.saveMarketSources(r.Context(), list); err != nil {
		writeErr(w, 500, "cannot save market source")
		return
	}
	writeJSON(w, 201, toMarketSourceView(created))
}

func (s *Server) updateMarketSource(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "global platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	var in struct {
		Name        *string `json:"name"`
		URL         *string `json:"url"`
		Region      *string `json:"region"`
		AuthToken   *string `json:"authToken"`
		Description *string `json:"description"`
		Enabled     *bool   `json:"enabled"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	list := s.loadMarketSources(r.Context())
	idx := -1
	for i := range list {
		if list[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		writeErr(w, 404, "market source not found")
		return
	}
	cur := list[idx]
	if in.Name != nil {
		n := strings.TrimSpace(*in.Name)
		if n == "" || len([]rune(n)) > 80 {
			writeErr(w, 400, "invalid source name")
			return
		}
		cur.Name = n
	}
	if in.URL != nil {
		u, err := canonicalRepoIndexURL(*in.URL)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		cur.URL = u
	}
	if in.Region != nil && strings.TrimSpace(*in.Region) != "" {
		cur.Region = strings.TrimSpace(*in.Region)
	}
	if in.AuthToken != nil {
		cur.AuthToken = strings.TrimSpace(*in.AuthToken)
	}
	if in.Description != nil {
		cur.Description = strings.TrimSpace(*in.Description)
	}
	if in.Enabled != nil {
		cur.Enabled = *in.Enabled
	}
	if cur.Enabled && isUnpublishedMarketSource(cur) {
		writeErr(w, 409, unpublishedOfficialErrMsg)
		return
	}
	list[idx] = cur
	if err := s.saveMarketSources(r.Context(), list); err != nil {
		writeErr(w, 500, "cannot save market source")
		return
	}
	writeJSON(w, 200, toMarketSourceView(cur))
}

func (s *Server) deleteMarketSource(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, 403, "global platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	list := s.loadMarketSources(r.Context())
	next := make([]MarketSource, 0, len(list))
	found := false
	for _, src := range list {
		if src.ID == id {
			if src.Builtin {
				writeErr(w, 400, "built-in official sources cannot be deleted; disable them instead")
				return
			}
			found = true
			continue
		}
		next = append(next, src)
	}
	if !found {
		writeErr(w, 404, "market source not found")
		return
	}
	if err := s.saveMarketSources(r.Context(), next); err != nil {
		writeErr(w, 500, "cannot save market sources")
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": true})
}

type remoteCatalogItem struct {
	SourceID    string            `json:"sourceId"`
	SourceName  string            `json:"sourceName"`
	Trust       string            `json:"trust"`
	Region      string            `json:"region"`
	Name        string            `json:"name"`
	Version     string            `json:"version"`
	AppVersion  string            `json:"appVersion,omitempty"`
	Description string            `json:"description,omitempty"`
	Home        string            `json:"home,omitempty"`
	ChartURL    string            `json:"chartUrl"`
	Digest      string            `json:"digest,omitempty"`
	Created     string            `json:"created,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

func (s *Server) listMarketSourcesCatalog(w http.ResponseWriter, r *http.Request) {
	sources := s.loadMarketSources(r.Context())
	filterSource := strings.TrimSpace(r.URL.Query().Get("sourceId"))

	var (
		mu      sync.Mutex
		wg      sync.WaitGroup
		entries = []remoteCatalogItem{}
		errs    = map[string]string{}
	)

	for _, src := range sources {
		if !src.Enabled || isUnpublishedMarketSource(src) {
			continue
		}
		if filterSource != "" && src.ID != filterSource {
			continue
		}
		wg.Add(1)
		go func(src MarketSource) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
			defer cancel()
			idx, err := helm.FetchRepoIndex(ctx, src.URL, src.AuthToken)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs[src.ID] = err.Error()
				return
			}
			for _, versions := range idx.Entries {
				for _, v := range versions {
					entries = append(entries, remoteCatalogItem{
						SourceID:    src.ID,
						SourceName:  src.Name,
						Trust:       src.Trust,
						Region:      src.Region,
						Name:        v.Name,
						Version:     v.Version,
						AppVersion:  v.AppVersion,
						Description: v.Description,
						Home:        v.Home,
						ChartURL:    v.URLs[0],
						Digest:      v.Digest,
						Created:     v.Created,
						Annotations: v.Annotations,
					})
				}
			}
		}(src)
	}
	wg.Wait()

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Name != entries[j].Name {
			return entries[i].Name < entries[j].Name
		}
		if entries[i].SourceID != entries[j].SourceID {
			return entries[i].SourceID < entries[j].SourceID
		}
		return entries[i].Version > entries[j].Version
	})

	writeJSON(w, 200, map[string]any{
		"items":  entries,
		"errors": errs,
	})
}

func (s *Server) importMarketSourceChart(w http.ResponseWriter, r *http.Request) {
	sourceID := chi.URLParam(r, "id")
	var in struct {
		Name        string `json:"name"`
		Version     string `json:"version"`
		TeamID      string `json:"teamId"`
		Visibility  string `json:"visibility"`
		AutoPublish bool   `json:"autoPublish"`
	}
	if !decodeMarketInput(w, r, &in) {
		return
	}
	if strings.TrimSpace(in.Name) == "" || strings.TrimSpace(in.Version) == "" || !validMarketVisibility(in.Visibility) {
		writeErr(w, 400, "name, version and valid visibility (team or enterprise) are required")
		return
	}
	if !canViewTeam(identityFromCtx(r.Context()), in.TeamID) {
		writeErr(w, 403, "team access denied")
		return
	}
	team, err := s.store.GetTeam(r.Context(), in.TeamID)
	if err != nil || team.ID != in.TeamID {
		writeErr(w, 404, "team not found")
		return
	}

	var src *MarketSource
	for _, candidate := range s.loadMarketSources(r.Context()) {
		if candidate.ID == sourceID {
			cp := candidate
			src = &cp
			break
		}
	}
	if src != nil && isUnpublishedMarketSource(*src) {
		writeErr(w, 409, unpublishedOfficialErrMsg)
		return
	}
	if src == nil || !src.Enabled {
		writeErr(w, 404, "enabled market source not found")
		return
	}

	idx, err := helm.FetchRepoIndex(r.Context(), src.URL, src.AuthToken)
	if err != nil {
		writeErr(w, 502, "cannot fetch repository index: "+err.Error())
		return
	}
	var matched *helm.RepoChartEntry
	for _, entry := range idx.Entries[in.Name] {
		if entry.Version == in.Version {
			cp := entry
			matched = &cp
			break
		}
	}
	if matched == nil || len(matched.URLs) == 0 {
		writeErr(w, 404, "chart version not found in source repository")
		return
	}
	data, err := helm.DownloadRepoChart(r.Context(), matched.URLs[0], src.AuthToken, matched.Digest)
	if err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	s.saveMarketPackage(w, r, in.TeamID, in.Visibility, "", data, in.AutoPublish)
}
