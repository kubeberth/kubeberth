package ext

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/google/uuid"
	"golang.org/x/crypto/bcrypt"
)

var (
	ErrUnauthorized = errors.New("unauthorized")
	ErrInvalidCreds = errors.New("invalid username or password")
)

// LocalAuthProvider is the built-in AuthProvider backed by store.Repository.
type LocalAuthProvider struct {
	store store.Repository
}

func NewLocalAuthProvider(st store.Repository) *LocalAuthProvider {
	return &LocalAuthProvider{store: st}
}

func (p *LocalAuthProvider) Name() string { return "local" }

// EnsureDefaults bootstraps the default Team and initial admin console account on first boot.
func (p *LocalAuthProvider) EnsureDefaults(ctx context.Context, defaultUser, defaultPass string) (string, string, bool, error) {
	const defaultTeamID = "default"
	if _, err := p.store.GetTeam(ctx, defaultTeamID); err != nil {
		_ = p.store.CreateTeam(ctx, &store.Team{
			ID:              defaultTeamID,
			Name:            "默认团队",
			Description:     "系统内置默认团队，用于成员分组、资源配额管理与审批联系。",
			ApproverName:    "平台管理员",
			ApproverContact: "请在控制台联系平台管理员",
			Quota: store.ResourceQuotaSpec{
				CPULimit:     "16",
				MemoryLimit:  "32Gi",
				StorageLimit: "200Gi",
				MaxPods:      100,
			},
		})
	}

	count, err := p.store.CountLoginMembers(ctx)
	if err != nil {
		return "", "", false, err
	}
	if count > 0 {
		return "", "", false, nil
	}
	// v0.3.0: Do NOT auto-generate a random admin password when none is specified on CLI.
	// Instead, let the user register the first administrator cleanly in the Web UI (/api/v1/auth/setup).
	if strings.TrimSpace(defaultPass) == "" {
		return "", "", false, nil
	}
	if defaultUser == "" {
		defaultUser = "admin"
	}
	hash, err := HashPassword(defaultPass)
	if err != nil {
		return "", "", false, err
	}
	m := &store.Member{
		ID:           uuid.NewString(),
		Username:     defaultUser,
		DisplayName:  "平台管理员",
		TeamID:       defaultTeamID,
		Role:         "admin",
		CanLogin:     true,
		PasswordHash: hash,
	}
	if err := p.store.CreateMember(ctx, m); err != nil {
		return "", "", false, err
	}
	return defaultUser, defaultPass, true, nil
}

func (p *LocalAuthProvider) buildIdentity(ctx context.Context, m *store.Member) *Identity {
	m.NormalizeMemberships()
	ms := make([]store.TeamMembership, len(m.Memberships))
	copy(ms, m.Memberships)
	if len(ms) > 0 {
		if teams, err := p.store.ListTeams(ctx); err == nil {
			names := make(map[string]string, len(teams))
			for _, tm := range teams {
				names[tm.ID] = tm.Name
			}
			for i := range ms {
				if n := names[ms[i].TeamID]; n != "" {
					ms[i].TeamName = n
				}
			}
		}
	}
	return &Identity{
		UserID:      m.ID,
		Username:    m.Username,
		DisplayName: m.DisplayName,
		TeamID:      m.TeamID,
		Role:        m.Role,
		Memberships: ms,
	}
}

func (p *LocalAuthProvider) AuthenticateCredentials(ctx context.Context, username, password string) (*Identity, string, error) {
	m, err := p.store.GetMemberByUsername(ctx, strings.ToLower(strings.TrimSpace(username)))
	if err != nil {
		return nil, "", ErrInvalidCreds
	}
	if m.Disabled || !m.CanLogin {
		return nil, "", ErrUnauthorized
	}
	if err := bcrypt.CompareHashAndPassword([]byte(m.PasswordHash), []byte(password)); err != nil {
		return nil, "", ErrInvalidCreds
	}
	rawToken := "kbsess_" + RandomHex(24)
	if err := p.store.CreateSession(ctx, HashToken(rawToken), m.ID, time.Now().UTC().Add(7*24*time.Hour)); err != nil {
		return nil, "", fmt.Errorf("create session: %w", err)
	}
	return p.buildIdentity(ctx, m), rawToken, nil
}

func (p *LocalAuthProvider) AuthenticateRequest(ctx context.Context, r *http.Request) (*Identity, error) {
	raw := ExtractBearerToken(r)
	if raw == "" {
		if c, err := r.Cookie("kb_session"); err == nil {
			raw = c.Value
		}
	}
	if raw == "" {
		return nil, ErrUnauthorized
	}
	m, err := p.store.GetMemberBySessionHash(ctx, HashToken(raw))
	if err != nil || m.Disabled || !m.CanLogin {
		return nil, ErrUnauthorized
	}
	return p.buildIdentity(ctx, m), nil
}

func HashPassword(plain string) (string, error) {
	b, err := bcrypt.GenerateFromPassword([]byte(plain), bcrypt.DefaultCost)
	return string(b), err
}

func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func RandomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func ExtractBearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(h), "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}
