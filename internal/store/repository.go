package store

import (
	"context"
	"errors"
	"time"
)

var (
	ErrNotFound = errors.New("record not found")
	ErrConflict = errors.New("record already exists")
)

type Repository interface {
	Close() error
	DriverName() string

	// Teams
	CreateTeam(ctx context.Context, t *Team) error
	UpdateTeam(ctx context.Context, t *Team) error
	GetTeam(ctx context.Context, id string) (*Team, error)
	ListTeams(ctx context.Context) ([]*Team, error)
	DeleteTeam(ctx context.Context, id string) error

	// Members & Sessions
	CountLoginMembers(ctx context.Context) (int, error)
	CreateMember(ctx context.Context, m *Member) error
	UpdateMember(ctx context.Context, m *Member) error
	GetMemberByUsername(ctx context.Context, username string) (*Member, error)
	GetMemberByID(ctx context.Context, id string) (*Member, error)
	ListMembers(ctx context.Context, teamID string) ([]*Member, error)
	ListMembersPage(ctx context.Context, limit, offset int) ([]*Member, int, error)
	ListMembersByTeamIDs(ctx context.Context, teamIDs []string) ([]*Member, error)
	DeleteMember(ctx context.Context, id string) error
	CreateSession(ctx context.Context, tokenHash, memberID string, expiresAt time.Time) error
	GetMemberBySessionHash(ctx context.Context, tokenHash string) (*Member, error)
	DeleteSession(ctx context.Context, tokenHash string) error
	DeleteSessionsByMemberID(ctx context.Context, memberID string) error

	// Clusters
	CreateCluster(ctx context.Context, c *Cluster) error
	UpdateClusterMeta(ctx context.Context, c *Cluster) error
	GetCluster(ctx context.Context, id string) (*Cluster, error)
	ListClusters(ctx context.Context) ([]*Cluster, error)
	DeleteCluster(ctx context.Context, id string) error

	// Spaces (项目空间)
	CreateSpace(ctx context.Context, s *Space) error
	UpdateSpace(ctx context.Context, s *Space) error
	GetSpace(ctx context.Context, id string) (*Space, error)
	ListSpaces(ctx context.Context, clusterID, teamID string) ([]*Space, error)
	ListSpacesPage(ctx context.Context, clusterID, teamID string, limit, offset int) ([]*Space, int, error)
	DeleteSpace(ctx context.Context, id string) error

	// Space Snapshots (v0.2 1-click snapshot & rollback)
	CreateSpaceSnapshot(ctx context.Context, snap *SpaceSnapshot) error
	GetSpaceSnapshot(ctx context.Context, id string) (*SpaceSnapshot, error)
	ListSpaceSnapshots(ctx context.Context, spaceID string) ([]*SpaceSnapshot, error)
	ListSpaceSnapshotsBySpaceIDs(ctx context.Context, spaceIDs []string) ([]*SpaceSnapshot, error)
	DeleteSpaceSnapshot(ctx context.Context, id string) error

	// Container Registries (v0.2)
	CreateRegistry(ctx context.Context, reg *RegistryConfig) error
	UpdateRegistry(ctx context.Context, reg *RegistryConfig) error
	GetRegistry(ctx context.Context, id string) (*RegistryConfig, error)
	ListRegistries(ctx context.Context) ([]*RegistryConfig, error)
	DeleteRegistry(ctx context.Context, id string) error

	// Source Builds (v0.2 in-cluster Kaniko/BuildKit Jobs)
	CreateBuild(ctx context.Context, b *BuildRecord) error
	UpdateBuild(ctx context.Context, b *BuildRecord) error
	GetBuild(ctx context.Context, id string) (*BuildRecord, error)
	ListBuilds(ctx context.Context, spaceID string) ([]*BuildRecord, error)

	// Kubeconfig Tokens
	CreateKubeconfigToken(ctx context.Context, t *KubeconfigToken) error
	GetKubeconfigToken(ctx context.Context, id string) (*KubeconfigToken, error)
	GetKubeconfigTokenByHash(ctx context.Context, tokenHash string) (*KubeconfigToken, error)
	ListKubeconfigTokens(ctx context.Context, memberID, spaceID string) ([]*KubeconfigToken, error)
	ListKubeconfigTokensPage(ctx context.Context, memberID, spaceID string, limit, offset int) ([]*KubeconfigToken, int, error)
	ListKubeconfigTokensByTeamIDs(ctx context.Context, teamIDs []string, memberID, spaceID string) ([]*KubeconfigToken, error)
	UpdateKubeconfigTokenPermissions(ctx context.Context, id string, perms Permissions) error
	ReplaceKubeconfigToken(ctx context.Context, previous, next *KubeconfigToken) error
	RevokeKubeconfigToken(ctx context.Context, id string) error
	TouchKubeconfigToken(ctx context.Context, id string) error

	// Resource Requests (Tri-color AI OpenAPI -> Auto/Manual Approval)
	CreateResourceRequest(ctx context.Context, r *ResourceRequest) error
	UpdateResourceRequest(ctx context.Context, r *ResourceRequest) error
	GetResourceRequest(ctx context.Context, id string) (*ResourceRequest, error)
	ListResourceRequests(ctx context.Context, clusterID, spaceID, status string) ([]*ResourceRequest, error)
	ListResourceRequestsPage(ctx context.Context, clusterID, spaceID, status string, limit, offset int) ([]*ResourceRequest, int, error)
	ListResourceRequestHistoryPage(ctx context.Context, clusterID, spaceID, outcome string, limit, offset int) ([]*ResourceRequest, ResourceRequestHistoryCounts, int, error)
	ListResourceRequestsFiltered(ctx context.Context, clusterID, spaceID, status, memberID string, teamIDs, spaceIDs []string) ([]*ResourceRequest, error)
	DeleteResourceRequest(ctx context.Context, id string) error

	// Chart Catalog (Optional Delivery Plugin foundation)
	CreateChartRecord(ctx context.Context, ch *ChartRecord) error
	GetChartRecord(ctx context.Context, id string, withArchive bool) (*ChartRecord, error)
	ListChartRecords(ctx context.Context, name string) ([]*ChartRecord, error)
	DeleteChartRecord(ctx context.Context, id string) error

	// Private market versions are separate from the legacy Chart catalog.
	CreateMarketVersion(ctx context.Context, v *MarketVersion) error
	ListMarketVersions(ctx context.Context) ([]*MarketVersion, error)
	GetMarketVersion(ctx context.Context, id string, withArchive bool) (*MarketVersion, error)
	UpdateMarketVersion(ctx context.Context, v *MarketVersion, expectedRevision int) error

	// Installed market app / extension instances and UI slot bindings.
	CreateMarketInstall(ctx context.Context, inst *MarketInstall) error
	GetMarketInstall(ctx context.Context, id string) (*MarketInstall, error)
	ListMarketInstalls(ctx context.Context, spaceID string) ([]*MarketInstall, error)
	UpdateMarketInstall(ctx context.Context, inst *MarketInstall) error
	DeleteMarketInstall(ctx context.Context, id string) error

	// Resource Attributions
	UpsertResourceAttribution(ctx context.Context, a *ResourceAttribution) error
	DeleteResourceAttribution(ctx context.Context, clusterID, namespace, apiGroup, resource, name string) error
	ListResourceAttributions(ctx context.Context, clusterID, namespace, memberID string) ([]*ResourceAttribution, error)

	// Audit Events (Unlimited persistent audit log in SQLite/PG/MySQL)
	RecordAuditEvent(ctx context.Context, e *AuditEvent) error
	ListAuditEvents(ctx context.Context, f AuditFilter) ([]*AuditEvent, error)
	CountAuditEvents(ctx context.Context, f AuditFilter) (int, error)

	// Plugins
	CreatePlugin(ctx context.Context, p *Plugin) error
	UpdatePlugin(ctx context.Context, p *Plugin) error
	GetPlugin(ctx context.Context, id string) (*Plugin, error)
	ListPlugins(ctx context.Context, pluginType string) ([]*Plugin, error)
	DeletePlugin(ctx context.Context, id string) error

	// Real Metrics Time-Series Snapshots
	RecordMetricPoint(ctx context.Context, mp *MetricPoint) error
	ListMetricPoints(ctx context.Context, clusterID string, limit int) ([]*MetricPoint, error)

	// v0.3 Module A: Release Tracks & Immutable App Releases
	CreateReleaseTrack(ctx context.Context, tr *ReleaseTrack) error
	UpdateReleaseTrack(ctx context.Context, tr *ReleaseTrack) error
	GetReleaseTrack(ctx context.Context, id string) (*ReleaseTrack, error)
	ListReleaseTracks(ctx context.Context, teamID string) ([]*ReleaseTrack, error)
	ListReleaseTracksPage(ctx context.Context, teamID string, limit, offset int) ([]*ReleaseTrack, int, error)
	DeleteReleaseTrack(ctx context.Context, id string) error

	CreateAppRelease(ctx context.Context, rel *AppRelease) error
	UpdateAppRelease(ctx context.Context, rel *AppRelease) error
	GetAppRelease(ctx context.Context, id string) (*AppRelease, error)
	ListAppReleases(ctx context.Context, trackID string) ([]*AppRelease, error)
	ListAppReleasesByTrackIDs(ctx context.Context, trackIDs []string) ([]*AppRelease, error)

	// v0.3 Module B: Space Templates, Team Invites & SSO Config
	CreateSpaceTemplate(ctx context.Context, tpl *SpaceTemplate) error
	UpdateSpaceTemplate(ctx context.Context, tpl *SpaceTemplate) error
	GetSpaceTemplate(ctx context.Context, id string) (*SpaceTemplate, error)
	ListSpaceTemplates(ctx context.Context, teamID string) ([]*SpaceTemplate, error)
	DeleteSpaceTemplate(ctx context.Context, id string) error

	CreateTeamInvite(ctx context.Context, inv *TeamInvite) error
	UpdateTeamInvite(ctx context.Context, inv *TeamInvite) error
	GetTeamInviteByCode(ctx context.Context, code string) (*TeamInvite, error)
	ListTeamInvites(ctx context.Context, teamID string) ([]*TeamInvite, error)
	ListTeamInvitesPage(ctx context.Context, teamID string, limit, offset int) ([]*TeamInvite, int, error)
	DeleteTeamInvite(ctx context.Context, id string) error

	GetSSOConfig(ctx context.Context) (*SSOConfig, error)
	SaveSSOConfig(ctx context.Context, cfg *SSOConfig) error

	// Key-Value Platform Settings (e.g. Plugin Catalog Source, encrypted when secret)
	GetSetting(ctx context.Context, key string) (string, error)
	SaveSetting(ctx context.Context, key, value string) error

	// Team AI Kit: Skill Market, MCP Catalog & Team Bundle Bindings
	CreateAISkill(ctx context.Context, sk *AISkill) error
	UpdateAISkill(ctx context.Context, sk *AISkill) error
	GetAISkill(ctx context.Context, id string) (*AISkill, error)
	ListAISkills(ctx context.Context) ([]*AISkill, error)
	DeleteAISkill(ctx context.Context, id string) error

	CreateAIMCPServer(ctx context.Context, srv *AIMCPServer) error
	UpdateAIMCPServer(ctx context.Context, srv *AIMCPServer) error
	GetAIMCPServer(ctx context.Context, id string) (*AIMCPServer, error)
	ListAIMCPServers(ctx context.Context) ([]*AIMCPServer, error)
	DeleteAIMCPServer(ctx context.Context, id string) error

	GetTeamAIKitConfig(ctx context.Context, teamID string) (*TeamAIKitConfig, error)
	SaveTeamAIKitConfig(ctx context.Context, cfg *TeamAIKitConfig) error
	ListTeamAIKitConfigs(ctx context.Context) ([]*TeamAIKitConfig, error)
}
