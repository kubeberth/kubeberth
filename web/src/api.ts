export interface TeamMembership {
  teamId: string;
  teamName?: string;
  role: string; // lead | dev | qa | pm
}

export interface Identity {
  id: string;
  username: string;
  displayName: string;
  role: string;
  teamId?: string;
  memberships?: TeamMembership[];
}

export interface CapturePlan {
  namespace: string;
  resources: { kind: string; name: string }[] | null;
  images: string[] | null;
  hazards: {
    severity: 'error' | 'warning' | 'info';
    resource: string;
    message: string;
    suggestion: string;
  }[] | null;
}

export interface ResourceQuotaSpec {
  cpuLimit?: string;
  memoryLimit?: string;
  storageLimit?: string;
  maxPods?: number;
  maxSpaces?: number;
}

export interface ApprovalPolicy {
  autoApproveStorageMaxGi: number;
  autoApproveDevHttpRoute: boolean;
  defaultLeaseHours: number;
  requireManualForNonDev: boolean;
}

export interface SpaceGuardrails {
  restrictSecrets?: boolean;
  allowedSecrets?: string[];
  restrictServiceAccounts?: boolean;
  allowedServiceAccounts?: string[];
  disableServiceAccountAutomount?: boolean;
  restrictEgress?: boolean;
  egressPolicyStatus?: string;

  blockDirectPvc: boolean;
  blockDirectExposure: boolean;
  blockHostPath: boolean;
  blockStatefulDelete: boolean;
}

export interface ClusterPoolConfig {
  gatewayPlugin: string;
  gatewayName: string;
  gatewayNamespace: string;
  gatewayHttpPort?: number;
  allowEmergencyNodePort: boolean;
  nodePortStart: number;
  nodePortEnd: number;
  baseDomain: string;
  publicHost: string;
  routeProvider: string;
  defaultContainerCpu: string;
  defaultContainerMemory: string;
  approvalPolicy: ApprovalPolicy;
}

export interface Team {
  id: string;
  name: string;
  description: string;
  approverName: string;
  approverContact: string;
  quota: ResourceQuotaSpec;
  createdAt: string;
}

export interface Member {
  id: string;
  username: string;
  displayName: string;
  teamId: string;
  teamName?: string;
  role: string;
  memberships?: TeamMembership[];
  canLogin: boolean;
  hasPassword?: boolean;
  disabled: boolean;
  createdAt: string;
}

export interface Cluster {
  id: string;
  name: string;
  env: string;
  description: string;
  apiServerUrl: string;
  k8sVersion: string;
  arch: string;
  defaultStorageClass: string;
  defaultIngressClass: string;
  hasMetricsServer: boolean;
  poolConfig: ClusterPoolConfig;
  status: string;
  lastError?: string;
  createdAt: string;
}

export interface Space {
  environment?: string;
  productionReasons?: string[] | null;
  id: string;
  clusterId: string;
  clusterName?: string;
  clusterEnv?: string;
  teamId: string;
  teamName?: string;
  name: string;
  namespace: string;
  description: string;
  registryId?: string;
  registryUrl: string;
  registrySecret?: string;
  quota: ResourceQuotaSpec;
  guardrails: SpaceGuardrails;
  strictGuardrails: boolean;
  frozen: boolean;
  sleeping: boolean;
  autoSleepSchedule?: string;
  ttlExpiresAt?: string;
  sourceRef?: string;
  sourceBranch?: string;
  ownerUsername?: string;
  ownerMemberId?: string;
  createdAt: string;
}

export interface SpaceSnapshot {
  id: string;
  spaceId: string;
  clusterId: string;
  namespace: string;
  label: string;
  note?: string;
  resourceCount: number;
  createdBy: string;
  createdAt: string;
}

export interface VaultSecretMeta {
  name: string;
  keys: string[];
  description?: string;
  managed: boolean;
  createdAt: string;
}

export interface SpaceDiagnosis {
  clusterId: string;
  namespace: string;
  healthy: boolean;
  summary: string;
  totalPods: number;
  readyPods: number;
  unhealthyPods: Array<{
    podName: string;
    phase: string;
    issue: string;
    restartCount: number;
    containerName?: string;
    reason?: string;
    message?: string;
    recentLogs?: string;
  }>;
  warningEvents: Array<{
    object: string;
    reason: string;
    message: string;
    count: number;
    lastSeen: string;
  }>;
  services: Array<{
    serviceName: string;
    type: string;
    readyCount: number;
    healthy: boolean;
  }>;
  hints: string[];
  diagnosedAt: string;
}

export interface RegistryConfig {
  id: string;
  name: string;
  provider: string;
  url: string;
  namespacePrefix?: string;
  username?: string;
  hasAuth: boolean;
  insecure: boolean;
  isDefault: boolean;
  description?: string;
  createdAt: string;
}

export interface SourceRepository {
  id: string;
  name: string;
  teamId: string;
  url: string;
  branch: string;
  createdAt?: string;
  createdBy?: string;
}

export interface BuildRecord {
  id: string;
  clusterId: string;
  spaceId: string;
  namespace: string;
  appName: string;
  gitUrl: string;
  gitRef: string;
  contextDir?: string;
  dockerfilePath: string;
  targetImage: string;
  targetArch: string;
  jobName: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  triggeredBy: string;
  errorMsg?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Permissions {
  preset: string;
  allowWrite: boolean;
  allowDelete: boolean;
  allowExec: boolean;
  allowPortForward: boolean;
  allowSecrets: boolean;
}

export interface KubeconfigToken {
  id: string;
  name: string;
  memberId: string;
  username: string;
  displayName: string;
  teamId: string;
  teamName?: string;
  clusterId: string;
  clusterName?: string;
  spaceId: string;
  spaceName?: string;
  namespace: string;
  permissions: Permissions;
  tokenPrefix: string;
  revoked: boolean;
  expiresAt?: string;
  lastUsedAt?: string;
  createdAt: string;
}

export interface TokenSpaceSummary {
  spaceId: string;
  teamId?: string;
  clusterId?: string;
  total: number;
  active: number;
  expiringSoon: number;
}

export interface TokenExpiringSample {
  spaceId?: string;
  teamId?: string;
  name?: string;
  spaceName?: string;
  username?: string;
  expiresAt?: string;
}

export interface TokenSummary {
  summary: boolean;
  total: number;
  active: number;
  expiringSoon: number;
  expiringDays: number;
  spaces: TokenSpaceSummary[];
  expiringSamples: TokenExpiringSample[];
  expiringTeamIds: string[];
  generatedAt: string;
}

export interface AISkill {
  id: string;
  slug: string;
  name: string;
  description: string;
  category: 'container' | 'k8s' | 'backend' | 'frontend' | 'security' | 'custom' | string;
  version: string;
  scope: 'builtin' | 'global' | 'team';
  teamId?: string;
  sourceType: 'builtin' | 'manual' | 'url';
  sourceUrl?: string;
  content: string;
  tags?: string[];
  enabled: boolean;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnvKeySpec {
  name: string;
  description?: string;
  required: boolean;
}

export interface AIMCPServer {
  id: string;
  slug: string;
  name: string;
  description: string;
  scope: 'global' | 'team';
  teamId?: string;
  transport: 'http' | 'sse' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
  authMode: 'none' | 'kubeberth_token' | 'env_bearer' | 'env_headers';
  envKeys?: EnvKeySpec[];
  headersTemplate?: Record<string, string>;
  enabled: boolean;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AIKitSummary {
  teamId: string;
  teamName: string;
  kitHash: string;
  includeBuiltinMcp: boolean;
  skillCount: number;
  mcpCount: number;
  skillSlugs: string[];
  mcpSlugs: string[];
}

export interface TeamAIKitDetail {
  teamId: string;
  teamName: string;
  skillIds: string[];
  mcpIds: string[];
  includeBuiltinMcp: boolean;
  customInstructions?: string;
  kitHash: string;
  summary: AIKitSummary;
  skills: AISkill[];
  mcps: AIMCPServer[];
  mcpTemplateJson: string;
  canEdit: boolean;
}

export interface TeamAIKitPreview {
  teamId: string;
  teamName: string;
  kitHash: string;
  summary: AIKitSummary;
  files: string[];
  mcpTemplateJson: string;
  clientsGuideMd: string;
}

export interface PortalTeamAIKit {
  teamId: string;
  teamName: string;
  kitHash: string;
  includeBuiltinMcp: boolean;
  customInstructions?: string;
  summary: AIKitSummary;
  skills: AISkill[];
  mcps: AIMCPServer[];
  mcpTemplateJson: string;
  syncDownloadPath: string;
}

export interface IssueTokenResponse {
  rbacCleanupPending?: boolean;
  token: KubeconfigToken;
  rawToken: string;
  kubeconfigYaml: string;
  skillMd: string;
  skillMdEn: string;
  aiAccessPackB64: string;
  openApiUrl: string;
  mcpUrl: string;
  aiKit?: AIKitSummary;
  mcpTemplateJson?: string;
  installScript?: string;
}

export interface ProductionService {
  name: string;
  ready: number;
  status: 'ready' | 'no_backends' | 'unknown';
  revision?: string;
}
export interface ServiceVerification {
  result:'passed'|'failed';
  by:string;
  checkedAt:string;
}
export interface ProductionStatus {
  items:ProductionWorkload[];
  sampledAt: string;
  services?:ProductionService[];
  serviceStatus?:'observed'|'unknown';
  verifications?:Record<string,ServiceVerification>;
  verificationStatus?:'observed'|'unknown';
}

export interface RolloutPodStatus {
  name: string;
  phase: string;
  ready: boolean;
  restarts: number;
  stateReason: string;
  message?: string;
  image: string;
  createdAt: string;
  terminating: boolean;
  isNew: boolean;
}

export interface RolloutWorkload {
  kind: string;
  name: string;
  images: string[];
  desired: number;
  ready: number;
  updated: number;
  available: number;
  generation: number;
  observedGeneration: number;
  status: 'ready' | 'updating' | 'not_ready' | 'failed' | 'stopped';
  message?: string;
  pods: RolloutPodStatus[];
}

export interface RolloutEvent {
  type: string;
  reason: string;
  object: string;
  message: string;
  lastSeen: string;
}

export interface SpaceRolloutStatus {
  spaceId: string;
  clusterId: string;
  namespace: string;
  sampledAt: string;
  summary: {
    total: number;
    ready: number;
    updating: number;
    failed: number;
    stopped: number;
  };
  workloads: RolloutWorkload[];
  events: RolloutEvent[];
}

export interface ProductionWorkload {
  kind: 'Deployment' | 'StatefulSet';
  name: string;
  images: string[];
  desired: number;
  ready: number;
  updated: number;
  available: number;
  generation: number;
  observedGeneration: number;
  status: 'stopped' | 'updating' | 'not_ready' | 'ready';
  managedBy?: string;
  restartBlocked?: string;
}

export type ProductionChange =
  | { action: 'restart'; kind: ProductionWorkload['kind']; name: string }
  | { action: 'scale'; kind: ProductionWorkload['kind']; name: string; replicas: number }
  | { action: 'restore'; snapshotId: string; releaseId?: string }
  | { action: 'apply_yaml'; kind?: string; name?: string; manifestYaml: string }
  | { action: 'delete_yaml'; kind: string; name: string };

export interface ProductionPlan {
  change: ProductionChange;
  revision: string;
  objects: string[];
  workload?: ProductionWorkload;
  snapshotLabel?: string;
  beforeYaml?: string;
  afterYaml?: string;
  managedBy?: string;
  operation?: 'create' | 'update' | 'delete';
}

export interface HPAFormSpec {
  targetKind: string;
  targetName: string;
  minReplicas: number;
  maxReplicas: number;
  targetCpu?: number;
  targetMemory?: number;
}

export interface ResourceYAMLDetail {
  kind: string;
  apiVersion: string;
  name: string;
  namespace: string;
  resourceVersion: string;
  yaml: string;
  readOnly: boolean;
  managedBy?: string;
  configMapData?: Record<string, string>;
  configMapLabels?: Record<string, string>;
  configMapAnnotations?: Record<string, string>;
  hpaSpec?: HPAFormSpec;
}

export interface ApplyResourceYAMLResult {
  action: 'create' | 'update';
  kind: string;
  name: string;
  namespace: string;
  resourceVersion: string;
  yaml: string;
}
export interface ProductionInput {
  change: ProductionChange;
  revision: string;
  reason: string;
}

export interface ResourceRequest {
  change?: ProductionChange;
  previewRevision?: string;
  executionReason?: string;
  taskId?: string;
  taskTokenId?: string;
  id: string;
  type: 'storage' | 'route' | 'nodeport' | 'quota' | 'release_prod' | 'production_change';
  protocol?: 'http' | 'tcp';
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executing' | 'failed';
  riskTier?: 'green' | 'yellow' | 'red';
  autoApproved?: boolean;
  leaseHours?: number;
  expiresAt?: string;
  clusterId: string;
  clusterName?: string;
  teamId: string;
  teamName?: string;
  spaceId: string;
  spaceName?: string;
  namespace: string;
  memberId: string;
  username: string;
  reason: string;
  volumeName?: string;
  size?: string;
  serviceName?: string;
  servicePort?: number;
  subdomain?: string;
  targetQuota?: ResourceQuotaSpec;
  releaseId?: string;
  releaseVersion?: string;
  trackName?: string;
  targetServiceHealth?: 'healthy' | 'unhealthy' | 'missing' | 'unknown';
  claimName?: string;
  storageClass?: string;
  staticPvName?: string;
  allocatedPort?: number;
  allocatedHost?: string;
  accessUrl?: string;
  resourceName?: string;
  routeProvider?: string;
  rejectReason?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
}

export interface UsageMetrics {
  cpuRequestMilli: number;
  cpuLimitMilli: number;
  cpuActualMilli: number;
  memRequestBytes: number;
  memLimitBytes: number;
  memActualBytes: number;
  storageBytes: number;
  podCount: number;
  runningPods: number;
  workloadCount: number;
}

export interface UsageSummary {
  clusterFilter?: string;
  hasLiveMetrics: boolean;
  total: UsageMetrics;
  teams: Array<{
    teamId: string;
    teamName: string;
    spaceCount: number;
    memberCount: number;
    usage: UsageMetrics;
    cpuQuotaMilli: number;
    memQuotaBytes: number;
    storageQuotaBytes: number;
    maxPods: number;
  }>;
  members: Array<{
    memberId: string;
    username: string;
    displayName: string;
    teamId: string;
    teamName: string;
    usage: UsageMetrics;
  }>;
  spaces: Array<{
    spaceId: string;
    spaceName: string;
    clusterId: string;
    clusterName: string;
    teamId: string;
    teamName: string;
    namespace: string;
    usage: UsageMetrics;
  }>;
}

export interface TopologyNode {
  id: string;
  layer: 'entry' | 'service' | 'workload' | 'storage';
  kind: string;
  name: string;
  status: string;
  ready?: string;
  detail?: string;
  accessUrl?: string;
  images?: string[];
  createdByUser?: string;
}

export interface SpaceTopology {
  clusterId: string;
  namespace: string;
  summary: {
    workloadCount: number;
    serviceCount: number;
    routeCount: number;
    nodePortCount: number;
    pvcCount: number;
    readyPods: number;
    totalPods: number;
  };
  nodes: TopologyNode[];
  edges: Array<{ from: string; to: string; label?: string }>;
}

export interface ResourceItem {
  clusterId: string;
  namespace: string;
  apiGroup: string;
  resource: string;
  kind: string;
  name: string;
  status: string;
  ready?: string;
  images?: string[];
  ports?: string[];
  createdAt: string;
  createdByUser?: string;
  updatedByUser?: string;
}

export interface AuditTaskDetail {
  taskId: string; spaceId: string; tokenId: string; items: AuditEvent[];
  timeline: Array<{ kind: string; id: string; status: string; currentStatus?: string; actor?: string; createdAt: string }>;
  auditLimit: number; buildLimit: number;
}

export interface AuditEvent {
  source?: string;
  requestId?: string;
  taskId?: string;
  tokenId: string;
  id: number;
  clusterId: string;
  teamId: string;
  spaceId: string;
  username: string;
  tokenName: string;
  verb: string;
  resource: string;
  namespace: string;
  name: string;
  subresource?: string;
  statusCode: number;
  durationMs: number;
  isExec: boolean;
  denied: boolean;
  detail?: string;
  createdAt: string;
}

export interface StaticPVInfo {
  name: string;
  capacity: string;
  storageClass: string;
  accessModes: string[];
  phase: string;
  reclaimPolicy: string;
}

export interface StorageLedgerItem {
  requestedCapacity?: string;
  pendingReason?: string;
  clusterId: string;
  clusterName: string;
  spaceId?: string;
  spaceName?: string;
  teamName?: string;
  namespace: string;
  claimName: string;
  volumeName?: string;
  capacity: string;
  phase: string;
  storageClass?: string;
  managedBy?: string;
  createdAt: string;
}

export interface RouteLedgerItem {
  clusterId: string;
  clusterName: string;
  spaceId?: string;
  spaceName?: string;
  teamName?: string;
  namespace: string;
  routeName: string;
  kind: string;
  protocol: string;
  host: string;
  port?: number;
  path: string;
  serviceName: string;
  servicePort: number;
  provider: string;
  status?: string;
  accessUrl: string;
  managedBy?: string;
  createdAt: string;
}

export interface MetricPoint {
  id: number;
  clusterId: string;
  spaceCount: number;
  runningPods: number;
  totalPods: number;
  storageBytes: number;
  cpuMilli: number;
  pendingCount: number;
  recordedAt: string;
}

export interface GatewayAdapterStatus {
  id: string;
  name: string;
  category: string;
  supportsHttp: boolean;
  supportsTcp: boolean;
  httpRouteReady: boolean;
  tcpRouteReady: boolean;
  tcpRouteVersion?: string;
  detected: boolean;
  apiDetected?: boolean;
  controllerReady?: boolean;
  entrypointReady?: boolean;
  active: boolean;
  detectedDetail?: string;
  gatewayClasses?: string[];
  acceptedClasses?: string[];
  gateways?: string[];
  readyGateways?: string[];
}

export interface Plugin {
  id: string;
  name: string;
  displayName: string;
  type: string;
  displayTier: 'infrastructure' | 'space' | 'global';
  gatewayKind?: string;
  description: string;
  endpoint: string;
  uiSlots?: string[];
  capabilities?: string[];
  aiTools?: Array<{ name: string; method: string; path: string; description: string }>;
  config?: Record<string, string>;
  hasSecret: boolean;
  enabled: boolean;
  createdAt: string;
}

// --- v0.3.0 Types: Releases, Cluster Bootstrap, Space Templates, Invites, Portal & SSO ---

export interface EnvOverlay {
  replicas?: number;
  cpuLimit?: string;
  memoryLimit?: string;
  gatewayHost?: string;
  registryPrefix?: string;
  vaultSecretMap?: Record<string, string>;
}

export interface AppRelease {
  id: string;
  trackId: string;
  trackName?: string;
  teamId?: string;
  version: string;
  notes?: string;
  manifestYaml?: string;
  images?: string[];
  resources?: string[];
  hasMigration: boolean;
  currentStage: 'dev' | 'test' | 'prod' | string;
  testStatus: 'pending' | 'deployed' | 'verified' | 'failed' | string;
  testVerifiedBy?: string;
  testVerifiedAt?: string;
  prodStatus: 'pending' | 'approval_pending' | 'deploying' | 'deployed' | 'rolled_back' | 'failed' | string;
  prodStatusReason?: string;
  prodIsRollback?: boolean;
  prodApprovalRequestId?: string;
  prodPreSnapshotId?: string;
  prodPreSnapshotState?: 'captured' | 'first_deploy' | 'missing';
  prodDeployStartedAt?: string;
  prodDeployedBy?: string;
  prodDeployedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface RequestHistoryCounts {
  all: number;
  approved: number;
  auto: number;
  rejected: number;
  expired: number;
  failed: number;
}

export interface RequestPendingCounts {
  all: number;
  pending: number;
  executing: number;
  actionable: number;
  mine: number;
}

export interface RequestListCounts extends Partial<RequestHistoryCounts>, Partial<RequestPendingCounts> {
  all: number;
}

export interface RequestListResult extends PaginatedResult<ResourceRequest> {
  counts?: RequestListCounts;
}

export interface PaginatedResult<T> {
  items: T[];
  total?: number;
  limit?: number;
  offset?: number;
  hasMore?: boolean;
}

export interface ListPageOpts {
  limit?: number;
  pageSize?: number;
  offset?: number;
  page?: number;
  q?: string;
}

export interface ReleaseTrackSummary {
  total: number;
  pendingApproval: number;
  deployingProd?: number;
  testPendingVerify: number;
  testVerified: number;
  deployedProd: number;
  failed: number;
  hasPendingApproval: boolean;
  hasDeployingProd?: boolean;
  hasTestPendingVerify: boolean;
  hasFailed: boolean;
  latestActivityAt?: string;
  latestTestRelease?: AppRelease;
  latestProdAttempt?: AppRelease;
  pendingApprovalRelease?: AppRelease;
  deployingProdRelease?: AppRelease;
  failedRelease?: AppRelease;
  testPendingVerifyRelease?: AppRelease;
}

export interface ReleaseTrack {
  id: string;
  name: string;
  description: string;
  teamId: string;
  teamName?: string;
  devSpaceId: string;
  devSpaceName?: string;
  devNamespace?: string;
  devEnv?: string;
  testSpaceId?: string;
  testSpaceName?: string;
  testNamespace?: string;
  testEnv?: string;
  prodSpaceId?: string;
  prodSpaceName?: string;
  prodNamespace?: string;
  prodEnv?: string;
  prodFrozen?: boolean;
  testOverlay: EnvOverlay;
  prodOverlay: EnvOverlay;
  requireTestPass: boolean;
  autoFreezeProd: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  summaryComplete?: boolean;
  releaseTotal?: number;
  releasesHasMore?: boolean;
  latestRelease?: AppRelease;
  activeProdRelease?: AppRelease;
  deployingProdRelease?: AppRelease;
  releaseSummary?: ReleaseTrackSummary;
  releases: AppRelease[];
}

export interface ReleaseDiffItem {
  resource: string;
  kind: string;
  name: string;
  action: 'create' | 'update' | 'retain' | 'unchanged';
  summary: string;
  beforeYaml?: string;
  afterYaml?: string;
}

export interface WorkloadResourceDemand {
  resource: string;
  action: string;
  replicas: number;
  containers: number;
  perPodCpu: string;
  perPodMemory: string;
  totalCpu: string;
  totalMemory: string;
  totalCpuMilli?: number;
  totalMemoryBytes?: number;
}

export interface QuotaDimensionCheck {
  dimension: string;
  required: string;
  limit: string;
  release: string;
  retained: string;
  exceeded: boolean;
  reason?: string;
}

export interface ReleaseQuotaCheck {
  enforced: boolean;
  allowed: boolean;
  liveInspected: boolean;
  configOnly?: boolean;
  requiredCpu: string;
  requiredMemory: string;
  requiredPods: number;
  requiredStorage?: string;
  limitCpu?: string;
  limitMemory?: string;
  limitPods?: number;
  limitStorage?: string;
  replacedWorkloads?: string[];
  retainedWorkloads?: string[];
  workloads?: WorkloadResourceDemand[];
  dimensions?: QuotaDimensionCheck[];
  reasons?: string[];
  warnings?: string[];
  summary?: string;
}

export interface BootstrapJobStatus {
  id: string;
  mode: 'local' | 'ssh';
  clusterName: string;
  env: string;
  targetHost: string;
  status: 'running' | 'succeeded' | 'failed';
  step: string;
  logs: string[];
  clusterId?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface SpaceTemplate {
  id: string;
  name: string;
  description: string;
  clusterId: string;
  clusterName?: string;
  teamId?: string;
  registryId?: string;
  quota: ResourceQuotaSpec;
  guardrails: SpaceGuardrails;
  ttlDays: number;
  maxActivePerMember: number;
  defaultPreset: string;
  defaultTokenDays: number;
  autoSleepSchedule?: string;
  createdAt: string;
}

export interface InviteSpacePreview {
  id: string;
  name: string;
  namespace: string;
  environment: string;
  clusterName?: string;
}

export interface TeamInvite {
  id: string;
  code: string;
  teamId: string;
  teamName?: string;
  role: string;
  spaceIds?: string[];
  spaceNames?: string[];
  grantPreset?: string;
  grantTtlDays?: number;
  maxUses: number;
  usedCount: number;
  expiresAt?: string;
  revoked: boolean;
  createdBy: string;
  createdAt: string;
  portalUrl?: string;
}

export interface InvitePreviewResponse {
  code: string;
  teamId: string;
  teamName: string;
  role: string;
  valid: boolean;
  expired: boolean;
  exhausted: boolean;
  templateCount?: number;
  spaces?: InviteSpacePreview[];
  grantPreset?: string;
  grantTtlDays?: number;
  skillCount?: number;
  mcpCount?: number;
}

export interface PortalJoinResponse {
  token: string;
  user: Identity;
  team?: Team;
  issuedPacks?: IssueTokenResponse[];
  skippedSpaces?: string[];
  warnings?: string[];
}

export interface PortalAcceptInviteResponse {
  addedTeam: boolean;
  team?: Team;
  user: Identity;
  issuedPacks?: IssueTokenResponse[];
  skippedSpaces?: string[];
  warnings?: string[];
}

export interface SSOConfig {
  provider: 'disabled' | 'oidc' | 'feishu' | 'dingtalk' | 'wecom' | string;
  enabled: boolean;
  issuerUrl?: string;
  clientId?: string;
  hasSecret?: boolean;
  defaultTeamId?: string;
  autoCreate?: boolean;
}

export interface ChartRecord {
  id: string;
  name: string;
  version: string;
  appVersion?: string;
  description?: string;
  sourceClusterId?: string;
  sourceSpaceId?: string;
  sourceNamespace?: string;
  images?: string[];
  archiveSize?: number;
  createdBy?: string;
  createdAt: string;
}

export interface PluginConfigField {
  key: string;
  label: string;
  labelZh?: string;
  type: 'string' | 'number' | 'boolean' | 'select' | 'secret' | string;
  options?: string[];
  default?: any;
  required?: boolean;
}

export interface PluginCatalogEntry {
  id: string;
  name: string;
  displayName: string;
  displayNameZh?: string;
  version: string;
  category: string;
  description: string;
  descriptionZh?: string;
  type: string;
  displayTier: string;
  gatewayKind?: string;
  installMode: 'k8s-manifest' | 'builtin-capability' | 'webhook-config' | string;
  targetNamespace?: string;
  configSchema?: PluginConfigField[];
  packageUrl?: string;
  sha256?: string;
  sizeBytes?: number;
  builtin?: boolean;
  source?: string;
}

export interface PluginCatalogSource {
  indexUrl: string;
  hasAuthToken: boolean;
  useChinaMirror: boolean;
}

export interface PortalReviewRelease {
  trackId: string;
  trackName: string;
  releaseId: string;
  version: string;
  stage: 'test' | 'prod';
  spaceId: string;
  spaceName: string;
  namespace: string;
  testStatus?: string;
  testVerified: boolean;
  prodStatus?: string;
  notes?: string;
  accessUrls: string[];
  updatedAt: string;
}

export interface PortalSpaceOverviewResponse {
  space: Space;
  resources: ResourceItem[];
  clusterError?: string;
  accessUrls: string[];
  requests: ResourceRequest[];
  blockedEvents: AuditEvent[];
  recentEvents: AuditEvent[];
}

export interface PortalMeResponse {
  user: Identity;
  team?: Team;
  teams?: Team[];
  templates: SpaceTemplate[];
  mySpaces: Space[];
  myTokens: KubeconfigToken[];
  teamLeads?: { id: string; username: string; displayName: string; teamId?: string; teamName?: string }[];
  reviewReleases?: PortalReviewRelease[];
  publicUrl: string;
  openApiUrl: string;
  mcpUrl: string;
}

export async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const token = localStorage.getItem('kb_token');
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string>),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (init?.body && !(init.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(`/api/v1${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });
  const text = await resp.text();
  let data: any = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!resp.ok) {
    if (resp.status === 401 && path !== '/auth/login') {
      localStorage.removeItem('kb_token');
    }
    throw Object.assign(new Error(data?.error || `HTTP ${resp.status}`), { status: resp.status });
  }
  return data as T;
}

export async function downloadMarketVersion(id: string, fileName: string): Promise<void> {
  const token = localStorage.getItem('kb_token');
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`/api/v1/market/versions/${encodeURIComponent(id)}/download`, {
    headers, credentials: 'include', cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await response.blob());
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export interface GovernanceResources {
 cpuRequestMilli: number | null; memRequestBytes: number | null; pvcRequestBytes: number | null;
 cpuActualMilli: number | null; memActualBytes: number | null; podCount: number | null; runningPods: number | null;
}
export interface GovernanceClusterCapacity {
  clusterId: string;
  clusterName: string;
  nodeCount: number;
  allocatableCpuMilli: number;
  allocatableMemBytes: number;
  allocatablePods: number;
}
export interface GovernanceSpace {
  spaceId: string;
  name: string;
  namespace?: string;
  clusterId: string;
  teamId: string;
  memberId: string;
  environment?: string;
  sleeping: boolean;
  quota?: ResourceQuotaSpec;
  sampledAt: string;
  usage: GovernanceResources;
  missing: string[];
  metricsCoverage: { expectedPods: number | null; cpuMeasuredPods: number; memoryMeasuredPods: number; oldestSampleAt: string | null; newestSampleAt: string | null };
  candidates: { kind: string; resource?: string; evidenceAt: string }[];
}
export interface GovernanceReport {
  sampledAt: string;
  spaces: GovernanceSpace[];
  clusters?: GovernanceClusterCapacity[];
  memberBasis: string;
}

export const api = {
  governance: (clusterId?: string) => {
    const query = new URLSearchParams();
    if (clusterId) query.set('clusterId', clusterId);
    return req<GovernanceReport>(`/governance?${query}`);
  },
  health: () => req<{ status: string; version: string; mode: string; dbDriver: string }>('/health'),
  authStatus: () => req<{ initialized: boolean; mode: string; ssoEnabled?: boolean; ssoProvider?: string }>('/auth/status'),
  firstBootSetup: (body: { username: string; displayName: string; password: string }) =>
    req<{ token: string; user: Identity }>('/auth/setup', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  login: (username: string, password: string) =>
    req<{ token: string; user: Identity }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => req<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  me: () => req<{ user: Identity; mode: string; version: string }>('/auth/me'),
  changePassword: (currentPassword: string, newPassword: string) =>
    req<{ updated: boolean; token?: string }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  usage: (clusterId?: string) =>
    req<UsageSummary>(`/usage${clusterId ? `?clusterId=${encodeURIComponent(clusterId)}` : ''}`),
  metricsSeries: (clusterId?: string) =>
    req<{ items: MetricPoint[] }>(`/metrics/series${clusterId ? `?clusterId=${encodeURIComponent(clusterId)}` : ''}`),

  listTeams: (opts?: ListPageOpts) => {
    const p = new URLSearchParams();
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    const qs = p.toString();
    return req<PaginatedResult<Team>>(`/teams${qs ? `?${qs}` : ''}`);
  },
  createTeam: (body: { name: string; description: string; approverName: string; approverContact: string; quota: ResourceQuotaSpec }) =>
    req<Team>('/teams', { method: 'POST', body: JSON.stringify(body) }),
  updateTeam: (id: string, body: { name: string; description: string; approverName: string; approverContact: string; quota: ResourceQuotaSpec }) =>
    req<Team>(`/teams/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteTeam: (id: string) => req(`/teams/${id}`, { method: 'DELETE' }),

  addTeamMember: (teamId: string, body: { username?: string; memberId?: string; role: string }) =>
    req<Member>(`/teams/${encodeURIComponent(teamId)}/members`, { method: 'POST', body: JSON.stringify(body) }),
  removeTeamMember: (teamId: string, memberId: string) =>
    req<{ removed: boolean; teamId: string; member: Member }>(`/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`, { method: 'DELETE' }),

  listMembers: (teamIdOrOpts?: string | (ListPageOpts & { teamId?: string })) => {
    const opts = typeof teamIdOrOpts === 'string' ? { teamId: teamIdOrOpts } : teamIdOrOpts;
    const p = new URLSearchParams();
    if (opts?.teamId) p.set('teamId', opts.teamId);
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    const qs = p.toString();
    return req<PaginatedResult<Member>>(`/members${qs ? `?${qs}` : ''}`);
  },
  createMember: (body: { username: string; displayName: string; teamId: string; role: string; memberships?: TeamMembership[]; canLogin: boolean; password?: string }) =>
    req<Member>('/members', { method: 'POST', body: JSON.stringify(body) }),
  updateMember: (id: string, body: { displayName?: string; teamId?: string; role?: string; memberships?: TeamMembership[]; canLogin?: boolean; disabled?: boolean; password?: string }) =>
    req<Member>(`/members/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteMember: (id: string, teamId?: string) =>
    req(`/members/${id}${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`, { method: 'DELETE' }),

  listClusters: () => req<{ items: Cluster[] }>('/clusters'),
  createCluster: (body: { name: string; env: string; description: string; kubeconfig?: string; useLocalKubeconfig?: boolean }) =>
    req<Cluster>('/clusters', { method: 'POST', body: JSON.stringify(body) }),
  refreshCluster: (id: string) => req<Cluster>(`/clusters/${id}/refresh`, { method: 'POST' }),
  updateClusterPoolConfig: (id: string, cfg: ClusterPoolConfig) =>
    req<Cluster>(`/clusters/${id}/pool-config`, { method: 'PUT', body: JSON.stringify(cfg) }),
  deleteCluster: (id: string) => req(`/clusters/${id}`, { method: 'DELETE' }),
  clusterGateways: (id: string) =>
    req<{
      activeGatewayPlugin: string;
      gatewayName: string;
      gatewayNamespace: string;
      allowEmergencyNodePort: boolean;
      gatewayApiVersion?: string;
      gatewayClasses: string[];
      gateways: string[];
      adapters: GatewayAdapterStatus[];
    }>(`/clusters/${id}/gateways`),
  bootstrapGateway: (id: string, body: { gatewayPlugin?: string; gatewayClassName?: string; gatewayName?: string; gatewayNamespace?: string; gatewayHttpPort?: number }) =>
    req(`/clusters/${id}/gateways/bootstrap`, { method: 'POST', body: JSON.stringify(body) }),
  clusterStoragePool: (id: string) =>
    req<{
      items: StorageLedgerItem[];
      defaultStorageClass: string;
      storageClasses: string[];
      availableStaticPVs: StaticPVInfo[];
    }>(`/clusters/${id}/pools/storage`),
  clusterRoutePool: (id: string) =>
    req<{
      items: RouteLedgerItem[];
      baseDomain: string;
      gatewayPlugin: string;
    }>(`/clusters/${id}/pools/routes`),
  listClusterResources: (id: string, namespace: string, signal?: AbortSignal) =>
    req<{ items: ResourceItem[] }>(`/clusters/${id}/resources?namespace=${encodeURIComponent(namespace)}`, { signal }),
  getPodLogs: (clusterId: string, namespace: string, pod: string, tail = 200) =>
    req<{ logs: string }>(`/clusters/${clusterId}/pods/${encodeURIComponent(namespace)}/${encodeURIComponent(pod)}/logs?tail=${tail}`),

  listRegistries: () => req<{ items: RegistryConfig[] }>('/registries'),
  createRegistry: (body: {
    name: string;
    provider: string;
    url: string;
    namespacePrefix?: string;
    username?: string;
    password?: string;
    insecure?: boolean;
    isDefault?: boolean;
    description?: string;
  }) => req<RegistryConfig>('/registries', { method: 'POST', body: JSON.stringify(body) }),
  deleteRegistry: (id: string) => req(`/registries/${id}`, { method: 'DELETE' }),
  listSourceRepositories: (teamId?: string) => {
    const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
    return req<{ items: SourceRepository[] }>(`/source-repositories${qs}`);
  },
  createSourceRepository: (body: { name: string; teamId: string; url: string; branch?: string }) =>
    req<SourceRepository>('/source-repositories', { method: 'POST', body: JSON.stringify(body) }),
  deleteSourceRepository: (id: string) =>
    req<{ deleted?: boolean }>(`/source-repositories/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listSpaces: (clusterId?: string, teamId?: string, opts?: ListPageOpts) => {
    const p = new URLSearchParams();
    if (clusterId) p.set('clusterId', clusterId);
    if (teamId) p.set('teamId', teamId);
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    const qs = p.toString();
    return req<PaginatedResult<Space>>(`/spaces${qs ? `?${qs}` : ''}`);
  },
  createSpace: (body: {
    environment?: string;
    clusterId: string;
    teamId: string;
    name: string;
    namespace: string;
    description: string;
    registryId?: string;
    registryUrl?: string;
    sourceRef?: string;
    sourceBranch?: string;
    ttlDays?: number;
    autoSleepSchedule?: string;
    quota: ResourceQuotaSpec;
    guardrails: SpaceGuardrails;
    createNamespace: boolean;
  }) => req<Space>('/spaces', { method: 'POST', body: JSON.stringify(body) }),
  updateSpace: (
    id: string,
    body: {
      environment?: string;
      name?: string;
      description?: string;
      teamId?: string;
      registryId?: string;
      registryUrl?: string;
      sourceRef?: string;
      sourceBranch?: string;
      ttlDays?: number;
      autoSleepSchedule?: string;
      quota?: ResourceQuotaSpec;
      guardrails?: SpaceGuardrails;
    }
  ) => req<Space>(`/spaces/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteSpace: (id: string) => req(`/spaces/${id}`, { method: 'DELETE' }),
  productionWorkloads: (id: string) =>
    req<ProductionStatus>(`/spaces/${id}/production?services=true`),
  recordServiceCheck: (id:string, input:{service:string;revision:string;result:ServiceVerification['result']}) =>
    req<ServiceVerification>(`/spaces/${id}/production/verifications`, {method:'POST',body:JSON.stringify(input)}),
  previewProduction: (id: string, change: ProductionChange) =>
    req<ProductionPlan>(`/spaces/${id}/production/preview`, { method: 'POST', body: JSON.stringify({ change }) }),
  executeProduction: (id: string, body: ProductionInput) =>
    req<{operationId: string; appliedResources: number; workload?: ProductionWorkload; autoSnapshotId?: string}>(`/spaces/${id}/production/execute`, { method: 'POST', body: JSON.stringify(body) }),
  requestProduction: (id: string, body: ProductionInput) =>
    req<ResourceRequest>(`/spaces/${id}/production/requests`, { method: 'POST', body: JSON.stringify(body) }),
  spaceTopology: (id: string) => req<SpaceTopology>(`/spaces/${id}/topology`),
  getSpaceResourceYAML: (id: string, kind: string, name: string) =>
    req<ResourceYAMLDetail>(`/spaces/${id}/resources/yaml?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(name)}`),
  applySpaceResourceYAML: (
    id: string,
    body: { yaml: string; expectedResourceVersion?: string; allowCreate?: boolean; reason?: string }
  ) => req<ApplyResourceYAMLResult>(`/spaces/${id}/resources/yaml`, { method: 'POST', body: JSON.stringify(body) }),
  deleteSpaceResourceYAML: (id: string, kind: string, name: string, opts?: { resourceVersion?: string; reason?: string }) => {
    const p = new URLSearchParams({ kind, name });
    if (opts?.resourceVersion) p.set('resourceVersion', opts.resourceVersion);
    if (opts?.reason) p.set('reason', opts.reason);
    return req<{ deleted: boolean; kind: string; name: string }>(`/spaces/${id}/resources/yaml?${p.toString()}`, {
      method: 'DELETE',
    });
  },
  spaceWorkloadAction: (
    id: string,
    body: { action: 'scale' | 'restart'; kind: 'Deployment' | 'StatefulSet'; name: string; replicas?: number }
  ) => req<{ workload: ProductionWorkload }>(`/spaces/${id}/workloads/action`, { method: 'POST', body: JSON.stringify(body) }),
  spaceRolloutStatus: (id: string) => req<SpaceRolloutStatus>(`/spaces/${id}/rollout-status`),
  spaceDiagnose: (id: string) => req<SpaceDiagnosis>(`/spaces/${id}/diagnose`),
  allocateSpaceVolume: (id: string, body: { claimName: string; size: string; storageClass?: string; staticPvName?: string }) =>
    req(`/spaces/${id}/volumes`, { method: 'POST', body: JSON.stringify(body) }),

  listSpaceSecrets: (id: string) => req<{ items: VaultSecretMeta[] }>(`/spaces/${id}/secrets`),
  upsertSpaceSecret: (id: string, body: { name: string; description?: string; data: Record<string, string> }) =>
    req<VaultSecretMeta>(`/spaces/${id}/secrets`, { method: 'POST', body: JSON.stringify(body) }),
  deleteSpaceSecret: (id: string, name: string) => req(`/spaces/${id}/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  listSpaceSnapshots: (id: string) => req<{ items: SpaceSnapshot[] }>(`/spaces/${id}/snapshots`),
  createSpaceSnapshot: (id: string, body: { label?: string; note?: string }) =>
    req<SpaceSnapshot>(`/spaces/${id}/snapshots`, { method: 'POST', body: JSON.stringify(body) }),
  rollbackSpaceSnapshot: (id: string, snapId: string) =>
    req<{ rolledBack: boolean; appliedResources: number }>(`/spaces/${id}/snapshots/${snapId}/rollback`, { method: 'POST' }),
  deleteSpaceSnapshot: (id: string, snapId: string) => req(`/spaces/${id}/snapshots/${snapId}`, { method: 'DELETE' }),

  freezeSpace: (id: string, frozen: boolean) => req<Space>(`/spaces/${id}/freeze`, { method: 'POST', body: JSON.stringify({ frozen }) }),
  sleepSpace: (id: string) => req<Space>(`/spaces/${id}/sleep`, { method: 'POST' }),
  wakeSpace: (id: string) => req<Space>(`/spaces/${id}/wake`, { method: 'POST' }),

  listSpaceBuilds: (id: string) => req<{ items: BuildRecord[] }>(`/spaces/${id}/builds`),
  createSpaceBuild: (id: string, body: { appName: string; gitUrl: string; gitRef?: string; contextDir?: string; dockerfilePath?: string; targetImage?: string }) =>
    req<BuildRecord>(`/spaces/${id}/builds`, { method: 'POST', body: JSON.stringify(body) }),
  getSpaceBuildLogs: (id: string, buildId: string) => req<{ logs: string; status: string }>(`/spaces/${id}/builds/${buildId}/logs`),

  listRequests: (opts?: { clusterId?: string; teamId?: string; spaceId?: string; status?: string; view?: 'pending' | 'history'; scope?: 'all' | 'actionable' | 'mine'; outcome?: string; type?: string; withHealth?: boolean } & ListPageOpts) => {
    const p = new URLSearchParams();
    if (opts?.clusterId) p.set('clusterId', opts.clusterId);
    if (opts?.teamId) p.set('teamId', opts.teamId);
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.status) p.set('status', opts.status);
    if (opts?.view) p.set('view', opts.view);
    if (opts?.scope) p.set('scope', opts.scope);
    if (opts?.outcome) p.set('outcome', opts.outcome);
    if (opts?.type && opts.type !== 'all') p.set('type', opts.type);
    if (opts?.withHealth) p.set('withHealth', 'true');
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    const qs = p.toString();
    return req<RequestListResult>(`/requests${qs ? `?${qs}` : ''}`);
  },
  approveRequest: (id: string, opts: Record<string, any>) =>
    req<ResourceRequest>(`/requests/${id}/approve`, { method: 'POST', body: JSON.stringify(opts) }),
  rejectRequest: (id: string, reason: string) =>
    req<ResourceRequest>(`/requests/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),

  tokenSummary: (opts?: { clusterId?: string; spaceId?: string; memberId?: string }) => {
    const p = new URLSearchParams({ summary: '1' });
    if (opts?.clusterId) p.set('clusterId', opts.clusterId);
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.memberId) p.set('memberId', opts.memberId);
    return req<TokenSummary>(`/tokens?${p.toString()}`);
  },
  listTokens: (spaceIdOrOpts?: string | (ListPageOpts & { spaceId?: string })) => {
    const opts = typeof spaceIdOrOpts === 'string' ? { spaceId: spaceIdOrOpts } : spaceIdOrOpts;
    const p = new URLSearchParams();
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    const qs = p.toString();
    return req<PaginatedResult<KubeconfigToken>>(`/tokens${qs ? `?${qs}` : ''}`);
  },
  issueToken: (body: { name: string; memberId: string; spaceId: string; permissions: Permissions; expiresInDays?: number }) =>
    req<IssueTokenResponse>('/tokens', { method: 'POST', body: JSON.stringify(body) }),
  updateTokenPermissions: (id: string, perms: Permissions) =>
    req(`/tokens/${id}/permissions`, { method: 'PUT', body: JSON.stringify(perms) }),
  rotateToken: (id: string, expiresInDays = 30) =>
    req<IssueTokenResponse>(`/tokens/${id}/rotate`, { method: 'POST', body: JSON.stringify({ expiresInDays }) }),
  revokeToken: (id: string) => req<{ revoked: boolean; rbacCleanupPending?: boolean }>(`/tokens/${id}/revoke`, { method: 'POST' }),

  getAuditTask: (spaceId: string, tokenId: string, taskId: string) => req<AuditTaskDetail>(`/audit/task?${new URLSearchParams({ spaceId, tokenId, taskId })}`),
  listAudit: (opts?: { clusterId?: string; spaceId?: string; taskId?: string; tokenId?: string; onlyDenied?: boolean; onlyFailed?: boolean; username?: string; verb?: string; verbs?: string[]; source?: string; onlyExec?: boolean; hours?: number; since?: string; limit?: number; pageSize?: number; offset?: number; page?: number; includeTotal?: boolean }) => {
    const p = new URLSearchParams();
    if (opts?.taskId) p.set('taskId', opts.taskId);
    if (opts?.tokenId) p.set('tokenId', opts.tokenId);
    if (opts?.onlyDenied) p.set('onlyDenied', 'true');
    if (opts?.onlyFailed) p.set('onlyFailed', 'true');
    if (opts?.clusterId) p.set('clusterId', opts.clusterId);
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.username) p.set('username', opts.username);
    if (opts?.verb) p.set('verb', opts.verb);
    if (opts?.verbs && opts.verbs.length > 0) p.set('verbs', opts.verbs.join(','));
    if (opts?.source) p.set('source', opts.source);
    if (opts?.onlyExec) p.set('onlyExec', 'true');
    if (opts?.hours && opts.hours > 0) p.set('hours', String(opts.hours));
    if (opts?.since) p.set('since', opts.since);
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.includeTotal) p.set('includeTotal', 'true');
    const qs = p.toString();
    return req<PaginatedResult<AuditEvent>>(`/audit${qs ? `?${qs}` : ''}`);
  },
  exportAuditCSV: async (opts?: { spaceId?: string; taskId?: string; tokenId?: string; clusterId?: string; username?: string; verb?: string; verbs?: string[]; source?: string; onlyExec?: boolean; onlyDenied?: boolean; onlyFailed?: boolean; hours?: number; since?: string }) => {
    const p = new URLSearchParams();
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.taskId) p.set('taskId', opts.taskId);
    if (opts?.tokenId) p.set('tokenId', opts.tokenId);
    if (opts?.clusterId) p.set('clusterId', opts.clusterId);
    if (opts?.username) p.set('username', opts.username);
    if (opts?.verb) p.set('verb', opts.verb);
    if (opts?.verbs && opts.verbs.length > 0) p.set('verbs', opts.verbs.join(','));
    if (opts?.source) p.set('source', opts.source);
    if (opts?.onlyExec) p.set('onlyExec', 'true');
    if (opts?.onlyDenied) p.set('onlyDenied', 'true');
    if (opts?.onlyFailed) p.set('onlyFailed', 'true');
    if (opts?.hours && opts.hours > 0) p.set('hours', String(opts.hours));
    if (opts?.since) p.set('since', opts.since);
    const qs = p.toString();
    const token = localStorage.getItem('kb_token');
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const resp = await fetch(`/api/v1/audit/export${qs ? `?${qs}` : ''}`, { headers, credentials: 'include' });
    if (!resp.ok) throw new Error(`Export CSV failed: HTTP ${resp.status}`);
    const truncated = resp.headers.get('X-Audit-Truncated') === 'true';
    const cd = resp.headers.get('Content-Disposition') || '';
    const match = /filename="?([^";]+)"?/i.exec(cd);
    const filename = match?.[1] || `kubeberth-audit.csv`;
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { truncated };
  },

  // White-Box Helm Capture & Chart Catalog (used by builtin://helm-delivery)
  capturePlan: (spaceId: string) => req<CapturePlan>(`/spaces/${spaceId}/capture/plan`),
  captureExportChart: async (spaceId: string, body: { chartName: string; chartVersion: string; appVersion: string; description: string }, filename: string) => {
    const token = localStorage.getItem('kb_token');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const resp = await fetch(`/api/v1/spaces/${spaceId}/capture/export`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      credentials: 'include',
    });
    if (!resp.ok) throw new Error(`Export Helm Chart failed: HTTP ${resp.status}`);
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  capturePublishChart: (spaceId: string, body: { chartName: string; chartVersion: string; appVersion: string; description: string }) =>
    req<ChartRecord>(`/spaces/${spaceId}/capture/publish`, { method: 'POST', body: JSON.stringify(body) }),
  listCharts: () => req<{ items: ChartRecord[] }>('/charts'),
  downloadChart: async (id: string, filename: string) => {
    const token = localStorage.getItem('kb_token');
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const resp = await fetch(`/api/v1/charts/${id}/download`, { headers, credentials: 'include' });
    if (!resp.ok) throw new Error(`Download chart failed: HTTP ${resp.status}`);
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  deleteChart: (id: string) => req(`/charts/${id}`, { method: 'DELETE' }),

  listPlugins: () => req<{ items: Plugin[] }>('/plugins'),
  createPlugin: (body: {
    name: string;
    displayName: string;
    type: string;
    displayTier: string;
    description: string;
    endpoint: string;
    secretToken?: string;
    uiSlots?: string[];
    capabilities?: string[];
    config?: Record<string, string>;
    enabled: boolean;
  }) => req<Plugin>('/plugins', { method: 'POST', body: JSON.stringify(body) }),
  updatePlugin: (id: string, body: Partial<Plugin>) =>
    req<Plugin>(`/plugins/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  testPlugin: (id: string) =>
    req<{ ok: boolean; statusCode?: number; response?: string; error?: string }>(`/plugins/${id}/test`, { method: 'POST' }),
  deletePlugin: (id: string, opts?: { cleanupK8s?: boolean; deletePvc?: boolean }) => {
    const p = new URLSearchParams();
    if (opts?.cleanupK8s) p.set('cleanupK8s', 'true');
    if (opts?.deletePvc) p.set('deletePvc', 'true');
    const qs = p.toString();
    return req<{ deleted: boolean; cleanedResources?: string[] }>(`/plugins/${id}${qs ? `?${qs}` : ''}`, { method: 'DELETE' });
  },

  // v0.3.0 Web UI Cluster Bootstrap Wizard
  startClusterBootstrap: (body: {
    mode: 'local' | 'ssh';
    clusterName: string;
    env: string;
    sshHost?: string;
    sshPort?: number;
    sshUser?: string;
    sshPassword?: string;
    sshPrivateKey?: string;
    githubReleaseProxy?: string;
    gatewayApiSource?: string;
    envoyGatewaySource?: string;
    chinaMirror?: boolean;
    withEnvoyGateway?: boolean;
    publicHost?: string;
  }) => req<BootstrapJobStatus>('/clusters/bootstrap-job', { method: 'POST', body: JSON.stringify(body) }),
  getClusterBootstrapJob: (id: string) => req<BootstrapJobStatus>(`/clusters/bootstrap-job/${id}`),

  // v0.3.0 Module A: Releases (Dev -> Test -> Prod + Helm Chart Export)
  listReleaseTracks: (opts?: ListPageOpts & { teamId?: string; releaseLimit?: number }) => {
    const p = new URLSearchParams();
    if (opts?.teamId) p.set('teamId', opts.teamId);
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    if (opts?.releaseLimit !== undefined) p.set('releaseLimit', String(opts.releaseLimit));
    const qs = p.toString();
    return req<PaginatedResult<ReleaseTrack>>(`/release-tracks${qs ? `?${qs}` : ''}`);
  },
  listTrackReleases: (trackId: string, opts?: ListPageOpts) => {
    const p = new URLSearchParams();
    if (opts?.limit) p.set('limit', String(opts.limit));
    if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    if (opts?.page) p.set('page', String(opts.page));
    if (opts?.q) p.set('q', opts.q);
    const qs = p.toString();
    return req<PaginatedResult<AppRelease>>(`/release-tracks/${encodeURIComponent(trackId)}/releases${qs ? `?${qs}` : ''}`);
  },
  createReleaseTrack: (body: {
    name: string;
    description: string;
    teamId?: string;
    devSpaceId: string;
    testSpaceId?: string;
    prodSpaceId?: string;
    testOverlay: EnvOverlay;
    prodOverlay: EnvOverlay;
    requireTestPass: boolean;
    autoFreezeProd: boolean;
  }) => req<ReleaseTrack>('/release-tracks', { method: 'POST', body: JSON.stringify(body) }),
  updateReleaseTrack: (id: string, body: Partial<ReleaseTrack>) =>
    req<ReleaseTrack>(`/release-tracks/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteReleaseTrack: (id: string) => req(`/release-tracks/${id}`, { method: 'DELETE' }),
  cutRelease: (trackId: string, body: { version?: string; notes?: string }) =>
    req<AppRelease>(`/release-tracks/${trackId}/cut`, { method: 'POST', body: JSON.stringify(body) }),
  getRelease: (id: string) => req<AppRelease>(`/releases/${id}`),
  diffRelease: (id: string, stage: 'test' | 'prod') =>
    req<{
      stage: string;
      targetSpaceName: string;
      targetNamespace: string;
      clusterName: string;
      overlay: EnvOverlay;
      renderedYaml: string;
      diffs: ReleaseDiffItem[];
      quotaCheck?: ReleaseQuotaCheck;
    }>(`/releases/${id}/diff?stage=${stage}`),
  promoteReleaseToTest: (id: string) =>
    req<{ release: AppRelease; applied: number; resources: string[] }>(`/releases/${id}/promote-test`, { method: 'POST' }),
  verifyReleaseTest: (id: string) =>
    req<AppRelease>(`/releases/${id}/verify-test`, { method: 'POST' }),
  promoteReleaseToProd: (
    id: string,
    opts?: string | { reason?: string; executeNow?: boolean; rollback?: boolean }
  ) => {
    const payload = typeof opts === 'string' ? { reason: opts } : (opts || {});
    return req<{ executed?: boolean; deploying?: boolean; release: AppRelease; request: ResourceRequest; message: string }>(
      `/releases/${id}/promote-prod`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  rollbackReleaseProd: (id: string) =>
    req<{ release: AppRelease; snapshotId: string; restoredCount: number; snapshotLabel: string }>(`/releases/${id}/rollback-prod`, {
      method: 'POST',
    }),
  downloadReleaseHelm: async (id: string, stage: 'dev' | 'test' | 'prod', filename: string) => {
    const token = localStorage.getItem('kb_token');
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const resp = await fetch(`/api/v1/releases/${id}/export-helm?stage=${stage}`, { headers, credentials: 'include' });
    if (!resp.ok) throw new Error(`Export Helm failed: HTTP ${resp.status}`);
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  // v0.3.0 Module B: 100-Person Scale Cold Start (Templates, Invites, Portal, CSV, Offboard, SSO)
  listSpaceTemplates: () => req<{ items: SpaceTemplate[] }>('/space-templates'),
  createSpaceTemplate: (body: {
    name: string;
    description: string;
    clusterId: string;
    teamId?: string;
    registryId?: string;
    quota: ResourceQuotaSpec;
    guardrails: SpaceGuardrails;
    ttlDays: number;
    maxActivePerMember: number;
    defaultPreset: string;
    defaultTokenDays: number;
    autoSleepSchedule?: string;
  }) => req<SpaceTemplate>('/space-templates', { method: 'POST', body: JSON.stringify(body) }),
  updateSpaceTemplate: (
    id: string,
    body: {
      name: string;
      description: string;
      clusterId: string;
      teamId?: string;
      registryId?: string;
      quota: ResourceQuotaSpec;
      guardrails: SpaceGuardrails;
      ttlDays: number;
      maxActivePerMember: number;
      defaultPreset: string;
      defaultTokenDays: number;
      autoSleepSchedule?: string;
    }
  ) => req<SpaceTemplate>(`/space-templates/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteSpaceTemplate: (id: string) => req(`/space-templates/${id}`, { method: 'DELETE' }),

  listTeamInvites: () => req<{ items: TeamInvite[] }>('/invites'),
  createTeamInvite: (body: {
    teamId: string;
    role: string;
    spaceIds?: string[];
    grantPreset?: string;
    grantTtlDays?: number;
    maxUses: number;
    expiresInDays: number;
  }) => req<{ invite: TeamInvite; portalUrl: string }>('/invites', { method: 'POST', body: JSON.stringify(body) }),
  deleteTeamInvite: (id: string) => req(`/invites/${id}`, { method: 'DELETE' }),

  portalPreviewInvite: (code: string) =>
    req<InvitePreviewResponse>(`/portal/invite/${encodeURIComponent(code)}`),
  portalJoin: (body: { inviteCode: string; username: string; displayName?: string; password?: string }) =>
    req<PortalJoinResponse>('/portal/join', { method: 'POST', body: JSON.stringify(body) }),
  portalAcceptInvite: (inviteCode: string) =>
    req<PortalAcceptInviteResponse>('/portal/accept-invite', { method: 'POST', body: JSON.stringify({ inviteCode }) }),
  portalMe: () => req<PortalMeResponse>('/portal/me'),
  portalSpaceOverview: (spaceId: string) =>
    req<PortalSpaceOverviewResponse>(`/portal/spaces/${encodeURIComponent(spaceId)}/overview`),
  portalPodLogs: (spaceId: string, pod: string, container = '', tail = 200) => {
    const q = new URLSearchParams({ tail: String(tail) });
    if (container) q.set('container', container);
    return req<{ logs: string }>(`/portal/spaces/${encodeURIComponent(spaceId)}/pods/${encodeURIComponent(pod)}/logs?${q}`);
  },
  portalVendSpace: (body: { templateId: string; name: string; description?: string }) =>
    req<IssueTokenResponse & { space: Space }>('/portal/spaces', { method: 'POST', body: JSON.stringify(body) }),
  portalRenewToken: (id: string) =>
    req<IssueTokenResponse>(`/portal/tokens/${id}/renew`, { method: 'POST' }),

  importMembersCSV: (body: { csvText: string; defaultTeamId: string }) =>
    req<{ created: number; skipped: number; errors?: string[] }>('/members/import-csv', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  offboardMember: (id: string) =>
    req<{ memberId: string; username: string; disabled: boolean; revokedTokens: number; cleanupPending?: boolean; rbacCleanupPending?: number }>(`/members/${id}/offboard`, {
      method: 'POST',
    }),

  getSSOConfig: () => req<SSOConfig>('/sso/config'),
  saveSSOConfig: (body: Partial<SSOConfig> & { clientSecret?: string; clearSecret?: boolean }) =>
    req<SSOConfig>('/sso/config', { method: 'PUT', body: JSON.stringify(body) }),

  // v0.4.0 Plugin Center Marketplace & Offline .tgz Installer
  getPluginCatalog: () =>
    req<{
      source: PluginCatalogSource;
      index: { apiVersion: string; generatedAt: string; repository: string; plugins: PluginCatalogEntry[] };
      fetchError?: string;
      installedByName: Record<string, Plugin>;
    }>('/plugins/catalog'),
  updatePluginCatalogSource: (body: { indexUrl?: string; authToken?: string; clearAuthToken?: boolean; useChinaMirror?: boolean }) =>
    req<PluginCatalogSource>('/plugins/catalog/source', { method: 'PUT', body: JSON.stringify(body) }),
  installCatalogPlugin: (body: { targetScope: 'cluster' | 'platform'; pluginId: string; source?: string; clusterId?: string; config?: Record<string, string>; useChinaMirror?: boolean }) =>
    req<{ plugin: Plugin; installMode: string; version: string; appliedResources: string[]; autoRegisteredRegistry?: string }>(
      '/plugins/install-catalog',
      { method: 'POST', body: JSON.stringify(body) }
    ),
  installPluginTGZ: async (file: File, opts: { targetScope: 'cluster' | 'platform'; clusterId?: string; useChinaMirror?: boolean; config?: Record<string, string> }) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('targetScope', opts.targetScope);
    if (opts.clusterId) fd.append('clusterId', opts.clusterId);
    fd.append('useChinaMirror', opts.useChinaMirror === false ? 'false' : 'true');
    if (opts.config) fd.append('config', JSON.stringify(opts.config));
    return req<{ plugin: Plugin; installMode: string; version: string; appliedResources: string[]; autoRegisteredRegistry?: string }>(
      '/plugins/install-tgz',
      { method: 'POST', body: fd }
    );
  },

  // Team AI Kit: Skill Market, MCP Catalog & Credential-Free Sync
  listTeamAIKitSummaries: () => req<{ items: Record<string, AIKitSummary> }>('/ai-kit/teams'),
  getTeamAIKit: (teamId: string) => req<TeamAIKitDetail>(`/teams/${encodeURIComponent(teamId)}/ai-kit`),
  saveTeamAIKit: (
    teamId: string,
    body: { skillIds: string[]; mcpIds: string[]; includeBuiltinMcp: boolean; customInstructions?: string }
  ) => req<TeamAIKitDetail>(`/teams/${encodeURIComponent(teamId)}/ai-kit`, { method: 'PUT', body: JSON.stringify(body) }),
  previewTeamAIKit: (teamId: string) => req<TeamAIKitPreview>(`/teams/${encodeURIComponent(teamId)}/ai-kit/preview`),

  listAISkills: () => req<{ items: AISkill[] }>('/ai-kit/skills'),
  createAISkill: (body: {
    slug: string;
    name: string;
    description?: string;
    category?: string;
    version?: string;
    scope?: 'global' | 'team';
    teamId?: string;
    sourceType?: 'manual' | 'url';
    sourceUrl?: string;
    content: string;
    tags?: string[];
  }) => req<AISkill>('/ai-kit/skills', { method: 'POST', body: JSON.stringify(body) }),
  updateAISkill: (
    id: string,
    body: Partial<Pick<AISkill, 'name' | 'description' | 'category' | 'version' | 'content' | 'tags' | 'enabled'>>
  ) => req<AISkill>(`/ai-kit/skills/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteAISkill: (id: string) => req(`/ai-kit/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  importAISkillURL: (url: string) =>
    req<{ url: string; slug: string; name: string; description: string; content: string }>('/ai-kit/skills/import', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),

  listAIMCPServers: () => req<{ items: AIMCPServer[] }>('/ai-kit/mcps'),
  createAIMCPServer: (body: {
    slug: string;
    name: string;
    description?: string;
    scope?: 'global' | 'team';
    teamId?: string;
    transport: 'http' | 'sse' | 'stdio';
    url?: string;
    command?: string;
    args?: string[];
    authMode?: 'none' | 'kubeberth_token' | 'env_bearer' | 'env_headers';
    envKeys?: EnvKeySpec[];
    headersTemplate?: Record<string, string>;
  }) => req<AIMCPServer>('/ai-kit/mcps', { method: 'POST', body: JSON.stringify(body) }),
  updateAIMCPServer: (
    id: string,
    body: Partial<Pick<AIMCPServer, 'name' | 'description' | 'transport' | 'url' | 'command' | 'args' | 'authMode' | 'envKeys' | 'headersTemplate' | 'enabled'>>
  ) => req<AIMCPServer>(`/ai-kit/mcps/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteAIMCPServer: (id: string) => req(`/ai-kit/mcps/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  portalAIKit: () => req<{ items: PortalTeamAIKit[] }>('/portal/ai-kit'),
  portalDownloadAIKitZip: async (teamId: string, fallbackName = 'kubeberth-ai-kit.zip') => {
    const token = localStorage.getItem('kb_token');
    const res = await fetch(`/api/v1/portal/teams/${encodeURIComponent(teamId)}/ai-kit.zip`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'same-origin',
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const d = await res.json();
        if (d?.error) msg = d.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
