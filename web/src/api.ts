export interface Identity {
  id: string;
  username: string;
  displayName: string;
  role: string;
  teamId?: string;
}

export interface ResourceQuotaSpec {
  cpuLimit?: string;
  memoryLimit?: string;
  storageLimit?: string;
  maxPods?: number;
}

export interface ApprovalPolicy {
  autoApproveStorageMaxGi: number;
  autoApproveDevHttpRoute: boolean;
  defaultLeaseHours: number;
  requireManualForNonDev: boolean;
}

export interface SpaceGuardrails {
  blockDirectPvc: boolean;
  blockDirectExposure: boolean;
  blockHostPath: boolean;
  blockStatefulDelete: boolean;
}

export interface ClusterPoolConfig {
  gatewayPlugin: string;
  gatewayName: string;
  gatewayNamespace: string;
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
  canLogin: boolean;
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
  ttlExpiresAt?: string;
  sourceRef?: string;
  ownerUsername?: string;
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

export interface IssueTokenResponse {
  token: KubeconfigToken;
  rawToken: string;
  kubeconfigYaml: string;
  skillMd: string;
  skillMdEn: string;
  aiAccessPackB64: string;
  openApiUrl: string;
  mcpUrl: string;
}

export interface ResourceRequest {
  id: string;
  type: 'storage' | 'route' | 'nodeport' | 'quota';
  protocol?: 'http' | 'tcp';
  status: 'pending' | 'approved' | 'rejected' | 'expired';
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

export interface AuditEvent {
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
  detected: boolean;
  active: boolean;
  detectedDetail?: string;
  gatewayClasses?: string[];
  gateways?: string[];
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

async function req<T>(path: string, init?: RequestInit): Promise<T> {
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
    throw new Error(data?.error || `HTTP ${resp.status}`);
  }
  return data as T;
}

export const api = {
  health: () => req<{ status: string; version: string; mode: string; dbDriver: string }>('/health'),
  login: (username: string, password: string) =>
    req<{ token: string; user: Identity }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => req<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  me: () => req<{ user: Identity; mode: string; version: string }>('/auth/me'),

  usage: (clusterId?: string) =>
    req<UsageSummary>(`/usage${clusterId ? `?clusterId=${encodeURIComponent(clusterId)}` : ''}`),
  metricsSeries: (clusterId?: string) =>
    req<{ items: MetricPoint[] }>(`/metrics/series${clusterId ? `?clusterId=${encodeURIComponent(clusterId)}` : ''}`),

  listTeams: () => req<{ items: Team[] }>('/teams'),
  createTeam: (body: { name: string; description: string; approverName: string; approverContact: string; quota: ResourceQuotaSpec }) =>
    req<Team>('/teams', { method: 'POST', body: JSON.stringify(body) }),
  updateTeam: (id: string, body: { name: string; description: string; approverName: string; approverContact: string; quota: ResourceQuotaSpec }) =>
    req<Team>(`/teams/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteTeam: (id: string) => req(`/teams/${id}`, { method: 'DELETE' }),

  listMembers: (teamId?: string) =>
    req<{ items: Member[] }>(`/members${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`),
  createMember: (body: { username: string; displayName: string; teamId: string; role: string; canLogin: boolean; password?: string }) =>
    req<Member>('/members', { method: 'POST', body: JSON.stringify(body) }),
  updateMember: (id: string, body: { displayName?: string; teamId?: string; role?: string; canLogin?: boolean; disabled?: boolean; password?: string }) =>
    req<Member>(`/members/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteMember: (id: string) => req(`/members/${id}`, { method: 'DELETE' }),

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
      gatewayClasses: string[];
      gateways: string[];
      adapters: GatewayAdapterStatus[];
    }>(`/clusters/${id}/gateways`),
  bootstrapGateway: (id: string, body: { gatewayPlugin?: string; gatewayClassName?: string; gatewayName?: string; gatewayNamespace?: string }) =>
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

  listSpaces: (clusterId?: string, teamId?: string) => {
    const p = new URLSearchParams();
    if (clusterId) p.set('clusterId', clusterId);
    if (teamId) p.set('teamId', teamId);
    const qs = p.toString();
    return req<{ items: Space[] }>(`/spaces${qs ? `?${qs}` : ''}`);
  },
  createSpace: (body: {
    clusterId: string;
    teamId: string;
    name: string;
    namespace: string;
    description: string;
    registryId?: string;
    registryUrl?: string;
    ttlDays?: number;
    quota: ResourceQuotaSpec;
    guardrails: SpaceGuardrails;
    createNamespace: boolean;
  }) => req<Space>('/spaces', { method: 'POST', body: JSON.stringify(body) }),
  updateSpace: (
    id: string,
    body: {
      name?: string;
      description?: string;
      teamId?: string;
      registryId?: string;
      registryUrl?: string;
      ttlDays?: number;
      quota?: ResourceQuotaSpec;
      guardrails?: SpaceGuardrails;
    }
  ) => req<Space>(`/spaces/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteSpace: (id: string) => req(`/spaces/${id}`, { method: 'DELETE' }),
  spaceTopology: (id: string) => req<SpaceTopology>(`/spaces/${id}/topology`),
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

  listRequests: (opts?: { clusterId?: string; spaceId?: string; status?: string; withHealth?: boolean }) => {
    const p = new URLSearchParams();
    if (opts?.clusterId) p.set('clusterId', opts.clusterId);
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.status) p.set('status', opts.status);
    if (opts?.withHealth) p.set('withHealth', 'true');
    const qs = p.toString();
    return req<{ items: ResourceRequest[] }>(`/requests${qs ? `?${qs}` : ''}`);
  },
  approveRequest: (id: string, opts: Record<string, any>) =>
    req<ResourceRequest>(`/requests/${id}/approve`, { method: 'POST', body: JSON.stringify(opts) }),
  rejectRequest: (id: string, reason: string) =>
    req<ResourceRequest>(`/requests/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),

  listTokens: (spaceId?: string) =>
    req<{ items: KubeconfigToken[] }>(`/tokens${spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : ''}`),
  issueToken: (body: { name: string; memberId: string; spaceId: string; permissions: Permissions; expiresInDays?: number }) =>
    req<IssueTokenResponse>('/tokens', { method: 'POST', body: JSON.stringify(body) }),
  updateTokenPermissions: (id: string, perms: Permissions) =>
    req(`/tokens/${id}/permissions`, { method: 'PUT', body: JSON.stringify(perms) }),
  rotateToken: (id: string, expiresInDays = 30) =>
    req<IssueTokenResponse>(`/tokens/${id}/rotate`, { method: 'POST', body: JSON.stringify({ expiresInDays }) }),
  revokeToken: (id: string) => req(`/tokens/${id}/revoke`, { method: 'POST' }),

  listAudit: (opts?: { clusterId?: string; spaceId?: string; limit?: number }) => {
    const p = new URLSearchParams();
    if (opts?.clusterId) p.set('clusterId', opts.clusterId);
    if (opts?.spaceId) p.set('spaceId', opts.spaceId);
    if (opts?.limit) p.set('limit', String(opts.limit));
    const qs = p.toString();
    return req<{ items: AuditEvent[] }>(`/audit${qs ? `?${qs}` : ''}`);
  },

  listPlugins: () => req<{ items: Plugin[] }>('/plugins'),
  createPlugin: (body: {
    name: string;
    displayName: string;
    type: string;
    displayTier: string;
    description: string;
    endpoint: string;
    uiSlots?: string[];
    capabilities?: string[];
    config?: Record<string, string>;
    enabled: boolean;
  }) => req<Plugin>('/plugins', { method: 'POST', body: JSON.stringify(body) }),
  updatePlugin: (id: string, body: Partial<Plugin>) =>
    req<Plugin>(`/plugins/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  testPlugin: (id: string) =>
    req<{ ok: boolean; statusCode?: number; response?: string; error?: string }>(`/plugins/${id}/test`, { method: 'POST' }),
  deletePlugin: (id: string) => req(`/plugins/${id}`, { method: 'DELETE' }),
};
