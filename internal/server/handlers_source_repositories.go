package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/store"
)

const (
	sourceRepositoriesSettingKey = "source_repositories_v1"
	sourceRepositoriesLockScope  = "kb:source-repositories"
)

type sourceRepositoryItem struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	TeamID string `json:"teamId"`
	URL    string `json:"url"`
	Branch string `json:"branch"`
}

func (s *Server) loadSourceRepositories(ctx context.Context) ([]sourceRepositoryItem, error) {
	raw, err := s.store.GetSetting(ctx, sourceRepositoriesSettingKey)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return []sourceRepositoryItem{}, nil
		}
		return nil, err
	}
	if strings.TrimSpace(raw) == "" {
		return []sourceRepositoryItem{}, nil
	}
	var items []sourceRepositoryItem
	if err := json.Unmarshal([]byte(raw), &items); err != nil {
		return nil, err
	}
	if items == nil {
		items = []sourceRepositoryItem{}
	}
	return items, nil
}

func (s *Server) saveSourceRepositories(ctx context.Context, items []sourceRepositoryItem) error {
	if items == nil {
		items = []sourceRepositoryItem{}
	}
	raw, err := json.Marshal(items)
	if err != nil {
		return err
	}
	return s.store.SaveSetting(ctx, sourceRepositoriesSettingKey, string(raw))
}

func validateSourceRepoName(raw string) (string, bool) {
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", false
		}
	}
	s := strings.TrimSpace(raw)
	if s == "" || utf8.RuneCountInString(s) > 80 {
		return "", false
	}
	return s, true
}

func (s *Server) handleListSourceRepositories(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isGlobalAdmin(me) && !isTeamLead(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	teamID := strings.TrimSpace(r.URL.Query().Get("teamId"))
	if isTeamLead(me) && teamID != "" && !me.IsLeadOf(teamID) {
		writeErr(w, http.StatusForbidden, "team lead can only view source repositories for managed teams")
		return
	}

	items, err := s.loadSourceRepositories(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to load source repositories")
		return
	}

	out := make([]sourceRepositoryItem, 0, len(items))
	for _, it := range items {
		if isTeamLead(me) && !me.IsLeadOf(it.TeamID) {
			continue
		}
		if teamID != "" && it.TeamID != teamID {
			continue
		}
		safeURL, safeBranch := store.SafeSourceRepoForDisplay(it.URL, it.Branch)
		if safeURL == "" {
			continue
		}
		out = append(out, sourceRepositoryItem{
			ID:     it.ID,
			Name:   it.Name,
			TeamID: it.TeamID,
			URL:    safeURL,
			Branch: safeBranch,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

func (s *Server) handleCreateSourceRepository(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	var req struct {
		Name   string `json:"name"`
		TeamID string `json:"teamId"`
		URL    string `json:"url"`
		Branch string `json:"branch"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024))
	if err := dec.Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}

	name, ok := validateSourceRepoName(req.Name)
	if !ok {
		writeErr(w, http.StatusBadRequest, "name is required (max 80 chars, no control characters)")
		return
	}
	teamID := strings.TrimSpace(req.TeamID)
	if teamID == "" {
		writeErr(w, http.StatusBadRequest, "teamId is required")
		return
	}
	if strings.TrimSpace(req.URL) == "" {
		writeErr(w, http.StatusBadRequest, "url is required")
		return
	}
	cleanURL, err := store.ValidateSourceRef(req.URL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	cleanBranch, err := store.ValidateSourceBranch(req.Branch)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	unlock, err := store.LockResourceOperations(r.Context(), s.store, sourceRepositoriesLockScope)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to lock source repositories")
		return
	}
	defer unlock()

	if _, err := s.store.GetTeam(r.Context(), teamID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, "team not found")
			return
		}
		writeErr(w, http.StatusInternalServerError, "failed to verify team")
		return
	}

	items, err := s.loadSourceRepositories(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to load source repositories")
		return
	}
	for _, it := range items {
		if it.TeamID != teamID {
			continue
		}
		if strings.EqualFold(it.Name, name) {
			writeErr(w, http.StatusConflict, "source repository name already exists in this team")
			return
		}
		if strings.EqualFold(it.URL, cleanURL) && it.Branch == cleanBranch {
			writeErr(w, http.StatusConflict, "source repository url and branch already exist in this team")
			return
		}
	}

	item := sourceRepositoryItem{
		ID:     "src-" + uuid.NewString(),
		Name:   name,
		TeamID: teamID,
		URL:    cleanURL,
		Branch: cleanBranch,
	}
	items = append(items, item)
	if err := s.saveSourceRepositories(r.Context(), items); err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to save source repository")
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) handleDeleteSourceRepository(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "platform admin permission required")
		return
	}
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "id is required")
		return
	}

	unlock, err := store.LockResourceOperations(r.Context(), s.store, sourceRepositoriesLockScope)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to lock source repositories")
		return
	}
	defer unlock()

	items, err := s.loadSourceRepositories(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to load source repositories")
		return
	}
	idx := -1
	for i, it := range items {
		if it.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		writeErr(w, http.StatusNotFound, "source repository not found")
		return
	}
	items = append(items[:idx], items[idx+1:]...)
	if err := s.saveSourceRepositories(r.Context(), items); err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to delete source repository")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}
