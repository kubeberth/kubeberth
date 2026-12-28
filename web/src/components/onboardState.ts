import type {
  Cluster,
  GatewayAdapterStatus,
  KubeconfigToken,
  RegistryConfig,
  Space,
  Team,
  TokenSummary,
} from '../api';

export type GatewayHealthState = 'unconfigured' | 'unknown' | 'crd-only' | 'not-ready' | 'ok';

export type LegacyGatewayReminderState = 'missing' | 'unavailable' | 'ok';

export interface ConfiguredGatewayRef {
  namespace?: string;
  name?: string;
}

export interface OnboardStep {
  id: 'connect-cluster' | 'prepare-env' | 'team-space' | 'invite-pack' | 'first-deploy';
  label: string;
  info: string;
  done: boolean;
  optional?: boolean;
  stateLabel?: string;
  href: string;
}

export interface OnboardEnvRow {
  id: 'gateway' | 'registry' | 'git';
  name: string;
  purpose: string;
  statusLabel: string;
  tone: 'good' | 'attention' | 'neutral';
  actionLabel?: string;
  href?: string;
}

export function buildOnboardVerifyStorageKey(
  userScope: string,
  clusterId: string,
  spaceId: string
): string {
  const u = (userScope || 'default').trim() || 'default';
  const c = (clusterId || 'all').trim() || 'all';
  const s = (spaceId || '').trim();
  return `kb_onboard_verified_v1:${encodeURIComponent(u)}:${encodeURIComponent(c)}:${encodeURIComponent(s)}`;
}

export function isTokenValidForSpaces(
  token: Pick<KubeconfigToken, 'revoked' | 'expiresAt' | 'spaceId'>,
  scopedSpaceIds: Set<string>,
  now = Date.now()
): boolean {
  if (token.revoked) return false;
  if (!token.spaceId || !scopedSpaceIds.has(token.spaceId)) return false;
  if (token.expiresAt) {
    const exp = Date.parse(token.expiresAt);
    if (!Number.isFinite(exp) || exp <= now) return false;
  }
  return true;
}

function matchesConfiguredGateway(
  readyList: string[],
  configured?: ConfiguredGatewayRef
): boolean {
  const name = (configured?.name || '').trim();
  const ns = (configured?.namespace || '').trim();
  if (!name) return false;
  const target = ns ? `${ns}/${name}` : name;
  return readyList.some((entry) => {
    const clean = (entry || '').trim();
    if (!clean) return false;
    if (ns) return clean === target;
    return clean === name || clean.endsWith(`/${name}`);
  });
}

export function classifyClusterGateway(
  configuredPlugin: string | undefined,
  response: { adapters?: GatewayAdapterStatus[]; activeGatewayPlugin?: string } | null | undefined,
  failed = false,
  configuredGateway?: ConfiguredGatewayRef
): GatewayHealthState {
  if (!configuredPlugin || configuredPlugin === 'none') {
    return 'unconfigured';
  }
  if (failed || !response || !Array.isArray(response.adapters)) {
    return 'unknown';
  }
  const adapter =
    response.adapters.find((a) => a.active) ||
    response.adapters.find((a) => a.id === configuredPlugin);
  if (!adapter || typeof adapter.controllerReady !== 'boolean') {
    return 'unknown';
  }
  if (adapter.controllerReady === false) {
    if (adapter.apiDetected === true || adapter.httpRouteReady === true) {
      return 'crd-only';
    }
    return 'not-ready';
  }

  // If a specific Gateway namespace/name is configured, verify THAT gateway is ready
  // rather than accepting any unrelated ready Gateway in the cluster.
  if (configuredGateway?.name && configuredGateway.name.trim()) {
    if (!Array.isArray(adapter.readyGateways)) {
      return 'unknown';
    }
    return matchesConfiguredGateway(adapter.readyGateways, configuredGateway) ? 'ok' : 'not-ready';
  }

  if (adapter.entrypointReady === true) {
    return 'ok';
  }
  if (adapter.entrypointReady === false) {
    return 'not-ready';
  }
  return 'unknown';
}

export function toLegacyGatewayChecks(
  states: Record<string, GatewayHealthState>
): Record<string, LegacyGatewayReminderState> {
  const out: Record<string, LegacyGatewayReminderState> = {};
  for (const [id, st] of Object.entries(states)) {
    if (st === 'ok') out[id] = 'ok';
    else if (st === 'unknown') out[id] = 'unavailable';
    else if (st === 'crd-only' || st === 'not-ready') out[id] = 'missing';
  }
  return out;
}

export function gatewayStateLabel(
  state: GatewayHealthState | undefined,
  zh: boolean
): { label: string; tone: 'good' | 'attention' | 'neutral' } {
  switch (state) {
    case 'ok':
      return { label: zh ? '已就绪（外网另核）' : 'Ready (verify external)', tone: 'good' };
    case 'not-ready':
      return { label: zh ? '已接入未就绪' : 'Accepted, not ready', tone: 'attention' };
    case 'crd-only':
      return { label: zh ? '仅定义（无控制器）' : 'CRD only', tone: 'attention' };
    case 'unknown':
      return { label: zh ? '状态未知' : 'Unknown', tone: 'attention' };
    case 'unconfigured':
    default:
      return { label: zh ? '无默认网关' : 'No default', tone: 'neutral' };
  }
}

export function computeOnboardProgress(input: {
  zh: boolean;
  admin: boolean;
  clusters: Cluster[];
  teams: Team[];
  spaces: Space[];
  tokens?: KubeconfigToken[] | null;
  tokenSummary?: TokenSummary | null;
  registries?: RegistryConfig[] | null;
  gatewayStates: Record<string, GatewayHealthState>;
  verifiedDeploy?: boolean;
  now?: number;
}): {
  steps: OnboardStep[];
  envRows: OnboardEnvRow[];
  hasFirstSpace: boolean;
  allDone: boolean;
} {
  const {
    zh,
    admin,
    clusters,
    teams,
    spaces,
    tokens,
    tokenSummary,
    registries,
    gatewayStates,
    verifiedDeploy = false,
    now = Date.now(),
  } = input;
  const text = (cn: string, en: string) => (zh ? cn : en);

  const connectedClusters = clusters.filter((c) => c.status === 'connected');
  const primaryCluster = connectedClusters[0] || clusters[0];
  const hasCluster = connectedClusters.length > 0;

  const primaryGwState: GatewayHealthState = !primaryCluster
    ? 'unconfigured'
    : !primaryCluster.poolConfig?.gatewayPlugin || primaryCluster.poolConfig.gatewayPlugin === 'none'
      ? 'unconfigured'
      : gatewayStates[primaryCluster.id] || 'unknown';
  const gwInfo = gatewayStateLabel(primaryGwState, zh);

  const registryCount = Array.isArray(registries) ? registries.length : null;
  const gitBoundSpaces = spaces.filter((sp) => Boolean(sp.sourceRef && sp.sourceRef.trim()));
  const gitBoundCount = gitBoundSpaces.length;
  const gitTargetSpace = gitBoundSpaces[0] || (spaces.length === 1 ? spaces[0] : undefined);

  const hasTeam = teams.length > 0;
  const hasFirstSpace = spaces.length > 0;
  const effectiveVerified = hasFirstSpace && Boolean(verifiedDeploy);
  const scopedSpaceIds = new Set(spaces.map((sp) => sp.id));
  let issuedTokenCount: number | null = null;
  if (tokenSummary !== undefined) {
    if (tokenSummary === null) {
      issuedTokenCount = null;
    } else {
      let sum = 0;
      for (const row of tokenSummary.spaces || []) {
        if (row.spaceId && scopedSpaceIds.has(row.spaceId)) {
          sum += row.active || 0;
        }
      }
      issuedTokenCount = sum;
    }
  } else if (Array.isArray(tokens)) {
    issuedTokenCount = tokens.filter((tk) => isTokenValidForSpaces(tk, scopedSpaceIds, now)).length;
  }
  const hasIssuedGrant = issuedTokenCount !== null && issuedTokenCount > 0;

  const envRows: OnboardEnvRow[] = [
    {
      id: 'gateway',
      name: text('网关', 'Gateway'),
      purpose: text('对外域名访问（未默认安装，按需启用）', 'External domain access (not pre-installed)'),
      statusLabel: gwInfo.label,
      tone: primaryGwState === 'ok' ? 'good' : primaryGwState === 'unconfigured' ? 'neutral' : gwInfo.tone,
      actionLabel: admin
        ? primaryCluster
          ? primaryGwState === 'ok'
            ? text('查看网关', 'Inspect gateway')
            : text('安装 / 接入网关', 'Install / connect')
          : text('先连接集群', 'Connect cluster')
        : undefined,
      href: admin
        ? (primaryCluster ? `#/clusters/components?cluster=${encodeURIComponent(primaryCluster.id)}` : '#/clusters')
        : undefined,
    },
    {
      id: 'registry',
      name: text('镜像仓库', 'Container registry'),
      purpose: text('平台登记已有或内置仓库，供项目空间按需选择', 'Register an existing or built-in registry at platform level; select per space'),
      statusLabel:
        registryCount === null
          ? text('未读取', 'Unknown')
          : registryCount > 0
            ? text(`已接入 ${registryCount} 个`, `${registryCount} connected`)
            : text('未接入', 'Not connected'),
      tone: registryCount && registryCount > 0 ? 'good' : 'neutral',
      actionLabel: admin ? text('接入仓库', 'Connect registry') : undefined,
      href: admin ? '#/pools/registries' : undefined,
    },
    {
      id: 'git',
      name: text('源码仓库', 'Source repository'),
      purpose: text('指向项目自己的 HTTPS Git 仓库', 'Points to each project HTTPS Git repo'),
      statusLabel: gitBoundCount > 0
        ? text(`已绑定 ${gitBoundCount} 个空间`, `${gitBoundCount} space(s) bound`)
        : text('未绑定', 'Not bound'),
      tone: gitBoundCount > 0 ? 'good' : 'neutral',
      actionLabel: gitBoundSpaces[0]
        ? text('查看绑定空间', 'Open bound space')
        : spaces.length === 1
          ? text('去空间绑定', 'Bind in space')
          : spaces.length > 1
            ? text('选择空间绑定', 'Choose space')
            : text('先建空间', 'Open spaces'),
      href: gitTargetSpace ? `#/spaces/${encodeURIComponent(gitTargetSpace.id)}` : '#/spaces',
    },
  ];

  const envReady = primaryGwState === 'ok' && Boolean(registryCount && registryCount > 0) && gitBoundCount > 0;

  const steps: OnboardStep[] = [
    {
      id: 'connect-cluster',
      label: text('连接集群', 'Connect cluster'),
      info: hasCluster
        ? text(`已连接：${connectedClusters[0].name}`, `Connected: ${connectedClusters[0].name}`)
        : admin
          ? text('接入已有 Kubernetes 集群或安装单节点集群', 'Connect an existing Kubernetes cluster or install a single-node cluster')
          : text('请联系平台管理员先接入集群', 'Ask a platform admin to connect a cluster'),
      done: hasCluster,
      href: admin ? '#/clusters' : '',
    },
    {
      id: 'prepare-env',
      label: text('准备研发环境', 'Prepare dev environment'),
      info: primaryGwState === 'ok'
        ? text(
            '已检测到网关就绪（不代表外部已可达，请另核 DNS/端口）；镜像仓库与 Git 按项目需要再补配。',
            'Gateway ready in cluster (external reachability not implied; verify DNS/ports separately). Add registries and Git per project later as needed.'
          )
        : text(
            '只在集群内运行可直接建空间；需要域名访问时再安装或接入网关。镜像仓库与 Git 按项目需要再补配。',
            'Create a space directly for cluster-internal workloads; install or connect a gateway only when domain access is needed. Add registries and Git later as needed.'
          ),
      done: envReady,
      optional: true,
      stateLabel: envReady ? text('已准备', 'Ready') : text('可跳过', 'Skippable'),
      href: admin ? (primaryCluster ? `#/clusters/components?cluster=${encodeURIComponent(primaryCluster.id)}` : '#/clusters') : '',
    },
    {
      id: 'team-space',
      label: text('团队和项目空间', 'Team & project space'),
      info: hasFirstSpace
        ? text(`已创建 ${spaces.length} 个项目空间`, `${spaces.length} space(s) created`)
        : hasTeam
          ? text('团队已就绪，请创建首个隔离项目空间', 'Team ready; create your first isolated project space')
          : text('确认团队预算并创建首个项目空间', 'Confirm team budget and create your first project space'),
      done: hasFirstSpace,
      href: '#/spaces',
    },
    {
      id: 'invite-pack',
      label: text('邀请成员领包', 'Invite members & access packs'),
      info: !hasFirstSpace
        ? text('创建项目空间后再签发绑定该空间的邀请链接或 AI 接入包', 'Create a space first, then issue a space-bound invite link or access pack')
        : issuedTokenCount === null
          ? text('状态未读取，请在「团队与权限」核对授权', 'Status unknown; check grants in Teams & Access')
          : hasIssuedGrant
            ? text(`已签发 ${issuedTokenCount} 个有效授权（当前范围空间）`, `${issuedTokenCount} valid grant(s) issued for scoped spaces`)
            : text('生成绑定当前空间的邀请链接或签发实名 AI 接入包', 'Share a space-bound invite link or issue a scoped AI access pack'),
      done: hasIssuedGrant,
      stateLabel: hasIssuedGrant ? text('已签发', 'Issued') : undefined,
      href: '#/teams/invites',
    },
    {
      id: 'first-deploy',
      label: text('首次部署并验证访问', 'First deploy & verify access'),
      info: !hasFirstSpace
        ? text('创建项目空间并部署应用后，由管理员核对访问并确认。', 'Create a space and deploy an app first, then confirm access.')
        : effectiveVerified
          ? text('已由管理员本人确认访问（非自动探测）。', 'Confirmed by admin (not auto-probed).')
          : text('部署首个应用并核对实际访问后，由管理员手动确认。', 'After deploying and checking real access, confirm manually as admin.'),
      done: effectiveVerified,
      stateLabel: effectiveVerified ? text('已确认', 'Confirmed') : text('待确认', 'Pending'),
      href: spaces[0] ? `#/spaces/${encodeURIComponent(spaces[0].id)}` : '#/spaces',
    },
  ];

  return {
    steps,
    envRows,
    hasFirstSpace,
    allDone: hasCluster && hasFirstSpace && hasIssuedGrant && effectiveVerified,
  };
}
