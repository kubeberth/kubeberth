package server_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/server"
	"github.com/kubeberth/kubeberth/internal/store"
	_ "modernc.org/sqlite"
)

type queryCountingRepo struct {
	store.Repository
	calls atomic.Int64
}

func (c *queryCountingRepo) reset()       { c.calls.Store(0) }
func (c *queryCountingRepo) count() int64 { return c.calls.Load() }
func (c *queryCountingRepo) bump()        { c.calls.Add(1) }

func (c *queryCountingRepo) GetTeam(ctx context.Context, id string) (*store.Team, error) {
	c.bump()
	return c.Repository.GetTeam(ctx, id)
}
func (c *queryCountingRepo) ListTeams(ctx context.Context) ([]*store.Team, error) {
	c.bump()
	return c.Repository.ListTeams(ctx)
}
func (c *queryCountingRepo) CountLoginMembers(ctx context.Context) (int, error) {
	c.bump()
	return c.Repository.CountLoginMembers(ctx)
}
func (c *queryCountingRepo) GetMemberByUsername(ctx context.Context, username string) (*store.Member, error) {
	c.bump()
	return c.Repository.GetMemberByUsername(ctx, username)
}
func (c *queryCountingRepo) GetMemberByID(ctx context.Context, id string) (*store.Member, error) {
	c.bump()
	return c.Repository.GetMemberByID(ctx, id)
}
func (c *queryCountingRepo) ListMembers(ctx context.Context, teamID string) ([]*store.Member, error) {
	c.bump()
	return c.Repository.ListMembers(ctx, teamID)
}
func (c *queryCountingRepo) ListMembersPage(ctx context.Context, limit, offset int) ([]*store.Member, int, error) {
	c.bump()
	return c.Repository.ListMembersPage(ctx, limit, offset)
}
func (c *queryCountingRepo) ListMembersByTeamIDs(ctx context.Context, teamIDs []string) ([]*store.Member, error) {
	c.bump()
	return c.Repository.ListMembersByTeamIDs(ctx, teamIDs)
}
func (c *queryCountingRepo) GetMemberBySessionHash(ctx context.Context, tokenHash string) (*store.Member, error) {
	c.bump()
	return c.Repository.GetMemberBySessionHash(ctx, tokenHash)
}
func (c *queryCountingRepo) GetCluster(ctx context.Context, id string) (*store.Cluster, error) {
	c.bump()
	return c.Repository.GetCluster(ctx, id)
}
func (c *queryCountingRepo) ListClusters(ctx context.Context) ([]*store.Cluster, error) {
	c.bump()
	return c.Repository.ListClusters(ctx)
}
func (c *queryCountingRepo) GetSpace(ctx context.Context, id string) (*store.Space, error) {
	c.bump()
	return c.Repository.GetSpace(ctx, id)
}
func (c *queryCountingRepo) ListSpaces(ctx context.Context, clusterID, teamID string) ([]*store.Space, error) {
	c.bump()
	return c.Repository.ListSpaces(ctx, clusterID, teamID)
}
func (c *queryCountingRepo) ListSpacesPage(ctx context.Context, clusterID, teamID string, limit, offset int) ([]*store.Space, int, error) {
	c.bump()
	return c.Repository.ListSpacesPage(ctx, clusterID, teamID, limit, offset)
}
func (c *queryCountingRepo) GetSpaceSnapshot(ctx context.Context, id string) (*store.SpaceSnapshot, error) {
	c.bump()
	return c.Repository.GetSpaceSnapshot(ctx, id)
}
func (c *queryCountingRepo) ListSpaceSnapshots(ctx context.Context, spaceID string) ([]*store.SpaceSnapshot, error) {
	c.bump()
	return c.Repository.ListSpaceSnapshots(ctx, spaceID)
}
func (c *queryCountingRepo) ListSpaceSnapshotsBySpaceIDs(ctx context.Context, spaceIDs []string) ([]*store.SpaceSnapshot, error) {
	c.bump()
	return c.Repository.ListSpaceSnapshotsBySpaceIDs(ctx, spaceIDs)
}
func (c *queryCountingRepo) GetRegistry(ctx context.Context, id string) (*store.RegistryConfig, error) {
	c.bump()
	return c.Repository.GetRegistry(ctx, id)
}
func (c *queryCountingRepo) ListRegistries(ctx context.Context) ([]*store.RegistryConfig, error) {
	c.bump()
	return c.Repository.ListRegistries(ctx)
}
func (c *queryCountingRepo) GetBuild(ctx context.Context, id string) (*store.BuildRecord, error) {
	c.bump()
	return c.Repository.GetBuild(ctx, id)
}
func (c *queryCountingRepo) ListBuilds(ctx context.Context, spaceID string) ([]*store.BuildRecord, error) {
	c.bump()
	return c.Repository.ListBuilds(ctx, spaceID)
}
func (c *queryCountingRepo) GetKubeconfigToken(ctx context.Context, id string) (*store.KubeconfigToken, error) {
	c.bump()
	return c.Repository.GetKubeconfigToken(ctx, id)
}
func (c *queryCountingRepo) GetKubeconfigTokenByHash(ctx context.Context, tokenHash string) (*store.KubeconfigToken, error) {
	c.bump()
	return c.Repository.GetKubeconfigTokenByHash(ctx, tokenHash)
}
func (c *queryCountingRepo) ListKubeconfigTokens(ctx context.Context, memberID, spaceID string) ([]*store.KubeconfigToken, error) {
	c.bump()
	return c.Repository.ListKubeconfigTokens(ctx, memberID, spaceID)
}
func (c *queryCountingRepo) ListKubeconfigTokensPage(ctx context.Context, memberID, spaceID string, limit, offset int) ([]*store.KubeconfigToken, int, error) {
	c.bump()
	return c.Repository.ListKubeconfigTokensPage(ctx, memberID, spaceID, limit, offset)
}
func (c *queryCountingRepo) ListKubeconfigTokensByTeamIDs(ctx context.Context, teamIDs []string, memberID, spaceID string) ([]*store.KubeconfigToken, error) {
	c.bump()
	return c.Repository.ListKubeconfigTokensByTeamIDs(ctx, teamIDs, memberID, spaceID)
}
func (c *queryCountingRepo) GetResourceRequest(ctx context.Context, id string) (*store.ResourceRequest, error) {
	c.bump()
	return c.Repository.GetResourceRequest(ctx, id)
}
func (c *queryCountingRepo) ListResourceRequests(ctx context.Context, clusterID, spaceID, status string) ([]*store.ResourceRequest, error) {
	c.bump()
	return c.Repository.ListResourceRequests(ctx, clusterID, spaceID, status)
}
func (c *queryCountingRepo) ListResourceRequestsPage(ctx context.Context, clusterID, spaceID, status string, limit, offset int) ([]*store.ResourceRequest, int, error) {
	c.bump()
	return c.Repository.ListResourceRequestsPage(ctx, clusterID, spaceID, status, limit, offset)
}
func (c *queryCountingRepo) ListResourceRequestHistoryPage(ctx context.Context, clusterID, spaceID, outcome string, limit, offset int) ([]*store.ResourceRequest, store.ResourceRequestHistoryCounts, int, error) {
	c.bump()
	return c.Repository.ListResourceRequestHistoryPage(ctx, clusterID, spaceID, outcome, limit, offset)
}
func (c *queryCountingRepo) ListResourceRequestsFiltered(ctx context.Context, clusterID, spaceID, status, memberID string, teamIDs, spaceIDs []string) ([]*store.ResourceRequest, error) {
	c.bump()
	return c.Repository.ListResourceRequestsFiltered(ctx, clusterID, spaceID, status, memberID, teamIDs, spaceIDs)
}
func (c *queryCountingRepo) ListChartRecords(ctx context.Context, name string) ([]*store.ChartRecord, error) {
	c.bump()
	return c.Repository.ListChartRecords(ctx, name)
}
func (c *queryCountingRepo) ListMarketVersions(ctx context.Context) ([]*store.MarketVersion, error) {
	c.bump()
	return c.Repository.ListMarketVersions(ctx)
}
func (c *queryCountingRepo) ListMarketInstalls(ctx context.Context, spaceID string) ([]*store.MarketInstall, error) {
	c.bump()
	return c.Repository.ListMarketInstalls(ctx, spaceID)
}
func (c *queryCountingRepo) ListResourceAttributions(ctx context.Context, clusterID, namespace, memberID string) ([]*store.ResourceAttribution, error) {
	c.bump()
	return c.Repository.ListResourceAttributions(ctx, clusterID, namespace, memberID)
}
func (c *queryCountingRepo) ListAuditEvents(ctx context.Context, f store.AuditFilter) ([]*store.AuditEvent, error) {
	c.bump()
	return c.Repository.ListAuditEvents(ctx, f)
}
func (c *queryCountingRepo) CountAuditEvents(ctx context.Context, f store.AuditFilter) (int, error) {
	c.bump()
	return c.Repository.CountAuditEvents(ctx, f)
}
func (c *queryCountingRepo) ListPlugins(ctx context.Context, pluginType string) ([]*store.Plugin, error) {
	c.bump()
	return c.Repository.ListPlugins(ctx, pluginType)
}
func (c *queryCountingRepo) ListMetricPoints(ctx context.Context, clusterID string, limit int) ([]*store.MetricPoint, error) {
	c.bump()
	return c.Repository.ListMetricPoints(ctx, clusterID, limit)
}
func (c *queryCountingRepo) GetReleaseTrack(ctx context.Context, id string) (*store.ReleaseTrack, error) {
	c.bump()
	return c.Repository.GetReleaseTrack(ctx, id)
}
func (c *queryCountingRepo) ListReleaseTracks(ctx context.Context, teamID string) ([]*store.ReleaseTrack, error) {
	c.bump()
	return c.Repository.ListReleaseTracks(ctx, teamID)
}
func (c *queryCountingRepo) ListReleaseTracksPage(ctx context.Context, teamID string, limit, offset int) ([]*store.ReleaseTrack, int, error) {
	c.bump()
	return c.Repository.ListReleaseTracksPage(ctx, teamID, limit, offset)
}
func (c *queryCountingRepo) GetAppRelease(ctx context.Context, id string) (*store.AppRelease, error) {
	c.bump()
	return c.Repository.GetAppRelease(ctx, id)
}
func (c *queryCountingRepo) ListAppReleases(ctx context.Context, trackID string) ([]*store.AppRelease, error) {
	c.bump()
	return c.Repository.ListAppReleases(ctx, trackID)
}
func (c *queryCountingRepo) ListAppReleasesByTrackIDs(ctx context.Context, trackIDs []string) ([]*store.AppRelease, error) {
	c.bump()
	return c.Repository.ListAppReleasesByTrackIDs(ctx, trackIDs)
}
func (c *queryCountingRepo) ListSpaceTemplates(ctx context.Context, teamID string) ([]*store.SpaceTemplate, error) {
	c.bump()
	return c.Repository.ListSpaceTemplates(ctx, teamID)
}
func (c *queryCountingRepo) ListTeamInvites(ctx context.Context, teamID string) ([]*store.TeamInvite, error) {
	c.bump()
	return c.Repository.ListTeamInvites(ctx, teamID)
}
func (c *queryCountingRepo) ListTeamInvitesPage(ctx context.Context, teamID string, limit, offset int) ([]*store.TeamInvite, int, error) {
	c.bump()
	return c.Repository.ListTeamInvitesPage(ctx, teamID, limit, offset)
}
func (c *queryCountingRepo) GetSSOConfig(ctx context.Context) (*store.SSOConfig, error) {
	c.bump()
	return c.Repository.GetSSOConfig(ctx)
}
func (c *queryCountingRepo) GetSetting(ctx context.Context, key string) (string, error) {
	c.bump()
	return c.Repository.GetSetting(ctx, key)
}
func (c *queryCountingRepo) ListAISkills(ctx context.Context) ([]*store.AISkill, error) {
	c.bump()
	return c.Repository.ListAISkills(ctx)
}
func (c *queryCountingRepo) ListAIMCPServers(ctx context.Context) ([]*store.AIMCPServer, error) {
	c.bump()
	return c.Repository.ListAIMCPServers(ctx)
}
func (c *queryCountingRepo) GetTeamAIKitConfig(ctx context.Context, teamID string) (*store.TeamAIKitConfig, error) {
	c.bump()
	return c.Repository.GetTeamAIKitConfig(ctx, teamID)
}
func (c *queryCountingRepo) ListTeamAIKitConfigs(ctx context.Context) ([]*store.TeamAIKitConfig, error) {
	c.bump()
	return c.Repository.ListTeamAIKitConfigs(ctx)
}

type benchScaleSpec struct {
	Name        string `json:"name"`
	Teams       int    `json:"teams"`
	Members     int    `json:"members"`
	Spaces      int    `json:"spaces"`
	Tracks      int    `json:"tracks"`
	RelPerTrack int    `json:"relPerTrack"`
	Tokens      int    `json:"tokens"`
	Requests    int    `json:"requests"`
	Invites     int    `json:"invites"`
	Audits      int    `json:"audits"`
	Metrics     int    `json:"metrics"`
	Samples     int    `json:"samples"`
}

type benchScenarioMetric struct {
	Name       string  `json:"name"`
	Role       string  `json:"role"`
	Path       string  `json:"path"`
	Status     int     `json:"status"`
	Samples    int     `json:"samples"`
	ItemCount  int     `json:"itemCount"`
	RespBytes  int     `json:"respBytes"`
	StoreCalls int64   `json:"storeCalls"`
	MinMs      float64 `json:"minMs"`
	P50Ms      float64 `json:"p50Ms"`
	P95Ms      float64 `json:"p95Ms"`
	P99Ms      float64 `json:"p99Ms"`
	MaxMs      float64 `json:"maxMs"`
	MeanMs     float64 `json:"meanMs"`
}

type benchTierReport struct {
	Tier              benchScaleSpec        `json:"tier"`
	SeedMs            float64               `json:"seedMs"`
	DBBytes           int64                 `json:"dbBytes"`
	Scenarios         []benchScenarioMetric `json:"scenarios"`
	WorkbenchSumP50Ms float64               `json:"workbenchSumP50Ms"`
	WorkbenchSumP95Ms float64               `json:"workbenchSumP95Ms"`
	WorkbenchSumCalls int64                 `json:"workbenchSumCalls"`
	WorkbenchSumBytes int                   `json:"workbenchSumBytes"`
}

type benchFullReport struct {
	Phase       string            `json:"phase"`
	GeneratedAt string            `json:"generatedAt"`
	GoVersion   string            `json:"goVersion"`
	GOMAXPROCS  int               `json:"gomaxprocs"`
	Tiers       []benchTierReport `json:"tiers"`
}

type seededBenchHandles struct {
	adminTok          string
	leadTok           string
	memberTok         string
	targetTeamID      string
	otherTeamID       string
	targetSpaceID     string
	targetProdSpaceID string
	targetTrackID     string
	otherTrackID      string
	targetTaskID      string
	targetTokenID     string
}

func mustBenchJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func seedBenchSQLite(tb testing.TB, dbPath string, spec benchScaleSpec) seededBenchHandles {
	tb.Helper()
	initSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		tb.Fatalf("init sqlite: %v", err)
	}
	ctx := context.Background()
	if err := store.EnsureBuiltinAISkills(ctx, initSt); err != nil {
		tb.Fatalf("ensure builtin skills: %v", err)
	}
	_ = initSt.Close()

	rawDB, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		tb.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()

	tx, err := rawDB.Begin()
	if err != nil {
		tb.Fatalf("begin tx: %v", err)
	}
	baseNow := time.Now().UTC().Truncate(time.Second)

	cl := &store.Cluster{
		ID:          "host",
		Name:        "host-cluster",
		Env:         "dev",
		Description: "synthetic benchmark cluster",
		PoolConfig:  store.DefaultClusterPoolConfig(),
		Status:      "connected",
		CreatedAt:   baseNow.Add(-72 * time.Hour),
		UpdatedAt:   baseNow.Add(-72 * time.Hour),
	}
	if _, err := tx.Exec(`INSERT INTO kb_clusters (id, name, kubeconfig_raw, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		cl.ID, cl.Name, "", mustBenchJSON(cl), cl.CreatedAt.Format(time.RFC3339Nano), cl.UpdatedAt.Format(time.RFC3339Nano)); err != nil {
		tb.Fatalf("seed cluster: %v", err)
	}

	stmtTeam, _ := tx.Prepare(`INSERT INTO kb_teams (id, name, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
	stmtKit, _ := tx.Prepare(`INSERT INTO kb_team_ai_kits (team_id, payload, updated_at) VALUES (?, ?, ?)`)
	defaultSkills := store.DefaultTeamSkillIDs()
	for i := 0; i < spec.Teams; i++ {
		tid := fmt.Sprintf("team-%03d", i)
		ts := baseNow.Add(-time.Duration(spec.Teams-i) * time.Minute)
		tm := &store.Team{
			ID:              tid,
			Name:            fmt.Sprintf("Team %03d", i),
			Description:     fmt.Sprintf("Synthetic engineering team %03d", i),
			ApproverName:    fmt.Sprintf("Lead %03d", i),
			ApproverContact: fmt.Sprintf("@lead-%03d", i),
			Quota:           store.ResourceQuotaSpec{CPULimit: "32", MemoryLimit: "64Gi", StorageLimit: "500Gi", MaxPods: 200, MaxSpaces: 20},
			CreatedAt:       ts,
			UpdatedAt:       ts,
		}
		if _, err := stmtTeam.Exec(tm.ID, tm.Name, mustBenchJSON(tm), ts.Format(time.RFC3339Nano), ts.Format(time.RFC3339Nano)); err != nil {
			tb.Fatalf("seed team %d: %v", i, err)
		}
		if i%2 == 0 {
			kit := &store.TeamAIKitConfig{
				TeamID:            tid,
				SkillIDs:          defaultSkills,
				MCPIDs:            []string{},
				IncludeBuiltinMCP: true,
				UpdatedAt:         ts,
			}
			if _, err := stmtKit.Exec(tid, mustBenchJSON(kit), ts.Format(time.RFC3339Nano)); err != nil {
				tb.Fatalf("seed kit %d: %v", i, err)
			}
		}
	}
	_ = stmtTeam.Close()
	_ = stmtKit.Close()

	h := seededBenchHandles{
		targetTeamID: "team-000",
		otherTeamID:  "team-001",
		adminTok:     "perf-session-admin-token",
		leadTok:      "perf-session-lead-token",
		memberTok:    "perf-session-member-token",
		targetTaskID: "task-perf-target-01",
	}

	stmtMem, _ := tx.Prepare(`INSERT INTO kb_members (id, username, team_id, can_login, password_hash, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
	adminMem := &store.Member{
		ID: "mem-admin", Username: "admin", DisplayName: "Platform Admin", TeamID: h.targetTeamID, Role: "admin",
		CanLogin: true, CreatedAt: baseNow.Add(-48 * time.Hour), UpdatedAt: baseNow.Add(-48 * time.Hour),
	}
	adminMem.NormalizeMemberships()
	_, _ = stmtMem.Exec(adminMem.ID, adminMem.Username, adminMem.TeamID, 1, "synthetic-hash", mustBenchJSON(adminMem), adminMem.CreatedAt.Format(time.RFC3339Nano), adminMem.UpdatedAt.Format(time.RFC3339Nano))

	leadMem := &store.Member{
		ID: "mem-lead-0", Username: "lead-0", DisplayName: "Team Zero Lead", TeamID: h.targetTeamID, Role: "lead",
		Memberships: []store.TeamMembership{{TeamID: h.targetTeamID, Role: "lead"}},
		CanLogin:    true, CreatedAt: baseNow.Add(-47 * time.Hour), UpdatedAt: baseNow.Add(-47 * time.Hour),
	}
	leadMem.NormalizeMemberships()
	_, _ = stmtMem.Exec(leadMem.ID, leadMem.Username, leadMem.TeamID, 1, "synthetic-hash", mustBenchJSON(leadMem), leadMem.CreatedAt.Format(time.RFC3339Nano), leadMem.UpdatedAt.Format(time.RFC3339Nano))

	devMem := &store.Member{
		ID: "mem-dev-0", Username: "dev-0", DisplayName: "Developer Zero", TeamID: h.targetTeamID, Role: "dev",
		Memberships: []store.TeamMembership{{TeamID: h.targetTeamID, Role: "dev"}},
		CanLogin:    true, CreatedAt: baseNow.Add(-46 * time.Hour), UpdatedAt: baseNow.Add(-46 * time.Hour),
	}
	devMem.NormalizeMemberships()
	_, _ = stmtMem.Exec(devMem.ID, devMem.Username, devMem.TeamID, 1, "synthetic-hash", mustBenchJSON(devMem), devMem.CreatedAt.Format(time.RFC3339Nano), devMem.UpdatedAt.Format(time.RFC3339Nano))

	for i := 3; i < spec.Members; i++ {
		tid := fmt.Sprintf("team-%03d", i%spec.Teams)
		ts := baseNow.Add(-time.Duration(spec.Members-i) * time.Second)
		role := "dev"
		if i < spec.Teams+3 {
			role = "lead"
		}
		m := &store.Member{
			ID: fmt.Sprintf("mem-%05d", i), Username: fmt.Sprintf("user-%05d", i), DisplayName: fmt.Sprintf("User %05d", i),
			TeamID: tid, Role: role, Memberships: []store.TeamMembership{{TeamID: tid, Role: role}},
			CanLogin: false, CreatedAt: ts, UpdatedAt: ts,
		}
		if i%7 == 0 && spec.Teams > 1 {
			secondTeam := fmt.Sprintf("team-%03d", (i+1)%spec.Teams)
			m.Memberships = append(m.Memberships, store.TeamMembership{TeamID: secondTeam, Role: "dev"})
		}
		m.NormalizeMemberships()
		_, _ = stmtMem.Exec(m.ID, m.Username, m.TeamID, 0, "", mustBenchJSON(m), ts.Format(time.RFC3339Nano), ts.Format(time.RFC3339Nano))
	}
	_ = stmtMem.Close()

	exp := baseNow.Add(24 * time.Hour).Format(time.RFC3339Nano)
	for _, sPair := range [][2]string{{h.adminTok, adminMem.ID}, {h.leadTok, leadMem.ID}, {h.memberTok, devMem.ID}} {
		_, _ = tx.Exec(`INSERT INTO kb_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)`, ext.HashToken(sPair[0]), sPair[1], exp)
	}

	stmtSpace, _ := tx.Prepare(`INSERT INTO kb_spaces (id, cluster_id, team_id, namespace, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	devSpacesByTeam := make([]string, spec.Teams)
	prodSpacesByTeam := make([]string, spec.Teams)
	for i := 0; i < spec.Spaces; i++ {
		tIdx := i % spec.Teams
		tid := fmt.Sprintf("team-%03d", tIdx)
		env := "dev"
		if i/spec.Teams == 1 {
			env = "prod"
		} else if i/spec.Teams == 2 {
			env = "test"
		}
		sid := fmt.Sprintf("sp-%04d", i)
		ns := fmt.Sprintf("kb-t%03d-%s-%04d", tIdx, env, i)
		ts := baseNow.Add(-time.Duration(spec.Spaces-i) * time.Minute)
		owner := adminMem.ID
		ownerUser := adminMem.Username
		if i == 0 {
			owner = devMem.ID
			ownerUser = devMem.Username
		}
		sp := &store.Space{
			ID: sid, ClusterID: cl.ID, TeamID: tid, Name: fmt.Sprintf("Space %04d (%s)", i, env),
			Namespace: ns, Environment: env, Description: "Synthetic benchmark space",
			Quota:         store.ResourceQuotaSpec{CPULimit: "2", MemoryLimit: "4Gi", StorageLimit: "20Gi", MaxPods: 20},
			Guardrails:    store.DefaultSpaceGuardrails(),
			Frozen:        env == "prod",
			OwnerMemberID: owner, OwnerUsername: ownerUser,
			CreatedAt: ts, UpdatedAt: ts,
		}
		if devSpacesByTeam[tIdx] == "" && env == "dev" {
			devSpacesByTeam[tIdx] = sid
		}
		if prodSpacesByTeam[tIdx] == "" && env == "prod" {
			prodSpacesByTeam[tIdx] = sid
		}
		_, _ = stmtSpace.Exec(sp.ID, sp.ClusterID, sp.TeamID, sp.Namespace, mustBenchJSON(sp), ts.Format(time.RFC3339Nano), ts.Format(time.RFC3339Nano))
	}
	_ = stmtSpace.Close()
	h.targetSpaceID = devSpacesByTeam[0]
	h.targetProdSpaceID = prodSpacesByTeam[0]
	if h.targetProdSpaceID == "" {
		h.targetProdSpaceID = h.targetSpaceID
	}

	stmtSnap, _ := tx.Prepare(`INSERT INTO kb_space_snapshots (id, space_id, payload, manifest_yaml, created_at) VALUES (?, ?, ?, ?, ?)`)
	stmtTrack, _ := tx.Prepare(`INSERT INTO kb_release_tracks (id, team_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
	stmtRel, _ := tx.Prepare(`INSERT INTO kb_app_releases (id, track_id, payload, manifest_yaml, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)

	sampleManifest := strings.Repeat("apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\nspec:\n  replicas: 2\n", 20)
	for i := 0; i < spec.Tracks; i++ {
		tIdx := i % spec.Teams
		tid := fmt.Sprintf("team-%03d", tIdx)
		devSp := devSpacesByTeam[tIdx]
		prodSp := prodSpacesByTeam[tIdx]
		trID := fmt.Sprintf("trk-%04d", i)
		if i == 0 {
			h.targetTrackID = trID
		} else if i == 1 {
			h.otherTrackID = trID
		}
		ts := baseNow.Add(-time.Duration(spec.Tracks-i) * time.Minute)
		tr := &store.ReleaseTrack{
			ID: trID, Name: fmt.Sprintf("App Track %04d", i), Description: "Synthetic release track",
			TeamID: tid, DevSpaceID: devSp, ProdSpaceID: prodSp,
			RequireTestPass: true, AutoFreezeProd: true, CreatedBy: "admin", CreatedAt: ts, UpdatedAt: ts,
		}
		_, _ = stmtTrack.Exec(tr.ID, tr.TeamID, mustBenchJSON(tr), ts.Format(time.RFC3339Nano), ts.Format(time.RFC3339Nano))
		snapID := fmt.Sprintf("snap-%04d", i)
		if prodSp != "" {
			sn := &store.SpaceSnapshot{
				ID: snapID, SpaceID: prodSp, ClusterID: cl.ID, Namespace: fmt.Sprintf("kb-t%03d-prod", tIdx),
				Label: "pre-release", ResourceCount: 3, CreatedBy: "admin", CreatedAt: ts,
			}
			_, _ = stmtSnap.Exec(sn.ID, sn.SpaceID, mustBenchJSON(sn), sampleManifest, ts.Format(time.RFC3339Nano))
		}
		for rIdx := 0; rIdx < spec.RelPerTrack; rIdx++ {
			relTS := baseNow.Add(-time.Duration((spec.RelPerTrack-rIdx)*60+i) * time.Second)
			prodStatus := "pending"
			stage := "dev"
			preSnap := ""
			var prodAt *time.Time
			if rIdx == spec.RelPerTrack-1 {
				prodStatus = "deployed"
				stage = "prod"
				preSnap = snapID
				tcopy := relTS
				prodAt = &tcopy
			} else if rIdx%3 == 0 {
				stage = "test"
			}
			rel := &store.AppRelease{
				ID: fmt.Sprintf("rel-%04d-%04d", i, rIdx), TrackID: trID, TrackName: tr.Name, TeamID: tid,
				Version: fmt.Sprintf("v1.0.%d", rIdx), Notes: "Synthetic release build",
				Images: []string{"registry.local/app:v1"}, CurrentStage: stage, TestStatus: "passed",
				ProdStatus: prodStatus, ProdDeployedAt: prodAt, ProdPreSnapshotID: preSnap,
				CreatedBy: "admin", CreatedAt: relTS, UpdatedAt: relTS,
			}
			_, _ = stmtRel.Exec(rel.ID, rel.TrackID, mustBenchJSON(rel), sampleManifest, relTS.Format(time.RFC3339Nano), relTS.Format(time.RFC3339Nano))
		}
	}
	_ = stmtSnap.Close()
	_ = stmtTrack.Close()
	_ = stmtRel.Close()

	stmtTok, _ := tx.Prepare(`INSERT INTO kb_tokens (id, token_hash, member_id, space_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
	for i := 0; i < spec.Tokens; i++ {
		tIdx := i % spec.Teams
		tid := fmt.Sprintf("team-%03d", tIdx)
		spID := fmt.Sprintf("sp-%04d", i%spec.Spaces)
		memID := devMem.ID
		uname := devMem.Username
		if i >= 5 {
			memIdx := 3 + (i % max(1, spec.Members-3))
			memID = fmt.Sprintf("mem-%05d", memIdx)
			uname = fmt.Sprintf("user-%05d", memIdx)
		}
		ts := baseNow.Add(-time.Duration(spec.Tokens-i) * time.Second)
		tokID := fmt.Sprintf("tok-%05d", i)
		if i == 0 {
			h.targetTokenID = tokID
			spID = h.targetSpaceID
			tid = h.targetTeamID
		}
		tok := &store.KubeconfigToken{
			ID: tokID, Name: fmt.Sprintf("cursor-%05d", i), MemberID: memID, Username: uname, DisplayName: uname,
			TeamID: tid, ClusterID: cl.ID, SpaceID: spID, Namespace: fmt.Sprintf("kb-t%03d-dev", tIdx),
			Permissions: store.PermissionsFromPreset("deploy"), TokenPrefix: "kb_syn", Revoked: i%10 == 9, CreatedAt: ts,
		}
		_, _ = stmtTok.Exec(tok.ID, fmt.Sprintf("hash-%05d", i), tok.MemberID, tok.SpaceID, mustBenchJSON(tok), ts.Format(time.RFC3339Nano))
	}
	_ = stmtTok.Close()

	stmtReq, _ := tx.Prepare(`INSERT INTO kb_requests (id, cluster_id, space_id, status, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	for i := 0; i < spec.Requests; i++ {
		tIdx := i % spec.Teams
		tid := fmt.Sprintf("team-%03d", tIdx)
		spID := fmt.Sprintf("sp-%04d", i%spec.Spaces)
		status := "approved"
		if i%10 == 0 {
			status = "pending"
		} else if i%10 == 1 {
			status = "rejected"
		}
		memID := fmt.Sprintf("mem-%05d", 3+(i%max(1, spec.Members-3)))
		uname := fmt.Sprintf("user-%05d", 3+(i%max(1, spec.Members-3)))
		if i < 5 {
			memID = devMem.ID
			uname = devMem.Username
			tid = h.targetTeamID
			spID = h.targetSpaceID
		}
		ts := baseNow.Add(-time.Duration(spec.Requests-i) * time.Second)
		reqObj := &store.ResourceRequest{
			ID: fmt.Sprintf("req-%05d", i), Type: "storage", Status: status, ClusterID: cl.ID, ClusterName: cl.Name,
			TeamID: tid, SpaceID: spID, Namespace: fmt.Sprintf("kb-t%03d-dev", tIdx),
			MemberID: memID, Username: uname, Reason: "Synthetic approval record",
			VolumeName: fmt.Sprintf("data-%05d", i), Size: "10Gi", RiskTier: "yellow",
			CreatedAt: ts, UpdatedAt: ts,
		}
		_, _ = stmtReq.Exec(reqObj.ID, reqObj.ClusterID, reqObj.SpaceID, reqObj.Status, mustBenchJSON(reqObj), ts.Format(time.RFC3339Nano), ts.Format(time.RFC3339Nano))
	}
	_ = stmtReq.Close()

	stmtInv, _ := tx.Prepare(`INSERT INTO kb_team_invites (id, code, team_id, payload, created_at) VALUES (?, ?, ?, ?, ?)`)
	for i := 0; i < spec.Invites; i++ {
		tid := fmt.Sprintf("team-%03d", i%spec.Teams)
		ts := baseNow.Add(-time.Duration(spec.Invites-i) * time.Minute)
		inv := &store.TeamInvite{
			ID: fmt.Sprintf("inv-%04d", i), Code: fmt.Sprintf("CODE%04d", i), TeamID: tid,
			Role: "dev", MaxUses: 50, CreatedBy: "admin", CreatedAt: ts,
		}
		_, _ = stmtInv.Exec(inv.ID, inv.Code, inv.TeamID, mustBenchJSON(inv), ts.Format(time.RFC3339Nano))
	}
	_ = stmtInv.Close()

	stmtAud, _ := tx.Prepare(`INSERT INTO kb_audit_events (cluster_id, team_id, space_id, namespace, member_id, username, verb, is_exec, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	for i := 0; i < spec.Audits; i++ {
		tIdx := i % spec.Teams
		tid := fmt.Sprintf("team-%03d", tIdx)
		spID := fmt.Sprintf("sp-%04d", i%spec.Spaces)
		var ts time.Time
		if i < (spec.Audits*7)/10 {
			ts = baseNow.Add(-25*time.Hour - time.Duration(spec.Audits-i)*time.Second)
		} else {
			ts = baseNow.Add(-time.Duration(spec.Audits-i) * time.Second)
		}
		denied := i%20 == 0
		statusCode := 200
		if denied {
			statusCode = 403
		} else if i%25 == 1 {
			statusCode = 500
		}
		source := "k8s-proxy"
		if i%2 == 0 {
			source = "mcp"
		} else if i%5 == 0 {
			source = "console"
		}
		taskID := ""
		tokID := fmt.Sprintf("tok-%05d", i%spec.Tokens)
		if i >= spec.Audits-20 && i%4 == 0 {
			taskID = h.targetTaskID
			tokID = h.targetTokenID
			spID = h.targetSpaceID
			tid = h.targetTeamID
		}
		ev := &store.AuditEvent{
			Source: source, TaskID: taskID, ClusterID: cl.ID, TeamID: tid, SpaceID: spID,
			MemberID: devMem.ID, Username: fmt.Sprintf("user-%05d", 3+(i%max(1, spec.Members-3))),
			TokenID: tokID, TokenName: "cursor-dev", Verb: "create", Resource: "deployments",
			Namespace: fmt.Sprintf("kb-t%03d-dev", tIdx), Name: fmt.Sprintf("svc-%04d", i%500),
			StatusCode: statusCode, DurationMs: 12, Denied: denied, Detail: "synthetic audit record", CreatedAt: ts,
		}
		_, _ = stmtAud.Exec(ev.ClusterID, ev.TeamID, ev.SpaceID, ev.Namespace, ev.MemberID, ev.Username, ev.Verb, 0, mustBenchJSON(ev), ts.Format(time.RFC3339Nano))
	}
	_ = stmtAud.Close()

	stmtMP, _ := tx.Prepare(`INSERT INTO kb_metric_points (cluster_id, space_count, running_pods, total_pods, storage_bytes, cpu_milli, pending_count, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
	for i := 0; i < spec.Metrics; i++ {
		ts := baseNow.Add(-time.Duration(spec.Metrics-i) * 2 * time.Minute)
		_, _ = stmtMP.Exec("host", spec.Spaces, 50, 50, 1024*1024*1024, 500, 10, ts.Format(time.RFC3339Nano))
	}
	_ = stmtMP.Close()

	if err := tx.Commit(); err != nil {
		tb.Fatalf("commit seed tx: %v", err)
	}
	return h
}

func benchPercentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

func benchCountItems(body []byte) int {
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		return -1
	}
	if arr, ok := m["items"].([]any); ok {
		return len(arr)
	}
	if arr, ok := m["teams"].([]any); ok {
		return len(arr)
	}
	if arr, ok := m["events"].([]any); ok {
		return len(arr)
	}
	return -1
}

// TestListQueryCountPaginationAndAuthRegression always runs in `go test ./...`
// to guard against N+1 query regressions, pagination/total drift, empty/error states,
// and cross-tenant authorization leaks.
func TestListQueryCountPaginationAndAuthRegression(t *testing.T) {
	spec := benchScaleSpec{
		Name: "REG", Teams: 20, Members: 60, Spaces: 40, Tracks: 20, RelPerTrack: 15,
		Tokens: 60, Requests: 60, Invites: 30, Audits: 200, Metrics: 24, Samples: 1,
	}
	dbPath := filepath.Join(t.TempDir(), "regression.db")
	h := seedBenchSQLite(t, dbPath, spec)

	sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlSt.Close()

	counted := &queryCountingRepo{Repository: sqlSt}
	srv := server.New(server.Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, counted, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(counted)))
	handler := srv.Handler()

	doGet := func(tok, path string) (int, []byte, int64) {
		counted.reset()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec.Code, rec.Body.Bytes(), counted.count()
	}

	// 1. N+1 query count regression guards
	code, body, calls := doGet(h.adminTok, "/api/v1/release-tracks")
	if code != 200 {
		t.Fatalf("release-tracks status=%d body=%s", code, string(body))
	}
	if calls > 10 {
		t.Fatalf("release-tracks N+1 regression: expected <=10 store calls for 20 tracks, got %d", calls)
	}
	var trackListResp struct {
		Items []struct {
			ID                string              `json:"id"`
			ReleaseTotal      int                 `json:"releaseTotal"`
			ReleasesHasMore   bool                `json:"releasesHasMore"`
			LatestRelease     *store.AppRelease   `json:"latestRelease"`
			ActiveProdRelease *store.AppRelease   `json:"activeProdRelease"`
			Releases          []*store.AppRelease `json:"releases"`
		} `json:"items"`
		Total   int  `json:"total"`
		HasMore bool `json:"hasMore"`
	}
	if err := json.Unmarshal(body, &trackListResp); err != nil {
		t.Fatalf("parse tracks: %v", err)
	}
	if trackListResp.Total != 20 || len(trackListResp.Items) != 20 {
		t.Fatalf("expected 20 tracks total & items, got total=%d items=%d", trackListResp.Total, len(trackListResp.Items))
	}
	if trackListResp.Items[0].ReleaseTotal != 15 || len(trackListResp.Items[0].Releases) != 15 {
		t.Fatalf("expected backward-compatible full 15 releases when releaseLimit omitted, got total=%d len=%d", trackListResp.Items[0].ReleaseTotal, len(trackListResp.Items[0].Releases))
	}

	// 2. Release tracks on-demand releaseLimit=0 and releaseLimit=3 + track pagination + per-track releases endpoint
	code, body, calls = doGet(h.adminTok, "/api/v1/release-tracks?limit=5&offset=0&releaseLimit=0")
	if code != 200 || calls > 10 {
		t.Fatalf("release-tracks summary status=%d calls=%d", code, calls)
	}
	var sumResp struct {
		Items []struct {
			ID                string              `json:"id"`
			ReleaseTotal      int                 `json:"releaseTotal"`
			ReleasesHasMore   bool                `json:"releasesHasMore"`
			LatestRelease     *store.AppRelease   `json:"latestRelease"`
			ActiveProdRelease *store.AppRelease   `json:"activeProdRelease"`
			Releases          []*store.AppRelease `json:"releases"`
		} `json:"items"`
		Total   int  `json:"total"`
		Limit   int  `json:"limit"`
		Offset  int  `json:"offset"`
		HasMore bool `json:"hasMore"`
	}
	_ = json.Unmarshal(body, &sumResp)
	if sumResp.Total != 20 || len(sumResp.Items) != 5 || !sumResp.HasMore || sumResp.Limit != 5 || sumResp.Offset != 0 {
		t.Fatalf("unexpected release-tracks pagination: total=%d len=%d hasMore=%v", sumResp.Total, len(sumResp.Items), sumResp.HasMore)
	}
	if len(sumResp.Items[0].Releases) != 0 || sumResp.Items[0].ReleaseTotal != 15 || !sumResp.Items[0].ReleasesHasMore || sumResp.Items[0].ActiveProdRelease == nil || sumResp.Items[0].LatestRelease == nil {
		t.Fatalf("releaseLimit=0 summary fields incomplete: %+v", sumResp.Items[0])
	}

	// Per-track release history pagination
	code, body, _ = doGet(h.adminTok, "/api/v1/release-tracks/"+h.targetTrackID+"/releases?page=1&pageSize=6")
	if code != 200 {
		t.Fatalf("track releases page1 status=%d body=%s", code, string(body))
	}
	var relPage1 struct {
		Items   []store.AppRelease `json:"items"`
		Total   int                `json:"total"`
		HasMore bool               `json:"hasMore"`
	}
	_ = json.Unmarshal(body, &relPage1)
	if relPage1.Total != 15 || len(relPage1.Items) != 6 || !relPage1.HasMore {
		t.Fatalf("unexpected track releases page1: total=%d len=%d hasMore=%v", relPage1.Total, len(relPage1.Items), relPage1.HasMore)
	}
	code, body, _ = doGet(h.adminTok, "/api/v1/release-tracks/"+h.targetTrackID+"/releases?offset=12&limit=6")
	var relPage3 struct {
		Items   []store.AppRelease `json:"items"`
		Total   int                `json:"total"`
		HasMore bool               `json:"hasMore"`
	}
	_ = json.Unmarshal(body, &relPage3)
	if code != 200 || relPage3.Total != 15 || len(relPage3.Items) != 3 || relPage3.HasMore {
		t.Fatalf("unexpected track releases page3: code=%d total=%d len=%d hasMore=%v", code, relPage3.Total, len(relPage3.Items), relPage3.HasMore)
	}

	// 3. Team AI-Kit batch resolution (was 4*20+3 = 83 calls; must be <= 8)
	code, _, calls = doGet(h.adminTok, "/api/v1/ai-kit/teams")
	if code != 200 || calls > 8 {
		t.Fatalf("ai-kit/teams N+1 regression: status=%d calls=%d (expected <=8)", code, calls)
	}

	// 4. Portal me bounded store calls
	code, _, calls = doGet(h.memberTok, "/api/v1/portal/me")
	if code != 200 || calls > 13 {
		t.Fatalf("portal/me regression: status=%d calls=%d", code, calls)
	}

	// 5. Members, Tokens, Requests, Spaces, Teams, Invites pagination + out-of-range offset + search q
	for _, ep := range []string{"/api/v1/teams", "/api/v1/members", "/api/v1/spaces", "/api/v1/tokens", "/api/v1/requests", "/api/v1/invites"} {
		cFull, bFull, _ := doGet(h.adminTok, ep)
		if cFull != 200 {
			t.Fatalf("%s status=%d", ep, cFull)
		}
		var fullResp struct {
			Items []json.RawMessage `json:"items"`
			Total int               `json:"total"`
		}
		_ = json.Unmarshal(bFull, &fullResp)
		if fullResp.Total != len(fullResp.Items) || fullResp.Total == 0 {
			t.Fatalf("%s full total=%d items=%d", ep, fullResp.Total, len(fullResp.Items))
		}
		cP1, bP1, _ := doGet(h.adminTok, ep+"?limit=7&offset=0")
		cP2, bP2, _ := doGet(h.adminTok, ep+"?page=2&pageSize=7")
		cOOB, bOOB, _ := doGet(h.adminTok, ep+"?limit=7&offset=9999")
		if cP1 != 200 || cP2 != 200 || cOOB != 200 {
			t.Fatalf("%s paginated status=%d/%d/%d", ep, cP1, cP2, cOOB)
		}
		var p1, p2, oob struct {
			Items   []json.RawMessage `json:"items"`
			Total   int               `json:"total"`
			HasMore bool              `json:"hasMore"`
		}
		_ = json.Unmarshal(bP1, &p1)
		_ = json.Unmarshal(bP2, &p2)
		_ = json.Unmarshal(bOOB, &oob)
		if p1.Total != fullResp.Total || len(p1.Items) != 7 || !p1.HasMore {
			t.Fatalf("%s page1 mismatch: total=%d len=%d hasMore=%v", ep, p1.Total, len(p1.Items), p1.HasMore)
		}
		if p2.Total != fullResp.Total || len(p2.Items) != 7 || string(p2.Items[0]) != string(fullResp.Items[7]) {
			t.Fatalf("%s page2 ordering mismatch against full list", ep)
		}
		if len(oob.Items) != 0 || oob.HasMore || oob.Total != fullResp.Total {
			t.Fatalf("%s OOB page mismatch: len=%d hasMore=%v total=%d", ep, len(oob.Items), oob.HasMore, oob.Total)
		}
		// Empty search state
		cEmpty, bEmpty, _ := doGet(h.adminTok, ep+"?q=definitely-no-match-xyz&limit=10")
		var emptyResp struct {
			Items   []json.RawMessage `json:"items"`
			Total   int               `json:"total"`
			HasMore bool              `json:"hasMore"`
		}
		_ = json.Unmarshal(bEmpty, &emptyResp)
		if cEmpty != 200 || emptyResp.Total != 0 || len(emptyResp.Items) != 0 || emptyResp.HasMore {
			t.Fatalf("%s empty search mismatch: code=%d total=%d len=%d", ep, cEmpty, emptyResp.Total, len(emptyResp.Items))
		}
	}

	// 6. Audit pagination + includeTotal + error states
	code, body, _ = doGet(h.adminTok, "/api/v1/audit?hours=24&limit=10&offset=0&includeTotal=true")
	var audResp struct {
		Items   []store.AuditEvent `json:"items"`
		Total   int                `json:"total"`
		Limit   int                `json:"limit"`
		Offset  int                `json:"offset"`
		HasMore bool               `json:"hasMore"`
	}
	_ = json.Unmarshal(body, &audResp)
	if code != 200 || len(audResp.Items) != 10 || audResp.Total != 60 || !audResp.HasMore {
		t.Fatalf("audit paginated includeTotal mismatch: code=%d len=%d total=%d hasMore=%v", code, len(audResp.Items), audResp.Total, audResp.HasMore)
	}
	code, _, _ = doGet(h.adminTok, "/api/v1/audit?taskId=bad%20task%20id!!")
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid taskId, got %d", code)
	}

	// 7. Strict authorization & cross-tenant isolation boundaries
	// Team lead must only see team-000 (1 track, never other team's total or releases)
	code, body, _ = doGet(h.leadTok, "/api/v1/release-tracks?limit=50")
	var leadTracks struct {
		Items []struct {
			TeamID string `json:"teamId"`
		} `json:"items"`
		Total int `json:"total"`
	}
	_ = json.Unmarshal(body, &leadTracks)
	if code != 200 || leadTracks.Total != 1 || len(leadTracks.Items) != 1 || leadTracks.Items[0].TeamID != h.targetTeamID {
		t.Fatalf("lead release-tracks isolation broken: code=%d total=%d items=%+v", code, leadTracks.Total, leadTracks.Items)
	}
	if code, _, _ = doGet(h.leadTok, "/api/v1/release-tracks/"+h.otherTrackID+"/releases"); code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead accessing another team's track releases, got %d", code)
	}
	if code, _, _ = doGet(h.adminTok, "/api/v1/release-tracks/nonexistent/releases"); code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown track releases, got %d", code)
	}
	if code, _, _ = doGet(h.memberTok, "/api/v1/release-tracks/"+h.targetTrackID+"/releases"); code != http.StatusForbidden {
		t.Fatalf("expected 403 for ordinary member accessing track releases, got %d", code)
	}
	// Ordinary member only sees own requests & tokens, total matches own count
	code, body, _ = doGet(h.memberTok, "/api/v1/requests?limit=50")
	var memReqs struct {
		Items []store.ResourceRequest `json:"items"`
		Total int                     `json:"total"`
	}
	_ = json.Unmarshal(body, &memReqs)
	if code != 200 || memReqs.Total != 5 || len(memReqs.Items) != 5 {
		t.Fatalf("member requests scope mismatch: code=%d total=%d len=%d", code, memReqs.Total, len(memReqs.Items))
	}
	for _, r := range memReqs.Items {
		if r.MemberID != "mem-dev-0" {
			t.Fatalf("member requests leaked another member's request: %s", r.MemberID)
		}
	}
	// Lead cannot see other team's audit events
	code, _, _ = doGet(h.leadTok, "/api/v1/audit?teamId="+h.otherTeamID)
	if code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead auditing another team, got %d", code)
	}

	// 8. Extreme parameter overflow, negative values, and large offsets across all roles
	extremeQueries := []string{
		"/api/v1/requests?page=9223372036854775807&limit=500",
		"/api/v1/requests?page=9999999999999999999999999&limit=500",
		"/api/v1/requests?offset=9999999999999999999999999&limit=99999999999999999999",
		"/api/v1/requests?offset=-10&limit=-5",
		"/api/v1/tokens?page=9223372036854775807&limit=500",
		"/api/v1/members?page=9223372036854775807&limit=500",
		"/api/v1/spaces?page=9223372036854775807&limit=500",
		"/api/v1/invites?page=9223372036854775807&limit=500",
		"/api/v1/release-tracks?page=9223372036854775807&limit=500&releaseLimit=99999999999999999999",
		"/api/v1/audit?page=9223372036854775807&limit=500&includeTotal=true",
		"/api/v1/audit?offset=-5&limit=-20&includeTotal=true",
	}
	for _, ep := range extremeQueries {
		c, b, _ := doGet(h.adminTok, ep)
		if c != http.StatusOK {
			t.Fatalf("extreme query %s failed: status=%d body=%s", ep, c, string(b))
		}
		var out struct {
			Items   []json.RawMessage `json:"items"`
			Total   int               `json:"total"`
			Limit   int               `json:"limit"`
			HasMore bool              `json:"hasMore"`
		}
		if err := json.Unmarshal(b, &out); err != nil {
			t.Fatalf("extreme query %s invalid json: %v", ep, err)
		}
		if strings.Contains(ep, "9223372036854775807") || strings.Contains(ep, "9999999999999999999999999") {
			if len(out.Items) != 0 || out.HasMore {
				t.Fatalf("huge page/offset %s expected empty items & hasMore=false, got len=%d hasMore=%v", ep, len(out.Items), out.HasMore)
			}
		}
	}
	// Multi-role large-offset checks (lead & member)
	for _, tc := range []struct {
		tok  string
		path string
	}{
		{h.leadTok, "/api/v1/spaces?limit=20&offset=999999"},
		{h.leadTok, "/api/v1/release-tracks?limit=20&offset=999999&releaseLimit=0"},
		{h.leadTok, "/api/v1/invites?limit=20&offset=999999"},
		{h.leadTok, "/api/v1/requests?limit=20&offset=999999"},
		{h.leadTok, "/api/v1/tokens?limit=20&offset=999999"},
		{h.memberTok, "/api/v1/tokens?limit=20&offset=999999"},
		{h.memberTok, "/api/v1/requests?limit=20&offset=999999"},
	} {
		c, b, _ := doGet(tc.tok, tc.path)
		if c != http.StatusOK {
			t.Fatalf("scoped large offset %s failed: status=%d body=%s", tc.path, c, string(b))
		}
		var out struct {
			Items   []json.RawMessage `json:"items"`
			HasMore bool              `json:"hasMore"`
		}
		_ = json.Unmarshal(b, &out)
		if len(out.Items) != 0 || out.HasMore {
			t.Fatalf("scoped large offset %s expected empty & hasMore=false, got len=%d hasMore=%v", tc.path, len(out.Items), out.HasMore)
		}
	}
}

// TestEqualTimestampPaginationStability verifies deterministic (created_at, id) tie-breaking
// so concurrent identical timestamps never duplicate or skip rows across page boundaries.
func TestEqualTimestampPaginationStability(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "stable-paging.db")
	sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlSt.Close()
	_ = sqlSt.Close()

	// Insert 12 requests with the EXACT same created_at timestamp directly to simulate concurrent creation.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	sameTS := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	tsStr := sameTS.Format(time.RFC3339Nano)
	for i := 0; i < 12; i++ {
		rq := store.ResourceRequest{
			ID: fmt.Sprintf("req-tie-%02d", i), Type: "storage", Status: "pending",
			ClusterID: "host", TeamID: "team-000", SpaceID: "sp-0000", MemberID: "mem-1", Username: "u1",
			CreatedAt: sameTS, UpdatedAt: sameTS,
		}
		if _, err := rawDB.Exec(`INSERT INTO kb_requests (id, cluster_id, space_id, status, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			rq.ID, rq.ClusterID, rq.SpaceID, rq.Status, mustBenchJSON(rq), tsStr, tsStr); err != nil {
			t.Fatalf("insert tie req %d: %v", i, err)
		}
	}
	_ = rawDB.Close()

	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	full, err := st.ListResourceRequests(ctx, "", "", "pending")
	if err != nil || len(full) != 12 {
		t.Fatalf("expected 12 full requests, got %d err=%v", len(full), err)
	}

	seen := map[string]bool{}
	var paged []string
	for offset := 0; offset < 15; offset += 5 {
		page, total, err := st.ListResourceRequestsPage(ctx, "", "", "pending", 5, offset)
		if err != nil || total != 12 {
			t.Fatalf("offset=%d total=%d err=%v", offset, total, err)
		}
		for _, r := range page {
			if seen[r.ID] {
				t.Fatalf("duplicate row %s across page boundary (offset=%d)", r.ID, offset)
			}
			seen[r.ID] = true
			paged = append(paged, r.ID)
		}
	}
	if len(paged) != 12 {
		t.Fatalf("expected 12 unique paged rows, got %d", len(paged))
	}
	for i, r := range full {
		if paged[i] != r.ID {
			t.Fatalf("order drift at index %d: full=%s paged=%s", i, r.ID, paged[i])
		}
	}
}

// TestReleaseSummaryPreservesPendingAndFailedWhenReleaseLimitSmall ensures small releaseLimit
// or releaseLimit=0 never hides older pending_approval, test-unverified, failed, or active prod releases.
func TestReleaseSummaryPreservesPendingAndFailedWhenReleaseLimitSmall(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "release-summary.db")
	sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlSt.Close()

	ctx := context.Background()
	_ = sqlSt.CreateTeam(ctx, &store.Team{ID: "t-a", Name: "Team A"})
	_ = sqlSt.CreateTeam(ctx, &store.Team{ID: "t-b", Name: "Team B"})
	_ = sqlSt.CreateCluster(ctx, &store.Cluster{ID: "cl", Name: "cl", Env: "dev"})
	_ = sqlSt.CreateSpace(ctx, &store.Space{ID: "sp-dev", ClusterID: "cl", TeamID: "t-a", Name: "dev", Namespace: "ns-dev", Environment: "dev"})
	_ = sqlSt.CreateSpace(ctx, &store.Space{ID: "sp-test", ClusterID: "cl", TeamID: "t-a", Name: "test", Namespace: "ns-test", Environment: "test"})
	_ = sqlSt.CreateSpace(ctx, &store.Space{ID: "sp-prod", ClusterID: "cl", TeamID: "t-a", Name: "prod", Namespace: "ns-prod", Environment: "prod"})

	passHash, _ := ext.HashPassword("Pass@2026")
	_ = sqlSt.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", Role: "admin", TeamID: "t-a", CanLogin: true, PasswordHash: passHash})
	_ = sqlSt.CreateMember(ctx, &store.Member{ID: "m-lead-a", Username: "leada", Role: "lead", TeamID: "t-a", Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "lead"}}, CanLogin: true, PasswordHash: passHash})
	_ = sqlSt.CreateMember(ctx, &store.Member{ID: "m-lead-b", Username: "leadb", Role: "lead", TeamID: "t-b", Memberships: []store.TeamMembership{{TeamID: "t-b", Role: "lead"}}, CanLogin: true, PasswordHash: passHash})
	_ = sqlSt.CreateMember(ctx, &store.Member{ID: "m-dev-a", Username: "deva", Role: "dev", TeamID: "t-a", Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "dev"}}, CanLogin: true, PasswordHash: passHash})

	exp := time.Now().UTC().Add(time.Hour)
	_ = sqlSt.CreateSession(ctx, ext.HashToken("tok-admin"), "m-admin", exp)
	_ = sqlSt.CreateSession(ctx, ext.HashToken("tok-leada"), "m-lead-a", exp)
	_ = sqlSt.CreateSession(ctx, ext.HashToken("tok-leadb"), "m-lead-b", exp)
	_ = sqlSt.CreateSession(ctx, ext.HashToken("tok-deva"), "m-dev-a", exp)

	_ = sqlSt.CreateReleaseTrack(ctx, &store.ReleaseTrack{
		ID: "trk-a", Name: "Order App", TeamID: "t-a",
		DevSpaceID: "sp-dev", TestSpaceID: "sp-test", ProdSpaceID: "sp-prod",
	})

	base := time.Now().UTC().Add(-2 * time.Hour)
	prodAt := base.Add(10 * time.Minute)
	verifiedAt := base.Add(9 * time.Minute)
	seedRels := []*store.AppRelease{
		{ID: "rel-00", TrackID: "trk-a", TeamID: "t-a", Version: "v1.0.0", CurrentStage: "prod", TestStatus: "verified", TestVerifiedAt: &verifiedAt, ProdStatus: "deployed", ProdDeployedAt: &prodAt, CreatedAt: base},
		{ID: "rel-01", TrackID: "trk-a", TeamID: "t-a", Version: "v1.0.1", CurrentStage: "prod", TestStatus: "verified", TestVerifiedAt: &verifiedAt, ProdStatus: "failed", CreatedAt: base.Add(1 * time.Minute)},
		{ID: "rel-02", TrackID: "trk-a", TeamID: "t-a", Version: "v1.0.2", Notes: "hotfix-search-needle", CurrentStage: "test", TestStatus: "deployed", ProdStatus: "pending", CreatedAt: base.Add(2 * time.Minute)},
		{ID: "rel-03", TrackID: "trk-a", TeamID: "t-a", Version: "v1.0.3", CurrentStage: "test", TestStatus: "verified", TestVerifiedAt: &verifiedAt, ProdStatus: "approval_pending", ProdApprovalRequestID: "req-p1", CreatedAt: base.Add(3 * time.Minute)},
	}
	// Add 8 newer dev-only cuts so rel-00..rel-03 fall completely outside releaseLimit=2!
	for i := 4; i < 12; i++ {
		seedRels = append(seedRels, &store.AppRelease{
			ID: fmt.Sprintf("rel-%02d", i), TrackID: "trk-a", TeamID: "t-a",
			Version: fmt.Sprintf("v1.0.%d", i), CurrentStage: "dev", TestStatus: "pending", ProdStatus: "pending",
			CreatedAt: base.Add(time.Duration(i) * time.Minute),
		})
	}
	for _, r := range seedRels {
		if err := sqlSt.CreateAppRelease(ctx, r); err != nil {
			t.Fatalf("create rel %s: %v", r.ID, err)
		}
	}

	srv := server.New(server.Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, sqlSt, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(sqlSt)))
	h := srv.Handler()

	type summaryTrackItem struct {
		ID                string            `json:"id"`
		SummaryComplete   bool              `json:"summaryComplete"`
		ReleaseTotal      int               `json:"releaseTotal"`
		ReleasesHasMore   bool              `json:"releasesHasMore"`
		LatestRelease     *store.AppRelease `json:"latestRelease"`
		ActiveProdRelease *store.AppRelease `json:"activeProdRelease"`
		ReleaseSummary    *struct {
			Total                    int               `json:"total"`
			PendingApproval          int               `json:"pendingApproval"`
			TestPendingVerify        int               `json:"testPendingVerify"`
			TestVerified             int               `json:"testVerified"`
			DeployedProd             int               `json:"deployedProd"`
			Failed                   int               `json:"failed"`
			HasPendingApproval       bool              `json:"hasPendingApproval"`
			HasTestPendingVerify     bool              `json:"hasTestPendingVerify"`
			HasFailed                bool              `json:"hasFailed"`
			LatestActivityAt         string            `json:"latestActivityAt"`
			LatestTestRelease        *store.AppRelease `json:"latestTestRelease"`
			LatestProdAttempt        *store.AppRelease `json:"latestProdAttempt"`
			PendingApprovalRelease   *store.AppRelease `json:"pendingApprovalRelease"`
			FailedRelease            *store.AppRelease `json:"failedRelease"`
			TestPendingVerifyRelease *store.AppRelease `json:"testPendingVerifyRelease"`
		} `json:"releaseSummary"`
		Releases []*store.AppRelease `json:"releases"`
	}
	type summaryCheckResp struct {
		Items []summaryTrackItem `json:"items"`
		Total int                `json:"total"`
	}

	// Verify for both Admin and Team A Lead across releaseLimit=0, releaseLimit=2, and omitted (legacy full).
	for _, tok := range []string{"tok-admin", "tok-leada"} {
		for _, tc := range []struct {
			qs          string
			wantRels    int
			wantMore    bool
			wantSummary bool
		}{
			{"?releaseLimit=0", 0, true, true},
			{"?releaseLimit=2", 2, true, true},
			{"", 12, false, false},
		} {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks"+tc.qs, nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != 200 {
				t.Fatalf("tok=%s qs=%s status=%d body=%s", tok, tc.qs, rec.Code, rec.Body.String())
			}
			var out summaryCheckResp
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			if out.Total != 1 || len(out.Items) != 1 {
				t.Fatalf("tok=%s qs=%s expected 1 track, got total=%d len=%d", tok, tc.qs, out.Total, len(out.Items))
			}
			tr := out.Items[0]
			if len(tr.Releases) != tc.wantRels || tr.ReleaseTotal != 12 || tr.ReleasesHasMore != tc.wantMore {
				t.Fatalf("tok=%s qs=%s rels=%d total=%d more=%v", tok, tc.qs, len(tr.Releases), tr.ReleaseTotal, tr.ReleasesHasMore)
			}
			if !tc.wantSummary {
				// Legacy default full response must NOT duplicate bulky AppRelease summary fields.
				if tr.SummaryComplete || tr.LatestRelease != nil || tr.ActiveProdRelease != nil || tr.ReleaseSummary != nil {
					t.Fatalf("legacy full response unexpectedly duplicated summary fields: %+v", tr)
				}
				continue
			}
			// Summary mode must not emit redundant top-level duplicate aliases.
			rawBody := rec.Body.String()
			for _, dupKey := range []string{`"pendingProdRelease"`, `"latestFailedRelease"`, `"testRelease"`} {
				if strings.Contains(rawBody, dupKey) {
					t.Fatalf("summary response emitted redundant duplicate key %s: %s", dupKey, rawBody)
				}
			}
			if !tr.SummaryComplete || tr.ReleaseSummary == nil {
				t.Fatalf("expected summaryComplete=true & non-nil releaseSummary when releaseLimit set: %+v", tr)
			}
			if tr.LatestRelease == nil || tr.LatestRelease.ID != "rel-11" {
				t.Fatalf("expected latestRelease=rel-11, got %+v", tr.LatestRelease)
			}
			if tr.ActiveProdRelease == nil || tr.ActiveProdRelease.ID != "rel-00" {
				t.Fatalf("expected activeProdRelease=rel-00, got %+v", tr.ActiveProdRelease)
			}
			s := tr.ReleaseSummary
			if s.PendingApprovalRelease == nil || s.PendingApprovalRelease.ID != "rel-03" {
				t.Fatalf("expected releaseSummary.pendingApprovalRelease=rel-03, got %+v", s.PendingApprovalRelease)
			}
			if s.FailedRelease == nil || s.FailedRelease.ID != "rel-01" {
				t.Fatalf("expected releaseSummary.failedRelease=rel-01, got %+v", s.FailedRelease)
			}
			if s.LatestTestRelease == nil || s.LatestTestRelease.ID != "rel-02" {
				t.Fatalf("expected releaseSummary.latestTestRelease=rel-02, got %+v", s.LatestTestRelease)
			}
			if s.LatestProdAttempt == nil || s.LatestProdAttempt.ID != "rel-01" {
				t.Fatalf("expected releaseSummary.latestProdAttempt=rel-01, got %+v", s.LatestProdAttempt)
			}
			if s.TestPendingVerifyRelease == nil || s.TestPendingVerifyRelease.ID != "rel-02" {
				t.Fatalf("expected releaseSummary.testPendingVerifyRelease=rel-02, got %+v", s.TestPendingVerifyRelease)
			}
			if s.Total != 12 || s.PendingApproval != 1 || !s.HasPendingApproval || s.TestPendingVerify != 1 || !s.HasTestPendingVerify || s.TestVerified != 3 || s.DeployedProd != 1 || s.Failed != 1 || !s.HasFailed || s.LatestActivityAt == "" {
				t.Fatalf("unexpected releaseSummary: %+v", s)
			}
		}
	}

	// Historical release version search MUST still work even with releaseLimit=0!
	for _, needle := range []string{"v1.0.2", "hotfix-search-needle"} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks?releaseLimit=0&q="+needle, nil)
		req.Header.Set("Authorization", "Bearer tok-leada")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var out summaryCheckResp
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		if rec.Code != 200 || out.Total != 1 || len(out.Items) != 1 || len(out.Items[0].Releases) != 0 || !out.Items[0].SummaryComplete {
			t.Fatalf("historical version search q=%s failed: code=%d total=%d items=%+v", needle, rec.Code, out.Total, out.Items)
		}
	}

	// Single-track full detail via BOTH ?trackId=<id> and GET /api/v1/release-tracks/{id}
	for _, tok := range []string{"tok-admin", "tok-leada"} {
		reqQ := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks?trackId=trk-a", nil)
		reqQ.Header.Set("Authorization", "Bearer "+tok)
		recQ := httptest.NewRecorder()
		h.ServeHTTP(recQ, reqQ)
		var outQ summaryCheckResp
		_ = json.Unmarshal(recQ.Body.Bytes(), &outQ)
		if recQ.Code != 200 || outQ.Total != 1 || len(outQ.Items) != 1 || len(outQ.Items[0].Releases) != 12 || outQ.Items[0].SummaryComplete {
			t.Fatalf("tok=%s ?trackId=trk-a mismatch: code=%d total=%d items=%+v", tok, recQ.Code, outQ.Total, outQ.Items)
		}

		reqD := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks/trk-a", nil)
		reqD.Header.Set("Authorization", "Bearer "+tok)
		recD := httptest.NewRecorder()
		h.ServeHTTP(recD, reqD)
		var single summaryTrackItem
		_ = json.Unmarshal(recD.Body.Bytes(), &single)
		if recD.Code != 200 || single.ID != "trk-a" || len(single.Releases) != 12 || single.ReleaseTotal != 12 || single.SummaryComplete {
			t.Fatalf("tok=%s GET /release-tracks/trk-a mismatch: code=%d item=%+v", tok, recD.Code, single)
		}
	}

	// Cross-team & ordinary-member isolation on summary list, ?trackId, and GET /release-tracks/{id}
	reqB := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks?limit=20&releaseLimit=0", nil)
	reqB.Header.Set("Authorization", "Bearer tok-leadb")
	recB := httptest.NewRecorder()
	h.ServeHTTP(recB, reqB)
	var outB summaryCheckResp
	_ = json.Unmarshal(recB.Body.Bytes(), &outB)
	if recB.Code != 200 || outB.Total != 0 || len(outB.Items) != 0 {
		t.Fatalf("lead B isolation broken: status=%d total=%d items=%d", recB.Code, outB.Total, len(outB.Items))
	}

	reqBT := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks?trackId=trk-a", nil)
	reqBT.Header.Set("Authorization", "Bearer tok-leadb")
	recBT := httptest.NewRecorder()
	h.ServeHTTP(recBT, reqBT)
	var outBT summaryCheckResp
	_ = json.Unmarshal(recBT.Body.Bytes(), &outBT)
	if recBT.Code != 200 || outBT.Total != 0 || len(outBT.Items) != 0 {
		t.Fatalf("lead B ?trackId=trk-a leaked cross-team track: status=%d total=%d", recBT.Code, outBT.Total)
	}

	reqBD := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks/trk-a", nil)
	reqBD.Header.Set("Authorization", "Bearer tok-leadb")
	recBD := httptest.NewRecorder()
	h.ServeHTTP(recBD, reqBD)
	if recBD.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead B GET /release-tracks/trk-a, got %d", recBD.Code)
	}

	reqMD := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks/trk-a", nil)
	reqMD.Header.Set("Authorization", "Bearer tok-deva")
	recMD := httptest.NewRecorder()
	h.ServeHTTP(recMD, reqMD)
	if recMD.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for ordinary member GET /release-tracks/trk-a, got %d", recMD.Code)
	}

	req404 := httptest.NewRequest(http.MethodGet, "/api/v1/release-tracks/does-not-exist", nil)
	req404.Header.Set("Authorization", "Bearer tok-admin")
	rec404 := httptest.NewRecorder()
	h.ServeHTTP(rec404, req404)
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown GET /release-tracks/does-not-exist, got %d", rec404.Code)
	}
}

// TestRequestHistoryViewPaginationAndCounts verifies KBPERF05 GET /api/v1/requests?view=history
// semantics across Admin, Team Lead, and Ordinary Member roles, full-scope outcome counts,
// manual-vs-auto approved separation, filters (teamId/spaceId/clusterId/type/q), error states,
// and SQLite vs MemoryStore parity.
func TestRequestHistoryViewPaginationAndCounts(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "request-history.db")
	sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlSt.Close()
	memSt := store.NewMemoryStore()

	ctx := context.Background()
	seedInto := func(st store.Repository) {
		_ = st.CreateTeam(ctx, &store.Team{ID: "t-a", Name: "Alpha Team"})
		_ = st.CreateTeam(ctx, &store.Team{ID: "t-b", Name: "Beta Team"})
		_ = st.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "Cluster 1", Env: "dev"})
		_ = st.CreateCluster(ctx, &store.Cluster{ID: "cl-2", Name: "Cluster 2", Env: "prod"})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-a1", ClusterID: "cl-1", TeamID: "t-a", Name: "alpha-dev", Namespace: "ns-a1", Environment: "dev"})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-b1", ClusterID: "cl-2", TeamID: "t-b", Name: "beta-prod", Namespace: "ns-b1", Environment: "prod"})

		passHash, _ := ext.HashPassword("Pass@2026")
		_ = st.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", DisplayName: "平台总管", Role: "admin", TeamID: "t-a", CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-leada", Username: "leada", DisplayName: "王经理", Role: "lead", TeamID: "t-a", Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "lead"}}, CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-leadb", Username: "leadb", DisplayName: "赵经理", Role: "lead", TeamID: "t-b", Memberships: []store.TeamMembership{{TeamID: "t-b", Role: "lead"}}, CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-deva", Username: "deva", DisplayName: "张研发", Role: "dev", TeamID: "t-a", Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "dev"}}, CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-devb", Username: "devb", DisplayName: "李测试", Role: "dev", TeamID: "t-b", Memberships: []store.TeamMembership{{TeamID: "t-b", Role: "dev"}}, CanLogin: true, PasswordHash: passHash})

		exp := time.Now().UTC().Add(time.Hour)
		_ = st.CreateSession(ctx, ext.HashToken("tok-admin"), "m-admin", exp)
		_ = st.CreateSession(ctx, ext.HashToken("tok-leada"), "m-lead-a-none", exp) // overwritten below
		_ = st.CreateSession(ctx, ext.HashToken("tok-leada"), "m-leada", exp)
		_ = st.CreateSession(ctx, ext.HashToken("tok-leadb"), "m-leadb", exp)
		_ = st.CreateSession(ctx, ext.HashToken("tok-deva"), "m-deva", exp)

		// Seed 12 requests: 2 pending/executing (excluded from history) + 10 processed history records
		// Team A (6 history): 2 manual approved (1 includes literal `"autoApproved":true` in Reason!), 2 auto approved, 1 rejected, 1 expired
		// Team B (4 history): 1 manual approved, 1 auto approved, 1 rejected, 1 failed
		// Member deva owns 4 history records in Team A (1 manual approved, 1 auto approved, 1 rejected, 1 expired) + 1 pending.
		seedReqs := []*store.ResourceRequest{
			{ID: "rq-01", Type: "storage", Status: "pending", ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-deva", Username: "deva", VolumeName: "pvc-p1", Reason: "pending pvc"},
			{ID: "rq-02", Type: "release_prod", Status: "executing", ClusterID: "cl-2", TeamID: "t-b", SpaceID: "sp-b1", SpaceName: "beta-prod", Namespace: "ns-b1", MemberID: "m-devb", Username: "devb", TrackName: "pay", ReleaseVersion: "v2.0", Reason: "executing rollout"},
			{ID: "rq-03", Type: "storage", Status: "approved", AutoApproved: false, ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-deva", Username: "deva", ReviewedBy: "leada", VolumeName: "vol-manual-1", Reason: `manual check mentioning "autoApproved":true text`},
			{ID: "rq-04", Type: "route", Status: "approved", AutoApproved: false, ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-leada", Username: "leada", ReviewedBy: "admin", ServiceName: "api-svc", Reason: "manual route"},
			{ID: "rq-05", Type: "storage", Status: "approved", AutoApproved: true, ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-deva", Username: "deva", VolumeName: "vol-auto-1", Reason: "green tier pvc"},
			{ID: "rq-06", Type: "route", Status: "approved", AutoApproved: true, ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-leada", Username: "leada", ServiceName: "web-svc", Reason: "auto dev route"},
			{ID: "rq-07", Type: "quota", Status: "rejected", ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-deva", Username: "deva", ReviewedBy: "leada", Reason: "over team budget"},
			{ID: "rq-08", Type: "nodeport", Status: "expired", ClusterID: "cl-1", TeamID: "t-a", SpaceID: "sp-a1", SpaceName: "alpha-dev", Namespace: "ns-a1", MemberID: "m-deva", Username: "deva", ServiceName: "debug-svc", Reason: "yellow lease expired"},
			{ID: "rq-09", Type: "release_prod", Status: "approved", AutoApproved: false, ClusterID: "cl-2", TeamID: "t-b", SpaceID: "sp-b1", SpaceName: "beta-prod", Namespace: "ns-b1", MemberID: "m-devb", Username: "devb", ReviewedBy: "admin", TrackName: "billing", ReleaseVersion: "v3.1", Reason: "promote billing"},
			{ID: "rq-10", Type: "storage", Status: "approved", AutoApproved: true, ClusterID: "cl-2", TeamID: "t-b", SpaceID: "sp-b1", SpaceName: "beta-prod", Namespace: "ns-b1", MemberID: "m-devb", Username: "devb", VolumeName: "vol-b-auto", Reason: "auto storage"},
			{ID: "rq-11", Type: "production_change", Status: "rejected", ClusterID: "cl-2", TeamID: "t-b", SpaceID: "sp-b1", SpaceName: "beta-prod", Namespace: "ns-b1", MemberID: "m-devb", Username: "devb", ReviewedBy: "admin", Reason: "reject scale"},
			{ID: "rq-12", Type: "release_prod", Status: "failed", ClusterID: "cl-2", TeamID: "t-b", SpaceID: "sp-b1", SpaceName: "beta-prod", Namespace: "ns-b1", MemberID: "m-devb", Username: "devb", ReviewedBy: "admin", TrackName: "billing", ReleaseVersion: "v3.2", Reason: "rollout failed"},
		}
		for _, rq := range seedReqs {
			if err := st.CreateResourceRequest(ctx, rq); err != nil {
				t.Fatalf("create request %s: %v", rq.ID, err)
			}
			time.Sleep(time.Millisecond)
		}
	}
	seedInto(sqlSt)
	seedInto(memSt)

	type histResp struct {
		Items   []store.ResourceRequest            `json:"items"`
		Total   int                                `json:"total"`
		Limit   int                                `json:"limit"`
		Offset  int                                `json:"offset"`
		HasMore bool                               `json:"hasMore"`
		Counts  store.ResourceRequestHistoryCounts `json:"counts"`
	}

	runSuite := func(storeName string, st store.Repository) {
		srv := server.New(server.Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, st, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(st)))
		h := srv.Handler()
		get := func(tok, path string) (int, []byte) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			return rec.Code, rec.Body.Bytes()
		}

		// 1. Legacy omitted view MUST stay unchanged (includes pending/executing, no counts field).
		code, body := get("tok-admin", "/api/v1/requests")
		if code != 200 || strings.Contains(string(body), `"counts"`) {
			t.Fatalf("%s legacy /requests broken: code=%d body=%s", storeName, code, string(body))
		}
		var legacy struct {
			Items []store.ResourceRequest `json:"items"`
			Total int                     `json:"total"`
		}
		_ = json.Unmarshal(body, &legacy)
		if legacy.Total != 12 || len(legacy.Items) != 12 {
			t.Fatalf("%s legacy /requests expected 12, got total=%d len=%d", storeName, legacy.Total, len(legacy.Items))
		}

		// 2. Default view=history (no limit passed) must default to paginated (limit=50), exclude pending/executing, and report exact full counts.
		code, body = get("tok-admin", "/api/v1/requests?view=history")
		var rAll histResp
		_ = json.Unmarshal(body, &rAll)
		wantAdminCounts := store.ResourceRequestHistoryCounts{All: 10, Approved: 3, Auto: 3, Rejected: 2, Expired: 1, Failed: 1}
		if code != 200 || rAll.Limit != 50 || rAll.Offset != 0 || rAll.Total != 10 || len(rAll.Items) != 10 || rAll.HasMore || rAll.Counts != wantAdminCounts {
			t.Fatalf("%s admin view=history mismatch: code=%d resp=%+v wantCounts=%+v", storeName, code, rAll, wantAdminCounts)
		}
		for _, it := range rAll.Items {
			if it.Status == "pending" || it.Status == "executing" {
				t.Fatalf("%s view=history leaked %s request %s", storeName, it.Status, it.ID)
			}
		}

		// 3. Paging across small page size: counts MUST come from full history, NOT single page!
		seen := map[string]bool{}
		for p := 1; p <= 4; p++ {
			code, body = get("tok-admin", fmt.Sprintf("/api/v1/requests?view=history&limit=3&page=%d", p))
			var rp histResp
			_ = json.Unmarshal(body, &rp)
			if code != 200 || rp.Total != 10 || rp.Counts != wantAdminCounts {
				t.Fatalf("%s page=%d counts drifted from full scope: code=%d total=%d counts=%+v", storeName, p, code, rp.Total, rp.Counts)
			}
			for _, it := range rp.Items {
				if seen[it.ID] {
					t.Fatalf("%s duplicate request %s across history pages", storeName, it.ID)
				}
				seen[it.ID] = true
			}
		}
		if len(seen) != 10 {
			t.Fatalf("%s expected 10 unique paged history items, got %d", storeName, len(seen))
		}

		// 4. Every outcome filter (especially manual approved vs autoApproved, including rq-03 trap reason!).
		for _, oc := range []struct {
			outcome   string
			wantTotal int
			check     func(*store.ResourceRequest) bool
		}{
			{"approved", 3, func(r *store.ResourceRequest) bool { return r.Status == "approved" && !r.AutoApproved }},
			{"auto", 3, func(r *store.ResourceRequest) bool { return r.Status == "approved" && r.AutoApproved }},
			{"rejected", 2, func(r *store.ResourceRequest) bool { return r.Status == "rejected" }},
			{"expired", 1, func(r *store.ResourceRequest) bool { return r.Status == "expired" }},
			{"failed", 1, func(r *store.ResourceRequest) bool { return r.Status == "failed" }},
		} {
			code, body = get("tok-admin", "/api/v1/requests?view=history&limit=2&page=1&outcome="+oc.outcome)
			var ro histResp
			_ = json.Unmarshal(body, &ro)
			if code != 200 || ro.Total != oc.wantTotal || ro.Counts != wantAdminCounts {
				t.Fatalf("%s outcome=%s mismatch: code=%d total=%d want=%d counts=%+v", storeName, oc.outcome, code, ro.Total, oc.wantTotal, ro.Counts)
			}
			for _, it := range ro.Items {
				if !oc.check(&it) {
					t.Fatalf("%s outcome=%s returned mismatched item %+v", storeName, oc.outcome, it)
				}
			}
			// Page 2 of approved/auto (limit=2, total=3 -> 1 item left, hasMore=false)
			if oc.wantTotal == 3 {
				code2, body2 := get("tok-admin", "/api/v1/requests?view=history&limit=2&page=2&outcome="+oc.outcome)
				var ro2 histResp
				_ = json.Unmarshal(body2, &ro2)
				if code2 != 200 || len(ro2.Items) != 1 || ro2.HasMore || ro2.Total != 3 || ro2.Counts != wantAdminCounts {
					t.Fatalf("%s outcome=%s page2 mismatch: code=%d len=%d hasMore=%v total=%d", storeName, oc.outcome, code2, len(ro2.Items), ro2.HasMore, ro2.Total)
				}
				if !oc.check(&ro2.Items[0]) {
					t.Fatalf("%s outcome=%s page2 item wrong: %+v", storeName, oc.outcome, ro2.Items[0])
				}
			}
		}

		// 5. Scope filters BEFORE counts: teamId, spaceId, type (group aliases), and q (including reviewer displayName!).
		code, body = get("tok-admin", "/api/v1/requests?view=history&teamId=t-b&outcome=failed")
		var rTeamB histResp
		_ = json.Unmarshal(body, &rTeamB)
		wantTeamB := store.ResourceRequestHistoryCounts{All: 4, Approved: 1, Auto: 1, Rejected: 1, Expired: 0, Failed: 1}
		if code != 200 || rTeamB.Counts != wantTeamB || rTeamB.Total != 1 || len(rTeamB.Items) != 1 || rTeamB.Items[0].ID != "rq-12" {
			t.Fatalf("%s teamId=t-b history mismatch: code=%d resp=%+v", storeName, code, rTeamB)
		}

		code, body = get("tok-admin", "/api/v1/requests?view=history&type=release")
		var rRel histResp
		_ = json.Unmarshal(body, &rRel)
		wantRel := store.ResourceRequestHistoryCounts{All: 2, Approved: 1, Auto: 0, Rejected: 0, Expired: 0, Failed: 1}
		if code != 200 || rRel.Counts != wantRel || rRel.Total != 2 {
			t.Fatalf("%s type=release history mismatch: code=%d resp=%+v", storeName, code, rRel)
		}

		// Search by Chinese reviewer display name ("王经理" = leada -> reviewed rq-03, rq-07)
		code, body = get("tok-admin", "/api/v1/requests?view=history&q=%E7%8E%8B%E7%BB%8F%E7%90%86")
		var rQ histResp
		_ = json.Unmarshal(body, &rQ)
		if code != 200 || rQ.Total != 4 || rQ.Counts.All != 4 {
			// leada is requester on rq-04, rq-06 AND reviewer on rq-03, rq-07 => 4 records!
			t.Fatalf("%s q=王经理 expected 4 records (2 requested + 2 reviewed), got total=%d counts=%+v", storeName, rQ.Total, rQ.Counts)
		}

		// 6. Role isolation: Team A Lead sees ONLY Team A (6 history); passing teamId=t-b returns 0!
		code, body = get("tok-leada", "/api/v1/requests?view=history&limit=2&page=1")
		var rLeadA histResp
		_ = json.Unmarshal(body, &rLeadA)
		wantLeadA := store.ResourceRequestHistoryCounts{All: 6, Approved: 2, Auto: 2, Rejected: 1, Expired: 1, Failed: 0}
		if code != 200 || rLeadA.Total != 6 || len(rLeadA.Items) != 2 || !rLeadA.HasMore || rLeadA.Counts != wantLeadA {
			t.Fatalf("%s leadA history mismatch: code=%d resp=%+v", storeName, code, rLeadA)
		}
		code, body = get("tok-leada", "/api/v1/requests?view=history&teamId=t-b")
		var rLeadCross histResp
		_ = json.Unmarshal(body, &rLeadCross)
		if code != 200 || rLeadCross.Total != 0 || len(rLeadCross.Items) != 0 || rLeadCross.Counts != (store.ResourceRequestHistoryCounts{}) {
			t.Fatalf("%s leadA cross-team teamId=t-b leaked: code=%d resp=%+v", storeName, code, rLeadCross)
		}

		// Ordinary member deva sees ONLY own 4 history records (excludes pending rq-01 and other members!)
		code, body = get("tok-deva", "/api/v1/requests?view=history&limit=2&page=1&outcome=approved")
		var rDevA histResp
		_ = json.Unmarshal(body, &rDevA)
		wantDevA := store.ResourceRequestHistoryCounts{All: 4, Approved: 1, Auto: 1, Rejected: 1, Expired: 1, Failed: 0}
		if code != 200 || rDevA.Total != 1 || len(rDevA.Items) != 1 || rDevA.Items[0].ID != "rq-03" || rDevA.Counts != wantDevA {
			t.Fatalf("%s member deva history mismatch: code=%d resp=%+v", storeName, code, rDevA)
		}

		// 7. Invalid params & extreme page overflow
		if c, _ := get("tok-admin", "/api/v1/requests?view=invalid"); c != http.StatusBadRequest {
			t.Fatalf("%s expected 400 on invalid view, got %d", storeName, c)
		}
		if c, _ := get("tok-admin", "/api/v1/requests?view=history&outcome=bogus"); c != http.StatusBadRequest {
			t.Fatalf("%s expected 400 on invalid outcome, got %d", storeName, c)
		}
		code, body = get("tok-admin", "/api/v1/requests?view=history&page=9223372036854775807&limit=50")
		var rOverflow histResp
		_ = json.Unmarshal(body, &rOverflow)
		if code != 200 || len(rOverflow.Items) != 0 || rOverflow.HasMore || rOverflow.Total != 10 || rOverflow.Counts != wantAdminCounts {
			t.Fatalf("%s history overflow mismatch: code=%d resp=%+v", storeName, code, rOverflow)
		}
	}

	runSuite("sqlite", sqlSt)
	runSuite("memory", memSt)
}

// TestRequestPendingViewPaginationAndRoleCounts verifies KBPERF06 GET /api/v1/requests?view=pending
// including pending+executing merge, executing-first deterministic paging, role-aware actionable/mine
// counts (including production-protected space checks for team leads), scope/type/q/teamId filters,
// cross-team isolation, and SQLite vs MemoryStore parity.
func TestRequestPendingViewPaginationAndRoleCounts(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "request-pending.db")
	sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlSt.Close()
	memSt := store.NewMemoryStore()

	ctx := context.Background()
	seedInto := func(st store.Repository) {
		_ = st.CreateTeam(ctx, &store.Team{ID: "t-a", Name: "Alpha Team"})
		_ = st.CreateTeam(ctx, &store.Team{ID: "t-b", Name: "Beta Team"})
		_ = st.CreateCluster(ctx, &store.Cluster{ID: "cl-dev", Name: "Dev Cluster", Env: "dev"})
		_ = st.CreateCluster(ctx, &store.Cluster{ID: "cl-prod", Name: "Prod Cluster", Env: "prod"})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-a-dev", ClusterID: "cl-dev", TeamID: "t-a", Name: "alpha-dev", Namespace: "ns-a-dev", Environment: "dev"})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-a-track-prod", ClusterID: "cl-dev", TeamID: "t-a", Name: "alpha-release-target", Namespace: "ns-a-rel", Environment: "staging"})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-b-prod", ClusterID: "cl-prod", TeamID: "t-b", Name: "beta-prod", Namespace: "ns-b-prod", Environment: "prod"})
		// Mark sp-a-track-prod as a ReleaseTrack prodSpaceId so ProductionTargets protects it even in a dev cluster!
		_ = st.CreateReleaseTrack(ctx, &store.ReleaseTrack{
			ID: "trk-a", Name: "Alpha Release", TeamID: "t-a", DevSpaceID: "sp-a-dev", ProdSpaceID: "sp-a-track-prod",
		})

		passHash, _ := ext.HashPassword("Pass@2026")
		_ = st.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", DisplayName: "平台总管", Role: "admin", TeamID: "t-a", CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-leada", Username: "leada", DisplayName: "王经理", Role: "lead", TeamID: "t-a", Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "lead"}}, CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-deva", Username: "deva", DisplayName: "张研发", Role: "dev", TeamID: "t-a", Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "dev"}}, CanLogin: true, PasswordHash: passHash})
		_ = st.CreateMember(ctx, &store.Member{ID: "m-devb", Username: "devb", DisplayName: "李测试", Role: "dev", TeamID: "t-b", Memberships: []store.TeamMembership{{TeamID: "t-b", Role: "dev"}}, CanLogin: true, PasswordHash: passHash})

		exp := time.Now().UTC().Add(time.Hour)
		_ = st.CreateSession(ctx, ext.HashToken("tok-admin"), "m-admin", exp)
		_ = st.CreateSession(ctx, ext.HashToken("tok-leada"), "m-leada", exp)
		_ = st.CreateSession(ctx, ext.HashToken("tok-deva"), "m-deva", exp)

		// Seed 8 requests:
		// 6 pending/executing:
		//  Team A (5):
		//   p-1: pending storage in sp-a-dev by deva        -> actionable by admin & leada; mine for deva
		//   p-2: pending route in sp-a-dev by leada         -> actionable by admin & leada; mine for leada
		//   p-3: pending release_prod in sp-a-track-prod by leada -> actionable by admin ONLY (prod!); mine for leada
		//   p-4: pending storage in sp-a-track-prod by deva -> actionable by admin ONLY (track prod target!); mine for deva
		//   p-5: executing production_change in sp-a-track-prod by admin -> NOT actionable (executing!); mine for admin
		//  Team B (1):
		//   p-6: pending storage in sp-b-prod by devb       -> actionable by admin ONLY
		// 2 history (MUST be excluded from view=pending):
		//   h-1: approved, h-2: rejected
		reqs := []*store.ResourceRequest{
			{ID: "p-1", Type: "storage", Status: "pending", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-dev", SpaceName: "alpha-dev", Namespace: "ns-a-dev", MemberID: "m-deva", Username: "deva", VolumeName: "pvc-1", Reason: "dev volume"},
			{ID: "p-2", Type: "route", Status: "pending", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-dev", SpaceName: "alpha-dev", Namespace: "ns-a-dev", MemberID: "m-leada", Username: "leada", ServiceName: "web", Reason: "dev route"},
			{ID: "p-3", Type: "release_prod", Status: "pending", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-track-prod", SpaceName: "alpha-release-target", Namespace: "ns-a-rel", MemberID: "m-leada", Username: "leada", TrackName: "Alpha Release", ReleaseVersion: "v1.2.0", Reason: "promote prod"},
			{ID: "p-4", Type: "storage", Status: "pending", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-track-prod", SpaceName: "alpha-release-target", Namespace: "ns-a-rel", MemberID: "m-deva", Username: "deva", VolumeName: "prod-pvc", Reason: "target prod storage"},
			{ID: "p-5", Type: "production_change", Status: "executing", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-track-prod", SpaceName: "alpha-release-target", Namespace: "ns-a-rel", MemberID: "m-admin", Username: "admin", Reason: "scaling prod"},
			{ID: "p-6", Type: "storage", Status: "pending", ClusterID: "cl-prod", TeamID: "t-b", SpaceID: "sp-b-prod", SpaceName: "beta-prod", Namespace: "ns-b-prod", MemberID: "m-devb", Username: "devb", VolumeName: "beta-pvc", Reason: "beta storage"},
			{ID: "h-1", Type: "storage", Status: "approved", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-dev", SpaceName: "alpha-dev", Namespace: "ns-a-dev", MemberID: "m-deva", Username: "deva", Reason: "already approved"},
			{ID: "h-2", Type: "storage", Status: "rejected", ClusterID: "cl-dev", TeamID: "t-a", SpaceID: "sp-a-dev", SpaceName: "alpha-dev", Namespace: "ns-a-dev", MemberID: "m-deva", Username: "deva", Reason: "already rejected"},
		}
		for _, rq := range reqs {
			if err := st.CreateResourceRequest(ctx, rq); err != nil {
				t.Fatalf("create request %s: %v", rq.ID, err)
			}
			time.Sleep(time.Millisecond)
		}
	}
	seedInto(sqlSt)
	seedInto(memSt)

	type pendCounts struct {
		All        int `json:"all"`
		Pending    int `json:"pending"`
		Executing  int `json:"executing"`
		Actionable int `json:"actionable"`
		Mine       int `json:"mine"`
	}
	type pendResp struct {
		Items   []store.ResourceRequest `json:"items"`
		Total   int                     `json:"total"`
		Limit   int                     `json:"limit"`
		Offset  int                     `json:"offset"`
		HasMore bool                    `json:"hasMore"`
		Counts  pendCounts              `json:"counts"`
	}

	runSuite := func(storeName string, st store.Repository) {
		srv := server.New(server.Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, st, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(st)))
		h := srv.Handler()
		get := func(tok, path string) (int, []byte) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			return rec.Code, rec.Body.Bytes()
		}

		// 1. Admin default view=pending: 6 total (5 pending + 1 executing), executing first, actionable=5, mine=1.
		code, body := get("tok-admin", "/api/v1/requests?view=pending&limit=2&page=1")
		var rAdm pendResp
		_ = json.Unmarshal(body, &rAdm)
		wantAdm := pendCounts{All: 6, Pending: 5, Executing: 1, Actionable: 5, Mine: 1}
		if code != 200 || rAdm.Total != 6 || len(rAdm.Items) != 2 || !rAdm.HasMore || rAdm.Counts != wantAdm {
			t.Fatalf("%s admin view=pending mismatch: code=%d resp=%+v want=%+v", storeName, code, rAdm, wantAdm)
		}
		if rAdm.Items[0].ID != "p-5" || rAdm.Items[0].Status != "executing" {
			t.Fatalf("%s expected executing request p-5 first, got %+v", storeName, rAdm.Items[0])
		}

		// Admin scope=actionable excludes executing p-5, keeps full counts.
		code, body = get("tok-admin", "/api/v1/requests?view=pending&scope=actionable")
		var rAdmAct pendResp
		_ = json.Unmarshal(body, &rAdmAct)
		if code != 200 || rAdmAct.Total != 5 || len(rAdmAct.Items) != 5 || rAdmAct.Counts != wantAdm {
			t.Fatalf("%s admin scope=actionable mismatch: code=%d resp=%+v", storeName, code, rAdmAct)
		}
		for _, it := range rAdmAct.Items {
			if it.Status != "pending" {
				t.Fatalf("%s scope=actionable returned non-pending %s", storeName, it.ID)
			}
		}

		// Admin scope=mine returns p-5 (submitted by admin).
		code, body = get("tok-admin", "/api/v1/requests?view=pending&scope=mine")
		var rAdmMine pendResp
		_ = json.Unmarshal(body, &rAdmMine)
		if code != 200 || rAdmMine.Total != 1 || len(rAdmMine.Items) != 1 || rAdmMine.Items[0].ID != "p-5" || rAdmMine.Counts != wantAdm {
			t.Fatalf("%s admin scope=mine mismatch: code=%d resp=%+v", storeName, code, rAdmMine)
		}

		// 2. Team A Lead: sees 5 items in Team A (4 pending + 1 executing);
		// ONLY p-1 and p-2 are actionable (p-3 is release_prod, p-4 is in track prod target sp-a-track-prod, p-5 is executing)!
		// mine=2 (p-2, p-3 submitted by leada).
		code, body = get("tok-leada", "/api/v1/requests?view=pending&limit=2&page=1")
		var rLead pendResp
		_ = json.Unmarshal(body, &rLead)
		wantLead := pendCounts{All: 5, Pending: 4, Executing: 1, Actionable: 2, Mine: 2}
		if code != 200 || rLead.Total != 5 || len(rLead.Items) != 2 || !rLead.HasMore || rLead.Counts != wantLead {
			t.Fatalf("%s leada view=pending mismatch: code=%d resp=%+v want=%+v", storeName, code, rLead, wantLead)
		}

		code, body = get("tok-leada", "/api/v1/requests?view=pending&scope=actionable")
		var rLeadAct pendResp
		_ = json.Unmarshal(body, &rLeadAct)
		if code != 200 || rLeadAct.Total != 2 || len(rLeadAct.Items) != 2 || rLeadAct.Counts != wantLead {
			t.Fatalf("%s leada scope=actionable mismatch: code=%d resp=%+v", storeName, code, rLeadAct)
		}
		for _, it := range rLeadAct.Items {
			if it.ID != "p-1" && it.ID != "p-2" {
				t.Fatalf("%s leada actionable leaked prod/executing item %s", storeName, it.ID)
			}
		}

		// Lead cross-team teamId=t-b must return 0 & zero counts.
		code, body = get("tok-leada", "/api/v1/requests?view=pending&teamId=t-b")
		var rLeadCross pendResp
		_ = json.Unmarshal(body, &rLeadCross)
		if code != 200 || rLeadCross.Total != 0 || len(rLeadCross.Items) != 0 || rLeadCross.Counts != (pendCounts{}) {
			t.Fatalf("%s leada cross-team leaked: code=%d resp=%+v", storeName, code, rLeadCross)
		}

		// 3. Ordinary member deva: sees own 2 pending (p-1, p-4), actionable=0, mine=2.
		code, body = get("tok-deva", "/api/v1/requests?view=pending")
		var rDev pendResp
		_ = json.Unmarshal(body, &rDev)
		wantDev := pendCounts{All: 2, Pending: 2, Executing: 0, Actionable: 0, Mine: 2}
		if code != 200 || rDev.Total != 2 || len(rDev.Items) != 2 || rDev.Counts != wantDev {
			t.Fatalf("%s member deva view=pending mismatch: code=%d resp=%+v want=%+v", storeName, code, rDev, wantDev)
		}

		// 4. Filter by type & q BEFORE counts, invalid scope -> 400, extreme overflow -> empty with real counts.
		code, body = get("tok-admin", "/api/v1/requests?view=pending&type=release")
		var rRel pendResp
		_ = json.Unmarshal(body, &rRel)
		if code != 200 || rRel.Total != 1 || rRel.Counts.All != 1 || rRel.Items[0].ID != "p-3" {
			t.Fatalf("%s view=pending type=release mismatch: code=%d resp=%+v", storeName, code, rRel)
		}

		if c, _ := get("tok-admin", "/api/v1/requests?view=pending&scope=bogus"); c != http.StatusBadRequest {
			t.Fatalf("%s expected 400 on invalid scope, got %d", storeName, c)
		}
		code, body = get("tok-admin", "/api/v1/requests?view=pending&page=9223372036854775807&limit=50")
		var rOver pendResp
		_ = json.Unmarshal(body, &rOver)
		if code != 200 || len(rOver.Items) != 0 || rOver.HasMore || rOver.Total != 6 || rOver.Counts != wantAdm {
			t.Fatalf("%s view=pending overflow mismatch: code=%d resp=%+v", storeName, code, rOver)
		}
	}

	runSuite("sqlite", sqlSt)
	runSuite("memory", memSt)
}

// TestListPerformanceMatrix runs the full 3-tier (100 / 1,000 / 10,000) isolated SQLite benchmark
// when KBPERF_OUT_JSON is set, producing comparable before/after latency, byte, and query metrics.
func TestListPerformanceMatrix(t *testing.T) {
	outPath := os.Getenv("KBPERF_OUT_JSON")
	if outPath == "" {
		t.Skip("set KBPERF_OUT_JSON to run multi-scale performance matrix")
	}
	phase := os.Getenv("KBPERF_PHASE")
	if phase == "" {
		phase = "after"
	}

	prevProcs := runtime.GOMAXPROCS(2)
	defer runtime.GOMAXPROCS(prevProcs)

	tiers := []benchScaleSpec{
		{Name: "S_100", Teams: 10, Members: 100, Spaces: 20, Tracks: 10, RelPerTrack: 10, Tokens: 100, Requests: 100, Invites: 20, Audits: 100, Metrics: 48, Samples: 15},
		{Name: "M_1000", Teams: 40, Members: 500, Spaces: 80, Tracks: 40, RelPerTrack: 25, Tokens: 1000, Requests: 1000, Invites: 80, Audits: 1000, Metrics: 120, Samples: 12},
		{Name: "L_10000", Teams: 80, Members: 1500, Spaces: 200, Tracks: 80, RelPerTrack: 125, Tokens: 2500, Requests: 3000, Invites: 200, Audits: 10000, Metrics: 480, Samples: 8},
	}

	report := benchFullReport{
		Phase:       phase,
		GeneratedAt: time.Now().UTC().Format(time.RFC3339),
		GoVersion:   runtime.Version(),
		GOMAXPROCS:  runtime.GOMAXPROCS(0),
	}

	workbenchSet := map[string]bool{
		"teams_admin":            true,
		"spaces_admin":           true,
		"tokens_admin":           true,
		"requests_pending_admin": true,
		"release_tracks_admin":   true,
		"aikit_teams_admin":      true,
		"audit_24h_admin":        true,
		"audit_24h_denied_admin": true,
	}

	for _, tier := range tiers {
		dbPath := filepath.Join(t.TempDir(), "bench-"+tier.Name+".db")
		seedStart := time.Now()
		h := seedBenchSQLite(t, dbPath, tier)
		seedMs := float64(time.Since(seedStart).Microseconds()) / 1000.0

		sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
		if err != nil {
			t.Fatalf("reopen sqlite %s: %v", tier.Name, err)
		}
		var dbBytes int64
		if fi, err := os.Stat(dbPath); err == nil {
			dbBytes = fi.Size()
		}

		counted := &queryCountingRepo{Repository: sqlSt}
		reg := ext.NewRegistry(ext.NewLocalAuthProvider(counted))
		srv := server.New(server.Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, counted, k8s.NewManager(), reg)
		handler := srv.Handler()

		type scDef struct {
			name string
			role string
			tok  string
			path string
		}
		scenarios := []scDef{
			// Exact 34 baseline scenarios (identical URLs & roles)
			{"teams_admin", "admin", h.adminTok, "/api/v1/teams"},
			{"teams_lead", "lead", h.leadTok, "/api/v1/teams"},
			{"aikit_teams_admin", "admin", h.adminTok, "/api/v1/ai-kit/teams"},
			{"aikit_teams_lead", "lead", h.leadTok, "/api/v1/ai-kit/teams"},
			{"aikit_skills_admin", "admin", h.adminTok, "/api/v1/ai-kit/skills"},
			{"members_admin", "admin", h.adminTok, "/api/v1/members"},
			{"members_team_admin", "admin", h.adminTok, "/api/v1/members?teamId=" + h.targetTeamID},
			{"members_lead", "lead", h.leadTok, "/api/v1/members"},
			{"spaces_admin", "admin", h.adminTok, "/api/v1/spaces"},
			{"spaces_lead", "lead", h.leadTok, "/api/v1/spaces"},
			{"spaces_member", "member", h.memberTok, "/api/v1/spaces"},
			{"tokens_admin", "admin", h.adminTok, "/api/v1/tokens"},
			{"tokens_space_admin", "admin", h.adminTok, "/api/v1/tokens?spaceId=" + h.targetSpaceID},
			{"tokens_lead", "lead", h.leadTok, "/api/v1/tokens"},
			{"tokens_member", "member", h.memberTok, "/api/v1/tokens"},
			{"release_tracks_admin", "admin", h.adminTok, "/api/v1/release-tracks"},
			{"release_tracks_lead", "lead", h.leadTok, "/api/v1/release-tracks"},
			{"requests_all_admin", "admin", h.adminTok, "/api/v1/requests"},
			{"requests_pending_admin", "admin", h.adminTok, "/api/v1/requests?status=pending"},
			{"requests_lead", "lead", h.leadTok, "/api/v1/requests"},
			{"requests_member", "member", h.memberTok, "/api/v1/requests"},
			{"invites_admin", "admin", h.adminTok, "/api/v1/invites"},
			{"audit_default_admin", "admin", h.adminTok, "/api/v1/audit?limit=200"},
			{"audit_24h_admin", "admin", h.adminTok, "/api/v1/audit?hours=24&limit=200"},
			{"audit_24h_denied_admin", "admin", h.adminTok, "/api/v1/audit?hours=24&onlyDenied=true&limit=200"},
			{"audit_source_ai_admin", "admin", h.adminTok, "/api/v1/audit?source=ai&limit=200"},
			{"audit_space_admin", "admin", h.adminTok, "/api/v1/audit?spaceId=" + h.targetSpaceID + "&limit=200"},
			{"audit_taskid_admin", "admin", h.adminTok, "/api/v1/audit?taskId=" + h.targetTaskID + "&limit=200"},
			{"audit_lead_24h", "lead", h.leadTok, "/api/v1/audit?hours=24&limit=200"},
			{"audit_task_replay_admin", "admin", h.adminTok, "/api/v1/audit/task?taskId=" + h.targetTaskID + "&spaceId=" + h.targetSpaceID + "&tokenId=" + h.targetTokenID},
			{"audit_export_denied_admin", "admin", h.adminTok, "/api/v1/audit/export?hours=24&onlyDenied=true"},
			{"portal_me_member", "member", h.memberTok, "/api/v1/portal/me"},
			{"portal_aikit_member", "member", h.memberTok, "/api/v1/portal/ai-kit"},
			{"metrics_series_admin", "admin", h.adminTok, "/api/v1/metrics/series?clusterId=host"},
			// Optional on-demand / paginated frontend contract modes
			{"opt_release_tracks_all_summary", "admin", h.adminTok, "/api/v1/release-tracks?releaseLimit=0"},
			{"opt_release_tracks_summary", "admin", h.adminTok, "/api/v1/release-tracks?limit=20&offset=0&releaseLimit=0"},
			{"opt_release_tracks_top5", "admin", h.adminTok, "/api/v1/release-tracks?limit=20&offset=0&releaseLimit=5"},
			{"opt_release_track_single", "admin", h.adminTok, "/api/v1/release-tracks/" + h.targetTrackID},
			{"opt_release_track_by_query", "admin", h.adminTok, "/api/v1/release-tracks?trackId=" + h.targetTrackID},
			{"opt_track_releases_page1", "admin", h.adminTok, "/api/v1/release-tracks/" + h.targetTrackID + "/releases?limit=20&offset=0"},
			{"opt_requests_page1", "admin", h.adminTok, "/api/v1/requests?limit=50&offset=0"},
			{"opt_requests_pending_view_page1", "admin", h.adminTok, "/api/v1/requests?view=pending&limit=50&page=1"},
			{"opt_requests_history_page1", "admin", h.adminTok, "/api/v1/requests?view=history&limit=50&page=1"},
			{"opt_requests_history_approved", "admin", h.adminTok, "/api/v1/requests?view=history&outcome=approved&limit=50&page=1"},
			{"opt_requests_history_auto", "admin", h.adminTok, "/api/v1/requests?view=history&outcome=auto&limit=50&page=1"},
			{"opt_tokens_page1", "admin", h.adminTok, "/api/v1/tokens?limit=50&offset=0"},
			{"opt_members_page1", "admin", h.adminTok, "/api/v1/members?limit=50&offset=0"},
			{"opt_audit_page2_total", "admin", h.adminTok, "/api/v1/audit?hours=24&limit=50&page=2&includeTotal=true"},
		}

		tr := benchTierReport{
			Tier:    tier,
			SeedMs:  math.Round(seedMs*100) / 100,
			DBBytes: dbBytes,
		}

		for _, sc := range scenarios {
			doReq := func() (int, int, int, int64, float64) {
				counted.reset()
				req := httptest.NewRequest(http.MethodGet, sc.path, nil)
				req.Header.Set("Authorization", "Bearer "+sc.tok)
				rec := httptest.NewRecorder()
				start := time.Now()
				handler.ServeHTTP(rec, req)
				durMs := float64(time.Since(start).Microseconds()) / 1000.0
				body := rec.Body.Bytes()
				return rec.Code, len(body), benchCountItems(body), counted.count(), durMs
			}
			code, _, _, _, warmDur := doReq()
			if code != http.StatusOK {
				t.Fatalf("tier=%s scenario=%s expected 200 got %d", tier.Name, sc.name, code)
			}
			_, _, _, _, _ = doReq()

			samples := tier.Samples
			if warmDur > 250 && samples > 5 {
				samples = 5
			}
			durs := make([]float64, 0, samples)
			var lastBytes, lastItems int
			var lastCalls int64
			var sumMs float64
			for i := 0; i < samples; i++ {
				c, b, it, calls, d := doReq()
				if c != http.StatusOK {
					t.Fatalf("tier=%s scenario=%s run %d status=%d", tier.Name, sc.name, i, c)
				}
				durs = append(durs, d)
				sumMs += d
				lastBytes = b
				lastItems = it
				lastCalls = calls
			}
			sort.Float64s(durs)
			m := benchScenarioMetric{
				Name:       sc.name,
				Role:       sc.role,
				Path:       sc.path,
				Status:     http.StatusOK,
				Samples:    samples,
				ItemCount:  lastItems,
				RespBytes:  lastBytes,
				StoreCalls: lastCalls,
				MinMs:      math.Round(durs[0]*1000) / 1000,
				P50Ms:      math.Round(benchPercentile(durs, 0.50)*1000) / 1000,
				P95Ms:      math.Round(benchPercentile(durs, 0.95)*1000) / 1000,
				P99Ms:      math.Round(benchPercentile(durs, 0.99)*1000) / 1000,
				MaxMs:      math.Round(durs[len(durs)-1]*1000) / 1000,
				MeanMs:     math.Round((sumMs/float64(samples))*1000) / 1000,
			}
			tr.Scenarios = append(tr.Scenarios, m)
			if workbenchSet[sc.name] {
				tr.WorkbenchSumP50Ms += m.P50Ms
				tr.WorkbenchSumP95Ms += m.P95Ms
				tr.WorkbenchSumCalls += m.StoreCalls
				tr.WorkbenchSumBytes += m.RespBytes
			}
		}
		tr.WorkbenchSumP50Ms = math.Round(tr.WorkbenchSumP50Ms*100) / 100
		tr.WorkbenchSumP95Ms = math.Round(tr.WorkbenchSumP95Ms*100) / 100
		report.Tiers = append(report.Tiers, tr)
		_ = sqlSt.Close()
	}

	raw, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Fatalf("marshal report: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		t.Fatalf("mkdir output: %v", err)
	}
	if err := os.WriteFile(outPath, raw, 0o644); err != nil {
		t.Fatalf("write output: %v", err)
	}
	t.Logf("wrote %s report to %s", phase, outPath)
}

// BenchmarkListHotPathsSQLite provides a repeatable `go test -bench` entry point for CI/local regression checks.
func BenchmarkListHotPathsSQLite(b *testing.B) {
	spec := benchScaleSpec{
		Name: "B_1000", Teams: 40, Members: 500, Spaces: 80, Tracks: 40, RelPerTrack: 25,
		Tokens: 1000, Requests: 1000, Invites: 80, Audits: 1000, Metrics: 120, Samples: 1,
	}
	dbPath := filepath.Join(b.TempDir(), "bench.db")
	h := seedBenchSQLite(b, dbPath, spec)
	sqlSt, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		b.Fatalf("open sqlite: %v", err)
	}
	defer sqlSt.Close()

	srv := server.New(server.Config{Mode: "control", PublicURL: "http://127.0.0.1:8080"}, sqlSt, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(sqlSt)))
	handler := srv.Handler()

	cases := []struct {
		name string
		tok  string
		path string
	}{
		{"ReleaseTracksFull", h.adminTok, "/api/v1/release-tracks"},
		{"ReleaseTracksSummary", h.adminTok, "/api/v1/release-tracks?limit=20&releaseLimit=0"},
		{"ReleaseTrackSingle", h.adminTok, "/api/v1/release-tracks/" + h.targetTrackID},
		{"RequestsPendingViewPage1", h.adminTok, "/api/v1/requests?view=pending&limit=50&page=1"},
		{"RequestsHistoryPage1", h.adminTok, "/api/v1/requests?view=history&limit=50&page=1"},
		{"RequestsHistoryApproved", h.adminTok, "/api/v1/requests?view=history&outcome=approved&limit=50&page=1"},
		{"AIKitTeams", h.adminTok, "/api/v1/ai-kit/teams"},
		{"Audit24hDenied", h.adminTok, "/api/v1/audit?hours=24&onlyDenied=true&limit=200"},
		{"AuditTaskID", h.adminTok, "/api/v1/audit?taskId=" + h.targetTaskID + "&limit=200"},
		{"PortalMeMember", h.memberTok, "/api/v1/portal/me"},
		{"RequestsMember", h.memberTok, "/api/v1/requests"},
	}

	for _, tc := range cases {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				req := httptest.NewRequest(http.MethodGet, tc.path, nil)
				req.Header.Set("Authorization", "Bearer "+tc.tok)
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					b.Fatalf("status=%d", rec.Code)
				}
			}
		})
	}
}
