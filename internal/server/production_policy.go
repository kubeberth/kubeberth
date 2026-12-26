package server

import (
	"context"
	"fmt"
	"github.com/go-chi/chi/v5"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func canViewTeam(me *ext.Identity, teamID string) bool {
	return isGlobalAdmin(me) || (me != nil && me.IsLeadOf(teamID))
}

func validEnvironment(env string) bool {
	env = strings.TrimSpace(env)
	if env == "" {
		return true
	}
	if utf8.RuneCountInString(env) > 24 {
		return false
	}
	for _, r := range env {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '-' && r != '_' && r != '.' {
			return false
		}
	}
	return true
}

// Make an explicit distinction between the release destination, environment,
// and the independent, manually configured direct-write lock.
func (s *Server) protected(ctx context.Context, sp *store.Space) (bool, error) {
	c, err := s.store.GetCluster(ctx, sp.ClusterID)
	if err != nil {
		return false, err
	}
	reasons, err := store.ProductionReasons(ctx, s.store, c, sp)
	return len(reasons) > 0, err
}

func (s *Server) checkTrackSpaces(ctx context.Context, tr *store.ReleaseTrack) error {
	if tr.DevSpaceID == "" || tr.TeamID == "" {
		return fmt.Errorf("development space and team are required")
	}
	if tr.ProdSpaceID != "" && tr.RequireTestPass && tr.TestSpaceID == "" {
		return fmt.Errorf("select a test space when test verification is required")
	}
	used := map[string]bool{}
	for _, id := range []string{tr.DevSpaceID, tr.TestSpaceID, tr.ProdSpaceID} {
		if id == "" {
			continue
		}
		if used[id] {
			return fmt.Errorf("release stages must use different spaces")
		}
		used[id] = true
		sp, err := s.store.GetSpace(ctx, id)
		if err != nil || sp.TeamID != tr.TeamID {
			return fmt.Errorf("all release spaces must belong to the selected team")
		}
		if id != tr.ProdSpaceID {
			prod, err := s.protected(ctx, sp)
			if err != nil || prod || sp.Frozen {
				return fmt.Errorf("a protected or locked space cannot be a development or test target")
			}
		} else if sp.Sleeping {
			return fmt.Errorf("wake the production target before binding it")
		}
	}
	return nil
}

func (s *Server) requireNormalSpace(w http.ResponseWriter, r *http.Request, sp *store.Space) bool {
	if !canViewTeam(identityFromCtx(r.Context()), sp.TeamID) {
		writeErr(w, http.StatusForbidden, "space access denied")
		return false
	}
	prod, err := s.protected(r.Context(), sp)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "cannot verify space protection")
		return false
	}
	if prod || sp.Frozen {
		writeErr(w, http.StatusConflict, "protected or locked space: use production application management")
		return false
	}
	return true
}

func (s *Server) manageSpaceEnvironment(w http.ResponseWriter, r *http.Request, sp *store.Space, newEnv, autoSleep *string, teamID string) bool {
	me := identityFromCtx(r.Context())
	if !canViewTeam(me, sp.TeamID) || (isTeamLead(me) && teamID != "" && !me.IsLeadOf(teamID)) {
		writeErr(w, 403, "space access denied")
		return false
	}
	if newEnv == nil && autoSleep == nil && teamID == "" && isGlobalAdmin(me) {
		return true
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, 503, "cannot verify cluster environment")
		return false
	}
	reasons, err := store.ProductionReasons(r.Context(), s.store, c, sp)
	if err != nil {
		writeErr(w, 503, "cannot verify space protection")
		return false
	}
	if len(reasons) > 0 && (!isGlobalAdmin(me) || (teamID != "" && teamID != sp.TeamID)) {
		writeErr(w, 403, "production space policy is managed by administrators and operations")
		return false
	}
	if newEnv != nil {
		env := strings.ToLower(strings.TrimSpace(*newEnv))
		if !validEnvironment(env) {
			writeErr(w, 400, "invalid environment")
			return false
		}
		if env != sp.Environment && (store.ProductionEnv(env) || store.ProductionEnv(sp.Environment)) && !isGlobalAdmin(me) {
			writeErr(w, 403, "production classification requires administrator or operations role")
			return false
		}
		sp.Environment = env
	}
	if len(reasons) > 0 || store.ProductionEnv(sp.Environment) {
		if autoSleep != nil && strings.TrimSpace(*autoSleep) != "" {
			writeErr(w, 409, "production spaces cannot be scheduled to sleep")
			return false
		}
		sp.AutoSleepSchedule = ""
	}
	return true
}

// Space access is checked after route parameters are available. Never infer
// authorization from the currently selected team or a client-supplied space.
func (s *Server) requireSpaceAccess(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sp, err := s.store.GetSpace(r.Context(), chi.URLParam(r, "id"))
		if err != nil {
			writeErr(w, 404, "space not found")
			return
		}
		me := identityFromCtx(r.Context())
		if !canViewTeam(me, sp.TeamID) && !(r.Method == http.MethodGet && me.UserID != "" && sp.OwnerMemberID == me.UserID) {
			writeErr(w, 403, "space access denied")
			return
		}
		if r.Method != http.MethodGet {
			protected, err := s.protected(r.Context(), sp)
			if err != nil {
				writeErr(w, 503, "cannot determine space protection")
				return
			}
			if protected && !isGlobalAdmin(me) {
				writeErr(w, 403, "use a production change request for this team")
				return
			}
			if protected && (strings.HasSuffix(r.URL.Path, "/builds") || strings.HasSuffix(r.URL.Path, "/volumes") || r.Method == http.MethodDelete && chi.URLParam(r, "snapId") != "") {
				writeErr(w, 409, "use the production console or an approved resource request")
				return
			}
			if snapID := chi.URLParam(r, "snapId"); snapID != "" {
				snap, err := s.store.GetSpaceSnapshot(r.Context(), snapID)
				if err != nil || snap.SpaceID != sp.ID || snap.ClusterID != sp.ClusterID || snap.Namespace != sp.Namespace {
					writeErr(w, 404, "snapshot not found")
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) checkGrant(w http.ResponseWriter, r *http.Request, sp *store.Space, member *store.Member, perms store.Permissions) bool {
	me := identityFromCtx(r.Context())
	memberInTeam := member.Role == "admin" || member.Role == "ops" || member.HasTeam(sp.TeamID)
	if member.Disabled || !memberInTeam || (!canViewTeam(me, sp.TeamID) && (me.UserID != member.ID || !me.HasTeam(sp.TeamID))) {
		writeErr(w, 403, "member and space must belong to the authorized team")
		return false
	}
	prod, err := s.protected(r.Context(), sp)
	if err != nil {
		writeErr(w, 503, "cannot determine space protection")
		return false
	}
	if prod && (!isGlobalAdmin(me) || perms.AllowWrite || perms.AllowDelete || perms.AllowExec || perms.AllowSecrets || perms.AllowPortForward) {
		writeErr(w, 403, "production grants require an administrator and the read-only preset")
		return false
	}
	return true
}

func (s *Server) canReadNamespace(r *http.Request, clusterID, ns string) bool {
	me := identityFromCtx(r.Context())
	if isGlobalAdmin(me) {
		return true
	}
	if ns == "" || me == nil || len(me.AccessibleTeamIDs()) == 0 {
		return false
	}
	spaces, err := s.store.ListSpaces(r.Context(), clusterID, "")
	if err != nil {
		return false
	}
	for _, sp := range spaces {
		if sp.Namespace == ns && (canViewTeam(me, sp.TeamID) || (me.UserID != "" && sp.OwnerMemberID == me.UserID && me.HasTeam(sp.TeamID))) {
			return true
		}
	}
	return false
}
