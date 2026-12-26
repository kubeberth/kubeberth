package store

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type memSession struct {
	memberID  string
	expiresAt time.Time
}

const DefaultSystemNS = "kubeberth-system"

type MemoryStore struct {
	mu             sync.RWMutex
	operationLocks map[string]bool
	teams          map[string]*Team
	members        map[string]*Member
	sessions       map[string]memSession
	clusters       map[string]*Cluster
	spaces         map[string]*Space
	snapshots      map[string]*SpaceSnapshot
	registries     map[string]*RegistryConfig
	builds         map[string]*BuildRecord
	tokens         map[string]*KubeconfigToken
	requests       map[string]*ResourceRequest
	charts         map[string]*ChartRecord
	marketVersions map[string]*MarketVersion
	marketInstalls map[string]*MarketInstall
	attributions   map[string]*ResourceAttribution
	plugins        map[string]*Plugin
	releaseTracks  map[string]*ReleaseTrack
	appReleases    map[string]*AppRelease
	spaceTemplates map[string]*SpaceTemplate
	teamInvites    map[string]*TeamInvite
	ssoConfig      *SSOConfig
	settings       map[string]string
	aiSkills       map[string]*AISkill
	aiMCPs         map[string]*AIMCPServer
	teamAIKits     map[string]*TeamAIKitConfig
	audits         []*AuditEvent
	auditSeq       atomic.Int64
	metrics        []*MetricPoint
	metricSeq      atomic.Int64
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		teams:          map[string]*Team{},
		members:        map[string]*Member{},
		sessions:       map[string]memSession{},
		clusters:       map[string]*Cluster{},
		spaces:         map[string]*Space{},
		snapshots:      map[string]*SpaceSnapshot{},
		registries:     map[string]*RegistryConfig{},
		builds:         map[string]*BuildRecord{},
		tokens:         map[string]*KubeconfigToken{},
		requests:       map[string]*ResourceRequest{},
		charts:         map[string]*ChartRecord{},
		marketVersions: map[string]*MarketVersion{},
		marketInstalls: map[string]*MarketInstall{},
		attributions:   map[string]*ResourceAttribution{},
		plugins:        map[string]*Plugin{},
		releaseTracks:  map[string]*ReleaseTrack{},
		appReleases:    map[string]*AppRelease{},
		spaceTemplates: map[string]*SpaceTemplate{},
		teamInvites:    map[string]*TeamInvite{},
		ssoConfig:      &SSOConfig{Provider: "disabled", DefaultTeamID: "default", AutoCreate: true},
		settings:       map[string]string{},
		aiSkills:       map[string]*AISkill{},
		aiMCPs:         map[string]*AIMCPServer{},
		teamAIKits:     map[string]*TeamAIKitConfig{},
	}
}

func (m *MemoryStore) Close() error       { return nil }
func (m *MemoryStore) DriverName() string { return "memory" }

// Teams
func (m *MemoryStore) CreateTeam(ctx context.Context, t *Team) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, ex := range m.teams {
		if ex.Name == t.Name {
			return ErrConflict
		}
	}
	now := time.Now().UTC()
	t.CreatedAt = now
	t.UpdatedAt = now
	cp := *t
	m.teams[t.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateTeam(ctx context.Context, t *Team) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.teams[t.ID]; !ok {
		return ErrNotFound
	}
	t.UpdatedAt = time.Now().UTC()
	cp := *t
	m.teams[t.ID] = &cp
	return nil
}

func (m *MemoryStore) GetTeam(ctx context.Context, id string) (*Team, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	t, ok := m.teams[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *t
	return &cp, nil
}

func (m *MemoryStore) ListTeams(ctx context.Context) ([]*Team, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Team, 0, len(m.teams))
	for _, t := range m.teams {
		cp := *t
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func createdDescLess(aTime time.Time, aID string, bTime time.Time, bID string) bool {
	if !aTime.Equal(bTime) {
		return aTime.After(bTime)
	}
	return aID > bID
}

func cloneMember(u *Member) *Member {
	cp := *u
	if len(u.Memberships) > 0 {
		cp.Memberships = append([]TeamMembership(nil), u.Memberships...)
	}
	cp.NormalizeMemberships()
	return &cp
}

func (m *MemoryStore) DeleteTeam(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.teams[id]; !ok {
		return ErrNotFound
	}
	delete(m.teams, id)
	for _, u := range m.members {
		if !u.HasTeam(id) {
			continue
		}
		filtered := make([]TeamMembership, 0, len(u.Memberships))
		for _, tm := range u.Memberships {
			if tm.TeamID != id {
				filtered = append(filtered, tm)
			}
		}
		u.Memberships = filtered
		if len(filtered) == 0 && u.TeamID == id {
			u.TeamID = ""
		}
		u.NormalizeMemberships()
	}
	return nil
}

// Members
func (m *MemoryStore) CountLoginMembers(ctx context.Context) (int, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	n := 0
	for _, u := range m.members {
		if u.CanLogin {
			n++
		}
	}
	return n, nil
}

func (m *MemoryStore) CreateMember(ctx context.Context, u *Member) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, ex := range m.members {
		if ex.Username == u.Username {
			return ErrConflict
		}
	}
	now := time.Now().UTC()
	u.CreatedAt = now
	u.UpdatedAt = now
	m.members[u.ID] = cloneMember(u)
	return nil
}

func (m *MemoryStore) UpdateMember(ctx context.Context, u *Member) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	prev, ok := m.members[u.ID]
	if !ok {
		return ErrNotFound
	}
	if u.PasswordHash == "" {
		u.PasswordHash = prev.PasswordHash
	}
	u.UpdatedAt = time.Now().UTC()
	m.members[u.ID] = cloneMember(u)
	return nil
}

func (m *MemoryStore) GetMemberByUsername(ctx context.Context, username string) (*Member, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, u := range m.members {
		if u.Username == username {
			return cloneMember(u), nil
		}
	}
	return nil, ErrNotFound
}

func (m *MemoryStore) GetMemberByID(ctx context.Context, id string) (*Member, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	u, ok := m.members[id]
	if !ok {
		return nil, ErrNotFound
	}
	return cloneMember(u), nil
}

func (m *MemoryStore) ListMembers(ctx context.Context, teamID string) ([]*Member, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Member, 0, len(m.members))
	for _, u := range m.members {
		cp := cloneMember(u)
		if teamID != "" && !cp.HasTeam(teamID) {
			continue
		}
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) ListMembersPage(ctx context.Context, limit, offset int) ([]*Member, int, error) {
	all, err := m.ListMembers(ctx, "")
	if err != nil {
		return nil, 0, err
	}
	return slicePage(all, limit, offset), len(all), nil
}

func slicePage[T any](items []T, limit, offset int) []T {
	if offset < 0 {
		offset = 0
	}
	if offset >= len(items) {
		return []T{}
	}
	if limit <= 0 {
		return items[offset:]
	}
	remaining := len(items) - offset
	if limit > remaining {
		limit = remaining
	}
	return items[offset : offset+limit]
}

func (m *MemoryStore) ListMembersByTeamIDs(ctx context.Context, teamIDs []string) ([]*Member, error) {
	if len(teamIDs) == 0 {
		return []*Member{}, nil
	}
	want := make(map[string]bool, len(teamIDs))
	for _, tid := range teamIDs {
		if tid != "" {
			want[tid] = true
		}
	}
	if len(want) == 0 {
		return []*Member{}, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Member, 0)
	for _, u := range m.members {
		cp := cloneMember(u)
		matched := false
		for tid := range want {
			if cp.HasTeam(tid) {
				matched = true
				break
			}
		}
		if matched {
			out = append(out, cp)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeleteMember(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.members[id]; !ok {
		return ErrNotFound
	}
	delete(m.members, id)
	return nil
}

func (m *MemoryStore) CreateSession(ctx context.Context, tokenHash, memberID string, expiresAt time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sessions[tokenHash] = memSession{memberID: memberID, expiresAt: expiresAt.UTC()}
	return nil
}

func (m *MemoryStore) GetMemberBySessionHash(ctx context.Context, tokenHash string) (*Member, error) {
	m.mu.RLock()
	sess, ok := m.sessions[tokenHash]
	m.mu.RUnlock()
	if !ok || time.Now().UTC().After(sess.expiresAt) {
		return nil, ErrNotFound
	}
	return m.GetMemberByID(ctx, sess.memberID)
}

func (m *MemoryStore) DeleteSession(ctx context.Context, tokenHash string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sessions, tokenHash)
	return nil
}

// Clusters
func (m *MemoryStore) CreateCluster(ctx context.Context, c *Cluster) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, ex := range m.clusters {
		if ex.Name == c.Name {
			return ErrConflict
		}
	}
	if c.PoolConfig.NodePortStart == 0 {
		c.PoolConfig = DefaultClusterPoolConfig()
	}
	now := time.Now().UTC()
	c.CreatedAt = now
	c.UpdatedAt = now
	cp := *c
	m.clusters[c.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateClusterMeta(ctx context.Context, c *Cluster) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.clusters[c.ID]; !ok {
		return ErrNotFound
	}
	c.UpdatedAt = time.Now().UTC()
	cp := *c
	m.clusters[c.ID] = &cp
	return nil
}

func (m *MemoryStore) GetCluster(ctx context.Context, id string) (*Cluster, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	c, ok := m.clusters[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *c
	return &cp, nil
}

func (m *MemoryStore) ListClusters(ctx context.Context) ([]*Cluster, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Cluster, 0, len(m.clusters))
	for _, c := range m.clusters {
		cp := *c
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeleteCluster(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.clusters[id]; !ok {
		return ErrNotFound
	}
	delete(m.clusters, id)
	return nil
}

// Spaces
func (m *MemoryStore) CreateSpace(ctx context.Context, s *Space) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, ex := range m.spaces {
		if ex.ClusterID == s.ClusterID && ex.Namespace == s.Namespace {
			return ErrConflict
		}
	}
	now := time.Now().UTC()
	s.CreatedAt = now
	s.UpdatedAt = now
	cp := *s
	m.spaces[s.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateSpace(ctx context.Context, s *Space) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.spaces[s.ID]; !ok {
		return ErrNotFound
	}
	s.UpdatedAt = time.Now().UTC()
	cp := *s
	m.spaces[s.ID] = &cp
	return nil
}

func (m *MemoryStore) GetSpace(ctx context.Context, id string) (*Space, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, ok := m.spaces[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *s
	return &cp, nil
}

func (m *MemoryStore) ListSpaces(ctx context.Context, clusterID, teamID string) ([]*Space, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Space, 0, len(m.spaces))
	for _, s := range m.spaces {
		if clusterID != "" && s.ClusterID != clusterID {
			continue
		}
		if teamID != "" && s.TeamID != teamID {
			continue
		}
		cp := *s
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) ListSpacesPage(ctx context.Context, clusterID, teamID string, limit, offset int) ([]*Space, int, error) {
	all, err := m.ListSpaces(ctx, clusterID, teamID)
	if err != nil {
		return nil, 0, err
	}
	return slicePage(all, limit, offset), len(all), nil
}

func (m *MemoryStore) DeleteSpace(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.spaces[id]; !ok {
		return ErrNotFound
	}
	delete(m.spaces, id)
	return nil
}

// Space Snapshots
func (m *MemoryStore) CreateSpaceSnapshot(ctx context.Context, snap *SpaceSnapshot) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	snap.CreatedAt = time.Now().UTC()
	cp := *snap
	m.snapshots[snap.ID] = &cp
	return nil
}

func (m *MemoryStore) GetSpaceSnapshot(ctx context.Context, id string) (*SpaceSnapshot, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, ok := m.snapshots[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *s
	return &cp, nil
}

func (m *MemoryStore) ListSpaceSnapshots(ctx context.Context, spaceID string) ([]*SpaceSnapshot, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*SpaceSnapshot, 0)
	for _, s := range m.snapshots {
		if spaceID != "" && s.SpaceID != spaceID {
			continue
		}
		cp := *s
		cp.ManifestYAML = ""
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) ListSpaceSnapshotsBySpaceIDs(ctx context.Context, spaceIDs []string) ([]*SpaceSnapshot, error) {
	if len(spaceIDs) == 0 {
		return []*SpaceSnapshot{}, nil
	}
	want := make(map[string]bool, len(spaceIDs))
	for _, sid := range spaceIDs {
		if sid != "" {
			want[sid] = true
		}
	}
	if len(want) == 0 {
		return []*SpaceSnapshot{}, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*SpaceSnapshot, 0)
	for _, s := range m.snapshots {
		if !want[s.SpaceID] {
			continue
		}
		cp := *s
		cp.ManifestYAML = ""
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeleteSpaceSnapshot(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.snapshots[id]; !ok {
		return ErrNotFound
	}
	delete(m.snapshots, id)
	return nil
}

// Container Registries
func (m *MemoryStore) CreateRegistry(ctx context.Context, reg *RegistryConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, ex := range m.registries {
		if ex.Name == reg.Name {
			return ErrConflict
		}
	}
	now := time.Now().UTC()
	reg.CreatedAt = now
	reg.UpdatedAt = now
	reg.HasAuth = reg.Username != "" || reg.Password != ""
	cp := *reg
	m.registries[reg.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateRegistry(ctx context.Context, reg *RegistryConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.registries[reg.ID]; !ok {
		return ErrNotFound
	}
	reg.UpdatedAt = time.Now().UTC()
	reg.HasAuth = reg.Username != "" || reg.Password != ""
	cp := *reg
	m.registries[reg.ID] = &cp
	return nil
}

func (m *MemoryStore) GetRegistry(ctx context.Context, id string) (*RegistryConfig, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	r, ok := m.registries[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *r
	return &cp, nil
}

func (m *MemoryStore) ListRegistries(ctx context.Context) ([]*RegistryConfig, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*RegistryConfig, 0, len(m.registries))
	for _, r := range m.registries {
		cp := *r
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeleteRegistry(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.registries[id]; !ok {
		return ErrNotFound
	}
	delete(m.registries, id)
	return nil
}

// Source Builds
func (m *MemoryStore) CreateBuild(ctx context.Context, b *BuildRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	b.CreatedAt = now
	b.UpdatedAt = now
	cp := *b
	m.builds[b.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateBuild(ctx context.Context, b *BuildRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.builds[b.ID]; !ok {
		return ErrNotFound
	}
	b.UpdatedAt = time.Now().UTC()
	cp := *b
	m.builds[b.ID] = &cp
	return nil
}

func (m *MemoryStore) GetBuild(ctx context.Context, id string) (*BuildRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	b, ok := m.builds[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *b
	return &cp, nil
}

func (m *MemoryStore) ListBuilds(ctx context.Context, spaceID string) ([]*BuildRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*BuildRecord, 0)
	for _, b := range m.builds {
		if spaceID != "" && b.SpaceID != spaceID {
			continue
		}
		cp := *b
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

// Tokens
func (m *MemoryStore) CreateKubeconfigToken(ctx context.Context, t *KubeconfigToken) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t.CreatedAt = time.Now().UTC()
	cp := *t
	m.tokens[t.ID] = &cp
	return nil
}

func (m *MemoryStore) GetKubeconfigToken(ctx context.Context, id string) (*KubeconfigToken, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	t, ok := m.tokens[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *t
	return &cp, nil
}

func (m *MemoryStore) GetKubeconfigTokenByHash(ctx context.Context, tokenHash string) (*KubeconfigToken, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, t := range m.tokens {
		if t.TokenHash == tokenHash {
			cp := *t
			return &cp, nil
		}
	}
	return nil, ErrNotFound
}

func (m *MemoryStore) ListKubeconfigTokens(ctx context.Context, memberID, spaceID string) ([]*KubeconfigToken, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*KubeconfigToken, 0, len(m.tokens))
	for _, t := range m.tokens {
		if memberID != "" && t.MemberID != memberID {
			continue
		}
		if spaceID != "" && t.SpaceID != spaceID {
			continue
		}
		cp := *t
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) ListKubeconfigTokensPage(ctx context.Context, memberID, spaceID string, limit, offset int) ([]*KubeconfigToken, int, error) {
	all, err := m.ListKubeconfigTokens(ctx, memberID, spaceID)
	if err != nil {
		return nil, 0, err
	}
	return slicePage(all, limit, offset), len(all), nil
}

func (m *MemoryStore) ListKubeconfigTokensByTeamIDs(ctx context.Context, teamIDs []string, memberID, spaceID string) ([]*KubeconfigToken, error) {
	if len(teamIDs) == 0 {
		return []*KubeconfigToken{}, nil
	}
	want := make(map[string]bool, len(teamIDs))
	for _, tid := range teamIDs {
		if tid != "" {
			want[tid] = true
		}
	}
	if len(want) == 0 {
		return []*KubeconfigToken{}, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*KubeconfigToken, 0)
	for _, t := range m.tokens {
		if !want[t.TeamID] {
			continue
		}
		if memberID != "" && t.MemberID != memberID {
			continue
		}
		if spaceID != "" && t.SpaceID != spaceID {
			continue
		}
		cp := *t
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) UpdateKubeconfigTokenPermissions(ctx context.Context, id string, perms Permissions) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tokens[id]
	if !ok {
		return ErrNotFound
	}
	if t.Revoked || t.ExpiredAt(time.Now()) {
		return ErrConflict
	}
	t.Permissions = perms
	return nil
}

func (m *MemoryStore) RevokeKubeconfigToken(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tokens[id]
	if !ok {
		return ErrNotFound
	}
	t.Revoked = true
	return nil
}

func (m *MemoryStore) TouchKubeconfigToken(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tokens[id]
	if !ok {
		return ErrNotFound
	}
	now := time.Now().UTC()
	if t.Revoked || t.ExpiredAt(now) {
		return ErrConflict
	}
	t.LastUsedAt = &now
	return nil
}

// Requests
func (m *MemoryStore) CreateResourceRequest(ctx context.Context, r *ResourceRequest) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	r.CreatedAt = now
	r.UpdatedAt = now
	if r.Status == "" {
		r.Status = "pending"
	}
	cp := *r
	m.requests[r.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateResourceRequest(ctx context.Context, r *ResourceRequest) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.requests[r.ID]; !ok {
		return ErrNotFound
	}
	r.UpdatedAt = time.Now().UTC()
	cp := *r
	m.requests[r.ID] = &cp
	return nil
}

func (m *MemoryStore) GetResourceRequest(ctx context.Context, id string) (*ResourceRequest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	r, ok := m.requests[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *r
	return &cp, nil
}

func (m *MemoryStore) ListResourceRequests(ctx context.Context, clusterID, spaceID, status string) ([]*ResourceRequest, error) {
	return m.ListResourceRequestsFiltered(ctx, clusterID, spaceID, status, "", nil, nil)
}

func (m *MemoryStore) ListResourceRequestsPage(ctx context.Context, clusterID, spaceID, status string, limit, offset int) ([]*ResourceRequest, int, error) {
	all, err := m.ListResourceRequests(ctx, clusterID, spaceID, status)
	if err != nil {
		return nil, 0, err
	}
	return slicePage(all, limit, offset), len(all), nil
}

func (m *MemoryStore) ListResourceRequestHistoryPage(ctx context.Context, clusterID, spaceID, outcome string, limit, offset int) ([]*ResourceRequest, ResourceRequestHistoryCounts, int, error) {
	all, err := m.ListResourceRequests(ctx, clusterID, spaceID, "")
	if err != nil {
		return nil, ResourceRequestHistoryCounts{}, 0, err
	}
	var counts ResourceRequestHistoryCounts
	matched := make([]*ResourceRequest, 0, len(all))
	for _, r := range all {
		if r == nil || r.Status == "pending" || r.Status == "executing" {
			continue
		}
		counts.All++
		switch r.Status {
		case "approved":
			if r.AutoApproved {
				counts.Auto++
			} else {
				counts.Approved++
			}
		case "rejected":
			counts.Rejected++
		case "expired":
			counts.Expired++
		case "failed":
			counts.Failed++
		}
		switch outcome {
		case "", "all":
			matched = append(matched, r)
		case "approved":
			if r.Status == "approved" && !r.AutoApproved {
				matched = append(matched, r)
			}
		case "auto":
			if r.Status == "approved" && r.AutoApproved {
				matched = append(matched, r)
			}
		case "rejected", "expired", "failed":
			if r.Status == outcome {
				matched = append(matched, r)
			}
		}
	}
	return slicePage(matched, limit, offset), counts, len(matched), nil
}

func (m *MemoryStore) ListResourceRequestsFiltered(ctx context.Context, clusterID, spaceID, status, memberID string, teamIDs, spaceIDs []string) ([]*ResourceRequest, error) {
	var teamSet map[string]bool
	if len(teamIDs) > 0 {
		teamSet = make(map[string]bool, len(teamIDs))
		for _, tid := range teamIDs {
			if tid != "" {
				teamSet[tid] = true
			}
		}
		if len(teamSet) == 0 {
			return []*ResourceRequest{}, nil
		}
	}
	var spaceSet map[string]bool
	if len(spaceIDs) > 0 {
		spaceSet = make(map[string]bool, len(spaceIDs))
		for _, sid := range spaceIDs {
			if sid != "" {
				spaceSet[sid] = true
			}
		}
		if len(spaceSet) == 0 {
			return []*ResourceRequest{}, nil
		}
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*ResourceRequest, 0, len(m.requests))
	for _, r := range m.requests {
		if clusterID != "" && r.ClusterID != clusterID {
			continue
		}
		if spaceID != "" && r.SpaceID != spaceID {
			continue
		}
		if status != "" && r.Status != status {
			continue
		}
		if memberID != "" && r.MemberID != memberID {
			continue
		}
		if teamSet != nil && !teamSet[r.TeamID] {
			continue
		}
		if spaceSet != nil && !spaceSet[r.SpaceID] {
			continue
		}
		cp := *r
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) DeleteResourceRequest(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.requests[id]; !ok {
		return ErrNotFound
	}
	delete(m.requests, id)
	return nil
}

// Chart Catalog
func (m *MemoryStore) CreateChartRecord(ctx context.Context, ch *ChartRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	ch.CreatedAt = time.Now().UTC()
	ch.ArchiveSize = len(ch.ArchiveBytes)
	cp := *ch
	cp.ArchiveBytes = append([]byte(nil), ch.ArchiveBytes...)
	m.charts[ch.ID] = &cp
	return nil
}

func (m *MemoryStore) GetChartRecord(ctx context.Context, id string, withArchive bool) (*ChartRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ch, ok := m.charts[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *ch
	if !withArchive {
		cp.ArchiveBytes = nil
	}
	return &cp, nil
}

func (m *MemoryStore) ListChartRecords(ctx context.Context, name string) ([]*ChartRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*ChartRecord, 0, len(m.charts))
	for _, ch := range m.charts {
		if name != "" && ch.Name != name {
			continue
		}
		cp := *ch
		cp.ArchiveBytes = nil
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeleteChartRecord(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.charts[id]; !ok {
		return ErrNotFound
	}
	delete(m.charts, id)
	return nil
}

// Attributions
func (m *MemoryStore) UpsertResourceAttribution(ctx context.Context, a *ResourceAttribution) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	key := fmt.Sprintf("%s/%s/%s/%s/%s", a.ClusterID, a.Namespace, a.APIGroup, a.Resource, a.Name)
	if prev, ok := m.attributions[key]; ok {
		prev.UpdatedByUserID = a.UpdatedByUserID
		prev.UpdatedByUser = a.UpdatedByUser
		prev.UpdatedByTokenID = a.UpdatedByTokenID
		prev.UpdatedAt = now
		return nil
	}
	if a.CreatedAt.IsZero() {
		a.CreatedAt = now
	}
	a.UpdatedAt = now
	cp := *a
	m.attributions[key] = &cp
	return nil
}

func (m *MemoryStore) DeleteResourceAttribution(ctx context.Context, clusterID, namespace, apiGroup, resource, name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := fmt.Sprintf("%s/%s/%s/%s/%s", clusterID, namespace, apiGroup, resource, name)
	delete(m.attributions, key)
	return nil
}

func (m *MemoryStore) ListResourceAttributions(ctx context.Context, clusterID, namespace, memberID string) ([]*ResourceAttribution, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []*ResourceAttribution
	for _, a := range m.attributions {
		if a.ClusterID != clusterID {
			continue
		}
		if namespace != "" && a.Namespace != namespace {
			continue
		}
		if memberID != "" && a.CreatedByUserID != memberID && a.UpdatedByUserID != memberID {
			continue
		}
		cp := *a
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

const maxAuditRetention = 1000

func filterAudits(list []*AuditEvent, f AuditFilter) []*AuditEvent {
	limit := f.Limit
	if limit <= 0 || limit > 2000 {
		limit = 200
	}
	offset := f.Offset
	if offset < 0 {
		offset = 0
	}
	out := make([]*AuditEvent, 0, min(limit, len(list)))
	matchedCount := 0
	for _, e := range list {
		if !matchAuditEvent(e, f) {
			continue
		}
		if matchedCount < offset {
			matchedCount++
			continue
		}
		out = append(out, e)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func matchAuditEvent(e *AuditEvent, f AuditFilter) bool {
	if e == nil {
		return false
	}
	if f.TokenID != "" && e.TokenID != f.TokenID {
		return false
	}
	if f.TaskID != "" && e.TaskID != f.TaskID {
		return false
	}
	if f.OnlyDenied && !e.Denied {
		return false
	}
	if f.OnlyFailed && !e.Denied && e.StatusCode < 400 {
		return false
	}
	if f.Since != nil && !e.CreatedAt.IsZero() && e.CreatedAt.Before(*f.Since) {
		return false
	}
	if f.ClusterID != "" && e.ClusterID != f.ClusterID {
		return false
	}
	if f.TeamID != "" && e.TeamID != f.TeamID {
		return false
	}
	if len(f.TeamIDs) > 0 {
		matchedTeam := false
		for _, tid := range f.TeamIDs {
			if e.TeamID == tid {
				matchedTeam = true
				break
			}
		}
		if !matchedTeam {
			return false
		}
	}
	if f.SpaceID != "" && e.SpaceID != f.SpaceID {
		return false
	}
	if f.Namespace != "" && e.Namespace != f.Namespace {
		return false
	}
	if f.MemberID != "" && e.MemberID != f.MemberID {
		return false
	}
	if uq := strings.TrimSpace(f.Username); uq != "" || len(f.Usernames) > 0 {
		matched := false
		if uq != "" && strings.Contains(strings.ToLower(e.Username), strings.ToLower(uq)) {
			matched = true
		}
		if !matched && len(f.Usernames) > 0 {
			for _, name := range f.Usernames {
				if strings.EqualFold(e.Username, name) {
					matched = true
					break
				}
			}
		}
		if !matched {
			return false
		}
	}
	if f.Verb != "" && e.Verb != f.Verb {
		return false
	}
	if len(f.Verbs) > 0 {
		matchedVerb := false
		for _, v := range f.Verbs {
			if e.Verb == v {
				matchedVerb = true
				break
			}
		}
		if !matchedVerb {
			return false
		}
	}
	if !matchesAuditSource(f.Source, e.Source) {
		return false
	}
	if f.OnlyExec && !e.IsExec {
		return false
	}
	return true
}

// Audits
func (m *MemoryStore) RecordAuditEvent(ctx context.Context, e *AuditEvent) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e.CreatedAt.IsZero() {
		e.CreatedAt = time.Now().UTC()
	}
	SanitizeAuditEvent(e)
	e.ID = m.auditSeq.Add(1)
	cp := *e
	m.audits = append([]*AuditEvent{&cp}, m.audits...)
	if len(m.audits) > maxAuditRetention {
		m.audits = m.audits[:maxAuditRetention]
	}
	return nil
}

func (m *MemoryStore) ListAuditEvents(ctx context.Context, f AuditFilter) ([]*AuditEvent, error) {
	m.mu.RLock()
	snapshot := make([]*AuditEvent, len(m.audits))
	copy(snapshot, m.audits)
	m.mu.RUnlock()
	return filterAudits(snapshot, f), nil
}

func (m *MemoryStore) CountAuditEvents(ctx context.Context, f AuditFilter) (int, error) {
	m.mu.RLock()
	snapshot := make([]*AuditEvent, len(m.audits))
	copy(snapshot, m.audits)
	m.mu.RUnlock()
	n := 0
	for _, e := range snapshot {
		if matchAuditEvent(e, f) {
			n++
		}
	}
	return n, nil
}

// Plugins
func (m *MemoryStore) CreatePlugin(ctx context.Context, p *Plugin) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	p.CreatedAt = now
	p.UpdatedAt = now
	p.HasSecret = p.SecretToken != ""
	cp := *p
	m.plugins[p.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdatePlugin(ctx context.Context, p *Plugin) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	prev, ok := m.plugins[p.ID]
	if !ok {
		return ErrNotFound
	}
	if p.SecretToken == "" {
		p.SecretToken = prev.SecretToken
		p.HasSecret = prev.HasSecret
	} else {
		p.HasSecret = true
	}
	p.UpdatedAt = time.Now().UTC()
	cp := *p
	m.plugins[p.ID] = &cp
	return nil
}

func (m *MemoryStore) GetPlugin(ctx context.Context, id string) (*Plugin, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	p, ok := m.plugins[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *p
	return &cp, nil
}

func (m *MemoryStore) ListPlugins(ctx context.Context, pluginType string) ([]*Plugin, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*Plugin, 0, len(m.plugins))
	for _, p := range m.plugins {
		if pluginType != "" && p.Type != pluginType {
			continue
		}
		cp := *p
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeletePlugin(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.plugins[id]; !ok {
		return ErrNotFound
	}
	delete(m.plugins, id)
	return nil
}

func (m *MemoryStore) RecordMetricPoint(ctx context.Context, mp *MetricPoint) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if mp.RecordedAt.IsZero() {
		mp.RecordedAt = time.Now().UTC()
	}
	cp := *mp
	cp.ID = m.metricSeq.Add(1)
	m.metrics = append(m.metrics, &cp)
	if len(m.metrics) > 500 {
		m.metrics = m.metrics[len(m.metrics)-500:]
	}
	return nil
}

func (m *MemoryStore) ListMetricPoints(ctx context.Context, clusterID string, limit int) ([]*MetricPoint, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if limit <= 0 || limit > 200 {
		limit = 24
	}
	out := make([]*MetricPoint, 0)
	for _, mp := range m.metrics {
		if mp.ClusterID == clusterID {
			cp := *mp
			out = append(out, &cp)
		}
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out, nil
}

func (m *MemoryStore) DeleteSessionsByMemberID(ctx context.Context, memberID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for k, v := range m.sessions {
		if v.memberID == memberID {
			delete(m.sessions, k)
		}
	}
	return nil
}

func (m *MemoryStore) CreateReleaseTrack(ctx context.Context, tr *ReleaseTrack) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	tr.CreatedAt, tr.UpdatedAt = now, now
	cp := *tr
	m.releaseTracks[tr.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateReleaseTrack(ctx context.Context, tr *ReleaseTrack) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.releaseTracks[tr.ID]; !ok {
		return ErrNotFound
	}
	tr.UpdatedAt = time.Now().UTC()
	cp := *tr
	m.releaseTracks[tr.ID] = &cp
	return nil
}

func (m *MemoryStore) GetReleaseTrack(ctx context.Context, id string) (*ReleaseTrack, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	tr, ok := m.releaseTracks[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *tr
	return &cp, nil
}

func (m *MemoryStore) ListReleaseTracks(ctx context.Context, teamID string) ([]*ReleaseTrack, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*ReleaseTrack, 0)
	for _, tr := range m.releaseTracks {
		if teamID != "" && tr.TeamID != teamID {
			continue
		}
		cp := *tr
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) ListReleaseTracksPage(ctx context.Context, teamID string, limit, offset int) ([]*ReleaseTrack, int, error) {
	all, err := m.ListReleaseTracks(ctx, teamID)
	if err != nil {
		return nil, 0, err
	}
	return slicePage(all, limit, offset), len(all), nil
}

func (m *MemoryStore) DeleteReleaseTrack(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.releaseTracks[id]; !ok {
		return ErrNotFound
	}
	delete(m.releaseTracks, id)
	for rid, rel := range m.appReleases {
		if rel.TrackID == id {
			delete(m.appReleases, rid)
		}
	}
	return nil
}

func (m *MemoryStore) CreateAppRelease(ctx context.Context, rel *AppRelease) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	rel.CreatedAt, rel.UpdatedAt = now, now
	cp := *rel
	m.appReleases[rel.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateAppRelease(ctx context.Context, rel *AppRelease) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	prev, ok := m.appReleases[rel.ID]
	if !ok {
		return ErrNotFound
	}
	rel.UpdatedAt = time.Now().UTC()
	cp := *rel
	if cp.ManifestYAML == "" {
		cp.ManifestYAML = prev.ManifestYAML
	}
	m.appReleases[rel.ID] = &cp
	return nil
}

func (m *MemoryStore) GetAppRelease(ctx context.Context, id string) (*AppRelease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	rel, ok := m.appReleases[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *rel
	return &cp, nil
}

func (m *MemoryStore) ListAppReleases(ctx context.Context, trackID string) ([]*AppRelease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*AppRelease, 0)
	for _, rel := range m.appReleases {
		if trackID != "" && rel.TrackID != trackID {
			continue
		}
		cp := *rel
		cp.ManifestYAML = ""
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) ListAppReleasesByTrackIDs(ctx context.Context, trackIDs []string) ([]*AppRelease, error) {
	if len(trackIDs) == 0 {
		return []*AppRelease{}, nil
	}
	want := make(map[string]bool, len(trackIDs))
	for _, tid := range trackIDs {
		if tid != "" {
			want[tid] = true
		}
	}
	if len(want) == 0 {
		return []*AppRelease{}, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*AppRelease, 0)
	for _, rel := range m.appReleases {
		if !want[rel.TrackID] {
			continue
		}
		cp := *rel
		cp.ManifestYAML = ""
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) CreateSpaceTemplate(ctx context.Context, tpl *SpaceTemplate) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	tpl.CreatedAt, tpl.UpdatedAt = now, now
	cp := *tpl
	m.spaceTemplates[tpl.ID] = &cp
	return nil
}

func (m *MemoryStore) UpdateSpaceTemplate(ctx context.Context, tpl *SpaceTemplate) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.spaceTemplates[tpl.ID]; !ok {
		return ErrNotFound
	}
	tpl.UpdatedAt = time.Now().UTC()
	cp := *tpl
	m.spaceTemplates[tpl.ID] = &cp
	return nil
}

func (m *MemoryStore) GetSpaceTemplate(ctx context.Context, id string) (*SpaceTemplate, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	tpl, ok := m.spaceTemplates[id]
	if !ok {
		return nil, ErrNotFound
	}
	cp := *tpl
	return &cp, nil
}

func (m *MemoryStore) ListSpaceTemplates(ctx context.Context, teamID string) ([]*SpaceTemplate, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*SpaceTemplate, 0)
	for _, tpl := range m.spaceTemplates {
		if teamID != "" && tpl.TeamID != "" && tpl.TeamID != teamID {
			continue
		}
		cp := *tpl
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (m *MemoryStore) DeleteSpaceTemplate(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.spaceTemplates[id]; !ok {
		return ErrNotFound
	}
	delete(m.spaceTemplates, id)
	return nil
}

func cloneTeamInvite(inv *TeamInvite) *TeamInvite {
	if inv == nil {
		return nil
	}
	cp := *inv
	if len(inv.SpaceIDs) > 0 {
		cp.SpaceIDs = append([]string(nil), inv.SpaceIDs...)
	}
	if len(inv.SpaceNames) > 0 {
		cp.SpaceNames = append([]string(nil), inv.SpaceNames...)
	}
	return &cp
}

func (m *MemoryStore) CreateTeamInvite(ctx context.Context, inv *TeamInvite) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	inv.CreatedAt = time.Now().UTC()
	m.teamInvites[inv.ID] = cloneTeamInvite(inv)
	return nil
}

func (m *MemoryStore) UpdateTeamInvite(ctx context.Context, inv *TeamInvite) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.teamInvites[inv.ID]; !ok {
		return ErrNotFound
	}
	m.teamInvites[inv.ID] = cloneTeamInvite(inv)
	return nil
}

func (m *MemoryStore) GetTeamInviteByCode(ctx context.Context, code string) (*TeamInvite, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, inv := range m.teamInvites {
		if inv.Code == code {
			return cloneTeamInvite(inv), nil
		}
	}
	return nil, ErrNotFound
}

func (m *MemoryStore) ListTeamInvites(ctx context.Context, teamID string) ([]*TeamInvite, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*TeamInvite, 0)
	for _, inv := range m.teamInvites {
		if teamID != "" && inv.TeamID != teamID {
			continue
		}
		out = append(out, cloneTeamInvite(inv))
	}
	sort.Slice(out, func(i, j int) bool { return createdDescLess(out[i].CreatedAt, out[i].ID, out[j].CreatedAt, out[j].ID) })
	return out, nil
}

func (m *MemoryStore) ListTeamInvitesPage(ctx context.Context, teamID string, limit, offset int) ([]*TeamInvite, int, error) {
	all, err := m.ListTeamInvites(ctx, teamID)
	if err != nil {
		return nil, 0, err
	}
	return slicePage(all, limit, offset), len(all), nil
}

func (m *MemoryStore) DeleteTeamInvite(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.teamInvites[id]; !ok {
		return ErrNotFound
	}
	delete(m.teamInvites, id)
	return nil
}

func (m *MemoryStore) GetSSOConfig(ctx context.Context) (*SSOConfig, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	cp := *m.ssoConfig
	return &cp, nil
}

func (m *MemoryStore) SaveSSOConfig(ctx context.Context, cfg *SSOConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := *cfg
	cp.HasSecret = cp.ClientSecret != ""
	m.ssoConfig = &cp
	return nil
}

func (m *MemoryStore) GetSetting(ctx context.Context, key string) (string, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	v, ok := m.settings[key]
	if !ok {
		return "", ErrNotFound
	}
	return v, nil
}

func (m *MemoryStore) SaveSetting(ctx context.Context, key, value string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings[key] = value
	return nil
}

// --- Team AI Kit: Skills, MCP Servers & Team Bindings ---

func cloneAISkill(sk *AISkill) *AISkill {
	cp := *sk
	if sk.Tags != nil {
		cp.Tags = append([]string(nil), sk.Tags...)
	}
	return &cp
}

func cloneAIMCPServer(srv *AIMCPServer) *AIMCPServer {
	cp := *srv
	if srv.Args != nil {
		cp.Args = append([]string(nil), srv.Args...)
	}
	if srv.EnvKeys != nil {
		cp.EnvKeys = append([]EnvKeySpec(nil), srv.EnvKeys...)
	}
	if srv.HeadersTemplate != nil {
		cp.HeadersTemplate = make(map[string]string, len(srv.HeadersTemplate))
		for k, v := range srv.HeadersTemplate {
			cp.HeadersTemplate[k] = v
		}
	}
	return &cp
}

func cloneTeamAIKitConfig(cfg *TeamAIKitConfig) *TeamAIKitConfig {
	cp := *cfg
	if cfg.SkillIDs != nil {
		cp.SkillIDs = append([]string(nil), cfg.SkillIDs...)
	}
	if cfg.MCPIDs != nil {
		cp.MCPIDs = append([]string(nil), cfg.MCPIDs...)
	}
	return &cp
}

func (m *MemoryStore) CreateAISkill(ctx context.Context, sk *AISkill) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.aiSkills[sk.ID]; exists {
		return ErrConflict
	}
	for _, ex := range m.aiSkills {
		if ex.Scope == sk.Scope && ex.TeamID == sk.TeamID && ex.Slug == sk.Slug {
			return ErrConflict
		}
	}
	now := time.Now().UTC()
	if sk.CreatedAt.IsZero() {
		sk.CreatedAt = now
	}
	sk.UpdatedAt = now
	m.aiSkills[sk.ID] = cloneAISkill(sk)
	return nil
}

func (m *MemoryStore) UpdateAISkill(ctx context.Context, sk *AISkill) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.aiSkills[sk.ID]; !ok {
		return ErrNotFound
	}
	for _, ex := range m.aiSkills {
		if ex.ID != sk.ID && ex.Scope == sk.Scope && ex.TeamID == sk.TeamID && ex.Slug == sk.Slug {
			return ErrConflict
		}
	}
	sk.UpdatedAt = time.Now().UTC()
	m.aiSkills[sk.ID] = cloneAISkill(sk)
	return nil
}

func (m *MemoryStore) GetAISkill(ctx context.Context, id string) (*AISkill, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	sk, ok := m.aiSkills[id]
	if !ok {
		return nil, ErrNotFound
	}
	return cloneAISkill(sk), nil
}

func (m *MemoryStore) ListAISkills(ctx context.Context) ([]*AISkill, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*AISkill, 0, len(m.aiSkills))
	for _, sk := range m.aiSkills {
		out = append(out, cloneAISkill(sk))
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].Slug < out[j].Slug
	})
	return out, nil
}

func (m *MemoryStore) DeleteAISkill(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.aiSkills[id]; !ok {
		return ErrNotFound
	}
	delete(m.aiSkills, id)
	return nil
}

func (m *MemoryStore) CreateAIMCPServer(ctx context.Context, srv *AIMCPServer) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.aiMCPs[srv.ID]; exists {
		return ErrConflict
	}
	for _, ex := range m.aiMCPs {
		if ex.Scope == srv.Scope && ex.TeamID == srv.TeamID && ex.Slug == srv.Slug {
			return ErrConflict
		}
	}
	now := time.Now().UTC()
	if srv.CreatedAt.IsZero() {
		srv.CreatedAt = now
	}
	srv.UpdatedAt = now
	m.aiMCPs[srv.ID] = cloneAIMCPServer(srv)
	return nil
}

func (m *MemoryStore) UpdateAIMCPServer(ctx context.Context, srv *AIMCPServer) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.aiMCPs[srv.ID]; !ok {
		return ErrNotFound
	}
	for _, ex := range m.aiMCPs {
		if ex.ID != srv.ID && ex.Scope == srv.Scope && ex.TeamID == srv.TeamID && ex.Slug == srv.Slug {
			return ErrConflict
		}
	}
	srv.UpdatedAt = time.Now().UTC()
	m.aiMCPs[srv.ID] = cloneAIMCPServer(srv)
	return nil
}

func (m *MemoryStore) GetAIMCPServer(ctx context.Context, id string) (*AIMCPServer, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	srv, ok := m.aiMCPs[id]
	if !ok {
		return nil, ErrNotFound
	}
	return cloneAIMCPServer(srv), nil
}

func (m *MemoryStore) ListAIMCPServers(ctx context.Context) ([]*AIMCPServer, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*AIMCPServer, 0, len(m.aiMCPs))
	for _, srv := range m.aiMCPs {
		out = append(out, cloneAIMCPServer(srv))
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].Slug < out[j].Slug
	})
	return out, nil
}

func (m *MemoryStore) DeleteAIMCPServer(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.aiMCPs[id]; !ok {
		return ErrNotFound
	}
	delete(m.aiMCPs, id)
	return nil
}

func (m *MemoryStore) GetTeamAIKitConfig(ctx context.Context, teamID string) (*TeamAIKitConfig, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	cfg, ok := m.teamAIKits[teamID]
	if !ok {
		return nil, ErrNotFound
	}
	return cloneTeamAIKitConfig(cfg), nil
}

func (m *MemoryStore) SaveTeamAIKitConfig(ctx context.Context, cfg *TeamAIKitConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cfg.UpdatedAt = time.Now().UTC()
	m.teamAIKits[cfg.TeamID] = cloneTeamAIKitConfig(cfg)
	return nil
}

func (m *MemoryStore) ListTeamAIKitConfigs(ctx context.Context) ([]*TeamAIKitConfig, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*TeamAIKitConfig, 0, len(m.teamAIKits))
	for _, cfg := range m.teamAIKits {
		out = append(out, cloneTeamAIKitConfig(cfg))
	}
	return out, nil
}
