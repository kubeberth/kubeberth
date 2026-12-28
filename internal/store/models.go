package store

import "time"

type Permissions struct {
	Preset           string `json:"preset"`           // edit | deploy | readonly | custom
	AllowWrite       bool   `json:"allowWrite"`       // create / update / patch safe workloads & config
	AllowDelete      bool   `json:"allowDelete"`      // delete non-stateful resources
	AllowExec        bool   `json:"allowExec"`        // pods/exec, pods/attach
	AllowPortForward bool   `json:"allowPortForward"` // pods/portforward (local self-testing)
	AllowSecrets     bool   `json:"allowSecrets"`     // read/write raw secrets (false by default: use Secret Vault blind ref!)
}

// PermissionsFromPreset returns safe defaults.
// v0.2: AllowSecrets defaults to false so AI agents cannot dump plaintext Secrets to external LLMs;
// instead they reference Secret names/keys via Secret Vault (`secretKeyRef`).
func PermissionsFromPreset(preset string) Permissions {
	switch preset {
	case "readonly":
		return Permissions{Preset: "readonly", AllowWrite: false, AllowDelete: false, AllowExec: false, AllowPortForward: false, AllowSecrets: false}
	case "deploy":
		return Permissions{Preset: "deploy", AllowWrite: true, AllowDelete: true, AllowExec: false, AllowPortForward: true, AllowSecrets: false}
	default:
		return Permissions{Preset: "edit", AllowWrite: true, AllowDelete: true, AllowExec: true, AllowPortForward: true, AllowSecrets: false}
	}
}

type ResourceQuotaSpec struct {
	CPULimit     string `json:"cpuLimit,omitempty"`     // e.g. "8" or "8000m"
	MemoryLimit  string `json:"memoryLimit,omitempty"`  // e.g. "16Gi"
	StorageLimit string `json:"storageLimit,omitempty"` // e.g. "100Gi"
	MaxPods      int    `json:"maxPods,omitempty"`      // e.g. 50
	MaxSpaces    int    `json:"maxSpaces,omitempty"`    // team-level cap on total spaces (0 = unlimited)
}

// ApprovalPolicy governs tri-color (Green / Yellow / Red) risk-based approval automation.
type ApprovalPolicy struct {
	AutoApproveStorageMaxGi int  `json:"autoApproveStorageMaxGi"` // Green: dev storage <= N Gi auto-approved (default 10; 0 disables)
	AutoApproveDevHTTPRoute bool `json:"autoApproveDevHttpRoute"` // Green: dev HTTP route under baseDomain with healthy target auto-approved
	DefaultLeaseHours       int  `json:"defaultLeaseHours"`       // Yellow: temporary preview lease TTL in hours (default 24)
	RequireManualForNonDev  bool `json:"requireManualForNonDev"`  // Red: non-dev clusters (test/staging/prod) always require human approval
}

func DefaultApprovalPolicy() ApprovalPolicy {
	return ApprovalPolicy{
		AutoApproveStorageMaxGi: 10,
		AutoApproveDevHTTPRoute: true,
		DefaultLeaseHours:       24,
		RequireManualForNonDev:  true,
	}
}

type ClusterPoolConfig struct {
	GatewayPlugin          string         `json:"gatewayPlugin"`          // "" (disabled) | gateway-api | envoy-gateway | kong | istio | traefik
	GatewayClassName       string         `json:"gatewayClassName,omitempty"`
	GatewayName            string         `json:"gatewayName"`            // Gateway resource name for Gateway API
	GatewayNamespace       string         `json:"gatewayNamespace"`       // Gateway namespace
	GatewayHTTPPort        int            `json:"gatewayHttpPort"`        // Gateway HTTP listener port (default 80; e.g. 8081 on China clouds without port-80 ICP filing)
	AllowEmergencyNodePort bool           `json:"allowEmergencyNodePort"` // Default false
	NodePortStart          int            `json:"nodePortStart"`          // TCP/NodePort pool start, e.g. 30100
	NodePortEnd            int            `json:"nodePortEnd"`            // TCP/NodePort pool end, e.g. 30500
	BaseDomain             string         `json:"baseDomain"`             // e.g. dev.local
	PublicHost             string         `json:"publicHost"`             // External gateway IP or FQDN, e.g. 203.0.113.10
	RouteProvider          string         `json:"routeProvider"`          // Mirrors GatewayPlugin
	DefaultContainerCPU    string         `json:"defaultContainerCpu"`    // LimitRange default, e.g. "500m"
	DefaultContainerMemory string         `json:"defaultContainerMemory"` // LimitRange default, e.g. "512Mi"
	ApprovalPolicy         ApprovalPolicy `json:"approvalPolicy"`         // Tri-color Green/Yellow/Red rules
}

func DefaultClusterPoolConfig() ClusterPoolConfig {
	return ClusterPoolConfig{
		GatewayPlugin:          "",
		GatewayName:            "kubeberth-gateway",
		GatewayNamespace:       "kubeberth-system",
		GatewayHTTPPort:        80,
		AllowEmergencyNodePort: false,
		NodePortStart:          30100,
		NodePortEnd:            30500,
		BaseDomain:             "dev.local",
		RouteProvider:          "",
		DefaultContainerCPU:    "500m",
		DefaultContainerMemory: "512Mi",
		ApprovalPolicy:         DefaultApprovalPolicy(),
	}
}

// SpaceGuardrails provides per-resource interception toggles inside a Project Space.
type SpaceGuardrails struct {
	RestrictSecrets                bool     `json:"restrictSecrets"`
	AllowedSecrets                 []string `json:"allowedSecrets,omitempty"`
	RestrictServiceAccounts        bool     `json:"restrictServiceAccounts"`
	AllowedServiceAccounts         []string `json:"allowedServiceAccounts,omitempty"`
	DisableServiceAccountAutomount bool     `json:"disableServiceAccountAutomount"`
	RestrictEgress                 bool     `json:"restrictEgress"`
	EgressPolicyStatus             string   `json:"egressPolicyStatus,omitempty"` // Server-owned submission status; never proof of CNI enforcement.

	BlockDirectPVC      bool `json:"blockDirectPvc"`      // Block direct PVC creation -> guide AI to OpenAPI storage request
	BlockDirectExposure bool `json:"blockDirectExposure"` // Block direct Ingress / Gateway / NodePort / LoadBalancer -> guide AI to OpenAPI
	BlockHostPath       bool `json:"blockHostPath"`       // Block hostPath mounts in workloads
	BlockStatefulDelete bool `json:"blockStatefulDelete"` // v0.2: Block DELETE on PVC & StatefulSet to prevent accidental data loss
}

func DefaultSpaceGuardrails() SpaceGuardrails {
	return SpaceGuardrails{
		BlockDirectPVC:      true,
		BlockDirectExposure: true,
		BlockHostPath:       true,
		BlockStatefulDelete: true,
	}
}

type Team struct {
	ID              string            `json:"id"`
	Name            string            `json:"name"`
	Description     string            `json:"description"`
	ApproverName    string            `json:"approverName"`
	ApproverContact string            `json:"approverContact"`
	Quota           ResourceQuotaSpec `json:"quota"`
	CreatedAt       time.Time         `json:"createdAt"`
	UpdatedAt       time.Time         `json:"updatedAt"`
}

// TeamMembership binds a Member to a Team with an independent per-team role (lead | dev | qa | pm).
type TeamMembership struct {
	TeamID   string `json:"teamId"`
	TeamName string `json:"teamName,omitempty"`
	Role     string `json:"role"` // lead | dev | qa | pm
}

// Member represents a developer, PM, QA, lead, or ops person.
// By default CanLogin is false — downstream users do NOT need console accounts.
type Member struct {
	ID           string           `json:"id"`
	Username     string           `json:"username"`
	DisplayName  string           `json:"displayName"`
	TeamID       string           `json:"teamId"`
	TeamName     string           `json:"teamName,omitempty"`
	Role         string           `json:"role"` // Platform role (admin | ops) or derived highest team role (lead | dev | qa | pm)
	Memberships  []TeamMembership `json:"memberships,omitempty"`
	CanLogin     bool             `json:"canLogin"`
	HasPassword  bool             `json:"hasPassword,omitempty"`
	PasswordHash string           `json:"-"`
	Disabled     bool             `json:"disabled"`
	CreatedAt    time.Time        `json:"createdAt"`
	UpdatedAt    time.Time        `json:"updatedAt"`
}

func NormalizeTeamRole(role string) string {
	switch role {
	case "lead", "dev", "qa", "pm":
		return role
	default:
		return "dev"
	}
}

// NormalizeMemberships keeps Member.Memberships, Member.TeamID, and Member.Role mutually consistent
// while preserving backward compatibility with legacy single-team records.
func (m *Member) NormalizeMemberships() {
	if m == nil {
		return
	}
	isPlatform := m.Role == "admin" || m.Role == "ops"
	if len(m.Memberships) > 0 {
		seen := make(map[string]int, len(m.Memberships))
		clean := make([]TeamMembership, 0, len(m.Memberships))
		for _, tm := range m.Memberships {
			tid := tm.TeamID
			if tid == "" {
				continue
			}
			role := NormalizeTeamRole(tm.Role)
			if isPlatform && (tm.Role == "admin" || tm.Role == "ops") {
				role = "lead"
			}
			if idx, ok := seen[tid]; ok {
				clean[idx].Role = role
				if tm.TeamName != "" {
					clean[idx].TeamName = tm.TeamName
				}
			} else {
				seen[tid] = len(clean)
				clean = append(clean, TeamMembership{TeamID: tid, TeamName: tm.TeamName, Role: role})
			}
		}
		m.Memberships = clean
		if len(clean) > 0 {
			m.TeamID = clean[0].TeamID
			if !isPlatform {
				derived := clean[0].Role
				for _, tm := range clean {
					if tm.Role == "lead" {
						derived = "lead"
						break
					}
				}
				m.Role = derived
			}
		} else {
			m.TeamID = ""
			if !isPlatform {
				m.Role = NormalizeTeamRole(m.Role)
			}
		}
		return
	}
	// Legacy record without explicit Memberships: derive from TeamID + Role.
	if m.TeamID != "" {
		if isPlatform {
			m.Memberships = []TeamMembership{{TeamID: m.TeamID, TeamName: m.TeamName, Role: "lead"}}
		} else {
			r := NormalizeTeamRole(m.Role)
			m.Role = r
			m.Memberships = []TeamMembership{{TeamID: m.TeamID, TeamName: m.TeamName, Role: r}}
		}
	} else if !isPlatform {
		m.Role = NormalizeTeamRole(m.Role)
	}
}

func (m *Member) HasTeam(teamID string) bool {
	if m == nil || teamID == "" {
		return false
	}
	if len(m.Memberships) > 0 {
		for _, tm := range m.Memberships {
			if tm.TeamID == teamID {
				return true
			}
		}
		return false
	}
	return m.TeamID == teamID
}

func (m *Member) RoleInTeam(teamID string) string {
	if m == nil || teamID == "" {
		return ""
	}
	if m.Role == "admin" || m.Role == "ops" {
		return m.Role
	}
	if len(m.Memberships) > 0 {
		for _, tm := range m.Memberships {
			if tm.TeamID == teamID {
				return NormalizeTeamRole(tm.Role)
			}
		}
		return ""
	}
	if m.TeamID == teamID {
		return NormalizeTeamRole(m.Role)
	}
	return ""
}

func (m *Member) IsLeadOf(teamID string) bool {
	if m == nil || m.Role == "admin" || m.Role == "ops" {
		return false
	}
	return m.RoleInTeam(teamID) == "lead"
}

func (m *Member) ManagedTeamIDs() []string {
	if m == nil || m.Role == "admin" || m.Role == "ops" {
		return nil
	}
	if len(m.Memberships) > 0 {
		var out []string
		for _, tm := range m.Memberships {
			if tm.TeamID != "" && tm.Role == "lead" {
				out = append(out, tm.TeamID)
			}
		}
		return out
	}
	if m.Role == "lead" && m.TeamID != "" {
		return []string{m.TeamID}
	}
	return nil
}

func (m *Member) AccessibleTeamIDs() []string {
	if m == nil {
		return nil
	}
	if len(m.Memberships) > 0 {
		out := make([]string, 0, len(m.Memberships))
		for _, tm := range m.Memberships {
			if tm.TeamID != "" {
				out = append(out, tm.TeamID)
			}
		}
		return out
	}
	if m.TeamID != "" {
		return []string{m.TeamID}
	}
	return nil
}

type Cluster struct {
	ID                  string            `json:"id"`
	Name                string            `json:"name"`
	Env                 string            `json:"env"` // dev | test | staging | prod
	Description         string            `json:"description"`
	KubeconfigRaw       string            `json:"-"`
	APIServerURL        string            `json:"apiServerUrl"`
	K8sVersion          string            `json:"k8sVersion"`
	Arch                string            `json:"arch"` // amd64 | arm64 | multi
	DefaultStorageClass string            `json:"defaultStorageClass"`
	DefaultIngressClass string            `json:"defaultIngressClass"`
	HasMetricsServer    bool              `json:"hasMetricsServer"`
	PoolConfig          ClusterPoolConfig `json:"poolConfig"`
	Status              string            `json:"status"` // connected | error
	LastError           string            `json:"lastError,omitempty"`
	CreatedAt           time.Time         `json:"createdAt"`
	UpdatedAt           time.Time         `json:"updatedAt"`
}

// Space (项目空间) is an isolated application sandbox mapped 1:1 to a K8s Namespace under a Team.
type Space struct {
	Environment       string            `json:"environment,omitempty"` // Explicit environment; empty keeps legacy spaces unclassified.
	ID                string            `json:"id"`
	ClusterID         string            `json:"clusterId"`
	ClusterName       string            `json:"clusterName,omitempty"`
	ClusterEnv        string            `json:"clusterEnv,omitempty"`
	TeamID            string            `json:"teamId"`
	TeamName          string            `json:"teamName,omitempty"`
	Name              string            `json:"name"`
	Namespace         string            `json:"namespace"`
	Description       string            `json:"description"`
	RegistryID        string            `json:"registryId,omitempty"`
	RegistryURL       string            `json:"registryUrl"`
	RegistrySecret    string            `json:"registrySecret,omitempty"`
	Quota             ResourceQuotaSpec `json:"quota"`
	Guardrails        SpaceGuardrails   `json:"guardrails"`
	StrictGuardrails  bool              `json:"strictGuardrails"`
	Frozen            bool              `json:"frozen"`                      // v0.2: Production Lock (read-only for AI tokens)
	Sleeping          bool              `json:"sleeping"`                    // v0.2: Sleep Mode (workloads scaled to 0)
	AutoSleepSchedule string            `json:"autoSleepSchedule,omitempty"` // v0.4/v1.0: Daily auto-sleep HH:MM (e.g. "22:00")
	SleepReplicas     map[string]int32  `json:"sleepReplicas,omitempty"`     // Saved replicas before sleeping
	TTLExpiresAt      *time.Time        `json:"ttlExpiresAt,omitempty"`      // Optional space TTL expiration reminder
	SourceRef         string            `json:"sourceRef,omitempty"`         // Optional Git HTTPS repo URL
	SourceBranch      string            `json:"sourceBranch,omitempty"`      // Optional default Git branch/ref
	Annotations       map[string]string `json:"annotations,omitempty"`
	OwnerMemberID     string            `json:"ownerMemberId"`
	OwnerUsername     string            `json:"ownerUsername,omitempty"`
	CreatedAt         time.Time         `json:"createdAt"`
	UpdatedAt         time.Time         `json:"updatedAt"`
}

// SpaceSnapshot stores a point-in-time YAML manifest backup of workloads, Services & ConfigMaps.
type SpaceSnapshot struct {
	ID            string    `json:"id"`
	SpaceID       string    `json:"spaceId"`
	ClusterID     string    `json:"clusterId"`
	Namespace     string    `json:"namespace"`
	Label         string    `json:"label"`
	Note          string    `json:"note,omitempty"`
	ResourceCount int       `json:"resourceCount"`
	ManifestYAML  string    `json:"manifestYaml,omitempty"`
	CreatedBy     string    `json:"createdBy"`
	CreatedAt     time.Time `json:"createdAt"`
}

// RegistryConfig represents an external (ACR/Harbor/DockerHub/GHCR) or cluster-local container registry.
type RegistryConfig struct {
	ID              string    `json:"id"`
	Name            string    `json:"name"`
	Provider        string    `json:"provider"` // acr | harbor | dockerhub | ghcr | cluster-local | custom
	URL             string    `json:"url"`      // e.g. registry.cn-hangzhou.aliyuncs.com
	NamespacePrefix string    `json:"namespacePrefix,omitempty"`
	Username        string    `json:"username,omitempty"`
	Password        string    `json:"-"`
	HasAuth         bool      `json:"hasAuth"`
	Insecure        bool      `json:"insecure"`
	IsDefault       bool      `json:"isDefault"`
	Description     string    `json:"description,omitempty"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// BuildRecord tracks an in-cluster Kaniko / BuildKit source-to-image Job (zero local Docker required).
type BuildRecord struct {
	TaskTokenID    string    `json:"taskTokenId,omitempty"`
	TaskID         string    `json:"taskId,omitempty"`
	ID             string    `json:"id"`
	ClusterID      string    `json:"clusterId"`
	SpaceID        string    `json:"spaceId"`
	Namespace      string    `json:"namespace"`
	AppName        string    `json:"appName"`
	GitURL         string    `json:"gitUrl"`
	GitRef         string    `json:"gitRef"`
	ContextDir     string    `json:"contextDir"`
	DockerfilePath string    `json:"dockerfilePath"`
	TargetImage    string    `json:"targetImage"`
	TargetArch     string    `json:"targetArch"`
	JobName        string    `json:"jobName"`
	Status         string    `json:"status"` // queued | running | succeeded | failed
	TriggeredBy    string    `json:"triggeredBy"`
	ErrorMsg       string    `json:"errorMsg,omitempty"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

func (grant *KubeconfigToken) ExpiredAt(at time.Time) bool {
	return grant == nil || (grant.ExpiresAt != nil && !at.Before(*grant.ExpiresAt))
}

type KubeconfigToken struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	MemberID    string      `json:"memberId"`
	Username    string      `json:"username,omitempty"`
	DisplayName string      `json:"displayName,omitempty"`
	TeamID      string      `json:"teamId,omitempty"`
	TeamName    string      `json:"teamName,omitempty"`
	ClusterID   string      `json:"clusterId"`
	ClusterName string      `json:"clusterName,omitempty"`
	SpaceID     string      `json:"spaceId"`
	SpaceName   string      `json:"spaceName,omitempty"`
	Namespace   string      `json:"namespace"`
	Permissions Permissions `json:"permissions"`
	TokenHash   string      `json:"-"`
	TokenPrefix string      `json:"tokenPrefix"`
	Revoked     bool        `json:"revoked"`
	ExpiresAt   *time.Time  `json:"expiresAt,omitempty"`
	LastUsedAt  *time.Time  `json:"lastUsedAt,omitempty"`
	CreatedAt   time.Time   `json:"createdAt"`
}

// ResourceRequest represents an infrastructure resource request submitted by AI (via OpenAPI) or admin.
type ProductionChange struct {
	Action       string `json:"action"`
	Kind         string `json:"kind,omitempty"`
	Name         string `json:"name,omitempty"`
	Replicas     int32  `json:"replicas,omitempty"`
	SnapshotID   string `json:"snapshotId,omitempty"`
	ReleaseID    string `json:"releaseId,omitempty"`
	ManifestYAML string `json:"manifestYaml,omitempty"`
}

type ResourceRequest struct {
	Change          *ProductionChange `json:"change,omitempty"`
	PreviewRevision string            `json:"previewRevision,omitempty"`
	ExecutionReason string            `json:"executionReason,omitempty"`
	TaskTokenID     string            `json:"taskTokenId,omitempty"`
	TaskID          string            `json:"taskId,omitempty"`
	ID              string            `json:"id"`
	Type            string            `json:"type"`   // storage | route | nodeport | quota | release_prod | production_change
	Status          string            `json:"status"` // pending | executing | approved | rejected | expired | failed
	ClusterID       string            `json:"clusterId"`
	ClusterName     string            `json:"clusterName,omitempty"`
	TeamID          string            `json:"teamId"`
	TeamName        string            `json:"teamName,omitempty"`
	SpaceID         string            `json:"spaceId"`
	SpaceName       string            `json:"spaceName,omitempty"`
	Namespace       string            `json:"namespace"`
	MemberID        string            `json:"memberId"`
	Username        string            `json:"username"`
	Reason          string            `json:"reason"`

	// v0.2 Tri-color risk tier & lease tracking
	RiskTier     string     `json:"riskTier,omitempty"` // green | yellow | red
	AutoApproved bool       `json:"autoApproved,omitempty"`
	LeaseHours   int        `json:"leaseHours,omitempty"`
	ExpiresAt    *time.Time `json:"expiresAt,omitempty"`

	// Requested parameters (AI-provided, infrastructure-agnostic)
	Protocol       string            `json:"protocol,omitempty"` // http | tcp (for route requests)
	VolumeName     string            `json:"volumeName,omitempty"`
	Size           string            `json:"size,omitempty"` // e.g. "20Gi"
	ServiceName    string            `json:"serviceName,omitempty"`
	ServicePort    int               `json:"servicePort,omitempty"`
	Subdomain      string            `json:"subdomain,omitempty"`
	TargetQuota    ResourceQuotaSpec `json:"targetQuota,omitempty"`
	ReleaseID      string            `json:"releaseId,omitempty"`      // For release_prod approval requests
	ReleaseVersion string            `json:"releaseVersion,omitempty"` // e.g. "v1.0.0"
	TrackName      string            `json:"trackName,omitempty"`      // ReleaseTrack display name

	// Live health enrichment (populated on admin list for visibility before approving)
	TargetServiceHealth string `json:"targetServiceHealth,omitempty"` // healthy | unhealthy | missing

	// Resolution filled on approval/rejection by platform/admin
	ClaimName     string     `json:"claimName,omitempty"`
	StorageClass  string     `json:"storageClass,omitempty"`
	StaticPVName  string     `json:"staticPvName,omitempty"`
	AllocatedPort int        `json:"allocatedPort,omitempty"`
	AllocatedHost string     `json:"allocatedHost,omitempty"`
	AccessURL     string     `json:"accessUrl,omitempty"`
	ResourceName  string     `json:"resourceName,omitempty"`
	RouteProvider string     `json:"routeProvider,omitempty"`
	RejectReason  string     `json:"rejectReason,omitempty"`
	ReviewedBy    string     `json:"reviewedBy,omitempty"`
	ReviewedAt    *time.Time `json:"reviewedAt,omitempty"`

	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// ResourceRequestHistoryCounts summarizes processed request counts across the full filtered
// history scope (excluding pending/executing) prior to outcome slicing and pagination.
type ResourceRequestHistoryCounts struct {
	All      int `json:"all"`
	Approved int `json:"approved"`
	Auto     int `json:"auto"`
	Rejected int `json:"rejected"`
	Expired  int `json:"expired"`
	Failed   int `json:"failed"`
}

// ChartRecord is a Helm Chart version stored in the optional Chart Catalog.
type ChartRecord struct {
	ID              string            `json:"id"`
	Name            string            `json:"name"`
	Version         string            `json:"version"`
	AppVersion      string            `json:"appVersion"`
	Description     string            `json:"description"`
	SourceClusterID string            `json:"sourceClusterId"`
	SourceSpaceID   string            `json:"sourceSpaceId"`
	SourceNamespace string            `json:"sourceNamespace"`
	SourceRef       string            `json:"sourceRef,omitempty"`
	Images          []string          `json:"images"`
	ArchiveSize     int               `json:"archiveSize"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	CreatedBy       string            `json:"createdBy"`
	CreatedAt       time.Time         `json:"createdAt"`
	ArchiveBytes    []byte            `json:"-"`
}

type ResourceAttribution struct {
	ClusterID        string    `json:"clusterId"`
	Namespace        string    `json:"namespace"`
	APIGroup         string    `json:"apiGroup"`
	Resource         string    `json:"resource"`
	Name             string    `json:"name"`
	CreatedByUserID  string    `json:"createdByUserId"`
	CreatedByUser    string    `json:"createdByUser"`
	CreatedByTokenID string    `json:"createdByTokenId"`
	CreatedAt        time.Time `json:"createdAt"`
	UpdatedByUserID  string    `json:"updatedByUserId"`
	UpdatedByUser    string    `json:"updatedByUser"`
	UpdatedByTokenID string    `json:"updatedByTokenId"`
	UpdatedAt        time.Time `json:"updatedAt"`
}

type AuditEvent struct {
	Source      string    `json:"source,omitempty"`
	RequestID   string    `json:"requestId,omitempty"`
	TaskID      string    `json:"taskId,omitempty"`
	ID          int64     `json:"id"`
	ClusterID   string    `json:"clusterId"`
	TeamID      string    `json:"teamId"`
	SpaceID     string    `json:"spaceId"`
	MemberID    string    `json:"memberId"`
	Username    string    `json:"username"`
	TokenID     string    `json:"tokenId"`
	TokenName   string    `json:"tokenName"`
	Verb        string    `json:"verb"`
	APIGroup    string    `json:"apiGroup"`
	Resource    string    `json:"resource"`
	Namespace   string    `json:"namespace"`
	Name        string    `json:"name"`
	Subresource string    `json:"subresource"`
	StatusCode  int       `json:"statusCode"`
	DurationMs  int64     `json:"durationMs"`
	UserAgent   string    `json:"userAgent"`
	RemoteAddr  string    `json:"remoteAddr"`
	IsExec      bool      `json:"isExec"`
	Denied      bool      `json:"denied"`
	Detail      string    `json:"detail,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
}

type AuditFilter struct {
	TokenID    string
	TaskID     string
	OnlyDenied bool
	OnlyFailed bool
	ClusterID  string
	TeamID     string
	TeamIDs    []string
	SpaceID    string
	Namespace  string
	MemberID   string
	Username   string
	Usernames  []string
	Verb       string
	Verbs      []string
	Source     string
	OnlyExec   bool
	Since      *time.Time
	Limit      int
	Offset     int
}

type PluginAITool struct {
	Name        string `json:"name"`
	Method      string `json:"method"`
	Path        string `json:"path"`
	Description string `json:"description"`
}

type Plugin struct {
	ID           string            `json:"id"`
	Name         string            `json:"name"`
	DisplayName  string            `json:"displayName"`
	Type         string            `json:"type"`
	DisplayTier  string            `json:"displayTier,omitempty"` // infrastructure | space | global
	GatewayKind  string            `json:"gatewayKind,omitempty"`
	Description  string            `json:"description"`
	Endpoint     string            `json:"endpoint"`
	UISlots      []string          `json:"uiSlots,omitempty"`
	Capabilities []string          `json:"capabilities,omitempty"`
	AITools      []PluginAITool    `json:"aiTools,omitempty"`
	SecretToken  string            `json:"-"`
	HasSecret    bool              `json:"hasSecret"`
	Enabled      bool              `json:"enabled"`
	Config       map[string]string `json:"config,omitempty"`
	CreatedAt    time.Time         `json:"createdAt"`
	UpdatedAt    time.Time         `json:"updatedAt"`
}

// MetricPoint captures a real periodic platform snapshot persisted in SQLite/PG/MySQL
// to drive real Overview trend sparklines with zero hardcoded/fake numbers.
type MetricPoint struct {
	ID           int64     `json:"id"`
	ClusterID    string    `json:"clusterId"`
	SpaceCount   int       `json:"spaceCount"`
	RunningPods  int       `json:"runningPods"`
	TotalPods    int       `json:"totalPods"`
	StorageBytes int64     `json:"storageBytes"`
	CPUMilli     int64     `json:"cpuMilli"`
	PendingCount int       `json:"pendingCount"`
	RecordedAt   time.Time `json:"recordedAt"`
}

// --- v0.3.0 Module A: Releases (Dev -> Test -> Prod Immutable Promotion + Standard Helm Chart Export) ---

// EnvOverlay defines deterministic per-environment overrides applied when promoting an immutable AppRelease.
type EnvOverlay struct {
	Replicas       int               `json:"replicas,omitempty"`       // Override Deployment/StatefulSet replicas (>0)
	CPULimit       string            `json:"cpuLimit,omitempty"`       // e.g. "1000m"
	MemoryLimit    string            `json:"memoryLimit,omitempty"`    // e.g. "1Gi"
	GatewayHost    string            `json:"gatewayHost,omitempty"`    // e.g. "order-prod.example.com"
	RegistryPrefix string            `json:"registryPrefix,omitempty"` // Optional private registry rewrite prefix
	VaultSecretMap map[string]string `json:"vaultSecretMap,omitempty"` // devSecretName -> targetEnvSecretName (isolates prod secrets!)
}

// ReleaseTrack binds a single application's Dev -> Test -> Prod Project Spaces (even across different clusters).
type ReleaseTrack struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	Description     string     `json:"description"`
	TeamID          string     `json:"teamId"`
	TeamName        string     `json:"teamName,omitempty"`
	DevSpaceID      string     `json:"devSpaceId"`
	TestSpaceID     string     `json:"testSpaceId,omitempty"`
	ProdSpaceID     string     `json:"prodSpaceId,omitempty"`
	TestOverlay     EnvOverlay `json:"testOverlay"`
	ProdOverlay     EnvOverlay `json:"prodOverlay"`
	RequireTestPass bool       `json:"requireTestPass"` // Must pass QA verify before promoting to Prod
	AutoFreezeProd  bool       `json:"autoFreezeProd"`  // Auto-enable Production Lock after Prod deploy
	CreatedBy       string     `json:"createdBy"`
	CreatedAt       time.Time  `json:"createdAt"`
	UpdatedAt       time.Time  `json:"updatedAt"`
}

// AppRelease is an immutable, image-locked application version cut from a Dev Space and promoted across Test & Prod.
type AppRelease struct {
	ID                     string     `json:"id"`
	TrackID                string     `json:"trackId"`
	TrackName              string     `json:"trackName,omitempty"`
	TeamID                 string     `json:"teamId,omitempty"`
	Version                string     `json:"version"` // e.g. v1.0.0
	Notes                  string     `json:"notes,omitempty"`
	ManifestYAML           string     `json:"manifestYaml,omitempty"`
	Images                 []string   `json:"images,omitempty"`
	Resources              []string   `json:"resources,omitempty"` // e.g. ["Deployment/order-web", "Service/order-web"]
	HasMigration           bool       `json:"hasMigration"`
	CurrentStage           string     `json:"currentStage"` // dev | test | prod
	TestStatus             string     `json:"testStatus"`   // pending | deployed | verified | failed
	TestDeploymentRevision string     `json:"testDeploymentRevision,omitempty"`
	TestVerifiedBy         string     `json:"testVerifiedBy,omitempty"`
	TestVerifiedAt         *time.Time `json:"testVerifiedAt,omitempty"`
	ProdStatus             string     `json:"prodStatus"` // pending | approval_pending | deploying | deployed | rolled_back | failed
	ProdStatusReason       string     `json:"prodStatusReason,omitempty"`
	ProdDeployStartedAt    *time.Time `json:"prodDeployStartedAt,omitempty"`
	ProdIsRollback         bool       `json:"prodIsRollback,omitempty"`
	ProdApprovalRequestID  string     `json:"prodApprovalRequestId,omitempty"`
	ProdPreSnapshotID      string     `json:"prodPreSnapshotId,omitempty"`
	ProdPreSnapshotState   string     `json:"prodPreSnapshotState,omitempty"` // captured | first_deploy | missing
	ProdDeployedBy         string     `json:"prodDeployedBy,omitempty"`
	ProdDeployedAt         *time.Time `json:"prodDeployedAt,omitempty"`
	CreatedBy              string     `json:"createdBy"`
	CreatedAt              time.Time  `json:"createdAt"`
	UpdatedAt              time.Time  `json:"updatedAt"`
}

// --- v0.3.0 Module B: 100-Person Scale Cold Start (Space Templates, Team Invites, Self-Service Portal & SSO) ---

// SpaceTemplate lets admins define guarded Dev sandbox blueprints for 0-admin self-service Space Vending.
type SpaceTemplate struct {
	ID                 string            `json:"id"`
	Name               string            `json:"name"`
	Description        string            `json:"description"`
	ClusterID          string            `json:"clusterId"`
	ClusterName        string            `json:"clusterName,omitempty"`
	TeamID             string            `json:"teamId,omitempty"` // Empty = available to all teams
	RegistryID         string            `json:"registryId,omitempty"`
	Quota              ResourceQuotaSpec `json:"quota"`
	Guardrails         SpaceGuardrails   `json:"guardrails"`
	TTLDays            int               `json:"ttlDays"`
	MaxActivePerMember int               `json:"maxActivePerMember"`          // Default 2
	DefaultPreset      string            `json:"defaultPreset"`               // deploy | edit | readonly
	DefaultTokenDays   int               `json:"defaultTokenDays"`            // Default 30
	AutoSleepSchedule  string            `json:"autoSleepSchedule,omitempty"` // Optional daily HH:MM auto-sleep
	CreatedAt          time.Time         `json:"createdAt"`
	UpdatedAt          time.Time         `json:"updatedAt"`
}

// TeamInvite is a shareable link/code for employees/PMs to self-onboard into /portal without manual admin account creation.
type TeamInvite struct {
	ID           string     `json:"id"`
	Code         string     `json:"code"`
	TeamID       string     `json:"teamId"`
	TeamName     string     `json:"teamName,omitempty"`
	Role         string     `json:"role"` // dev | pm | qa
	SpaceIDs     []string   `json:"spaceIds,omitempty"`
	SpaceNames   []string   `json:"spaceNames,omitempty"`
	GrantPreset  string     `json:"grantPreset,omitempty"`  // readonly | deploy | edit
	GrantTTLDays int        `json:"grantTtlDays,omitempty"` // 0 = never, default 30 when spaces bound
	MaxUses      int        `json:"maxUses"`
	UsedCount    int        `json:"usedCount"`
	ExpiresAt    *time.Time `json:"expiresAt,omitempty"`
	Revoked      bool       `json:"revoked"`
	CreatedBy    string     `json:"createdBy"`
	CreatedAt    time.Time  `json:"createdAt"`
}

// SSOConfig stores enterprise identity provider settings (Feishu / DingTalk / WeCom / OIDC) for self-service portal & console SSO.
type SSOConfig struct {
	Provider      string `json:"provider"` // disabled | oidc | feishu | dingtalk | wecom
	Enabled       bool   `json:"enabled"`
	IssuerURL     string `json:"issuerUrl,omitempty"`
	ClientID      string `json:"clientId,omitempty"`
	ClientSecret  string `json:"-"`
	HasSecret     bool   `json:"hasSecret"`
	DefaultTeamID string `json:"defaultTeamId,omitempty"`
	AutoCreate    bool   `json:"autoCreate"`
	WebhookSecret string `json:"-"`
}

// --- Team AI Kit: Skill Market, MCP Catalog & Unified Workspace Access Pack ---

// AISkill represents a reusable Agent Skill (SKILL.md standard) managed by the platform or a team
// and automatically bundled into developers' AI Access Packs.
type AISkill struct {
	ID          string    `json:"id"`
	Slug        string    `json:"slug"`        // ^[a-z0-9][a-z0-9-]{1,62}$
	Name        string    `json:"name"`        // Display title
	Description string    `json:"description"` // Concise when-to-use summary
	Category    string    `json:"category"`    // container | k8s | backend | frontend | security | custom
	Version     string    `json:"version"`     // e.g. 1.0.0
	Scope       string    `json:"scope"`       // builtin | global | team
	TeamID      string    `json:"teamId,omitempty"`
	SourceType  string    `json:"sourceType"` // builtin | manual | url
	SourceURL   string    `json:"sourceUrl,omitempty"`
	Content     string    `json:"content"` // Full SKILL.md markdown body
	Tags        []string  `json:"tags,omitempty"`
	Enabled     bool      `json:"enabled"`
	CreatedBy   string    `json:"createdBy,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

// EnvKeySpec declares an environment variable name required by an external MCP server.
// Only variable names and guidance are stored — never plaintext personal secrets.
type EnvKeySpec struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required"`
}

// AIMCPServer represents a team/platform-cataloged external MCP server distributed alongside
// KubeBerth's built-in /mcp endpoint inside developers' AI Access Packs.
type AIMCPServer struct {
	ID              string            `json:"id"`
	Slug            string            `json:"slug"` // Unique per scope/team, used as mcpServers key
	Name            string            `json:"name"`
	Description     string            `json:"description"`
	Scope           string            `json:"scope"` // global | team
	TeamID          string            `json:"teamId,omitempty"`
	Transport       string            `json:"transport"` // http | sse | stdio
	URL             string            `json:"url,omitempty"`
	Command         string            `json:"command,omitempty"`
	Args            []string          `json:"args,omitempty"`
	AuthMode        string            `json:"authMode"` // none | kubeberth_token | env_bearer | env_headers
	EnvKeys         []EnvKeySpec      `json:"envKeys,omitempty"`
	HeadersTemplate map[string]string `json:"headersTemplate,omitempty"` // Values must use ${VAR} placeholders only
	Enabled         bool              `json:"enabled"`
	CreatedBy       string            `json:"createdBy,omitempty"`
	CreatedAt       time.Time         `json:"createdAt"`
	UpdatedAt       time.Time         `json:"updatedAt"`
}

// TeamAIKitConfig defines which Skills, MCP servers, and team-level instructions are automatically
// bundled when issuing or syncing AI Access Packs for a team's Project Spaces.
type TeamAIKitConfig struct {
	TeamID             string    `json:"teamId"`
	SkillIDs           []string  `json:"skillIds"`
	MCPIDs             []string  `json:"mcpIds"`
	IncludeBuiltinMCP  bool      `json:"includeBuiltinMcp"`
	CustomInstructions string    `json:"customInstructions,omitempty"`
	UpdatedBy          string    `json:"updatedBy,omitempty"`
	UpdatedAt          time.Time `json:"updatedAt"`
}
