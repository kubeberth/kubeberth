import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Box,
  Camera,
  CheckCircle2,
  Cpu,
  FileCode2,
  FileText,
  Flame,
  GitBranch,
  Globe,
  Hammer,
  HardDrive,
  History,
  KeyRound,
  Layers,
  Lock,
  MoreHorizontal,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Snowflake,
  Stethoscope,
  Terminal,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import {
  api,
  AppRelease,
  AuditEvent,
  BuildRecord,
  Cluster,
  Plugin,
  ProductionChange,
  ProductionStatus,
  RegistryConfig,
  ReleaseTrack,
  ResourceItem,
  ResourceRequest,
  SourceRepository,
  Space,
  SpaceDiagnosis,
  SpaceGuardrails,
  SpaceSnapshot,
  SpaceTopology,
  StaticPVInfo,
  Team,
  TokenSummary,
  UsageMetrics,
  VaultSecretMeta,
} from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';
import { WorkloadGuardrailsFields } from './WorkloadGuardrailsFields';
import { isProduction, productionMessage, ProductionReview } from './ProductionReview';
import { ResourceYamlModal } from './ResourceYamlModal';
import { ServiceChecks } from './ServiceChecks';
import { formatCpuMilli, formatMemBytes, formatSpaceRuntimeCell, shortTime, stageStatus, summarizeTrackReleases } from './workbench';
import { loadProdSpaceTracks, prodSnapshotRestoreGuard } from './releaseTrackLookup';
import {
  applySourceRepoPresetSelection,
  classifySpaceRegistryBinding,
  clearSourceRepoPresetSelection,
  filterSourceReposForTeam,
  resolveBuildGitRefOnUrlChange,
  resolveBuildTargetSummary,
  resolveDefaultRegistryForCreate,
  SourcePresetOrigin,
  transitionSourceOnTeamChange,
  validateSpaceSourceBeforeSubmit,
  validateSourceRepoBranch,
  validateSourceRepoUrl,
} from './spaceDeliveryBinding';
import { SpaceTopologyCanvas } from './SpaceTopologyCanvas';
import { formatMemberLabel } from '../memberDisplay';
import { summarizeSpaceDiagnosis } from './teamPortalSpacesHelpers';
import { ENV_PRESETS, envNamespacePrefix, formatEnvLabel, isProdEnvValue } from '../envLabel';
import type { MarketInstall } from '../market';
import { MarketExtensionFrame } from './MarketExtensionFrame';

function shortImage(img: string): string {
  const [namePart, digest] = img.split('@');
  const slash = namePart.lastIndexOf('/');
  const base = slash >= 0 ? namePart.slice(slash + 1) : namePart;
  if (digest && digest.startsWith('sha256:')) {
    return `${base} (${digest.slice(0, 14)}…)`;
  }
  return base;
}

const NETWORK_KINDS = new Set(['Service', 'HTTPRoute', 'TCPRoute', 'GRPCRoute', 'TLSRoute', 'Ingress', 'NetworkPolicy']);
const AUTOSCALING_KINDS = new Set(['HorizontalPodAutoscaler', 'PodDisruptionBudget']);
const STORAGE_CONFIG_KINDS = new Set(['PersistentVolumeClaim', 'ConfigMap', 'Secret', 'ServiceAccount', 'ResourceQuota', 'LimitRange']);
const CONTROLLER_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob']);

function safeDecodeHash(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseRatio(raw?: string): [number, number] | null {
  if (!raw) return null;
  const m = raw.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

function formatResourceStatus(status: string, zh: boolean): string {
  if (!status) return '—';
  if (!zh) return status;
  const keyCount = status.match(/^(\d+)\s+keys?$/i);
  if (keyCount) return `${keyCount[1]} 项`;
  const map: Record<string, string> = {
    Healthy: '运行正常',
    Progressing: '更新中',
    Running: '运行中',
    Pending: '等待中',
    Succeeded: '已完成',
    Failed: '失败',
    Bound: '已绑定',
    Active: '正常',
    Programmed: '已生效',
    Accepted: '已接受',
    Unprogrammed: '未生效',
    Rejected: '已拒绝',
  };
  return map[status] || status;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeSourceRepoRef(raw?: string): string {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return '';
  const s = raw.trim();
  if (!s || /[\s"'`<>\\?#]/.test(s)) return '';
  try {
    const decoded = decodeURIComponent(s);
    if (/[\x00-\x1f\x7f]/.test(decoded)) return '';
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password || u.host.includes('@')) return '';
    if (!u.hostname || !u.pathname || u.pathname === '/') return '';
    return u.toString();
  } catch {
    return '';
  }
}

function safeSourceRepoBranch(raw?: string): string {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return '';
  const s = raw.trim();
  if (!s || /[\s\\:*?[\]~^'"`;|&$<>@]/.test(s) || s.includes('..') || s.includes('//') || s.includes('@{')) return '';
  try {
    const decoded = decodeURIComponent(s);
    if (/[\x00-\x1f\x7f]/.test(decoded)) return '';
  } catch {
    return '';
  }
  return s;
}

interface Props {
  canExecute: boolean;
  selectedClusterId: string;
  clusters: Cluster[];
  teams: Team[];
  allSpaces?: Space[];
  memberNames?: Record<string, string>;
  plugins: Plugin[];
  marketInstalls?: MarketInstall[];
  registries: RegistryConfig[];
  initialSpaceId?: string;
  routeSpaceId?: string;
  initialTab?: 'spaces' | 'templates';
  initialEnvFilter?: string;
  initialView?: string;
  onClearInitialSpace?: () => void;
  onGoIssuePack: (spaceId: string) => void;
  onRefreshGlobal: () => void;
}

function parseCpuCores(raw?: string): number {
  const s = (raw || '').trim();
  if (!s) return 0;
  if (s.endsWith('m')) return Number(s.slice(0, -1)) / 1000 || 0;
  return Number(s) || 0;
}

function parseBytesGi(raw?: string): number {
  const s = (raw || '').trim();
  if (!s) return 0;
  const m = s.match(/^([0-9]*\.?[0-9]+)\s*(Ki|Mi|Gi|Ti|K|M|G|T)?$/i);
  if (!m) return 0;
  const val = Number(m[1]) || 0;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'ti' || unit === 't') return val * 1024;
  if (unit === 'gi' || unit === 'g' || unit === '') return val;
  if (unit === 'mi' || unit === 'm') return val / 1024;
  if (unit === 'ki' || unit === 'k') return val / (1024 * 1024);
  return val;
}

function fmtNum(n: number): string {
  const safe = Math.max(0, Math.round(n * 100) / 100);
  return Number.isInteger(safe) ? String(safe) : safe.toFixed(1).replace(/\.0$/, '');
}

function formatCpuDefault(cores: number): string {
  if (cores >= 1) return fmtNum(cores);
  const milli = Math.max(100, Math.floor(cores * 1000));
  return `${milli}m`;
}

function formatGiDefault(gi: number): string {
  if (gi >= 1) return `${fmtNum(Math.floor(gi * 10) / 10)}Gi`;
  const mi = Math.max(128, Math.floor(gi * 1024));
  return `${mi}Mi`;
}

type WorkbenchFetchState = 'loading' | 'error' | 'ready';

interface WorkbenchFetchStatus {
  spaceId: string;
  topology: WorkbenchFetchState;
  resources: WorkbenchFetchState;
  vault: WorkbenchFetchState;
  snapshots: WorkbenchFetchState;
  builds: WorkbenchFetchState;
  requests: WorkbenchFetchState;
  audit: WorkbenchFetchState;
  prod: WorkbenchFetchState;
  tracks: WorkbenchFetchState;
}

export interface ProdSpaceReleaseSummary {
  state: 'loading' | 'error' | 'untracked' | 'ready';
  primaryTrack?: ReleaseTrack;
  liveRelease?: AppRelease;
  pendingVersion?: string;
  pendingTrackId?: string;
  failedRelease?: AppRelease;
  failedTrackId?: string;
}

export interface SpaceGrantSummaryState {
  state: 'unknown' | 'error' | 'ready';
  counts: Record<string, number>;
}

export function resolveSpaceGrantSummary(res: TokenSummary | null | undefined): SpaceGrantSummaryState {
  if (!res || res.summary !== true || !Array.isArray(res.spaces)) {
    return { state: 'error', counts: {} };
  }
  const counts: Record<string, number> = {};
  for (const item of res.spaces) {
    if (!item?.spaceId) continue;
    const active = typeof item.active === 'number' && Number.isFinite(item.active) ? Math.max(0, Math.floor(item.active)) : 0;
    counts[item.spaceId] = (counts[item.spaceId] || 0) + active;
  }
  return { state: 'ready', counts };
}

export function formatSpaceGrantBadge(
  opts: { prod: boolean; state: 'unknown' | 'error' | 'ready'; count?: number },
  zh: boolean
): { label: string; tone: 'active' | 'error'; title?: string } | null {
  if (opts.prod) return null;
  if (opts.state === 'error') {
    return {
      label: zh ? '· 授权未知' : '· AI ?',
      tone: 'error',
      title: zh ? '暂时无法读取有效授权数' : 'Active AI grant count unavailable',
    };
  }
  if (opts.state === 'ready' && typeof opts.count === 'number' && opts.count > 0) {
    return {
      label: `· ${opts.count} AI`,
      tone: 'active',
    };
  }
  return null;
}

export function summarizeProdSpaceRelease(
  tracksState: WorkbenchFetchState,
  spaceTracks: ReleaseTrack[],
  spaceRequests: ResourceRequest[]
): ProdSpaceReleaseSummary {
  const tsVal = (v?: string) => (v ? Date.parse(v) || 0 : 0);
  const pendingReq = [...spaceRequests]
    .filter((r) => r.type === 'release_prod' && r.status === 'pending' && Boolean(r.releaseVersion))
    .sort((a, b) => tsVal(b.createdAt) - tsVal(a.createdAt))[0];

  if (tracksState === 'loading') {
    return {
      state: 'loading',
      pendingVersion: pendingReq?.releaseVersion || undefined,
    };
  }
  if (tracksState === 'error') {
    return {
      state: 'error',
      pendingVersion: pendingReq?.releaseVersion || undefined,
    };
  }
  if (spaceTracks.length === 0) {
    return {
      state: 'untracked',
      pendingVersion: pendingReq?.releaseVersion || undefined,
    };
  }

  let liveRelease: AppRelease | undefined;
  let primaryTrack: ReleaseTrack | undefined = spaceTracks[0];
  let pendingRelease: AppRelease | undefined;
  let pendingTrackId: string | undefined;
  let failedRelease: AppRelease | undefined;
  let failedTrackId: string | undefined;

  for (const tr of spaceTracks) {
    const summary = summarizeTrackReleases(tr);
    if (summary.liveProdRelease) {
      const curTs = tsVal(summary.liveProdRelease.prodDeployedAt || summary.liveProdRelease.updatedAt || summary.liveProdRelease.createdAt);
      const bestTs = liveRelease ? tsVal(liveRelease.prodDeployedAt || liveRelease.updatedAt || liveRelease.createdAt) : -1;
      if (curTs > bestTs) {
        liveRelease = summary.liveProdRelease;
        primaryTrack = tr;
      }
    }
    if (summary.pendingApprovalRelease) {
      const curTs = tsVal(summary.pendingApprovalRelease.updatedAt || summary.pendingApprovalRelease.createdAt);
      const bestTs = pendingRelease ? tsVal(pendingRelease.updatedAt || pendingRelease.createdAt) : -1;
      if (curTs > bestTs) {
        pendingRelease = summary.pendingApprovalRelease;
        pendingTrackId = tr.id;
      }
    }
    if (summary.latestProdAttempt?.prodStatus === 'failed') {
      const curTs = tsVal(summary.latestProdAttempt.prodDeployedAt || summary.latestProdAttempt.updatedAt || summary.latestProdAttempt.createdAt);
      const bestTs = failedRelease ? tsVal(failedRelease.prodDeployedAt || failedRelease.updatedAt || failedRelease.createdAt) : -1;
      if (curTs > bestTs) {
        failedRelease = summary.latestProdAttempt;
        failedTrackId = tr.id;
      }
    }
  }

  return {
    state: 'ready',
    primaryTrack,
    liveRelease,
    pendingVersion: pendingRelease?.version || pendingReq?.releaseVersion || undefined,
    pendingTrackId: pendingTrackId || primaryTrack?.id,
    failedRelease,
    failedTrackId: failedTrackId || primaryTrack?.id,
  };
}

function formatTabCount(state: WorkbenchFetchState, count: number): string {
  if (state === 'loading') return '…';
  if (state === 'error') return '—';
  return String(count);
}

export const SpacesView: React.FC<Props> = ({
  selectedClusterId,
  canExecute,
  clusters,
  teams,
  allSpaces,
  memberNames,
  plugins,
  marketInstalls = [],
  registries,
  initialSpaceId,
  routeSpaceId,
  initialEnvFilter,
  initialView,
  onClearInitialSpace,
  onGoIssuePack,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const [spaceUsageMap, setSpaceUsageMap] = useState<Record<string, UsageMetrics>>({});
  const [spaceUsageState, setSpaceUsageState] = useState<'unknown' | 'error' | 'ready'>('unknown');
  const [spaceGrantCounts, setSpaceGrantCounts] = useState<Record<string, number>>({});
  const [spaceGrantState, setSpaceGrantState] = useState<'unknown' | 'error' | 'ready'>('unknown');
  const [spaces, setSpaces] = useState<Space[]>(allSpaces || []);
  const [spaceSearch,setSpaceSearch]=useState('');
  const [envFilter, setEnvFilter] = useState(initialEnvFilter || '');
  useEffect(() => {
    if (initialEnvFilter !== undefined) {
      setEnvFilter(initialEnvFilter);
      setSpacePage(1);
    }
  }, [initialEnvFilter]);
  const [spacePage, setSpacePage] = useState(1);
  const SPACE_PAGE_SIZE = 12;
  const [spaceError,setSpaceError]=useState('');
  const listGeneration=React.useRef(0);
  const availableEnvs = Array.from(new Set(spaces.map((s) => (s.environment || s.clusterEnv || '').trim()).filter(Boolean)));
  const searchFilteredSpaces = spaces.filter((s) => {
    const q = spaceSearch.trim().toLowerCase();
    if (!q) return true;
    const localizedTeam =
      lang === 'zh' && (s.teamName === 'Default Team' || (!s.teamName && s.teamId === 'default'))
        ? '默认团队'
        : lang !== 'zh' && (s.teamName === '默认团队' || (!s.teamName && s.teamId === 'default'))
          ? 'Default Team'
          : s.teamName;
    return [
      s.name,
      s.namespace,
      s.clusterName,
      s.teamName,
      localizedTeam,
      s.description,
      s.ownerUsername,
      s.ownerUsername && memberNames?.[s.ownerUsername],
    ].some((x) => x?.toLowerCase().includes(q));
  });
  const visibleSpaces = searchFilteredSpaces.filter((s) => {
    if (envFilter === '__prod__') return isProduction(s);
    if (envFilter === '__nonprod__') return !isProduction(s);
    if (envFilter) return (s.environment || s.clusterEnv || '').trim() === envFilter;
    return true;
  });
  const totalSpacePages = Math.max(1, Math.ceil(visibleSpaces.length / SPACE_PAGE_SIZE));
  const safeSpacePage = Math.min(spacePage, totalSpacePages);
  const pagedSpaces = visibleSpaces.slice((safeSpacePage - 1) * SPACE_PAGE_SIZE, safeSpacePage * SPACE_PAGE_SIZE);
  const [teamFilter, setTeamFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [rawActiveSpace, setActiveSpace] = useState<Space | null>(() => {
    const initId = routeSpaceId || initialSpaceId;
    if (!initId) return null;
    return spaces.find((s) => s.id === initId) || (allSpaces || []).find((s) => s.id === initId) || null;
  });
  const resolveViewTab = (view?: string): { tab: string; gov?: 'snapshots' | 'requests' | 'audit' | 'settings' } => {
    if (view === 'diagnosis' || view === 'workloads') return { tab: 'workloads' };
    if (view === 'network' || view === 'routes') return { tab: 'network' };
    if (view === 'storage' || view === 'config' || view === 'vault') return { tab: 'storage' };
    if (view === 'restore' || view === 'snapshots') return { tab: 'governance', gov: 'snapshots' };
    if (view === 'requests') return { tab: 'governance', gov: 'requests' };
    if (view === 'audit') return { tab: 'governance', gov: 'audit' };
    if (view === 'settings') return { tab: 'governance', gov: 'settings' };
    return { tab: 'overview' };
  };
  const [spaceTab, setSpaceTab] = useState<string>(() => resolveViewTab(initialView).tab);
  const [govSection, setGovSection] = useState<'snapshots' | 'requests' | 'audit' | 'settings'>(() => resolveViewTab(initialView).gov || 'snapshots');
  const [prevRouteSpaceId, setPrevRouteSpaceId] = useState(routeSpaceId);
  if (prevRouteSpaceId !== routeSpaceId) {
    setPrevRouteSpaceId(routeSpaceId);
    if (!routeSpaceId) {
      setActiveSpace(null);
    } else {
      const nextSpace =
        spaces.find((s) => s.id === routeSpaceId) || (allSpaces || []).find((s) => s.id === routeSpaceId) || null;
      const target = resolveViewTab(initialView);
      setActiveSpace(nextSpace);
      setSpaceTab(target.tab);
      if (target.gov) setGovSection(target.gov);
    }
  }
  const activeSpace = routeSpaceId
    ? rawActiveSpace?.id === routeSpaceId
      ? rawActiveSpace
      : spaces.find((s) => s.id === routeSpaceId) || (allSpaces || []).find((s) => s.id === routeSpaceId) || null
    : rawActiveSpace;

  // Workbench data
  const [topology, setTopology] = useState<SpaceTopology | null>(null);
  const [resources, setResources] = useState<ResourceItem[]>([]);
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretMeta[]>([]);
  const [snapshots, setSnapshots] = useState<SpaceSnapshot[]>([]);
  const [builds, setBuilds] = useState<BuildRecord[]>([]);
  const [spaceRequests, setSpaceRequests] = useState<ResourceRequest[]>([]);
  const [spaceAudit, setSpaceAudit] = useState<AuditEvent[]>([]);
  const [prodReport, setProdReport] = useState<ProductionStatus | null>(null);
  const [prodError, setProdError] = useState('');
  const [spaceTracks, setSpaceTracks] = useState<ReleaseTrack[]>([]);
  const [allTracks, setAllTracks] = useState<ReleaseTrack[]>([]);
  const [rowMenu, setRowMenu] = useState<{ space: Space; top: number; left: number; flipUp: boolean } | null>(null);

  useEffect(() => {
    if (!rowMenu) return;
    const close = () => setRowMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRowMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [rowMenu]);

  const openSpaceAtView = (sp: Space, view?: string) => {
    const target = resolveViewTab(view);
    setActiveSpace(sp);
    setSpaceTab(target.tab);
    if (target.gov) setGovSection(target.gov);
    const nextHash = '#/spaces/' + encodeURIComponent(sp.id) + (view ? '?view=' + encodeURIComponent(view) : '');
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  };
  const [prodChange, setProdChange] = useState<ProductionChange | undefined>(undefined);
  const [replicaDrafts, setReplicaDrafts] = useState<Record<string, string>>({});
  const [prodNotice, setProdNotice] = useState('');
  const [prodNoticeRequested, setProdNoticeRequested] = useState(false);
  const [prodWatch, setProdWatch] = useState<ProductionChange | undefined>(undefined);
  const [yamlModal, setYamlModal] = useState<{ mode: 'edit' | 'create'; kind?: string; name?: string; defaultTemplate?: string } | null>(null);
  const [nonProdBusy, setNonProdBusy] = useState<string>('');
  const [wbError, setWbError] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [podSearch, setPodSearch] = useState('');
  const [inlineDiagOpen, setInlineDiagOpen] = useState(initialView === 'diagnosis');
  const [inlineDiagReport, setInlineDiagReport] = useState<SpaceDiagnosis | null>(null);
  const [inlineDiagLoading, setInlineDiagLoading] = useState(false);
  const [inlineDiagError, setInlineDiagError] = useState('');
  useEffect(() => {
    if (!routeSpaceId) setActiveSpace(null);
  }, [routeSpaceId]);
  useEffect(() => {
    if (initialSpaceId && teamFilter && !spaces.some(sp=>sp.id===initialSpaceId)) setTeamFilter('');
  }, [initialSpaceId]);

  const [wbLoading, setWbLoading] = useState(false);
  const [wbStatus, setWbStatus] = useState<WorkbenchFetchStatus>({
    spaceId: '',
    topology: 'loading',
    resources: 'loading',
    vault: 'loading',
    snapshots: 'loading',
    builds: 'loading',
    requests: 'loading',
    audit: 'loading',
    prod: 'loading',
    tracks: 'loading',
  });

  // Diagnostics Drawer / Modal
  const [diagReport, setDiagReport] = useState<SpaceDiagnosis | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = React.useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setMoreMenuOpen(false);
  }, [spaceTab, activeSpace?.id]);
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [moreMenuOpen]);
  const [diagLoading, setDiagLoading] = useState(false);

  // Pod / Build Logs modal
  const [logTarget, setLogTarget] = useState<{
    title: string;
    podName: string;
    podCandidates: string[];
    logs: string;
    loading: boolean;
    isBuild?: boolean;
  } | null>(null);
  const [logCopied, setLogCopied] = useState(false);
  useEffect(() => {
    if (!logTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLogTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [logTarget]);

  // Create Space modal
  const [showCreate, setShowCreate] = useState(false);
  const [nsManual, setNsManual] = useState(false);
  const [createRegistryManual, setCreateRegistryManual] = useState(false);
  const [createSourceRepos, setCreateSourceRepos] = useState<SourceRepository[]>([]);
  const [createSourceRepoState, setCreateSourceRepoState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [createSourcePresetId, setCreateSourcePresetId] = useState('');
  const [createSourcePresetOrigin, setCreateSourcePresetOrigin] = useState<SourcePresetOrigin | null>(null);
  const createSourceSeqRef = React.useRef(0);
  const [editSourceRepos, setEditSourceRepos] = useState<SourceRepository[]>([]);
  const [editSourceRepoState, setEditSourceRepoState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [editSourcePresetId, setEditSourcePresetId] = useState('');
  const [editSourcePresetOrigin, setEditSourcePresetOrigin] = useState<SourcePresetOrigin | null>(null);
  const [editRegistryDirty, setEditRegistryDirty] = useState(false);
  const [buildBranchManual, setBuildBranchManual] = useState(false);
  const editSourceSeqRef = React.useRef(0);
  const [environment, setEnvironment] = useState('');
  const [customEnvOpen, setCustomEnvOpen] = useState(false);
  const zh = lang === 'zh';
  const defaults = {
    environment: 'dev',
    clusterId: '',
    teamId: 'default',
    name: '',
    namespace: '',
    description: '',
    registryId: '',
    sourceRef: '',
    sourceBranch: '',
    ttlDays: 0,
    autoSleepSchedule: '',
    cpuLimit: '4',
    memoryLimit: '8Gi',
    storageLimit: '50Gi',
    maxPods: 30,
    blockDirectPvc: true,
    blockDirectExposure: true,
    blockHostPath: true,
    blockStatefulDelete: true,
  };
  const [form, setForm] = useState(defaults);
  const budgetPool = allSpaces && allSpaces.length >= spaces.length ? allSpaces : spaces;
  const computeTeamBudget = (teamId?: string, excludeSpaceId?: string) => {
    const team = teams.find((tm) => tm.id === teamId);
    const limCPU = parseCpuCores(team?.quota?.cpuLimit);
    const limMem = parseBytesGi(team?.quota?.memoryLimit);
    const limStorage = parseBytesGi(team?.quota?.storageLimit);
    const limPods = team?.quota?.maxPods || 0;
    const limSpaces = team?.quota?.maxSpaces || 0;
    const teamSpacesList = budgetPool.filter((sp) => sp.teamId === teamId && sp.id !== excludeSpaceId);
    const usedCPU = teamSpacesList.reduce((sum, sp) => sum + parseCpuCores(sp.quota?.cpuLimit), 0);
    const usedMem = teamSpacesList.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.memoryLimit), 0);
    const usedStorage = teamSpacesList.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.storageLimit), 0);
    const usedPods = teamSpacesList.reduce((sum, sp) => sum + (sp.quota?.maxPods || 0), 0);
    const usedSpaces = teamSpacesList.length;
    const remCPU = Math.max(0, limCPU - usedCPU);
    const remMem = Math.max(0, limMem - usedMem);
    const remStorage = Math.max(0, limStorage - usedStorage);
    const remPods = Math.max(0, limPods - usedPods);
    const remSpaces = Math.max(0, limSpaces - usedSpaces);
    const hasAnyBudget = limCPU > 0 || limMem > 0 || limStorage > 0 || limPods > 0 || limSpaces > 0;
    let blockedReason = '';
    if (!excludeSpaceId && limSpaces > 0 && remSpaces <= 0) {
      blockedReason = zh
        ? `已达到该团队最大空间数上限（${usedSpaces}/${limSpaces}），无法继续新建，请联系平台管理员扩容或删除闲置空间。`
        : `Team space limit reached (${usedSpaces}/${limSpaces}). Ask a platform admin to increase the limit or remove unused spaces.`;
    } else if (
      (limCPU > 0 && remCPU <= 0) ||
      (limMem > 0 && remMem <= 0) ||
      (limStorage > 0 && remStorage <= 0) ||
      (limPods > 0 && remPods <= 0)
    ) {
      const exhausted = [
        limCPU > 0 && remCPU <= 0 ? 'CPU' : '',
        limMem > 0 && remMem <= 0 ? (zh ? '内存' : 'Memory') : '',
        limStorage > 0 && remStorage <= 0 ? (zh ? '存储' : 'Storage') : '',
        limPods > 0 && remPods <= 0 ? (zh ? '实例数' : 'Pods') : '',
      ].filter(Boolean).join(zh ? '、' : ', ');
      blockedReason = zh
        ? `当前团队剩余可用预算不足（${exhausted} 已用满），无法新建空间，请联系平台管理员调整团队预算或缩减/清理已有空间。`
        : `Team remaining budget exhausted (${exhausted}). Ask a platform admin to raise the team budget or trim existing spaces.`;
    }
    return {
      team,
      limCPU,
      limMem,
      limStorage,
      limPods,
      limSpaces,
      usedCPU,
      usedMem,
      usedStorage,
      usedPods,
      usedSpaces,
      remCPU,
      remMem,
      remStorage,
      remPods,
      remSpaces,
      hasAnyBudget,
      blockedReason,
    };
  };
  const clampedDefaultsForTeam = (teamId?: string) => {
    const b = computeTeamBudget(teamId);
    return {
      cpuLimit: b.limCPU > 0 && b.remCPU > 0 && b.remCPU < 4 ? formatCpuDefault(b.remCPU) : defaults.cpuLimit,
      memoryLimit: b.limMem > 0 && b.remMem > 0 && b.remMem < 8 ? formatGiDefault(b.remMem) : defaults.memoryLimit,
      storageLimit: b.limStorage > 0 && b.remStorage > 0 && b.remStorage < 50 ? formatGiDefault(b.remStorage) : defaults.storageLimit,
      maxPods: b.limPods > 0 && b.remPods > 0 && b.remPods < 30 ? b.remPods : defaults.maxPods,
    };
  };
  const openCreate = () => {
    setNsManual(false);
    setErrMsg('');
    const targetClusterId = selectedClusterId || clusters[0]?.id || '';
    const targetClusterEnv = clusters.find(c => c.id === targetClusterId)?.env || 'dev';
    const defaultEnv = isProdEnvValue(targetClusterEnv) && !canExecute ? 'dev' : targetClusterEnv;
    const defaultTeamId = canExecute ? (teamFilter || teams[0]?.id || '') : (teams[0]?.id || '');
    const clamped = clampedDefaultsForTeam(defaultTeamId);
    const defaultRegistryId = resolveDefaultRegistryForCreate(registries);
    setCreateRegistryManual(false);
    setCreateSourcePresetId('');
    setCreateSourcePresetOrigin(null);
    setForm({ ...defaults, ...clamped, registryId: defaultRegistryId, environment: defaultEnv, teamId: defaultTeamId, clusterId: targetClusterId });
    setShowCreate(true);
  };

  useEffect(() => {
    if (!showCreate) {
      createSourceSeqRef.current += 1;
      setCreateSourceRepos([]);
      setCreateSourceRepoState('idle');
      setCreateSourcePresetId('');
      setCreateSourcePresetOrigin(null);
      return;
    }
    const targetTeam = (form.teamId || teams[0]?.id || '').trim();
    const seq = ++createSourceSeqRef.current;
    setCreateSourceRepos([]);
    setCreateSourcePresetId('');
    if (createSourcePresetOrigin && createSourcePresetOrigin.teamId !== targetTeam) {
      const next = transitionSourceOnTeamChange(
        targetTeam,
        { sourceRef: form.sourceRef, sourceBranch: form.sourceBranch },
        createSourcePresetOrigin
      );
      setCreateSourcePresetOrigin(next.origin);
      if (next.clearedFromPreset) {
        setForm((prev) => ({ ...prev, sourceRef: next.sourceRef, sourceBranch: next.sourceBranch }));
      }
    }
    if (!targetTeam) {
      setCreateSourceRepoState('idle');
      return;
    }
    setCreateSourceRepoState('loading');
    api
      .listSourceRepositories(targetTeam)
      .then((res) => {
        if (seq !== createSourceSeqRef.current) return;
        setCreateSourceRepos(filterSourceReposForTeam(res.items || [], targetTeam));
        setCreateSourceRepoState('ready');
      })
      .catch(() => {
        if (seq !== createSourceSeqRef.current) return;
        setCreateSourceRepos([]);
        setCreateSourceRepoState('error');
      });
  }, [showCreate, form.teamId]);

  useEffect(() => {
    const activeTeamId = activeSpace?.teamId || '';
    if (!activeSpace || spaceTab !== 'governance' || govSection !== 'settings' || !canExecute || !activeTeamId) {
      editSourceSeqRef.current += 1;
      setEditSourceRepos([]);
      setEditSourceRepoState('idle');
      setEditSourcePresetId('');
      setEditSourcePresetOrigin(null);
      return;
    }
    const seq = ++editSourceSeqRef.current;
    setEditSourceRepos([]);
    setEditSourcePresetId('');
    setEditSourcePresetOrigin(null);
    setEditSourceRepoState('loading');
    api
      .listSourceRepositories(activeTeamId)
      .then((res) => {
        if (seq !== editSourceSeqRef.current) return;
        setEditSourceRepos(filterSourceReposForTeam(res.items || [], activeTeamId));
        setEditSourceRepoState('ready');
      })
      .catch(() => {
        if (seq !== editSourceSeqRef.current) return;
        setEditSourceRepos([]);
        setEditSourceRepoState('error');
      });
  }, [activeSpace?.id, activeSpace?.teamId, spaceTab, govSection, canExecute]);
  const purpose = (space: Space) => {
    if (isProduction(space)) return formatEnvLabel(space.environment || 'prod', zh);
    return formatEnvLabel(space.environment || space.clusterEnv, zh);
  };
  const teamDisplayName = (name?: string, id?: string) => (zh && (name === 'Default Team' || (!name && id === 'default'))) ? '默认团队' : (!zh && (name === '默认团队' || (!name && id === 'default'))) ? 'Default Team' : (name || id || '—');


  // Space Settings editor
  const [editGuardrails, setEditGuardrails] = useState<SpaceGuardrails>({
    blockDirectPvc: true,
    blockDirectExposure: true,
    blockHostPath: true,
    blockStatefulDelete: true,
  });
  const [editQuota, setEditQuota] = useState({ cpuLimit: '', memoryLimit: '', storageLimit: '', maxPods: 0 });
  const [editRegistryId, setEditRegistryId] = useState('');
  const [editSourceRef, setEditSourceRef] = useState('');
  const [editSourceBranch, setEditSourceBranch] = useState('');
  const [editSourceRepoDirty, setEditSourceRepoDirty] = useState(false);
  const [settingsSaved, setSettingsSaved] = useState(false);

  // Secret Vault modal (supports multiple key/value rows + .env bulk paste)
  const [showVaultModal, setShowVaultModal] = useState(false);
  const [vaultForm, setVaultForm] = useState<{
    name: string;
    description: string;
    entries: Array<{ key: string; value: string }>;
    envPaste: string;
  }>({ name: '', description: '', entries: [{ key: '', value: '' }], envPaste: '' });

  // Snapshot modal
  const [showSnapModal, setShowSnapModal] = useState(false);
  const [snapForm, setSnapForm] = useState({ label: '', note: '' });
  const [snapMsg, setSnapMsg] = useState('');

  // Source Build modal
  const [showBuildModal, setShowBuildModal] = useState(false);
  const [buildForm, setBuildForm] = useState({
    appName: '',
    gitUrl: '',
    gitRef: 'main',
    contextDir: '',
    dockerfilePath: 'Dockerfile',
    targetImage: '',
  });

  // Proactive Volume Allocation modal
  const [showVolModal, setShowVolModal] = useState(false);
  const [volMode, setVolMode] = useState<'dynamic' | 'static'>('dynamic');
  const [volClaim, setVolClaim] = useState('');
  const [volSize, setVolSize] = useState('10Gi');
  const [volSC, setVolSC] = useState('');
  const [volStaticPV, setVolStaticPV] = useState('');
  const [storageClasses, setStorageClasses] = useState<string[]>([]);
  const [staticPVs, setStaticPVs] = useState<StaticPVInfo[]>([]);

  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  const spacePlugins = useMemo(
    () =>
      plugins.filter(
        (p) =>
          p.enabled &&
          p.name !== 'kaniko-builder' &&
          p.endpoint !== 'builtin://kaniko-builder' &&
          (p.displayTier === 'space' || p.uiSlots?.includes('space-tab'))
      ),
    [plugins]
  );

  const loadSpaces = async () => {
    const generation=++listGeneration.current;
    setLoading(true);
    setSpaceError('');
    setSpaceUsageState('unknown');
    setSpaceGrantState('unknown');
    setSpaceGrantCounts({});
    try {
      const [res, tracksRes, usageRes, tokenSummaryRes] = await Promise.all([
        api.listSpaces(selectedClusterId || undefined, teamFilter || undefined),
        api.listReleaseTracks({ releaseLimit: 0 }).catch(() => ({ items: [] as ReleaseTrack[] })),
        api.usage(selectedClusterId || undefined).catch(() => null),
        api.tokenSummary({ clusterId: selectedClusterId || undefined }).catch(() => null),
      ]);
      if(generation!==listGeneration.current) return;
      const list = res.items || [];
      setSpaces(list);
      setAllTracks(tracksRes.items || []);
      if (usageRes?.spaces) {
        const nextMap: Record<string, UsageMetrics> = {};
        for (const s of usageRes.spaces) {
          if (s.spaceId && s.usage) nextMap[s.spaceId] = s.usage;
        }
        setSpaceUsageMap(nextMap);
        setSpaceUsageState('ready');
      } else {
        setSpaceUsageMap({});
        setSpaceUsageState('error');
      }
      const nextGrantSummary = resolveSpaceGrantSummary(tokenSummaryRes);
      setSpaceGrantCounts(nextGrantSummary.counts);
      setSpaceGrantState(nextGrantSummary.state);
      if (activeSpace) {
        const updated = list.find((s) => s.id === activeSpace.id);
        setActiveSpace(current => current?.id === activeSpace.id ? updated || null : current);
      }
      if (initialSpaceId) {
        const found = list.find((s) => s.id === initialSpaceId);
        const hashPath = safeDecodeHash(window.location.hash.split('?')[0]);
        if (found && (hashPath === `#/spaces/${found.id}` || hashPath === `#/production/${found.id}`)) {
          const target = resolveViewTab(initialView);
          setActiveSpace(found);
          setSpaceTab(target.tab);
          if (target.gov) setGovSection(target.gov);
          onClearInitialSpace?.();
        }
      }
    } catch {
      if(generation===listGeneration.current){
        setSpaces([]);
        setSpaceUsageMap({});
        setSpaceUsageState('error');
        setActiveSpace(null);
        setSpaceError(zh?'未能读取空间列表，请刷新重试。':'Could not load spaces. Please retry.');
      }
    } finally {
      if(generation===listGeneration.current)setLoading(false);
    }
  };

  useEffect(() => {
    loadSpaces();
  }, [selectedClusterId, teamFilter]);

  // Open space immediately from in-memory lists without flashing a full list reload.
  useEffect(() => {
    const targetId = routeSpaceId || initialSpaceId;
    if (!targetId) return;
    if (activeSpace?.id === targetId) {
      if (initialSpaceId) onClearInitialSpace?.();
      return;
    }
    const found = spaces.find((s) => s.id === targetId) || (allSpaces || []).find((s) => s.id === targetId);
    if (found) {
      const target = resolveViewTab(initialView);
      setActiveSpace(found);
      setSpaceTab(target.tab);
      if (target.gov) setGovSection(target.gov);
      if (initialSpaceId) onClearInitialSpace?.();
    }
  }, [routeSpaceId, initialSpaceId, spaces, allSpaces]);

  useEffect(() => {
    if (!form.clusterId && clusters.length > 0) {
      setForm((f) => ({ ...f, clusterId: selectedClusterId || clusters[0].id }));
    }
  }, [clusters, selectedClusterId]);

  const loadInlineDiag = async (sp: Space) => {
    setInlineDiagLoading(true);
    setInlineDiagError('');
    try {
      const rep = await api.spaceDiagnose(sp.id);
      setInlineDiagReport(rep);
    } catch (err: any) {
      setInlineDiagError(err?.message || (lang === 'zh' ? '无法采集诊断信息，请稍后重试。' : 'Failed to run diagnostics.'));
      setInlineDiagReport(null);
    } finally {
      setInlineDiagLoading(false);
    }
  };

  useEffect(() => {
    if (!initialView || !activeSpace) return;
    const target = resolveViewTab(initialView);
    setSpaceTab(target.tab);
    if (target.gov) setGovSection(target.gov);
    if (initialView === 'diagnosis') {
      setInlineDiagOpen(true);
      void loadInlineDiag(activeSpace);
    }
  }, [initialView, activeSpace?.id]);

  const loadWorkbench = async (sp: Space, signal?: AbortSignal) => {
    const prod = isProduction(sp);
    setWbLoading(true);
    setWbError('');
    setWbStatus({
      spaceId: sp.id,
      topology: 'loading',
      resources: 'loading',
      vault: 'loading',
      snapshots: 'loading',
      builds: prod ? 'ready' : 'loading',
      requests: 'loading',
      audit: 'loading',
      prod: prod ? 'loading' : 'ready',
      tracks: prod ? 'loading' : 'ready',
    });
    try {
      const results = await Promise.allSettled([
        api.spaceTopology(sp.id),
        api.listClusterResources(sp.clusterId, sp.namespace, signal),
        api.listSpaceSecrets(sp.id),
        api.listSpaceSnapshots(sp.id),
        prod ? Promise.resolve({ items: [] as BuildRecord[] }) : api.listSpaceBuilds(sp.id),
        api.listRequests({ spaceId: sp.id }),
        api.listAudit({ spaceId: sp.id, limit: 60 }),
        prod ? api.productionWorkloads(sp.id) : Promise.resolve(null),
        prod ? loadProdSpaceTracks(sp, api, signal) : Promise.resolve({ items: [] as ReleaseTrack[] }),
      ]);
      if (signal?.aborted) return;
      const [topoR, resR, vaultR, snapR, bldR, reqR, audR, prodR, trkR] = results;
      const coreFailed =
        resR.status === 'rejected' ||
        topoR.status === 'rejected' ||
        vaultR.status === 'rejected' ||
        (prod && prodR.status === 'rejected');
      const failedCount = results.filter((r) => r.status === 'rejected').length;
      if (failedCount > 0) {
        const firstCoreErr = (
          [resR, topoR, vaultR, ...(prod ? [prodR] : [])].find((r) => r.status === 'rejected') ||
          results.find((r) => r.status === 'rejected')
        ) as PromiseRejectedResult | undefined;
        const msg = firstCoreErr?.reason?.message || '';
        setWbError(
          coreFailed
            ? (lang === 'zh'
                ? `无法读取空间实时状态${msg ? `：${msg}` : '，请检查集群连接或稍后重试。'}`
                : `Failed to load live space status${msg ? `: ${msg}` : '. Check cluster connectivity and retry.'}`)
            : (lang === 'zh'
                ? `部分面板数据加载失败（${failedCount} 项），当前显示可能不完整。`
                : `${failedCount} panel(s) failed to load; displayed data may be incomplete.`)
        );
      }
      setTopology(topoR.status === 'fulfilled' ? topoR.value : null);
      setResources(resR.status === 'fulfilled' ? (resR.value.items || []) : []);
      setVaultSecrets(vaultR.status === 'fulfilled' ? (vaultR.value.items || []) : []);
      setSnapshots(snapR.status === 'fulfilled' ? (snapR.value.items || []) : []);
      setBuilds(bldR.status === 'fulfilled' ? (bldR.value.items || []) : []);
      setSpaceRequests(reqR.status === 'fulfilled' ? (reqR.value.items || []) : []);
      setSpaceAudit(audR.status === 'fulfilled' ? (audR.value.items || []) : []);
      if (prod) {
        if (prodR.status === 'fulfilled' && prodR.value) {
          setProdReport(prodR.value);
          setProdError('');
        } else {
          setProdReport(null);
          setProdError(prodR.status === 'rejected' ? productionMessage(prodR.reason, lang === 'zh') : '');
        }
        setSpaceTracks(
          trkR.status === 'fulfilled'
            ? (trkR.value.items || []).filter((tr) => tr.prodSpaceId === sp.id)
            : []
        );
      } else {
        setProdReport(null);
        setProdError('');
        setSpaceTracks([]);
      }
      setWbStatus({
        spaceId: sp.id,
        topology: topoR.status === 'fulfilled' ? 'ready' : 'error',
        resources: resR.status === 'fulfilled' ? 'ready' : 'error',
        vault: vaultR.status === 'fulfilled' ? 'ready' : 'error',
        snapshots: snapR.status === 'fulfilled' ? 'ready' : 'error',
        builds: prod ? 'ready' : bldR.status === 'fulfilled' ? 'ready' : 'error',
        requests: reqR.status === 'fulfilled' ? 'ready' : 'error',
        audit: audR.status === 'fulfilled' ? 'ready' : 'error',
        prod: prod ? (prodR.status === 'fulfilled' && Boolean(prodR.value) ? 'ready' : 'error') : 'ready',
        tracks: prod ? (trkR.status === 'fulfilled' ? 'ready' : 'error') : 'ready',
      });
    } finally {
      if (!signal?.aborted) setWbLoading(false);
    }
  };

  useEffect(() => {
    if (!prodWatch || !activeSpace) return;
    let active = true;
    let attempts = 0;
    let timer: number;
    const check = async () => {
      try {
        const res = await api.productionWorkloads(activeSpace.id);
        if (!active) return;
        setProdReport(res);
        setProdError('');
        const target =
          prodWatch.action === 'restore'
            ? res.items || []
            : (res.items || []).filter((i) => i.kind === prodWatch.kind && i.name === prodWatch.name);
        if (
          target.length &&
          target.every((i) => (prodWatch.action === 'restore' && i.desired === 0) || (i.status === 'ready' && (prodWatch.action !== 'scale' || i.desired === prodWatch.replicas)))
        ) {
          setProdNotice(zh ? '副本已就绪。请继续验证实际业务访问。' : 'Replicas ready. Verify business availability.');
          setProdWatch(undefined);
          loadWorkbench(activeSpace);
          return;
        }
      } catch {
        // Keep polling briefly while rollout converges
      }
      if (++attempts >= 24) {
        setProdNotice(zh ? '两分钟内未确认就绪，请检查事件和日志。' : 'Readiness not confirmed in two minutes. Check events and logs.');
        setProdWatch(undefined);
      } else {
        timer = window.setTimeout(check, 5000);
      }
    };
    timer = window.setTimeout(check, 5000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [prodWatch, activeSpace?.id, zh]);

  useEffect(() => {
    if (!activeSpace) return;
    setEditGuardrails({
      ...activeSpace.guardrails,
      blockDirectPvc: activeSpace.guardrails?.blockDirectPvc ?? true,
      blockDirectExposure: activeSpace.guardrails?.blockDirectExposure ?? true,
      blockHostPath: activeSpace.guardrails?.blockHostPath ?? true,
      blockStatefulDelete: activeSpace.guardrails?.blockStatefulDelete ?? true,
    });
    setEditQuota({
      cpuLimit: activeSpace.quota?.cpuLimit || '',
      memoryLimit: activeSpace.quota?.memoryLimit || '',
      storageLimit: activeSpace.quota?.storageLimit || '',
      maxPods: activeSpace.quota?.maxPods || 0,
    });
    setEnvironment(activeSpace.environment || '');
    setCustomEnvOpen(false);
    setKindFilter('');
    setPodSearch('');
    setInlineDiagOpen(initialView === 'diagnosis');
    setInlineDiagReport(null);
    setInlineDiagError('');
    setProdChange(undefined);
    setYamlModal(null);
    setProdNotice('');
    setProdWatch(undefined);
    setReplicaDrafts({});
    setEditRegistryId(activeSpace.registryId || '');
    setEditRegistryDirty(false);
    setEditSourceRef(safeSourceRepoRef(activeSpace.sourceRef));
    setEditSourceBranch(safeSourceRepoRef(activeSpace.sourceRef) ? safeSourceRepoBranch(activeSpace.sourceBranch) : '');
    setEditSourceRepoDirty(false);
    setEditSourcePresetId('');
    setEditSourcePresetOrigin(null);
    setTopology(null);
    setResources([]);
    setVaultSecrets([]);
    setSnapshots([]);
    setBuilds([]);
    setSpaceRequests([]);
    setSpaceAudit([]);
    setProdReport(null);
    setProdError('');
    setSpaceTracks([]);
    const ctrl = new AbortController();
    loadWorkbench(activeSpace, ctrl.signal);
    if (initialView === 'diagnosis') {
      void loadInlineDiag(activeSpace);
    }
    return () => ctrl.abort();
  }, [activeSpace?.id]);

  const handleDiagnose = async () => {
    if (!activeSpace) return;
    setDiagLoading(true);
    try {
      const rep = await api.spaceDiagnose(activeSpace.id);
      setDiagReport(rep);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setDiagLoading(false);
    }
  };

  const handleToggleFreeze = async () => {
    if (!activeSpace) return;
    if (activeSpace.frozen && !confirm(zh ? '解除写入锁后，已授权的工具可能恢复写入。确认继续？' : 'Authorized tools may resume writing. Remove the lock?')) return;
    setSaving(true);
    try {
      const updated = await api.freezeSpace(activeSpace.id, !activeSpace.frozen);
      setActiveSpace({ ...activeSpace, ...updated });
      loadSpaces();
      onRefreshGlobal();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleSleep = async () => {
    if (!activeSpace) return;
    setSaving(true);
    try {
      if (!activeSpace.sleeping && !confirm(zh ? '确认暂停「' + activeSpace.name + '」内的所有应用？Deployment 和 StatefulSet 将缩减到 0 个副本。' : 'Scale every Deployment and StatefulSet in ' + activeSpace.name + ' to zero?')) return;
      const updated = activeSpace.sleeping
        ? await api.wakeSpace(activeSpace.id)
        : await api.sleepSpace(activeSpace.id);
      setActiveSpace({ ...activeSpace, ...updated });
      await loadWorkbench({ ...activeSpace, ...updated });
      loadSpaces();
      onRefreshGlobal();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
    const dataMap: Record<string, string> = {};
    for (const row of vaultForm.entries) {
      const k = row.key.trim();
      if (k) dataMap[k] = row.value;
    }
    if (vaultForm.envPaste.trim()) {
      for (const line of vaultForm.envPaste.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
          const k = trimmed.slice(0, eq).trim();
          let v = trimmed.slice(eq + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (k) dataMap[k] = v;
        }
      }
    }
    if (Object.keys(dataMap).length === 0) {
      setErrMsg(lang === 'zh' ? '请至少填写一个 Key/Value 或粘贴 .env 内容' : 'Please provide at least one Key/Value pair or paste .env content');
      return;
    }
    setSaving(true);
    setErrMsg('');
    try {
      await api.upsertSpaceSecret(activeSpace.id, {
        name: vaultForm.name,
        description: vaultForm.description,
        data: dataMap,
      });
      setShowVaultModal(false);
      setVaultForm({ name: '', description: '', entries: [{ key: '', value: '' }], envPaste: '' });
      loadWorkbench(activeSpace);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
    setSaving(true);
    try {
      await api.createSpaceSnapshot(activeSpace.id, {
        label: snapForm.label.trim() || undefined,
        note: snapForm.note.trim() || undefined,
      });
      setShowSnapModal(false);
      setSnapForm({ label: '', note: '' });
      loadWorkbench(activeSpace);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleRollback = async (snapId: string) => {
    if (!activeSpace) return;
    if (!confirm(zh ? '确定立即将当前空间的工作负载、服务与配置恢复到此快照？此操作会直接下发到集群（不修改 PVC 数据）。' : 'Apply this snapshot to the space now? Workloads, services and ConfigMaps will be updated immediately (PVC data is preserved).')) {
      return;
    }
    setSaving(true);
    try {
      await api.rollbackSpaceSnapshot(activeSpace.id, snapId);
      setSnapMsg(t.spaces.snapRolledBack);
      setTimeout(() => setSnapMsg(''), 3500);
      loadWorkbench(activeSpace);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const openBuildModal = (sp: Space) => {
    setErrMsg('');
    setBuildBranchManual(false);
    const safeUrl = safeSourceRepoRef(sp.sourceRef);
    const safeBranch = safeUrl ? safeSourceRepoBranch(sp.sourceBranch) : '';
    setBuildForm({
      appName: '',
      gitUrl: safeUrl,
      gitRef: safeBranch || 'main',
      contextDir: '',
      dockerfilePath: 'Dockerfile',
      targetImage: '',
    });
    setShowBuildModal(true);
  };

  const handleTriggerBuild = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
    const urlErr = validateSourceRepoUrl(buildForm.gitUrl, zh);
    if (urlErr) {
      setErrMsg(urlErr);
      return;
    }
    const branchErr = validateSourceRepoBranch(buildForm.gitRef, zh);
    if (branchErr) {
      setErrMsg(branchErr);
      return;
    }
    const targetSummary = resolveBuildTargetSummary(activeSpace, registries, buildForm, zh);
    if (targetSummary.blocked) {
      setErrMsg(targetSummary.detail);
      return;
    }
    setSaving(true);
    setErrMsg('');
    try {
      await api.createSpaceBuild(activeSpace.id, buildForm);
      setShowBuildModal(false);
      setBuildForm({ appName: '', gitUrl: '', gitRef: 'main', contextDir: '', dockerfilePath: 'Dockerfile', targetImage: '' });
      loadWorkbench(activeSpace);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const openVolModal = async (sp: Space) => {
    setVolClaim('');
    setVolSize('10Gi');
    setVolMode('dynamic');
    setVolStaticPV('');
    setErrMsg('');
    setShowVolModal(true);
    try {
      const pool = await api.clusterStoragePool(sp.clusterId);
      setStorageClasses(pool.storageClasses || []);
      setVolSC(pool.defaultStorageClass || pool.storageClasses?.[0] || '');
      setStaticPVs(pool.availableStaticPVs || []);
      if (pool.availableStaticPVs?.length) setVolStaticPV(pool.availableStaticPVs[0].name);
    } catch {
      // ignore
    }
  };

  const handleAllocateVol = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
    setSaving(true);
    setErrMsg('');
    try {
      await api.allocateSpaceVolume(activeSpace.id, {
        claimName: volClaim,
        size: volSize,
        storageClass: volMode === 'dynamic' ? volSC : undefined,
        staticPvName: volMode === 'static' ? volStaticPV : undefined,
      });
      setShowVolModal(false);
      loadWorkbench(activeSpace);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateSpace = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetTeamId = form.teamId || teams[0]?.id || '';
    const sourceValidationErr = validateSpaceSourceBeforeSubmit(
      {
        targetTeamId,
        sourceRef: form.sourceRef,
        sourceBranch: form.sourceBranch,
        origin: createSourcePresetOrigin,
      },
      zh
    );
    if (sourceValidationErr) {
      setErrMsg(sourceValidationErr);
      return;
    }
    setSaving(true);
    setErrMsg('');
    try {
      const created = await api.createSpace({
        clusterId: form.clusterId || clusters[0]?.id,
        environment: form.environment,
        teamId: form.teamId || teams[0]?.id || 'default',
        name: form.name,
        namespace: form.namespace || `dev-${form.name}`,
        description: form.description,
        registryId:
          resolveDefaultRegistryForCreate(registries, {
            currentValue: form.registryId,
            manuallySelected: createRegistryManual,
          }) || undefined,
        sourceRef: form.sourceRef.trim() || undefined,
        sourceBranch: form.sourceRef.trim() ? (form.sourceBranch.trim() || undefined) : undefined,
        ttlDays: Number(form.ttlDays) || 0,
        autoSleepSchedule: form.autoSleepSchedule.trim() || undefined,
        quota: {
          cpuLimit: form.cpuLimit,
          memoryLimit: form.memoryLimit,
          storageLimit: form.storageLimit,
          maxPods: Number(form.maxPods) || 0,
        },
        guardrails: {
          blockDirectPvc: form.blockDirectPvc,
          blockDirectExposure: form.blockDirectExposure,
          blockHostPath: form.blockHostPath,
          blockStatefulDelete: form.blockStatefulDelete,
        },
        createNamespace: true,
      });
      setShowCreate(false);
      setForm((f) => ({ ...f, name: '', namespace: '', description: '', sourceRef: '', sourceBranch: '' }));
      await loadSpaces();
      onRefreshGlobal();
      setActiveSpace(created);
      window.location.hash = '#/spaces/' + created.id;
      setSpaceTab('overview');
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
    if (canExecute && editSourceRepoDirty) {
      const sourceValidationErr = validateSpaceSourceBeforeSubmit(
        {
          targetTeamId: activeSpace.teamId || '',
          sourceRef: editSourceRef,
          sourceBranch: editSourceBranch,
          origin: editSourcePresetOrigin,
        },
        zh
      );
      if (sourceValidationErr) {
        setErrMsg(sourceValidationErr);
        return;
      }
    }
    if ((isProdEnvValue(environment) || isProdEnvValue(activeSpace.environment)) && environment !== (activeSpace.environment || '') &&
        !confirm(zh ? '确认更改此空间的生产用途？生产集群或发布目标仍会受到保护。' : 'Change the explicit production setting? Cluster and track protection still apply.')) return;
    setSaving(true);
    setSettingsSaved(false);
    try {
      const updated = await api.updateSpace(activeSpace.id, {
        environment: canExecute ? environment : undefined,
        guardrails: { ...editGuardrails, allowedSecrets: editGuardrails.allowedSecrets?.filter(Boolean), allowedServiceAccounts: editGuardrails.allowedServiceAccounts?.filter(Boolean) },
        ...(editRegistryDirty ? { registryId: editRegistryId } : {}),
        ...(canExecute && editSourceRepoDirty
          ? {
              sourceRef: editSourceRef.trim(),
              sourceBranch: editSourceRef.trim() ? editSourceBranch.trim() : '',
            }
          : {}),
        quota: {
          cpuLimit: editQuota.cpuLimit,
          memoryLimit: editQuota.memoryLimit,
          storageLimit: editQuota.storageLimit,
          maxPods: Number(editQuota.maxPods) || 0,
        },
      });
      const merged = { ...activeSpace, ...updated };
      setActiveSpace(merged);
      setEditRegistryDirty(false);
      setEditSourceRepoDirty(false);
      void loadWorkbench(merged);
      onRefreshGlobal();
      setSettingsSaved(true);
      setTimeout(() => setSettingsSaved(false), 3000);
      loadSpaces();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const fetchPodLogs = async (podName: string, podCandidates: string[]) => {
    if (!activeSpace) return;
    setLogCopied(false);
    setLogTarget({ title: `Pod: ${podName}`, podName, podCandidates, logs: '', loading: true });
    try {
      const res = await api.getPodLogs(activeSpace.clusterId, activeSpace.namespace, podName, 200);
      setLogTarget({ title: `Pod: ${podName}`, podName, podCandidates, logs: res.logs || (zh ? '(暂无日志输出)' : '(empty)'), loading: false });
    } catch (err: any) {
      setLogTarget({ title: `Pod: ${podName}`, podName, podCandidates, logs: `Error: ${err.message}`, loading: false });
    }
  };

  const openPodLogs = async (podOrWorkload: string) => {
    if (!activeSpace) return;
    const allPods = resources.filter((r) => r.kind === 'Pod').map((r) => r.name);
    const exact = allPods.find((n) => n === podOrWorkload);
    if (exact) {
      await fetchPodLogs(exact, [exact]);
      return;
    }
    const esc = escapeRegExp(podOrWorkload);
    const deployOrSts = allPods.filter((n) => new RegExp(`^${esc}-([a-z0-9]{6,10}-[a-z0-9]{5}|\\d+)$`).test(n));
    const candidates = deployOrSts.length > 0 ? deployOrSts : allPods.filter((n) => n.startsWith(podOrWorkload + '-'));
    if (candidates.length === 0) {
      setLogCopied(false);
      setLogTarget({
        title: `${podOrWorkload}`,
        podName: '',
        podCandidates: [],
        logs: zh ? '当前工作负载暂无运行中的实例 Pod（可能副本数为 0 或正在调度中）。' : 'No running Pod instances found for this workload (may be scaled to 0 or scheduling).',
        loading: false,
      });
      return;
    }
    await fetchPodLogs(candidates[0], candidates);
  };

  // --- Space Workbench Detail View ---
  if (activeSpace) {
    const production = isProduction(activeSpace);
    const wbMatched = wbStatus.spaceId === activeSpace.id;
    const resRawState: WorkbenchFetchState = wbMatched ? wbStatus.resources : 'loading';
    const topoRawState: WorkbenchFetchState = wbMatched ? wbStatus.topology : 'loading';
    const vaultRawState: WorkbenchFetchState = wbMatched ? wbStatus.vault : 'loading';
    const snapState: WorkbenchFetchState = wbMatched ? wbStatus.snapshots : 'loading';
    const buildState: WorkbenchFetchState = wbMatched ? wbStatus.builds : 'loading';
    const reqState: WorkbenchFetchState = wbMatched ? wbStatus.requests : 'loading';
    const auditState: WorkbenchFetchState = wbMatched ? wbStatus.audit : 'loading';
    const prodState: WorkbenchFetchState = wbMatched ? wbStatus.prod : 'loading';
    const tracksState: WorkbenchFetchState = wbMatched ? wbStatus.tracks : 'loading';

    const curTopology = wbMatched ? topology : null;
    const curResources = wbMatched ? resources : [];
    const curVaultSecrets = wbMatched ? vaultSecrets : [];
    const curSnapshots = wbMatched ? snapshots : [];
    const curRequests = wbMatched ? spaceRequests : [];
    const curAudit = wbMatched ? spaceAudit : [];
    const curProdReport = wbMatched ? prodReport : null;
    const curSpaceTracks = wbMatched ? spaceTracks : [];

    const prodRelSummary = summarizeProdSpaceRelease(tracksState, curSpaceTracks, curRequests);
    const primaryTrack = prodRelSummary.primaryTrack || curSpaceTracks[0];
    const prodWorkloads = curProdReport?.items || [];

    // /production (on prod spaces) and /secrets (ListVaultSecrets on all spaces) propagate K8s API errors as 502,
    // whereas /resources and /topology swallow per-kind K8s list errors and return empty arrays when K8s is unreachable.
    const k8sLiveProbeFailed = (production && prodState === 'error') || vaultRawState === 'error';
    const k8sLiveProbeLoading = (production && prodState === 'loading') || vaultRawState === 'loading';
    const workloadState: WorkbenchFetchState =
      resRawState === 'loading' || (production && prodState === 'loading') || (k8sLiveProbeLoading && curResources.length === 0)
        ? 'loading'
        : (production && prodState === 'error') || resRawState === 'error' || (k8sLiveProbeFailed && curResources.length === 0)
          ? 'error'
          : 'ready';
    const resEffectiveState: WorkbenchFetchState =
      resRawState === 'loading' || (k8sLiveProbeLoading && curResources.length === 0)
        ? 'loading'
        : resRawState === 'error' || (k8sLiveProbeFailed && curResources.length === 0)
          ? 'error'
          : 'ready';
    const topoEffectiveState: WorkbenchFetchState =
      topoRawState === 'loading' || (k8sLiveProbeLoading && (curTopology?.nodes?.length ?? 0) === 0)
        ? 'loading'
        : topoRawState === 'error' || (k8sLiveProbeFailed && (curTopology?.nodes?.length ?? 0) === 0)
          ? 'error'
          : 'ready';
    const vaultEffectiveState: WorkbenchFetchState =
      vaultRawState === 'loading' || (production && prodState === 'loading' && curVaultSecrets.length === 0)
        ? 'loading'
        : vaultRawState === 'error' || (production && prodState === 'error' && curVaultSecrets.length === 0)
          ? 'error'
          : 'ready';

    const topoEntries = curTopology?.nodes?.filter((n) => n.layer === 'entry') || [];
    const routeResources = curResources.filter((r) => NETWORK_KINDS.has(r.kind) && r.kind !== 'Service' && r.kind !== 'NetworkPolicy');
    const netPolItems = curResources.filter((r) => r.kind === 'NetworkPolicy');
    const externalEntryMap = new Map<
      string,
      { id: string; kind: string; name: string; status: string; accessUrl?: string; detail?: string }
    >();
    for (const n of topoEntries) {
      externalEntryMap.set(`${n.kind}/${n.name}`, {
        id: n.id,
        kind: n.kind,
        name: n.name,
        status: n.status,
        accessUrl: n.accessUrl,
        detail: n.detail,
      });
    }
    for (const r of routeResources) {
      const k = `${r.kind}/${r.name}`;
      if (!externalEntryMap.has(k)) {
        externalEntryMap.set(k, {
          id: k,
          kind: r.kind,
          name: r.name,
          status: r.status,
          detail: r.ports?.length ? r.ports.join(', ') : undefined,
        });
      }
    }
    const externalEntries = Array.from(externalEntryMap.values());
    const svcItems = curResources.filter((r) => r.kind === 'Service');
    const pvcItems = curResources.filter((r) => r.kind === 'PersistentVolumeClaim');
    const cmItems = curResources.filter((r) => r.kind === 'ConfigMap');
    const saItems = curResources.filter((r) => r.kind === 'ServiceAccount');
    const quotaPolicyItems = curResources.filter((r) => r.kind === 'ResourceQuota' || r.kind === 'LimitRange');
    const autoscalingItems = curResources.filter((r) => AUTOSCALING_KINDS.has(r.kind));
    const vaultNameSet = new Set(curVaultSecrets.map((v) => v.name));
    const otherSecrets = curResources.filter((r) => r.kind === 'Secret' && !vaultNameSet.has(r.name));
    const workloadResources = curResources.filter(
      (r) => !NETWORK_KINDS.has(r.kind) && !STORAGE_CONFIG_KINDS.has(r.kind) && !AUTOSCALING_KINDS.has(r.kind)
    );
    const controllerItems = workloadResources.filter((r) => CONTROLLER_KINDS.has(r.kind));
    const podItems = workloadResources.filter((r) => r.kind === 'Pod');
    const otherWorkloadItems = workloadResources.filter((r) => !CONTROLLER_KINDS.has(r.kind) && r.kind !== 'Pod');
    const deployCount = controllerItems.length;
    const hpaTargetMap = new Map<string, { kind: string; name: string }>();
    for (const c of controllerItems) {
      if (c.kind === 'Deployment' || c.kind === 'StatefulSet') {
        hpaTargetMap.set(`${c.kind}/${c.name}`, { kind: c.kind, name: c.name });
      }
    }
    for (const w of prodWorkloads) {
      if (w.kind === 'Deployment' || w.kind === 'StatefulSet') {
        hpaTargetMap.set(`${w.kind}/${w.name}`, { kind: w.kind, name: w.name });
      }
    }
    const hpaTargets = Array.from(hpaTargetMap.values());

    const runNonProdWorkloadAction = async (
      kind: 'Deployment' | 'StatefulSet',
      name: string,
      action: 'scale' | 'restart',
      replicas?: number
    ) => {
      const busyKey = `${action}:${kind}/${name}`;
      setNonProdBusy(busyKey);
      setWbError('');
      try {
        await api.spaceWorkloadAction(activeSpace.id, { action, kind, name, replicas });
        setProdNoticeRequested(false);
        setProdNotice(
          action === 'restart'
            ? zh
              ? `已触发 ${kind}/${name} 滚动重启`
              : `Rolling restart triggered for ${kind}/${name}`
            : zh
              ? `已将 ${kind}/${name} 调整为 ${replicas} 副本`
              : `Scaled ${kind}/${name} to ${replicas} replicas`
        );
        if (action === 'scale') {
          setReplicaDrafts((prev) => {
            const next = { ...prev };
            delete next[`${kind}/${name}`];
            return next;
          });
        }
        await loadWorkbench(activeSpace);
        onRefreshGlobal();
      } catch (err: any) {
        setWbError(err?.message || (zh ? '工作负载操作失败' : 'Workload action failed'));
      } finally {
        setNonProdBusy('');
      }
    };

    const scaleControllers = controllerItems.filter((r) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(r.kind));
    let readyReplicas = 0;
    let desiredReplicas = 0;
    if (production && curProdReport) {
      readyReplicas = prodWorkloads.reduce((sum, w) => sum + (w.available || 0), 0);
      desiredReplicas = prodWorkloads.reduce((sum, w) => sum + (w.desired || 0), 0);
    } else if (scaleControllers.some((c) => parseRatio(c.ready) !== null)) {
      for (const c of scaleControllers) {
        const pair = parseRatio(c.ready);
        if (pair) {
          readyReplicas += pair[0];
          desiredReplicas += pair[1];
        }
      }
    } else {
      const activePods = podItems.filter((p) => (p.status || '').toLowerCase() !== 'succeeded');
      desiredReplicas = activePods.length;
      readyReplicas = activePods.filter((p) => {
        const pair = parseRatio(p.ready);
        if (pair) return pair[1] > 0 && pair[0] === pair[1];
        return (p.status || '').toLowerCase() === 'running';
      }).length;
    }

    const showVaultSection = !production || canExecute;
    const showSettingsSection = !production || canExecute;
    const storageConfigCount =
      pvcItems.length + cmItems.length + (showVaultSection ? curVaultSecrets.length + otherSecrets.length : 0) + saItems.length + quotaPolicyItems.length;
    const networkCount = externalEntries.length + svcItems.length + netPolItems.length;
    const networkEffectiveState: WorkbenchFetchState =
      resEffectiveState === 'loading' || topoEffectiveState === 'loading'
        ? 'loading'
        : resEffectiveState === 'error' || (topoEffectiveState === 'error' && networkCount === 0)
          ? 'error'
          : 'ready';
    const storageTabState: WorkbenchFetchState =
      resEffectiveState === 'loading' || (showVaultSection && vaultEffectiveState === 'loading' && storageConfigCount === 0)
        ? 'loading'
        : resEffectiveState === 'error' && (!showVaultSection || vaultEffectiveState === 'error')
          ? 'error'
          : resEffectiveState;
    const prodWorkloadKeys = new Set(prodWorkloads.map((w) => `${w.kind}/${w.name}`));
    const extraControllers = production ? controllerItems.filter((c) => !prodWorkloadKeys.has(`${c.kind}/${c.name}`)) : controllerItems;
    const diagWorkloads = production
      ? prodWorkloads.map((w) => ({ ready: w.ready, desired: w.desired }))
      : controllerItems
          .filter((c) => c.kind === 'Deployment' || c.kind === 'StatefulSet')
          .map((c) => {
            const m = /^(\d+)\s*\/\s*(\d+)$/.exec((c.ready || '').trim());
            return m ? { ready: Number(m[1]), desired: Number(m[2]) } : null;
          })
          .filter((x): x is { ready: number; desired: number } => x !== null);
    const totalControllerCount = (production ? prodWorkloads.length : 0) + extraControllers.length;
    const controllerKinds = Array.from(
      new Set([
        ...(production ? prodWorkloads.map((w) => w.kind) : []),
        ...extraControllers.map((c) => c.kind),
      ])
    ).sort();
    const visibleProdWorkloads = (production
      ? prodWorkloads.filter((w) => !kindFilter || w.kind === kindFilter)
      : []
    ).slice().sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    const visibleExtraControllers = extraControllers
      .filter((c) => !kindFilter || c.kind === kindFilter)
      .slice()
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    const filteredPods = podSearch.trim()
      ? podItems.filter((p) => p.name.toLowerCase().includes(podSearch.trim().toLowerCase()))
      : podItems;
    const workloadTabCount = totalControllerCount + podItems.length + autoscalingItems.length + otherWorkloadItems.length;
    const isTestEmptySpace =
      ['test', 'testing', 'staging', 'qa', 'uat', 'sit', '测试', '预发布'].includes((activeSpace.environment || '').trim().toLowerCase()) ||
      (!activeSpace.environment && (
        ['test', 'testing', 'staging', 'qa'].includes((clusters.find((c) => c.id === activeSpace.clusterId)?.env || '').toLowerCase()) ||
        /(^|[-_])(test|testing|staging|qa)([-_]|$)/i.test(activeSpace.name)
      ));

    const reasonLabels: Record<string, string> = zh
      ? { track: '发布目标', space: '手动指定', cluster: '生产集群', unknown: '环境待确认' }
      : { track: 'Release target', space: 'Explicit', cluster: 'Production cluster', unknown: 'Check environment' };
    const prodBasis = production
      ? ((activeSpace.productionReasons || []).map((r) => reasonLabels[r] || r).join(' / ') ||
          (activeSpace.environment === 'prod' ? reasonLabels.space : reasonLabels.cluster))
      : '';

    const wbTabs = [
      { id: 'overview', label: zh ? '概览与拓扑' : 'Overview' },
      { id: 'workloads', label: zh ? `工作负载 (${formatTabCount(workloadState, workloadTabCount)})` : `Workloads (${formatTabCount(workloadState, workloadTabCount)})` },
      { id: 'network', label: zh ? `网络与访问 (${formatTabCount(networkEffectiveState, networkCount)})` : `Network (${formatTabCount(networkEffectiveState, networkCount)})` },
      { id: 'storage', label: zh ? `存储与配置 (${formatTabCount(storageTabState, storageConfigCount)})` : `Storage & Config (${formatTabCount(storageTabState, storageConfigCount)})` },
      { id: 'governance', label: zh ? '安全与治理' : 'Governance' },
    ];

    const govTabs: Array<{ id: 'snapshots' | 'requests' | 'audit' | 'settings'; label: string }> = [
      { id: 'snapshots', label: zh ? `配置快照 (${formatTabCount(snapState, curSnapshots.length)})` : `Snapshots (${formatTabCount(snapState, curSnapshots.length)})` },
      { id: 'requests', label: zh ? `资源申请 (${formatTabCount(reqState, curRequests.length)})` : `Requests (${formatTabCount(reqState, curRequests.length)})` },
      { id: 'audit', label: zh ? `操作记录 (${formatTabCount(auditState, curAudit.length)})` : `Activity (${formatTabCount(auditState, curAudit.length)})` },
      ...(showSettingsSection ? [{ id: 'settings' as const, label: zh ? '护栏与配额' : 'Guardrails & Quota' }] : []),
    ];
    const activeGov = govTabs.some((g) => g.id === govSection) ? govSection : 'snapshots';

    const statusBadgeClass = (status: string) => {
      const stLow = (status || '').toLowerCase();
      if (['running', 'healthy', 'bound', 'programmed', 'accepted', 'succeeded', 'clusterip', 'active'].includes(stLow)) {
        return 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
      }
      if (['pending', 'progressing', 'unprogrammed'].includes(stLow)) {
        return 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
      }
      if (stLow.includes('fail') || stLow.includes('err') || stLow === 'rejected' || stLow.includes('crash')) {
        return 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300';
      }
      return 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300';
    };

    const prodChangeStarted = (requested: boolean, op: ProductionChange) => {
      setProdChange(undefined);
      setReplicaDrafts({});
      setProdNoticeRequested(requested);
      const shouldPoll =
        !requested &&
        (op.action === 'restart' ||
          op.action === 'scale' ||
          op.action === 'restore' ||
          (op.action === 'apply_yaml' && (op.kind === 'Deployment' || op.kind === 'StatefulSet')));
      setProdNotice(
        requested
          ? (zh ? '已提交给平台管理员审批。' : 'Request sent to platform administrators.')
          : op.action === 'delete_yaml'
            ? (zh ? `已删除资源 ${op.kind}/${op.name}（系统已自动留存变更前配置快照）。` : `Deleted ${op.kind}/${op.name} (safety snapshot captured).`)
            : op.action === 'apply_yaml' && !shouldPoll
              ? (zh ? `YAML 变更已生效（系统已自动留存变更前配置快照）。` : 'YAML applied (safety snapshot captured).')
              : (zh ? '配置已下发，正在检查副本就绪情况。' : 'Change submitted. Checking replicas.')
      );
      if (shouldPoll) setProdWatch(op);
      loadWorkbench(activeSpace);
      onRefreshGlobal();
    };

    return (
      <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="space-y-4">
        {/* Unified Cloud-Console Header Bar */}
        <div className="kb-card p-4 flex flex-wrap lg:flex-nowrap items-start lg:items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <button onClick={() => {setActiveSpace(null);setKindFilter('');window.location.hash='#/spaces';}} className="kb-btn-secondary px-2.5 py-1.5 text-xs shrink-0">
              <ArrowLeft className="w-4 h-4" />
              {t.spaces.backToList}
            </button>
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg font-bold text-slate-900 dark:text-white truncate">{activeSpace.name}</h1>
                <span className="px-2 py-0.5 text-[11px] kb-mono rounded-md bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-zinc-300">
                  ns/{activeSpace.namespace}
                </span>
                <span className="px-2 py-0.5 text-[11px] kb-mono rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                  {activeSpace.clusterName || activeSpace.clusterId}
                </span>
                {!(production && isProdEnvValue(activeSpace.environment || 'prod')) && (
                  <span className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200/70 dark:border-cyan-400/20">
                    {purpose(activeSpace)}
                  </span>
                )}
                {(activeSpace.frozen || production) && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30">
                    <Lock className="w-3 h-3" /> {production ? (zh ? '生产保护 · 禁 AI 直写' : 'Protected · AI write blocked') : t.spaces.frozenBadge}
                  </span>
                )}
                {activeSpace.sleeping && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-full bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-500/30">
                    <Snowflake className="w-3 h-3" /> {t.spaces.sleepingBadge}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500 dark:text-zinc-400">
                <span>
                  {teamDisplayName(activeSpace.teamName, activeSpace.teamId)}
                  {activeSpace.ownerUsername ? ` · ${zh ? '负责人' : 'Owner'} ${formatMemberLabel(activeSpace.ownerUsername, memberNames)}` : ''}
                </span>
                {production && (
                  <span>
                    {zh ? '保护依据' : 'Protected by'} · {prodBasis}
                  </span>
                )}
                {production && (activeSpace.clusterEnv || '').toLowerCase() === 'dev' && (
                  <span className="text-amber-700 dark:text-amber-300">
                    {zh ? '开发集群中的生产目标仍受写入保护' : 'Protected even on a development cluster'}
                  </span>
                )}
                {activeSpace.registryUrl && (
                  <span className="kb-mono">
                    {zh ? '镜像仓库' : 'Registry'} · {activeSpace.registryUrl}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto min-w-0">
            {production ? (
              <a
                href={primaryTrack ? '#/releases?track=' + encodeURIComponent(primaryTrack.id) : '#/releases'}
                className="kb-btn-primary py-1.5 px-3 text-xs"
              >
                <GitBranch className="w-3.5 h-3.5" />
                {zh ? '版本发布' : 'Releases'}
              </a>
            ) : (
              <button onClick={() => onGoIssuePack(activeSpace.id)} className="kb-btn-primary py-1.5 px-3 text-xs">
                <KeyRound className="w-3.5 h-3.5" />
                {t.spaces.issuePackBtn}
              </button>
            )}
            {(production || !activeSpace.frozen) && (
              <button
                type="button"
                onClick={() => setYamlModal({ mode: 'create' })}
                className="kb-btn-secondary py-1.5 px-2.5 text-xs"
              >
                <FileCode2 className="w-3.5 h-3.5 text-indigo-500" />
                {zh ? '新建 YAML' : 'New YAML'}
              </button>
            )}
            <button onClick={handleDiagnose} disabled={diagLoading} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
              <Stethoscope className={`w-3.5 h-3.5 text-cyan-600 ${diagLoading ? 'animate-pulse' : ''}`} />
              {t.spaces.diagnoseBtn}
            </button>
            {!production && (
              <div className="relative" ref={moreMenuRef}>
                <button
                  type="button"
                  aria-expanded={moreMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setMoreMenuOpen((v) => !v)}
                  className="kb-btn-secondary py-1.5 px-2.5 text-xs cursor-pointer"
                >
                  {zh ? '更多空间操作' : 'More actions'} ▾
                </button>
                {moreMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-1.5 w-52 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/15 shadow-xl p-1.5 z-30 space-y-1"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void openVolModal(activeSpace);
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-left text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer"
                    >
                      <HardDrive className="w-3.5 h-3.5 text-indigo-500" />
                      {t.spaces.allocateVolBtn}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleToggleSleep();
                      }}
                      disabled={saving}
                      className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-left text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer"
                    >
                      {activeSpace.sleeping ? <Flame className="w-3.5 h-3.5 text-amber-500" /> : <Snowflake className="w-3.5 h-3.5 text-sky-500" />}
                      {activeSpace.sleeping ? t.spaces.wakeBtn : t.spaces.sleepBtn}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleToggleFreeze();
                      }}
                      disabled={saving}
                      className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-left text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer"
                    >
                      {activeSpace.frozen ? <Unlock className="w-3.5 h-3.5 text-emerald-600" /> : <Lock className="w-3.5 h-3.5 text-rose-600" />}
                      {activeSpace.frozen ? t.spaces.unfreezeBtn : t.spaces.freezeBtn}
                    </button>
                  </div>
                )}
              </div>
            )}
            {production && activeSpace.sleeping && canExecute && (
              <button onClick={handleToggleSleep} disabled={saving} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
                {t.spaces.wakeBtn}
              </button>
            )}
            <button aria-label={t.common.refresh} onClick={() => loadWorkbench(activeSpace)} className="kb-btn-secondary p-1.5">
              <RefreshCw className={`w-3.5 h-3.5 ${wbLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Post-Change Status Banner */}
        {prodNotice && (
          <div
            role="status"
            className="p-3 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-200/70 dark:border-indigo-500/30 text-xs text-indigo-800 dark:text-indigo-200 flex items-center justify-between gap-3"
          >
            <span>
              {prodNotice}{' '}
              {(prodNoticeRequested || canExecute) && (
                <a
                  className="underline ml-1"
                  href={
                    prodNoticeRequested
                      ? `#/approvals?space=${encodeURIComponent(activeSpace.id)}`
                      : `#/audit?space=${encodeURIComponent(activeSpace.id)}`
                  }
                >
                  {prodNoticeRequested ? (zh ? '查看待审批申请' : 'View pending request') : (zh ? '查看操作审计' : 'View audit log')}
                </a>
              )}
            </span>
            <button type="button" onClick={() => setProdNotice('')} className="p-0.5 text-indigo-500 hover:text-indigo-800 cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Cloud-Console Resource Taxonomy Tabs */}
        <div className="flex flex-wrap items-center gap-1 p-1 rounded-2xl bg-white/70 dark:bg-zinc-900/70 border border-slate-200/80 dark:border-white/10 min-w-0">
          {wbTabs.map((tb) => {
            const active = spaceTab === tb.id;
            return (
              <button
                key={tb.id}
                onClick={() => setSpaceTab(tb.id)}
                className={`relative px-3.5 py-2 text-xs font-medium rounded-xl transition-colors whitespace-nowrap cursor-pointer ${
                  active ? 'text-indigo-700 dark:text-white' : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                {active && (
                  <motion.div
                    layoutId="space-wb-tab"
                    transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                    className="absolute inset-0 rounded-xl bg-indigo-50 dark:bg-indigo-500/20 border border-indigo-200/70 dark:border-indigo-400/30"
                  />
                )}
                <span className="relative z-10">{tb.label}</span>
              </button>
            );
          })}
          {spacePlugins.map((pl) => {
            const tid = `plugin:${pl.id}`;
            const active = spaceTab === tid;
            return (
              <button
                key={pl.id}
                onClick={() => setSpaceTab(tid)}
                className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl transition-colors whitespace-nowrap cursor-pointer ${
                  active ? 'text-indigo-700 dark:text-white' : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                {active && (
                  <motion.div
                    layoutId="space-wb-tab"
                    className="absolute inset-0 rounded-xl bg-indigo-50 dark:bg-indigo-500/20 border border-indigo-200/70 dark:border-indigo-400/30"
                  />
                )}
                <Puzzle className="w-3.5 h-3.5 relative z-10" />
                <span className="relative z-10">{pl.displayName}</span>
              </button>
            );
          })}
          {marketInstalls
            .filter((inst) => inst.extensionEnabled && inst.spaceId === activeSpace.id)
            .flatMap((inst) =>
              (inst.pages || [])
                .map((p, idx) => ({ inst, p, idx }))
                .filter(({ p }) => p.slot === 'space-tab')
            )
            .map(({ inst, p, idx }) => {
              const tid = `market-ext:${inst.id}:${idx}`;
              const active = spaceTab === tid;
              return (
                <button
                  key={tid}
                  onClick={() => setSpaceTab(tid)}
                  className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl transition-colors whitespace-nowrap cursor-pointer ${
                    active ? 'text-indigo-700 dark:text-white' : 'text-slate-600 dark:text-zinc-400'
                  }`}
                >
                  {active && (
                    <motion.div
                      layoutId="space-wb-tab"
                      className="absolute inset-0 rounded-xl bg-indigo-50 dark:bg-indigo-500/20 border border-indigo-200/70 dark:border-indigo-400/30"
                    />
                  )}
                  <Puzzle className="w-3.5 h-3.5 relative z-10 text-indigo-500" />
                  <span className="relative z-10">{p.title || inst.displayName}</span>
                </button>
              );
            })}
        </div>

        {wbError && (
          <div role="alert" className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
            <span>{wbError}</span>
            <button type="button" className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0" onClick={() => loadWorkbench(activeSpace)}>
              {t.common.refresh}
            </button>
          </div>
        )}

        {/* Tab 1: Overview & Topology */}
        {spaceTab === 'overview' && (
          <div className="space-y-4">
            {workloadState === 'loading' || resEffectiveState === 'loading' || topoEffectiveState === 'loading' ? (
              <div className="kb-card p-8 text-center text-sm text-slate-500 dark:text-zinc-400 flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin text-indigo-500" />
                {zh ? '正在读取空间实时状态…' : 'Loading live space status…'}
              </div>
            ) : workloadState === 'ready' &&
              resEffectiveState === 'ready' &&
              topoEffectiveState === 'ready' &&
              curResources.length === 0 &&
              prodWorkloads.length === 0 &&
              (curTopology?.nodes?.length ?? 0) === 0 ? (
              production ? (
                <div className="kb-card p-6 space-y-4">
                  <div className="space-y-1.5">
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25">
                      {zh ? '生产保护已开启 · 工具代理与 AI 禁止直接写入' : 'Production protection active · direct AI writes disabled'}
                    </div>
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white pt-1">
                      {zh
                        ? `生产空间「${activeSpace.name}」当前暂无已部署资源`
                        : `Production space "${activeSpace.name}" has no deployed resources yet`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {zh
                        ? '生产空间不接受 AI 接入包直写。请先完成测试验收与前置资源准备，再通过「版本发布」通道审批下发。'
                        : 'Direct AI access packs are disabled for production spaces. Complete test sign-off and prerequisites first, then promote through Releases.'}
                    </p>
                  </div>
                  {(prodRelSummary.pendingVersion || prodRelSummary.failedRelease || prodRelSummary.liveRelease || prodRelSummary.state === 'error' || prodRelSummary.state === 'loading') && (
                    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/80 dark:bg-white/[0.03] px-3.5 py-2.5 text-xs">
                      <span className="font-medium text-slate-600 dark:text-zinc-300">
                        {zh ? '发布状态：' : 'Release status:'}
                      </span>
                      {prodRelSummary.liveRelease ? (
                        <span className="px-2 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono font-medium">
                          {zh ? `通道记录已部署 ${prodRelSummary.liveRelease.version}` : `Track deployed ${prodRelSummary.liveRelease.version}`}
                        </span>
                      ) : prodRelSummary.state === 'loading' ? (
                        <span className="text-slate-500 dark:text-zinc-400">{zh ? '正在读取发布通道…' : 'Loading release track…'}</span>
                      ) : prodRelSummary.state === 'error' ? (
                        <span className="text-amber-700 dark:text-amber-300">{zh ? '版本状态未知（未能读取发布通道）' : 'Release status unknown (track unavailable)'}</span>
                      ) : (
                        <span className="text-slate-500 dark:text-zinc-400">{zh ? '当前已部署：尚未部署' : 'Deployed: None yet'}</span>
                      )}
                      {prodRelSummary.pendingVersion && (
                        <a
                          href={canExecute ? '#/approvals' : (prodRelSummary.pendingTrackId ? '#/releases?track=' + encodeURIComponent(prodRelSummary.pendingTrackId) : '#/releases')}
                          className="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-200/80 dark:border-amber-400/25 kb-mono font-semibold hover:border-amber-400"
                        >
                          {zh ? `待审批 ${prodRelSummary.pendingVersion}` : `Pending approval ${prodRelSummary.pendingVersion}`}
                        </a>
                      )}
                      {prodRelSummary.failedRelease && (
                        <span className="px-2 py-0.5 rounded-md bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-400/25 kb-mono font-medium">
                          {zh ? `最新失败 ${prodRelSummary.failedRelease.version}` : `Latest failed ${prodRelSummary.failedRelease.version}`}
                        </span>
                      )}
                    </div>
                  )}
                  <ol className="space-y-2 text-xs text-slate-700 dark:text-zinc-300 list-decimal pl-5">
                    <li>{zh ? '在「版本发布」确认开发 → 测试 → 生产发布通道，并完成测试环境验收' : 'Verify the release track in Releases and complete test sign-off'}</li>
                    <li>{zh ? '如需独立存储卷（PVC）或生产密钥，先在「存储与配置」标签完成准备' : 'Prepare required PVCs or production secrets under Storage & Config'}</li>
                    <li>{zh ? '提交生产发布申请，由管理员或运维审批后下发，并在本页记录业务验证' : 'Submit a release request for approval and record verification right here'}</li>
                  </ol>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a href={primaryTrack ? '#/releases?track=' + encodeURIComponent(primaryTrack.id) : '#/releases'} className="kb-btn-primary text-xs">
                      {zh ? '前往版本发布' : 'Open Releases'}
                    </a>
                    {prodRelSummary.pendingVersion && canExecute && (
                      <a href="#/approvals" className="kb-btn-secondary text-xs text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30">
                        {zh ? `前往审批 ${prodRelSummary.pendingVersion}` : `Review ${prodRelSummary.pendingVersion}`}
                      </a>
                    )}
                    <button type="button" onClick={() => setSpaceTab('storage')} className="kb-btn-secondary text-xs">
                      {zh ? '准备存储与密钥' : 'Storage & Secrets'}
                    </button>
                    <button type="button" onClick={() => { setGovSection('requests'); setSpaceTab('governance'); }} className="kb-btn-secondary text-xs">
                      {zh ? '资源申请记录' : 'Requests'}
                    </button>
                  </div>
                </div>
              ) : isTestEmptySpace ? (
                <div className="kb-card p-6 space-y-4">
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                      {zh
                        ? `测试空间「${activeSpace.name}」当前为空，等待部署待验收版本`
                        : `Test space "${activeSpace.name}" has no workloads yet — awaiting a release candidate`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {zh
                        ? '请从「版本发布」将开发空间切出的版本部署到此测试空间；部署完成后即可安排测试验收与反馈。'
                        : 'Promote a release cut from development into this test space under Releases, then verify readiness and hand off to QA.'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a href="#/releases" className="kb-btn-primary text-xs">
                      {zh ? '前往版本发布' : 'Open Releases'}
                    </a>
                    <button type="button" onClick={() => { setGovSection('settings'); setSpaceTab('governance'); }} className="kb-btn-secondary text-xs">
                      {zh ? '查看护栏与配额' : 'Guardrails & Quota'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="kb-card p-6 space-y-4">
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                      {zh
                        ? `开发空间「${activeSpace.name}」当前为空，等待首次应用部署`
                        : `Dev space "${activeSpace.name}" has no workloads yet — awaiting your first deployment`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {zh
                        ? '完成以下 3 步将开发工具接入本空间；部署后，此处将显示运行中的容器、日志与依赖拓扑图。'
                        : 'Connect your coding tool in 3 steps. Live containers, logs, and dependency topology appear here automatically.'}
                    </p>
                  </div>
                  <ol className="space-y-2 text-xs text-slate-700 dark:text-zinc-300 list-decimal pl-5">
                    <li>{zh ? '在「我的工作空间」获取个人接入包，或点击下方按钮为团队成员签发授权' : 'Get your personal access pack in My Workspace, or issue a grant for a teammate below'}</li>
                    <li>{zh ? '将 MCP 配置填入 Cursor / Claude Code / Codex，先确认空间边界与配额，再部署应用' : 'Configure MCP in Cursor / Claude Code / Codex, check scope and quota first, then deploy'}</li>
                    <li>{zh ? '通过 kubectl port-forward 进行本地自测，完成后返回此页查看资源状态、拓扑与操作记录' : 'Test locally with kubectl port-forward, then return here to inspect resources, topology, and activity'}</li>
                  </ol>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a href="#/portal" className="kb-btn-primary text-xs">
                      {zh ? '前往「我的工作空间」获取接入包' : 'Open My Workspace'}
                    </a>
                    <button
                      type="button"
                      onClick={() => onGoIssuePack(activeSpace.id)}
                      className="kb-btn-secondary text-xs"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      {zh ? '为成员签发授权' : 'Issue Member Grant'}
                    </button>
                  </div>
                </div>
              )
            ) : (
              <>
                {/* 5-Card Resource Taxonomy KPI Strip */}
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
                  <button
                    type="button"
                    onClick={() => setSpaceTab('workloads')}
                    className="kb-card p-3.5 text-left hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                      <span>{zh ? '就绪副本' : 'Ready replicas'}</span>
                      <Box size={14} className="text-indigo-500" />
                    </div>
                    {workloadState === 'error' ? (
                      <>
                        <div className="text-base font-bold mt-1.5 text-amber-600 dark:text-amber-400">
                          {zh ? '读取失败' : 'Unavailable'}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? '未能读取工作负载状态' : 'Workload status unavailable'}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className={`text-xl font-bold kb-mono mt-1 ${
                          desiredReplicas > 0 && readyReplicas === desiredReplicas
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : desiredReplicas > 0
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-900 dark:text-white'
                        }`}>
                          {(production ? totalControllerCount : deployCount) === 0 && podItems.length === 0
                            ? '0'
                            : `${readyReplicas} / ${desiredReplicas}`}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {(production ? totalControllerCount : deployCount) === 0 && podItems.length === 0
                            ? (zh ? '暂无工作负载 · 0 实例' : 'No workloads · 0 pods')
                            : desiredReplicas === 0
                              ? activeSpace.sleeping
                                ? (zh ? `已暂停 · ${production ? totalControllerCount : deployCount} 个工作负载缩至 0` : `Paused · ${production ? totalControllerCount : deployCount} at 0`)
                                : (zh ? `${production ? totalControllerCount : deployCount} 个工作负载 · 期望副本为 0` : `${production ? totalControllerCount : deployCount} workloads · scaled to 0`)
                              : (zh
                                  ? `${production ? totalControllerCount : deployCount} 个工作负载 · ${resEffectiveState === 'ready' ? podItems.length : '—'} 实例`
                                  : `${production ? totalControllerCount : deployCount} workloads · ${resEffectiveState === 'ready' ? podItems.length : '—'} pods`)}
                        </div>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setSpaceTab('network')}
                    className="kb-card p-3.5 text-left hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                      <span>{zh ? '网络与访问' : 'Network'}</span>
                      <Globe size={14} className="text-cyan-500" />
                    </div>
                    {networkEffectiveState === 'error' ? (
                      <>
                        <div className="text-base font-bold mt-1.5 text-amber-600 dark:text-amber-400">
                          {zh ? '读取失败' : 'Unavailable'}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? '未能读取入口与服务' : 'Routes & Services unavailable'}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="text-xl font-bold kb-mono mt-1 text-slate-900 dark:text-white">
                          {externalEntries.length} <span className="text-xs font-normal text-slate-400">{zh ? '入口' : 'routes'}</span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {topoEffectiveState === 'error'
                            ? (zh ? `${svcItems.length} 个服务 · 拓扑未获取` : `${svcItems.length} Services · topology unavailable`)
                            : (zh ? `${svcItems.length} 个集群内服务` : `${svcItems.length} internal Services`)}
                        </div>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setSpaceTab('storage')}
                    className="kb-card p-3.5 text-left hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                      <span>{zh ? '存储卷 (PVC)' : 'Storage (PVC)'}</span>
                      <HardDrive size={14} className="text-indigo-500" />
                    </div>
                    {resEffectiveState === 'error' ? (
                      <>
                        <div className="text-base font-bold mt-1.5 text-amber-600 dark:text-amber-400">
                          {zh ? '读取失败' : 'Unavailable'}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? '未能读取存储与配置' : 'PVCs & ConfigMaps unavailable'}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="text-xl font-bold kb-mono mt-1 text-slate-900 dark:text-white">{pvcItems.length}</div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? `${cmItems.length} 个配置项 ConfigMap` : `${cmItems.length} ConfigMaps`}
                        </div>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setSpaceTab('storage')}
                    className="kb-card p-3.5 text-left hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                      <span>{zh ? '密钥保险箱' : 'Secret Vault'}</span>
                      <KeyRound size={14} className="text-violet-500" />
                    </div>
                    {!showVaultSection ? (
                      <>
                        <div className="text-xl font-bold kb-mono mt-1 text-slate-900 dark:text-white">—</div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? '仅管理员可见' : 'Admin only'}
                        </div>
                      </>
                    ) : vaultEffectiveState === 'loading' ? (
                      <>
                        <div className="text-xl font-bold kb-mono mt-1 text-slate-400">…</div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? '正在读取密钥…' : 'Loading secrets…'}
                        </div>
                      </>
                    ) : vaultEffectiveState === 'error' ? (
                      <>
                        <div className="text-base font-bold mt-1.5 text-amber-600 dark:text-amber-400">
                          {zh ? '读取失败' : 'Unavailable'}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {zh ? '未能读取托管密钥' : 'Vault status unavailable'}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="text-xl font-bold kb-mono mt-1 text-slate-900 dark:text-white">
                          {curVaultSecrets.length}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                          {curVaultSecrets.length === 0
                            ? (zh ? '暂无托管密钥 · 不露明文' : '0 managed secrets')
                            : (zh ? '盲引用 · 不露明文' : 'Blind references')}
                        </div>
                      </>
                    )}
                  </button>

                  {production ? (
                    <a
                      href={primaryTrack ? '#/releases?track=' + encodeURIComponent(primaryTrack.id) : '#/releases'}
                      className="kb-card p-3.5 text-left hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors block"
                    >
                      <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                        <span>{zh ? '生产版本' : 'Prod release'}</span>
                        <GitBranch
                          size={14}
                          className={
                            prodRelSummary.failedRelease && !prodRelSummary.liveRelease
                              ? 'text-rose-500'
                              : prodRelSummary.pendingVersion
                                ? 'text-amber-500'
                                : prodRelSummary.liveRelease && workloadState === 'ready'
                                  ? 'text-emerald-500'
                                  : 'text-slate-400'
                          }
                        />
                      </div>
                      {prodRelSummary.state === 'loading' ? (
                        <>
                          <div className="text-xl font-bold kb-mono mt-1 text-slate-400">…</div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                            {prodRelSummary.pendingVersion
                              ? (zh ? `待审批 ${prodRelSummary.pendingVersion}` : `Pending ${prodRelSummary.pendingVersion}`)
                              : (zh ? '正在读取发布通道…' : 'Loading release track…')}
                          </div>
                        </>
                      ) : prodRelSummary.state === 'error' ? (
                        <>
                          <div className="text-base font-bold mt-1.5 text-amber-600 dark:text-amber-400 truncate">
                            {zh ? '状态未知' : 'Unknown'}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 flex flex-wrap items-center gap-1">
                            {prodRelSummary.pendingVersion ? (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 kb-mono text-[10px] font-medium">
                                {zh ? `待审批 ${prodRelSummary.pendingVersion}` : `Pending ${prodRelSummary.pendingVersion}`}
                              </span>
                            ) : (
                              <span className="truncate">{zh ? '未能读取发布通道' : 'Track status unavailable'}</span>
                            )}
                          </div>
                        </>
                      ) : prodRelSummary.state === 'untracked' ? (
                        <>
                          <div className="text-base font-bold mt-1.5 text-slate-700 dark:text-zinc-200 truncate">
                            {zh ? '未绑定通道' : 'No track'}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 flex flex-wrap items-center gap-1">
                            {prodRelSummary.pendingVersion ? (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 kb-mono text-[10px] font-medium">
                                {zh ? `待审批 ${prodRelSummary.pendingVersion}` : `Pending ${prodRelSummary.pendingVersion}`}
                              </span>
                            ) : (
                              <span className="truncate">{zh ? '线上版本未知 · 未关联通道' : 'Live version unknown'}</span>
                            )}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                            {prodRelSummary.liveRelease ? (
                              <>
                                <span className="text-xl font-bold kb-mono text-slate-900 dark:text-white truncate">
                                  {prodRelSummary.liveRelease.version}
                                </span>
                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium shrink-0">
                                  {zh ? '已部署' : 'Deployed'}
                                </span>
                              </>
                            ) : (
                              <span className="text-base font-bold text-slate-600 dark:text-zinc-300 truncate">
                                {zh ? '尚未部署' : 'Not deployed'}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 flex flex-wrap items-center gap-1">
                            {prodRelSummary.pendingVersion && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-400/25 kb-mono text-[10px] font-medium">
                                {zh ? `待审批 ${prodRelSummary.pendingVersion}` : `Pending ${prodRelSummary.pendingVersion}`}
                              </span>
                            )}
                            {prodRelSummary.failedRelease && (
                              <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/70 dark:border-rose-400/25 kb-mono text-[10px] font-medium">
                                {zh ? `最新失败 ${prodRelSummary.failedRelease.version}` : `Latest failed ${prodRelSummary.failedRelease.version}`}
                              </span>
                            )}
                            {!prodRelSummary.pendingVersion && !prodRelSummary.failedRelease && (
                              <span className="truncate">
                                {prodRelSummary.liveRelease
                                  ? `${shortTime(prodRelSummary.liveRelease.prodDeployedAt || prodRelSummary.liveRelease.updatedAt)} · ${stageStatus('prod', primaryTrack!, prodRelSummary.liveRelease, zh).label}`
                                  : `${primaryTrack?.name || ''} · ${zh ? '暂无已部署版本' : 'No live version yet'}`}
                              </span>
                            )}
                          </div>
                        </>
                      )}
                    </a>
                  ) : (
                    <button
                      type="button"
                      onClick={() => { setGovSection('snapshots'); setSpaceTab('governance'); }}
                      className="kb-card p-3.5 text-left hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                        <span>{zh ? '配置快照' : 'Snapshots'}</span>
                        <Camera size={14} className="text-indigo-500" />
                      </div>
                      {snapState === 'loading' ? (
                        <>
                          <div className="text-xl font-bold kb-mono mt-1 text-slate-400">…</div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                            {zh ? '正在读取快照…' : 'Loading snapshots…'}
                          </div>
                        </>
                      ) : snapState === 'error' ? (
                        <>
                          <div className="text-base font-bold mt-1.5 text-amber-600 dark:text-amber-400">
                            {zh ? '读取失败' : 'Unavailable'}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                            {zh ? '未能读取快照记录' : 'Snapshots unavailable'}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="text-xl font-bold kb-mono mt-1 text-slate-900 dark:text-white">{curSnapshots.length}</div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                            {reqState === 'ready' && curRequests.filter((r) => r.status === 'pending').length > 0
                              ? (zh ? `${curRequests.filter((r) => r.status === 'pending').length} 项待审批申请` : `${curRequests.filter((r) => r.status === 'pending').length} pending reqs`)
                              : curSnapshots.length === 0
                                ? (zh ? '暂无配置快照' : 'No snapshots yet')
                                : (zh ? '支持一键配置回滚' : '1-click config rollback')}
                          </div>
                        </>
                      )}
                    </button>
                  )}
                </div>

                {/* Compact Quota, Guardrails & Quick Access Summary Bar */}
                <section className="kb-card px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 min-w-0 text-slate-600 dark:text-zinc-300">
                    <span className="inline-flex items-center gap-1.5 font-medium text-slate-800 dark:text-zinc-100">
                      <Shield className="w-3.5 h-3.5 text-indigo-500" />
                      {zh ? '配额上限' : 'Quota'}:
                      <span className="kb-mono font-normal text-slate-600 dark:text-zinc-300">
                        {[
                          activeSpace.quota?.cpuLimit ? `CPU ${activeSpace.quota.cpuLimit}` : '',
                          activeSpace.quota?.memoryLimit ? `${zh ? '内存' : 'Mem'} ${activeSpace.quota.memoryLimit}` : '',
                          activeSpace.quota?.storageLimit ? `${zh ? '存储' : 'Storage'} ${activeSpace.quota.storageLimit}` : '',
                          activeSpace.quota?.maxPods ? `Pods ${activeSpace.quota.maxPods}` : '',
                        ].filter(Boolean).join(' · ') || (zh ? '未限制' : 'Unset')}
                      </span>
                    </span>
                    <span className="text-slate-500 dark:text-zinc-400">
                      {production
                        ? (zh ? '护栏：禁止 AI 直写 · 变更走审批' : 'Guardrails: AI write blocked')
                        : activeSpace.strictGuardrails
                          ? (zh ? '护栏：严格模式' : 'Guardrails: strict')
                          : (zh ? '护栏：已启用' : 'Guardrails: active')}
                    </span>
                    {activeSpace.autoSleepSchedule && (
                      <span className="kb-mono text-sky-700 dark:text-sky-300">
                        {zh ? `定时休眠 ${activeSpace.autoSleepSchedule}` : `Auto-sleep ${activeSpace.autoSleepSchedule}`}
                      </span>
                    )}
                    {activeSpace.ttlExpiresAt && (
                      <span className="kb-mono text-amber-700 dark:text-amber-300">
                        {zh ? `到期 ${shortTime(activeSpace.ttlExpiresAt)}` : `Expires ${shortTime(activeSpace.ttlExpiresAt)}`}
                      </span>
                    )}
                    {externalEntries.filter((e) => e.accessUrl).slice(0, 2).map((e) => {
                      let shortLabel = e.accessUrl || '';
                      try {
                        const u = new URL(e.accessUrl || '');
                        shortLabel = u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
                      } catch {
                        shortLabel = (e.accessUrl || '').replace(/^https?:\/\//, '');
                      }
                      return (
                        <a
                          key={e.id}
                          href={e.accessUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-50/90 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200/70 dark:border-cyan-400/25 kb-mono text-[11px] max-w-[230px] truncate hover:border-cyan-400 transition-colors"
                          title={e.accessUrl}
                        >
                          <Globe className="w-3 h-3 shrink-0" />
                          <span className="truncate">{shortLabel}</span>
                        </a>
                      );
                    })}
                  </div>
                  {showSettingsSection && (
                    <button
                      type="button"
                      onClick={() => { setGovSection('settings'); setSpaceTab('governance'); }}
                      className="kb-text-link text-xs shrink-0"
                    >
                      {zh ? '调整护栏与配额' : 'Guardrails & Quota'}
                      <ArrowRight size={13} />
                    </button>
                  )}
                </section>

                {/* Live Service Checks (Protected / Production Spaces) */}
                {production && curProdReport && (
                  <ServiceChecks
                    report={curProdReport}
                    space={activeSpace}
                    tracks={curSpaceTracks}
                    canExecute={canExecute}
                    update={() => { loadWorkbench(activeSpace); onRefreshGlobal(); }}
                    diagnose={() => {
                      setSpaceTab('workloads');
                      setInlineDiagOpen(true);
                      void loadInlineDiag(activeSpace);
                    }}
                    memberNames={memberNames}
                  />
                )}
                {production && prodError && (
                  <p role="alert" className="text-xs text-rose-600 dark:text-rose-300 kb-card p-3">{prodError}</p>
                )}

                {/* Topology Canvas (open by default so layout never jumps on expand) */}
                <section className="kb-card p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="font-semibold text-sm flex items-center gap-2 text-slate-900 dark:text-white">
                      <Activity className="w-4 h-4 text-indigo-500" />
                      {t.spaces.topologyTitle}
                    </h2>
                    {topoEffectiveState === 'ready' && curTopology?.summary && (
                      <div className="flex items-center gap-3 text-xs kb-mono text-slate-500 dark:text-zinc-400">
                        <span>Pods {curTopology.summary.readyPods}/{curTopology.summary.totalPods}</span>
                        <span>Routes {curTopology.summary.routeCount}</span>
                        <span>PVCs {curTopology.summary.pvcCount}</span>
                        {showVaultSection && vaultEffectiveState === 'ready' && <span>Secrets {curVaultSecrets.length}</span>}
                      </div>
                    )}
                  </div>
                  {topoEffectiveState === 'error' ? (
                    <div role="status" className="text-xs text-amber-700 dark:text-amber-300 py-8 text-center border border-dashed border-amber-200 dark:border-amber-500/30 bg-amber-50/40 dark:bg-amber-500/5 rounded-xl">
                      {zh ? '实时拓扑读取失败，请检查集群连接后刷新重试。' : 'Failed to load live topology. Check cluster connectivity and retry.'}
                    </div>
                  ) : (curTopology?.nodes?.length ?? 0) === 0 && (!showVaultSection || curVaultSecrets.length === 0) ? (
                    <div className="text-xs text-slate-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
                      {zh ? '当前空间暂未检测到可绘制拓扑的工作负载或依赖节点。' : t.spaces.topologyEmpty}
                    </div>
                  ) : (
                    <SpaceTopologyCanvas
                      space={activeSpace}
                      topology={curTopology}
                      vaultSecrets={showVaultSection ? curVaultSecrets : []}
                      memberNames={memberNames}
                      onInspectLogs={(name) => openPodLogs(name)}
                    />
                  )}
                </section>
              </>
            )}
          </div>
        )}

        {/* Tab 2: Workloads (Inline Diagnostics + Zero-Duplication Controllers + Dedicated Pods + Non-Prod Builds) */}
        {spaceTab === 'workloads' && (
          <div className="space-y-4">
            {/* Inline Diagnostics & Events Panel (supports ?view=diagnosis and ServiceChecks drill-down) */}
            {inlineDiagOpen && (
              <section className="kb-card p-4 space-y-3 border-indigo-200/80 dark:border-indigo-500/30">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <Stethoscope className="w-4 h-4 text-cyan-500" />
                    {zh ? '事件与健康诊断' : 'Events & Diagnostics'}
                  </h2>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                      disabled={inlineDiagLoading}
                      onClick={() => void loadInlineDiag(activeSpace)}
                    >
                      <RefreshCw size={13} className={inlineDiagLoading ? 'animate-spin' : ''} />
                      {zh ? '刷新诊断' : 'Refresh'}
                    </button>
                    <button
                      type="button"
                      className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                      aria-label={t.common.close}
                      onClick={() => setInlineDiagOpen(false)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
                {inlineDiagLoading && !inlineDiagReport ? (
                  <p className="text-xs text-slate-500">{zh ? '正在采集事件与健康状态…' : 'Collecting events and health…'}</p>
                ) : inlineDiagError ? (
                  <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{inlineDiagError}</p>
                ) : inlineDiagReport ? (() => {
                  const diagSummary = summarizeSpaceDiagnosis(
                    inlineDiagReport,
                    diagWorkloads,
                    workloadState === 'error',
                    zh,
                    zh ? ` · 采集于 ${formatTime(inlineDiagReport.diagnosedAt)}` : ''
                  );
                  return (
                  <div className="space-y-3 text-xs">
                    <div className={`p-2.5 rounded-xl flex items-center gap-2 ${
                      diagSummary.tone === 'warning'
                        ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        : diagSummary.tone === 'neutral'
                          ? 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300'
                          : 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    }`}>
                      {diagSummary.tone === 'warning' ? (
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                      ) : diagSummary.tone === 'neutral' ? (
                        <Stethoscope className="w-4 h-4 shrink-0" />
                      ) : (
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                      )}
                      <span>{diagSummary.text}</span>
                    </div>
                    {inlineDiagReport.hints.length > 0 && (
                      <ul className="space-y-1 text-slate-600 dark:text-zinc-300 list-disc pl-5">
                        {inlineDiagReport.hints.map((h, i) => <li key={i}>{h}</li>)}
                      </ul>
                    )}
                    {inlineDiagReport.unhealthyPods.length > 0 && (
                      <div className="space-y-1.5">
                        {inlineDiagReport.unhealthyPods.map((p) => (
                          <div key={p.podName} className="rounded-lg border border-rose-200 dark:border-rose-500/30 p-2.5 flex flex-wrap items-center justify-between gap-2">
                            <span className="kb-mono text-rose-700 dark:text-rose-300">{p.podName} · {p.issue} ({zh ? `${p.restartCount} 次重启` : `${p.restartCount} restarts`})</span>
                            <button type="button" className="kb-text-link text-xs" onClick={() => void openPodLogs(p.podName)}>{t.spaces.viewLogs}</button>
                          </div>
                        ))}
                      </div>
                    )}
                    {inlineDiagReport.warningEvents.length > 0 && (
                      <div className="space-y-1 max-h-40 overflow-y-auto">
                        {inlineDiagReport.warningEvents.map((ev, idx) => (
                          <div key={idx} className="p-2 rounded-lg bg-amber-50/70 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-400/20">
                            <span className="kb-mono font-semibold text-amber-900 dark:text-amber-200">{ev.object} · {ev.reason}</span>
                            <span className="text-amber-600 dark:text-amber-400 ml-2">×{ev.count}</span>
                            <div className="text-slate-600 dark:text-zinc-300 mt-0.5 break-words">{ev.message}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  );
                })() : null}
              </section>
            )}

            {/* Section 1: Unified Workload Controllers (Each Deployment/StatefulSet/Job rendered EXACTLY ONCE) */}
            <section className="kb-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    {production ? <ShieldCheck className="w-4 h-4 text-indigo-500" /> : <Box className="w-4 h-4 text-indigo-500" />}
                    {zh ? `工作负载控制器 (${totalControllerCount})` : `Workload Controllers (${totalControllerCount})`}
                  </h2>
                  {production && (
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                      {canExecute
                        ? (zh ? '支持预览后执行滚动重启与副本调整，变更写入操作审计。' : 'Preview and execute rolling restarts or scaling with full audit.')
                        : (zh ? '团队负责人可预览变更并提交管理员或运维审批执行。' : 'Team leads can preview changes and request administrator approval.')}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {controllerKinds.length > 1 && (
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        onClick={() => setKindFilter('')}
                        className={`px-2 py-1 text-xs rounded-lg cursor-pointer ${kindFilter === '' ? 'bg-indigo-600 text-white' : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-zinc-300'}`}
                      >
                        {t.common.all}
                      </button>
                      {controllerKinds.map((k) => (
                        <button
                          key={k}
                          onClick={() => setKindFilter(k)}
                          className={`px-2 py-1 text-xs rounded-lg cursor-pointer ${kindFilter === k ? 'bg-indigo-600 text-white' : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-zinc-300'}`}
                        >
                          {k}
                        </button>
                      ))}
                    </div>
                  )}
                  {!production && !activeSpace.frozen && (
                    <button
                      type="button"
                      className="kb-btn-primary !py-1 !px-2.5 !text-xs"
                      onClick={() => openBuildModal(activeSpace)}
                    >
                      <Hammer size={13} />
                      {zh ? '从源码构建' : 'Build from source'}
                    </button>
                  )}
                  {(production || !activeSpace.frozen) && (
                    <button
                      type="button"
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                      onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'Deployment' })}
                    >
                      <Plus size={13} />
                      {zh ? '新建工作负载' : 'New Workload'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                    onClick={() => {
                      const next = !inlineDiagOpen;
                      setInlineDiagOpen(next);
                      if (next && !inlineDiagReport) void loadInlineDiag(activeSpace);
                    }}
                  >
                    <Stethoscope size={13} className="text-cyan-500" />
                    {inlineDiagOpen ? (zh ? '收起诊断' : 'Hide diagnostics') : (zh ? '事件与诊断' : 'Diagnostics')}
                  </button>
                  {production && prodReport?.sampledAt && (
                    <span className="text-[11px] text-slate-400 kb-mono">{zh ? '采集于 ' : 'As of '}{formatTime(prodReport.sampledAt)}</span>
                  )}
                </div>
              </div>

              {visibleProdWorkloads.length === 0 && visibleExtraControllers.length === 0 ? (
                <div className={`text-xs py-8 text-center ${workloadState === 'error' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-400'}`}>
                  {workloadState === 'loading'
                    ? t.common.loading
                    : workloadState === 'error'
                      ? (zh ? '无法读取工作负载控制器实时状态，请检查集群连接后刷新重试。' : 'Workload controllers unavailable. Check cluster connectivity and retry.')
                      : (zh ? '当前空间暂无工作负载控制器。' : 'No workload controllers in this space.')}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {visibleProdWorkloads.map((w) => {
                    const key = w.kind + '/' + w.name;
                    const next = Number(replicaDrafts[key] ?? w.desired);
                    const disabled = Boolean(prodWatch || w.managedBy);
                    const stLabel = w.status === 'ready' ? (zh ? '副本已就绪' : 'Ready') : w.status === 'stopped' ? (zh ? '已停止' : 'Stopped') : w.status === 'updating' ? (zh ? '更新中' : 'Updating') : (zh ? '未就绪' : 'Not ready');
                    const meta = controllerItems.find((c) => c.kind === w.kind && c.name === w.name);
                    return (
                      <article className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/50 dark:bg-white/[0.02] px-4 py-3 space-y-2.5" key={key}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0 flex-wrap">
                            <Box size={15} className="text-indigo-500 shrink-0" />
                            <strong className="text-sm text-slate-900 dark:text-white kb-mono break-all">{w.name}</strong>
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] kb-mono text-slate-600 dark:text-zinc-300">{w.kind}</span>
                            {!!w.images?.length && (
                              <span className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 truncate max-w-md" title={w.images.join('\n')}>
                                {w.images.map(shortImage).join(', ')}
                              </span>
                            )}
                            {meta?.createdByUser && (
                              <span className="text-[11px] text-indigo-600 dark:text-indigo-400">
                                {formatMemberLabel(meta.createdByUser, memberNames)}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-3 text-xs shrink-0">
                            <span className="text-slate-500 dark:text-zinc-400 kb-mono">
                              {zh ? `更新 ${w.updated} · 可用 ${w.available} · 期望 ${w.desired}` : `${w.updated}/${w.available}/${w.desired}`}
                            </span>
                            <span className={`font-medium ${w.status === 'ready' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
                              {stLabel} · {w.ready}/{w.desired}
                            </span>
                          </div>
                        </div>
                        {w.desired > 0 && (
                          <span aria-hidden="true" className="kb-replicas" data-ready={w.status === 'ready'}>
                            <span style={{ width: `${Math.min(100, (100 * w.ready) / w.desired)}%` }} />
                          </span>
                        )}
                        {w.managedBy ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-white/10 text-xs">
                            <p className="text-slate-500">
                              {zh ? '此对象由外部控制器管理，请在来源系统修改。' : 'Managed by external controller.'} {w.managedBy}
                            </p>
                            <div className="flex items-center gap-3">
                              <button
                                type="button"
                                className="kb-text-link text-xs"
                                onClick={() => setYamlModal({ mode: 'edit', kind: w.kind, name: w.name })}
                              >
                                <FileCode2 size={13} />
                                YAML
                              </button>
                              <button
                                type="button"
                                className="kb-text-link text-xs"
                                onClick={() => void openPodLogs(w.name)}
                              >
                                <Terminal size={13} />
                                {t.spaces.viewLogs}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-2.5 items-center pt-2 border-t border-slate-200/70 dark:border-white/10 text-xs">
                            <button
                              className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                              disabled={disabled || !!w.restartBlocked || w.desired < 1}
                              onClick={() => setProdChange({ action: 'restart', kind: w.kind, name: w.name })}
                            >
                              <RefreshCw size={13} />
                              {zh ? '预览滚动重启' : 'Preview restart'}
                            </button>
                            <label className="flex gap-1.5 items-center text-slate-600 dark:text-zinc-300">
                              {zh ? '目标副本' : 'Replicas'}
                              <input
                                type="number"
                                className="kb-input !w-20 !py-1 !text-xs kb-mono"
                                min={1}
                                max={activeSpace.quota?.maxPods || undefined}
                                step={1}
                                value={replicaDrafts[key] ?? w.desired}
                                onChange={(e) => setReplicaDrafts({ ...replicaDrafts, [key]: e.target.value })}
                              />
                            </label>
                            <button
                              className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                              disabled={disabled || !Number.isInteger(next) || next === w.desired || next < 1}
                              onClick={() => setProdChange({ action: 'scale', kind: w.kind, name: w.name, replicas: next })}
                            >
                              {zh ? '预览调整副本' : 'Preview scaling'}
                            </button>
                            {!!w.restartBlocked && (
                              <span className="text-[11px] text-amber-700 dark:text-amber-300">
                                {zh ? '当前更新策略或暂停状态不支持滚动重启' : 'Rolling restart unavailable'}
                              </span>
                            )}
                            <div className="flex items-center gap-3 ml-auto">
                              <button
                                type="button"
                                className="kb-text-link text-xs"
                                onClick={() => setYamlModal({ mode: 'edit', kind: w.kind, name: w.name })}
                              >
                                <FileCode2 size={13} />
                                YAML
                              </button>
                              <button
                                type="button"
                                className="kb-text-link text-xs"
                                onClick={() => {
                                  setInlineDiagOpen(true);
                                  void loadInlineDiag(activeSpace);
                                }}
                              >
                                <Stethoscope size={13} />
                                {zh ? '诊断' : 'Diagnostics'}
                              </button>
                              <button
                                type="button"
                                className="kb-text-link text-xs"
                                onClick={() => void openPodLogs(w.name)}
                              >
                                <Terminal size={13} />
                                {t.spaces.viewLogs}
                              </button>
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}

                  {visibleExtraControllers.map((it) => {
                    const pair = parseRatio(it.ready);
                    const pct = pair && pair[1] > 0 ? Math.min(100, (100 * pair[0]) / pair[1]) : 0;
                    const isReady = pair ? pair[0] >= pair[1] && pair[1] > 0 : ['healthy', 'succeeded', 'active'].includes((it.status || '').toLowerCase());
                    const isScalable = !production && !activeSpace.frozen && (it.kind === 'Deployment' || it.kind === 'StatefulSet');
                    const draftKey = `${it.kind}/${it.name}`;
                    const desiredNum = pair ? pair[1] : 1;
                    const nextRep = Number(replicaDrafts[draftKey] ?? desiredNum);
                    const isBusyRestart = nonProdBusy === `restart:${draftKey}`;
                    const isBusyScale = nonProdBusy === `scale:${draftKey}`;
                    return (
                      <article key={`${it.kind}/${it.name}`} className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-white dark:bg-white/[0.015] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2 min-w-0 flex-wrap">
                          <span className={`w-2 h-2 rounded-full shrink-0 ${isReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                          <strong className="text-xs font-semibold text-slate-900 dark:text-white kb-mono break-all">{it.name}</strong>
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] kb-mono text-slate-600 dark:text-zinc-300">{it.kind}</span>
                          {!!it.images?.length && (
                            <span className="text-[11px] kb-mono text-slate-400 dark:text-zinc-400 truncate max-w-[260px]" title={it.images.join('\n')}>
                              {it.images.map(shortImage).join(', ')}
                            </span>
                          )}
                          {it.createdByUser && (
                            <span className="text-[11px] text-indigo-600 dark:text-indigo-400">
                              {formatMemberLabel(it.createdByUser, memberNames)}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap text-xs shrink-0">
                          {pair && pair[1] > 0 ? (
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-slate-50 dark:bg-zinc-800/80 border border-slate-200/70 dark:border-white/10">
                              <span className="w-10 h-1.5 rounded-full bg-slate-200 dark:bg-zinc-700 overflow-hidden">
                                <span className={`block h-full rounded-full ${isReady ? 'bg-emerald-500' : 'bg-amber-500'}`} style={{ width: `${pct}%` }} />
                              </span>
                              <span className={`kb-mono text-[11px] font-medium ${isReady ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>
                                {it.ready}
                              </span>
                            </span>
                          ) : (
                            <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(it.status)}`}>
                              {formatResourceStatus(it.status, zh)}
                            </span>
                          )}
                          {isScalable && (
                            <div className="inline-flex items-center gap-1 pl-1 border-l border-slate-200 dark:border-white/10">
                              <input
                                type="number"
                                aria-label={zh ? `${it.name} 目标副本数` : `${it.name} replicas`}
                                min={0}
                                max={activeSpace.quota?.maxPods || 100}
                                step={1}
                                value={replicaDrafts[draftKey] ?? String(desiredNum)}
                                onChange={(e) => setReplicaDrafts({ ...replicaDrafts, [draftKey]: e.target.value })}
                                className="kb-input !w-14 !py-0.5 !px-1.5 !text-xs kb-mono text-center"
                              />
                              <button
                                type="button"
                                disabled={Boolean(nonProdBusy) || !Number.isInteger(nextRep) || nextRep < 0 || nextRep === desiredNum}
                                onClick={() => void runNonProdWorkloadAction(it.kind as 'Deployment' | 'StatefulSet', it.name, 'scale', nextRep)}
                                className="px-2 py-1 rounded-lg border border-slate-200 dark:border-white/10 text-[11px] text-slate-700 dark:text-zinc-200 hover:border-indigo-300 hover:text-indigo-600 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              >
                                {isBusyScale ? '…' : (zh ? '扩缩' : 'Scale')}
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(nonProdBusy) || desiredNum < 1}
                                onClick={() => void runNonProdWorkloadAction(it.kind as 'Deployment' | 'StatefulSet', it.name, 'restart')}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-white/10 text-[11px] text-slate-700 dark:text-zinc-200 hover:border-indigo-300 hover:text-indigo-600 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                                title={zh ? '滚动重启' : 'Rolling Restart'}
                              >
                                <RefreshCw size={11} className={isBusyRestart ? 'animate-spin' : ''} />
                                {isBusyRestart ? (zh ? '重启中' : '…') : (zh ? '重启' : 'Restart')}
                              </button>
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => setYamlModal({ mode: 'edit', kind: it.kind, name: it.name })}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            YAML
                          </button>
                          {(it.kind === 'Deployment' || it.kind === 'StatefulSet' || it.kind === 'DaemonSet') && (
                            <button
                              type="button"
                              onClick={() => void openPodLogs(it.name)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-indigo-600 dark:text-cyan-400 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                            >
                              <Terminal className="w-3.5 h-3.5" />
                              {t.spaces.viewLogs}
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Section 1.5: Autoscaling & High-Availability Policies (HPA / PDB) */}
            <section className="kb-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <SlidersHorizontal className="w-4 h-4 text-emerald-500" />
                    {zh ? `弹性伸缩与高可用策略 (${autoscalingItems.length})` : `Autoscaling & Disruption Policies (${autoscalingItems.length})`}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                    {zh ? '统一维护水平自动扩缩容 (HPA) 与中断预算 (PDB)，支持可视化表单配置与 YAML 直编。' : 'Manage HorizontalPodAutoscalers (HPA) and PodDisruptionBudgets (PDB) visually or via YAML.'}
                  </p>
                </div>
                {(production || !activeSpace.frozen) && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'HorizontalPodAutoscaler' })}
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                    >
                      <Plus className="w-3.5 h-3.5 text-emerald-600" />
                      {zh ? '新增弹性伸缩 (HPA)' : 'New HPA'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'PodDisruptionBudget' })}
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                    >
                      <Plus className="w-3.5 h-3.5 text-indigo-500" />
                      {zh ? '新增中断预算 (PDB)' : 'New PDB'}
                    </button>
                  </div>
                )}
              </div>
              {autoscalingItems.length === 0 ? (
                <div className={`text-xs py-5 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                  {resEffectiveState === 'loading'
                    ? t.common.loading
                    : resEffectiveState === 'error'
                      ? (zh ? '无法读取 HPA / PDB 策略状态。' : 'HPA / PDB policies unavailable.')
                      : (zh ? '当前空间暂未配置 HPA 或 PDB。点击右上角即可通过可视化表单快速创建自动扩缩容规则。' : 'No HPA or PDB configured yet. Use the buttons above to create one.')}
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                  {autoscalingItems.map((it) => (
                    <div key={`${it.kind}/${it.name}`} className="py-2.5 flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`px-1.5 py-0.5 rounded kb-mono text-[10px] ${it.kind === 'HorizontalPodAutoscaler' ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'}`}>
                            {it.kind === 'HorizontalPodAutoscaler' ? 'HPA' : 'PDB'}
                          </span>
                          <span className="font-semibold kb-mono text-slate-900 dark:text-white">{it.name}</span>
                          {it.ready && (
                            <span className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400">
                              {it.kind === 'HorizontalPodAutoscaler' ? (zh ? `副本 ${it.ready}` : `Replicas ${it.ready}`) : (zh ? `健康 ${it.ready}` : `Healthy ${it.ready}`)}
                            </span>
                          )}
                        </div>
                        {!!it.ports?.length && (
                          <div className="flex flex-wrap gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400 kb-mono">
                            {it.ports.map((tag) => (
                              <span key={tag} className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800/80">{tag}</span>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(it.status)}`}>{formatResourceStatus(it.status, zh)}</span>
                        <button
                          type="button"
                          onClick={() => setYamlModal({ mode: 'edit', kind: it.kind, name: it.name })}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-indigo-600 dark:text-cyan-400 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                        >
                          <FileCode2 className="w-3.5 h-3.5" />
                          {it.kind === 'HorizontalPodAutoscaler' ? (zh ? '可视化编辑' : 'Edit HPA') : 'YAML'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Section 2: Dedicated Pods Table */}
            <section className="kb-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  {zh ? `运行实例 Pods (${podItems.length})` : `Pod Instances (${podItems.length})`}
                </h2>
                {podItems.length > 6 && (
                  <label className="relative flex items-center">
                    <Search size={13} className="absolute left-2.5 text-slate-400 pointer-events-none" />
                    <input
                      type="search"
                      value={podSearch}
                      onChange={(e) => setPodSearch(e.target.value)}
                      placeholder={zh ? '搜索 Pod 名称' : 'Filter pods'}
                      className="kb-input !pl-8 !py-1 !text-xs !w-48"
                    />
                  </label>
                )}
              </div>
              {filteredPods.length === 0 ? (
                <div className={`text-xs py-6 text-center ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-400'}`}>
                  {resEffectiveState === 'loading'
                    ? t.common.loading
                    : resEffectiveState === 'error'
                      ? (zh ? '无法读取运行实例 Pod 列表，请检查集群连接后重试。' : 'Pod instances unavailable. Check cluster connectivity and retry.')
                      : podItems.length
                        ? (zh ? '没有匹配的 Pod 实例。' : 'No matching pods.')
                        : (zh ? '当前空间暂无运行中的 Pod。' : 'No pods in this space.')}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-400 dark:text-zinc-500 border-b border-slate-100 dark:border-white/10">
                        <th className="pb-2 pr-3 font-medium">{zh ? '实例名称' : 'Pod Name'}</th>
                        <th className="pb-2 pr-3 font-medium">{zh ? '镜像' : 'Image'}</th>
                        <th className="pb-2 pr-3 font-medium">{t.common.status}</th>
                        <th className="pb-2 pr-3 font-medium">{t.spaces.creator}</th>
                        <th className="pb-2 text-right font-medium">{t.common.actions}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                      {filteredPods.map((it) => (
                        <tr key={it.name} className="hover:bg-slate-50/70 dark:hover:bg-white/5">
                          <td className="py-2.5 pr-3 kb-mono font-medium text-slate-800 dark:text-zinc-200">{it.name}</td>
                          <td className="py-2.5 pr-3 kb-mono text-slate-500 dark:text-zinc-400 max-w-[260px] truncate" title={it.images?.join('\n')}>
                            {it.images?.length ? it.images.map(shortImage).join(', ') : '-'}
                          </td>
                          <td className="py-2.5 pr-3">
                            <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(it.status)}`}>
                              {formatResourceStatus(it.status, zh)}{it.ready ? ` (${it.ready})` : ''}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 text-indigo-600 dark:text-indigo-400">
                            {it.createdByUser ? formatMemberLabel(it.createdByUser, memberNames) : '-'}
                          </td>
                          <td className="py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setYamlModal({ mode: 'edit', kind: 'Pod', name: it.name })}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer mr-1"
                            >
                              <FileCode2 className="w-3.5 h-3.5" />
                              YAML
                            </button>
                            <button
                              onClick={() => openPodLogs(it.name)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-indigo-600 dark:text-cyan-400 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                            >
                              <Terminal className="w-3.5 h-3.5" />
                              {t.spaces.viewLogs}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Optional Other Workload Objects (only when non-empty) */}
            {otherWorkloadItems.length > 0 && (
              <section className="kb-card p-4 space-y-2.5">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  {zh ? `其他工作负载对象 (${otherWorkloadItems.length})` : `Other Workload Objects (${otherWorkloadItems.length})`}
                </h2>
                <div className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                  {otherWorkloadItems.map((it) => (
                    <div key={`${it.kind}/${it.name}`} className="py-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-white/10 kb-mono text-slate-600 dark:text-zinc-300">{it.kind}</span>
                        <span className="kb-mono font-medium truncate">{it.name}</span>
                      </div>
                      <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(it.status)}`}>
                        {formatResourceStatus(it.status, zh)}{it.ready ? ` (${it.ready})` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Non-prod In-Cluster Source Builds */}
            {!production && (
              <section className="kb-card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <Hammer className="w-4 h-4 text-cyan-500" />
                      {zh ? `从源码构建 (${builds.length})` : `Build from source (${builds.length})`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                      {zh ? '直接从 Git 仓库构建容器镜像并推送到空间绑定的镜像仓库。' : 'Build container images directly from a Git repository and push to the bound registry.'}
                    </p>
                  </div>
                  <button onClick={() => openBuildModal(activeSpace)} className="kb-btn-primary text-xs">
                    <Hammer className="w-3.5 h-3.5" />
                    {zh ? '从源码构建' : 'Build from source'}
                  </button>
                </div>
                {(wbMatched ? builds : []).length === 0 ? (
                  <div className={`text-xs py-6 text-center border border-dashed rounded-xl ${buildState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {buildState === 'loading'
                      ? t.common.loading
                      : buildState === 'error'
                        ? (zh ? '无法读取源码构建记录。' : 'Source build history unavailable.')
                        : (zh ? '暂无源码构建记录。点击上方「从源码构建」即可从 Git 仓库直接构建镜像。' : 'No source builds yet. Click "Build from source" above to build directly from Git.')}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {(wbMatched ? builds : []).map((b) => (
                      <div key={b.id} className="py-2.5 flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-slate-900 dark:text-white">{b.appName}</span>
                            <span className="px-2 py-0.5 rounded-full kb-mono bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">{b.status}</span>
                            <span className="kb-mono text-slate-400">{b.targetArch}</span>
                          </div>
                          <div className="kb-mono text-slate-500 dark:text-zinc-400">{b.targetImage}</div>
                          <div className="text-slate-400">{b.gitUrl} ({b.gitRef}) · {formatMemberLabel(b.triggeredBy, memberNames)}</div>
                        </div>
                        <button
                        onClick={async () => {
                          setLogCopied(false);
                          setLogTarget({ title: `Build: ${b.id}`, podName: '', podCandidates: [], logs: '', loading: true, isBuild: true });
                          try {
                            const res = await api.getSpaceBuildLogs(activeSpace.id, b.id);
                            setLogTarget({ title: `Build: ${b.id} (${res.status})`, podName: '', podCandidates: [], logs: res.logs, loading: false, isBuild: true });
                          } catch (err: any) {
                            setLogTarget({ title: `Build: ${b.id}`, podName: '', podCandidates: [], logs: err.message, loading: false, isBuild: true });
                          }
                        }}
                          className="kb-btn-secondary py-1 px-2.5 text-xs"
                        >
                          <Terminal className="w-3.5 h-3.5" />
                          {t.spaces.buildLogsBtn}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {/* Tab 3: Network & Access (Gateway API Routes + Internal Services + NetworkPolicies) */}
        {spaceTab === 'network' && (
          <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section className="kb-card p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-white">
                    <Globe size={16} className="text-cyan-500" />
                    {zh ? `对外访问入口 (${externalEntries.length})` : `External Routes (${externalEntries.length})`}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                    {zh ? 'HTTPRoute / TCPRoute 经平台网关（Gateway API）统一管控与审批；不支持 Ingress。' : 'HTTPRoute and TCPRoute managed via platform Gateway API guardrails; Ingress is not supported.'}
                  </p>
                </div>
                <a href="#/approvals" className="kb-text-link text-xs shrink-0">
                  {zh ? '审批记录 →' : 'Approvals →'}
                </a>
              </div>
              {externalEntries.length === 0 ? (
                networkEffectiveState === 'loading' ? (
                  <div className="text-xs text-slate-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
                    {t.common.loading}
                  </div>
                ) : networkEffectiveState === 'error' ? (
                  <div className="text-xs text-amber-700 dark:text-amber-300 py-8 text-center border border-dashed border-amber-200 dark:border-amber-500/30 rounded-xl">
                    {zh ? '无法读取对外访问入口状态。' : 'External routes unavailable.'}
                  </div>
                ) : (
                  <div className="text-xs text-slate-500 dark:text-zinc-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl space-y-1.5">
                    <p>{zh ? '当前空间暂无对外访问入口。' : 'No external routes configured yet.'}</p>
                    <p className="text-[11px] text-slate-400">
                      {production
                        ? (zh ? '生产空间对外暴露需通过「审批中心」人工核准。' : 'Production routes require approval in Approvals.')
                        : (zh ? '开发者可通过 MCP 工具 request_route 提交入口申请，或本地 port-forward 自测。' : 'Request a route via MCP request_route, or test locally with port-forward.')}
                    </p>
                  </div>
                )
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                  {externalEntries.map((n) => {
                    const legacyIngress = n.kind === 'Ingress' || n.kind === 'IngressClass';
                    return (
                    <div key={n.id} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`px-1.5 py-0.5 rounded kb-mono text-[10px] ${legacyIngress ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'}`}>{n.kind}</span>
                          <span className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{n.name}</span>
                          {legacyIngress && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]">
                              {zh ? '存量 · 平台不支持（请改用 HTTPRoute）' : 'Legacy · Unsupported (use HTTPRoute)'}
                            </span>
                          )}
                        </div>
                        {n.accessUrl ? (
                          <a href={n.accessUrl} target="_blank" rel="noopener noreferrer" className="kb-text-link kb-mono break-all mt-1 inline-block">{n.accessUrl}</a>
                        ) : (
                          n.detail && <div className="text-slate-500 truncate mt-1">{n.detail}</div>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(n.status)}`}>{formatResourceStatus(n.status, zh)}</span>
                        {['HTTPRoute', 'TCPRoute', 'NetworkPolicy'].includes(n.kind) && (
                          <button
                            type="button"
                            onClick={() => setYamlModal({ mode: 'edit', kind: n.kind, name: n.name })}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            YAML
                          </button>
                        )}
                      </div>
                    </div>
                  );})}
                </div>
              )}
            </section>

            <section className="kb-card p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <Layers size={16} className="text-indigo-500" />
                    {zh ? `集群内服务 Service (${svcItems.length})` : `Internal Services (${svcItems.length})`}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                    {zh ? '供命名空间内部调用与网关路由转发。' : 'Used for in-cluster discovery and gateway routing backends.'}
                  </p>
                </div>
                {(production || !activeSpace.frozen) && (
                  <button
                    type="button"
                    onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'Service' })}
                    className="kb-btn-secondary !py-1 !px-2.5 !text-xs shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {zh ? '新增 Service' : 'New Service'}
                  </button>
                )}
              </div>
              {svcItems.length === 0 ? (
                <div className={`text-xs py-8 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                  {resEffectiveState === 'loading'
                    ? t.common.loading
                    : resEffectiveState === 'error'
                      ? (zh ? '无法读取集群内 Service 状态。' : 'Services unavailable.')
                      : (zh ? '当前空间暂无 Service。' : 'No Services found.')}
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                  {svcItems.map((sv) => {
                    const ep = prodReport?.services?.find((s) => s.name === sv.name);
                    return (
                      <div key={sv.name} className="py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{sv.name}</div>
                          <div className="text-slate-500 dark:text-zinc-400 mt-0.5 kb-mono">
                            {sv.ports?.length ? sv.ports.join(', ') : (zh ? '无端口定义' : 'No ports')}
                            {sv.createdByUser ? ` · ${formatMemberLabel(sv.createdByUser, memberNames)}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {ep && (
                            <span className={`px-2 py-0.5 rounded-full text-[11px] ${ep.status === 'ready' ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'}`}>
                              {zh ? `${ep.ready} 后端就绪` : `${ep.ready} ready`}
                            </span>
                          )}
                          <span className={`px-2 py-0.5 rounded-full kb-mono ${statusBadgeClass(sv.status)}`}>{sv.status}</span>
                          <button
                            type="button"
                            onClick={() => setYamlModal({ mode: 'edit', kind: 'Service', name: sv.name })}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            YAML
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <section className="kb-card p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <Shield size={16} className="text-indigo-500" />
                  {zh ? `网络隔离策略 NetworkPolicy (${netPolItems.length})` : `Network Policies (${netPolItems.length})`}
                </h2>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {zh ? '控制命名空间内 Pod 的入站与出站东西向访问策略。' : 'Control east-west Ingress/Egress traffic rules between Pods.'}
                </p>
              </div>
              {(production || !activeSpace.frozen) && (
                <button
                  type="button"
                  onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'NetworkPolicy' })}
                  className="kb-btn-secondary !py-1 !px-2.5 !text-xs shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {zh ? '新增网络策略' : 'New NetworkPolicy'}
                </button>
              )}
            </div>
            {netPolItems.length === 0 ? (
              <div className={`text-xs py-5 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                {resEffectiveState === 'loading'
                  ? t.common.loading
                  : resEffectiveState === 'error'
                    ? (zh ? '无法读取 NetworkPolicy 状态。' : 'NetworkPolicies unavailable.')
                    : (zh ? '当前空间暂未配置 NetworkPolicy（默认按集群网络插件放行）。' : 'No NetworkPolicies defined in this space.')}
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                {netPolItems.map((np) => (
                  <div key={np.name} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-center gap-2 flex-wrap">
                      <span className="font-semibold kb-mono text-slate-900 dark:text-white">{np.name}</span>
                      {(np.ports || []).map((pt) => (
                        <span key={pt} className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 kb-mono text-[10px]">
                          {pt}
                        </span>
                      ))}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(np.status)}`}>{formatResourceStatus(np.status, zh)}</span>
                      <button
                        type="button"
                        onClick={() => setYamlModal({ mode: 'edit', kind: 'NetworkPolicy', name: np.name })}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                      >
                        <FileCode2 className="w-3.5 h-3.5" />
                        YAML
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
          </div>
        )}

        {/* Tab 4: Storage & Config (PVCs, ConfigMaps, Blind-Reference Secret Vault) */}
        {spaceTab === 'storage' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <section className="kb-card p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <HardDrive size={16} className="text-indigo-500" />
                      {zh ? `持久化存储卷 PVC (${pvcItems.length})` : `Persistent Volume Claims (${pvcItems.length})`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                      {zh ? '数据卷独立于容器生命周期，发布与快照回滚均保留已有 PVC 数据。' : 'PVC data persists independently across releases and snapshot rollbacks.'}
                    </p>
                  </div>
                  {!production ? (
                    <button onClick={() => void openVolModal(activeSpace)} className="kb-btn-secondary py-1.5 px-2.5 text-xs shrink-0">
                      <Plus className="w-3.5 h-3.5" />
                      {t.spaces.allocateVolBtn}
                    </button>
                  ) : (
                    <a
                      href={canExecute ? `#/pools/storage?space=${encodeURIComponent(activeSpace.id)}` : '#/approvals'}
                      className="kb-text-link text-xs shrink-0"
                    >
                      {zh ? '生产存储卷需经审批申请准备 →' : 'Provision via approved requests →'}
                    </a>
                  )}
                </div>
                {pvcItems.length === 0 ? (
                  <div className={`text-xs py-8 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {resEffectiveState === 'loading'
                      ? t.common.loading
                      : resEffectiveState === 'error'
                        ? (zh ? '无法读取持久化存储卷状态。' : 'PVCs unavailable.')
                        : production
                          ? (zh ? '当前生产空间暂无存储卷，请通过审批申请准备独立 PVC。' : 'No PVCs in this production space. Provision via approved requests.')
                          : (zh ? '当前空间暂无存储卷。有状态服务部署前可在此预分配 PVC。' : 'No PersistentVolumeClaims found in this space.')}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {pvcItems.map((pvc) => (
                      <div key={pvc.name} className="py-2.5 flex items-center justify-between gap-3">
                        <div>
                          <div className="font-semibold kb-mono text-slate-900 dark:text-white">{pvc.name}</div>
                          <div className="text-slate-500 dark:text-zinc-400 mt-0.5">
                            {pvc.ready || formatResourceStatus(pvc.status, zh)}
                            {pvc.createdByUser ? ` · ${formatMemberLabel(pvc.createdByUser, memberNames)}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className={`px-2 py-0.5 rounded-full ${statusBadgeClass(pvc.status)}`}>{formatResourceStatus(pvc.status, zh)}</span>
                          <button
                            type="button"
                            onClick={() => setYamlModal({ mode: 'edit', kind: 'PersistentVolumeClaim', name: pvc.name })}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            YAML
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="kb-card p-5 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <FileText size={16} className="text-cyan-500" />
                      {zh ? `配置项 ConfigMap (${cmItems.length})` : `ConfigMaps (${cmItems.length})`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                      {zh ? '非敏感应用配置文件与环境变量清单，支持键值表单直编。' : 'Non-sensitive application configuration files with KV form editing.'}
                    </p>
                  </div>
                  {(production || !activeSpace.frozen) && (
                    <button
                      type="button"
                      onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'ConfigMap' })}
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {zh ? '新增 ConfigMap' : 'New ConfigMap'}
                    </button>
                  )}
                </div>
                {cmItems.length === 0 ? (
                  <div className={`text-xs py-8 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {resEffectiveState === 'loading'
                      ? t.common.loading
                      : resEffectiveState === 'error'
                        ? (zh ? '无法读取 ConfigMap 状态。' : 'ConfigMaps unavailable.')
                        : (zh ? '当前空间暂无 ConfigMap。' : 'No ConfigMaps found.')}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {cmItems.map((cm) => (
                      <div key={cm.name} className="py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{cm.name}</div>
                          {cm.createdByUser && (
                            <div className="text-slate-500 dark:text-zinc-400 mt-0.5">{formatMemberLabel(cm.createdByUser, memberNames)}</div>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 kb-mono">
                            {formatResourceStatus(cm.status || cm.ready || '', zh)}
                          </span>
                          <button
                            type="button"
                            onClick={() => setYamlModal({ mode: 'edit', kind: 'ConfigMap', name: cm.name })}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-indigo-600 dark:text-cyan-400 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            {zh ? '编辑' : 'Edit'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {showVaultSection && (
              <section className="kb-card p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <KeyRound className="w-4 h-4 text-violet-500" />
                      {t.spaces.vaultTitle} ({vaultSecrets.length})
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 max-w-2xl">{t.spaces.vaultDesc}</p>
                  </div>
                  <button onClick={() => { setErrMsg(''); setShowVaultModal(true); }} className="kb-btn-primary text-xs">
                    <Plus className="w-4 h-4" />
                    {t.spaces.vaultAddBtn}
                  </button>
                </div>
                {curVaultSecrets.length === 0 ? (
                  <div className={`text-xs py-8 text-center border border-dashed rounded-xl ${vaultEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {vaultEffectiveState === 'loading'
                      ? t.common.loading
                      : vaultEffectiveState === 'error'
                        ? (zh ? '无法读取托管密钥列表。' : 'Vault secrets unavailable.')
                        : t.common.empty}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {curVaultSecrets.map((vs) => (
                      <div key={vs.name} className="rounded-xl border border-slate-200/80 dark:border-white/10 p-3.5 bg-slate-50/60 dark:bg-zinc-950/60 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="kb-mono font-semibold text-sm text-slate-900 dark:text-white">{vs.name}</span>
                          <button
                            onClick={async () => {
                              if (confirm(t.common.confirmDelete)) {
                                await api.deleteSpaceSecret(activeSpace.id, vs.name);
                                loadWorkbench(activeSpace);
                              }
                            }}
                            className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {vs.description && <div className="text-xs text-slate-500 dark:text-zinc-400">{vs.description}</div>}
                        <div className="flex flex-wrap gap-1.5">
                          {vs.keys.map((k) => (
                            <span key={k} className="px-2 py-0.5 text-[11px] kb-mono rounded-md bg-violet-50 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 border border-violet-200/60 dark:border-violet-400/25">
                              {k} = ••••••••
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {showVaultSection && otherSecrets.length > 0 && (
              <section className="kb-card p-5 space-y-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <Lock className="w-4 h-4 text-slate-500" />
                    {zh ? `集群其他密钥（仅展示类型与名称 · ${otherSecrets.length}）` : `Other Cluster Secrets (${otherSecrets.length})`}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                    {zh ? '由 Kubernetes、镜像仓库或外部工具创建的 Secret，绝不返回明文值。' : 'Secrets managed outside Vault; values are never exposed.'}
                  </p>
                </div>
                <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                  {otherSecrets.map((sec) => (
                    <div key={sec.name} className="py-2 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{sec.name}</div>
                        {sec.createdByUser && (
                          <div className="text-slate-500 dark:text-zinc-400 mt-0.5">{formatMemberLabel(sec.createdByUser, memberNames)}</div>
                        )}
                      </div>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 kb-mono shrink-0">
                        {sec.status}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Namespace Quota Enforcement & ServiceAccounts (Ops Full Visibility) */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <section className="kb-card p-5 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <ShieldCheck size={16} className="text-indigo-500" />
                      {zh ? `命名空间硬配额对象 (${quotaPolicyItems.length})` : `Quota & Limit Objects (${quotaPolicyItems.length})`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                      {zh ? '由平台配额设置自动下发到 Kubernetes 的 ResourceQuota / LimitRange（只读透视）。' : 'Live Kubernetes ResourceQuota & LimitRange enforced by platform quota settings (read-only).'}
                    </p>
                  </div>
                  {showSettingsSection && (
                    <button
                      type="button"
                      onClick={() => { setGovSection('settings'); setSpaceTab('governance'); }}
                      className="kb-text-link text-xs shrink-0"
                    >
                      {zh ? '修改配额 →' : 'Edit Quota →'}
                    </button>
                  )}
                </div>
                {quotaPolicyItems.length === 0 ? (
                  <div className={`text-xs py-5 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {resEffectiveState === 'loading'
                      ? t.common.loading
                      : resEffectiveState === 'error'
                        ? (zh ? '无法读取配额对象状态。' : 'Quota objects unavailable.')
                        : (zh ? '当前命名空间暂未下发 ResourceQuota 或 LimitRange。' : 'No ResourceQuota or LimitRange found in this namespace.')}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {quotaPolicyItems.map((qp) => (
                      <div key={`${qp.kind}/${qp.name}`} className="py-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono text-[10px]">
                              {qp.kind}
                            </span>
                            <span className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{qp.name}</span>
                            {qp.ready && <span className="text-slate-500 dark:text-zinc-400 kb-mono">{qp.ready}</span>}
                          </div>
                          <button
                            type="button"
                            onClick={() => setYamlModal({ mode: 'edit', kind: qp.kind, name: qp.name })}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer shrink-0"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            {zh ? '查看 YAML' : 'View YAML'}
                          </button>
                        </div>
                        {!!qp.ports?.length && (
                          <div className="flex flex-wrap gap-1.5 kb-mono text-[11px] text-slate-600 dark:text-zinc-300">
                            {qp.ports.map((entry) => (
                              <span key={entry} className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800/80">
                                {entry}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="kb-card p-5 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <KeyRound size={16} className="text-slate-500" />
                      {zh ? `服务账号 ServiceAccount (${saItems.length})` : `ServiceAccounts (${saItems.length})`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                      {zh ? '工作负载运行身份与镜像拉取凭证（imagePullSecrets）绑定。' : 'Workload identities and imagePullSecrets bindings.'}
                    </p>
                  </div>
                  {(production || !activeSpace.frozen) && (
                    <button
                      type="button"
                      onClick={() => setYamlModal({ mode: 'create', defaultTemplate: 'ServiceAccount' })}
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {zh ? '新增 SA' : 'New SA'}
                    </button>
                  )}
                </div>
                {saItems.length === 0 ? (
                  <div className={`text-xs py-5 text-center border border-dashed rounded-xl ${resEffectiveState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {resEffectiveState === 'loading'
                      ? t.common.loading
                      : resEffectiveState === 'error'
                        ? (zh ? '无法读取 ServiceAccount 状态。' : 'ServiceAccounts unavailable.')
                        : (zh ? '暂无 ServiceAccount 记录。' : 'No ServiceAccounts found.')}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {saItems.map((sa) => (
                      <div key={sa.name} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0 flex items-center gap-2">
                          <span className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{sa.name}</span>
                          {sa.ready && <span className="text-slate-500 dark:text-zinc-400 kb-mono text-[11px]">{sa.ready}</span>}
                        </div>
                        <button
                          type="button"
                          onClick={() => setYamlModal({ mode: 'edit', kind: 'ServiceAccount', name: sa.name })}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-slate-600 dark:text-zinc-300 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer shrink-0"
                        >
                          <FileCode2 className="w-3.5 h-3.5" />
                          YAML
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        {/* Tab 5: Security & Governance (Snapshots, Requests, Activity, Guardrails & Quota) */}
        {spaceTab === 'governance' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-1.5">
              {govTabs.map((gt) => (
                <button
                  key={gt.id}
                  type="button"
                  onClick={() => setGovSection(gt.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border transition-colors cursor-pointer ${
                    activeGov === gt.id
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-300'
                  }`}
                >
                  {gt.id === 'snapshots' && <History className="w-3.5 h-3.5" />}
                  {gt.id === 'requests' && <FileText className="w-3.5 h-3.5" />}
                  {gt.id === 'audit' && <Activity className="w-3.5 h-3.5" />}
                  {gt.id === 'settings' && <SlidersHorizontal className="w-3.5 h-3.5" />}
                  {gt.label}
                </button>
              ))}
            </div>

            {activeGov === 'snapshots' && (
              <div className="kb-card p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <Camera className="w-4 h-4 text-indigo-500" />
                      {t.spaces.snapTitle}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">{t.spaces.snapDesc}</p>
                    {production && (
                      <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">
                        {zh ? '配置恢复仅影响快照内列出的对象，不会恢复数据库、PVC 卷数据、密钥或路由。' : 'Snapshots do not restore databases, PVC data, secrets, or routes.'}
                      </p>
                    )}
                  </div>
                  <button onClick={() => { setSnapForm({ label: '', note: '' }); setShowSnapModal(true); }} disabled={saving || (production && !canExecute)} className="kb-btn-primary text-xs">
                    <Camera className="w-4 h-4" />
                    {t.spaces.snapCreateBtn}
                  </button>
                </div>
                {snapMsg && (
                  <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 rounded-xl p-3">
                    {snapMsg}
                  </div>
                )}
                {production && tracksState === 'error' && (
                  <div role="alert" className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {zh
                        ? '暂时无法读取生产发布历史关联，为避免缺少关联版本记录而误恢复，已暂停配置恢复操作。'
                        : 'Could not verify production release-snapshot linkage. Snapshot restore is paused until release history loads.'}
                    </span>
                    <button
                      type="button"
                      onClick={() => activeSpace && loadWorkbench(activeSpace)}
                      className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      {zh ? '重试加载' : 'Retry'}
                    </button>
                  </div>
                )}
                {curSnapshots.length === 0 ? (
                  <div className={`text-xs py-8 text-center border border-dashed rounded-xl ${snapState === 'error' ? 'text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30' : 'text-slate-400 border-slate-200 dark:border-white/10'}`}>
                    {snapState === 'loading'
                      ? t.common.loading
                      : snapState === 'error'
                        ? (zh ? '无法读取配置快照列表。' : 'Snapshots unavailable.')
                        : t.common.empty}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10">
                    {(() => {
                      const snapRestoreGuard = prodSnapshotRestoreGuard(production, tracksState);
                      return curSnapshots.map((sn) => {
                      const linkedRel = curSpaceTracks
                        .flatMap((tr) => tr.releases || [])
                        .find((r) => r.prodPreSnapshotId === sn.id && r.prodStatus === 'deployed');
                      return (
                        <div key={sn.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <History className="w-3.5 h-3.5 text-indigo-500" />
                              <span className="font-semibold text-sm text-slate-900 dark:text-white kb-mono">{sn.label}</span>
                              {linkedRel && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono text-[10px]">
                                  {linkedRel.version} {zh ? '发布前' : 'pre-release'}
                                </span>
                              )}
                              <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/10 kb-mono text-slate-600 dark:text-zinc-300">
                                {sn.resourceCount} {zh ? '项配置' : 'objects'}{sn.resourceCount === 0 && (zh ? ' · 无法恢复' : ' · Restore unavailable')}
                              </span>
                            </div>
                            <div className="text-slate-400 dark:text-zinc-500 mt-1">
                              {zh ? '创建人 ' : 'By '}{formatMemberLabel(sn.createdBy, memberNames)} · {formatTime(sn.createdAt)}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() => {
                                if (snapRestoreGuard.blocked) return;
                                if (production) setProdChange({ action: 'restore', snapshotId: sn.id, releaseId: linkedRel?.id });
                                else handleRollback(sn.id);
                              }}
                              disabled={saving || sn.resourceCount < 1 || snapRestoreGuard.blocked || (!production && activeSpace.frozen)}
                              title={snapRestoreGuard.blocked ? (zh ? '请先成功加载发布历史关联后再执行配置恢复' : 'Load release linkage before restoring production snapshots') : undefined}
                              className="kb-btn-secondary py-1.5 px-3 text-xs"
                            >
                              <RotateCcw className="w-3.5 h-3.5 text-indigo-500" />
                              {production ? (canExecute ? (zh ? '预览配置恢复' : 'Review restore') : (zh ? '申请恢复' : 'Request restore')) : t.spaces.snapRollbackBtn}
                            </button>
                            {!production && (
                              <button
                                aria-label={t.common.delete}
                                onClick={async () => {
                                  if (!confirm(t.common.confirmDelete)) return;
                                  await api.deleteSpaceSnapshot(activeSpace.id, sn.id);
                                  loadWorkbench(activeSpace);
                                }}
                                className="p-1.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    });
                    })()}
                  </div>
                )}
              </div>
            )}

            {activeGov === 'requests' && (
              <div className="kb-card p-4">
                {curRequests.length === 0 ? (
                  <div className="text-xs text-slate-400 py-8 text-center space-y-2">
                    <p>
                      {reqState === 'loading'
                        ? t.common.loading
                        : reqState === 'error'
                          ? (zh ? '无法读取资源申请记录。' : 'Requests unavailable.')
                          : (zh ? '本空间暂无资源申请记录。' : t.common.empty)}
                    </p>
                    <a href="#/approvals" className="kb-text-link">{zh ? '前往审批中心查看全部申请 →' : 'Open Approvals →'}</a>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {curRequests.map((r) => (
                      <div key={r.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded-md kb-mono bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 uppercase">
                              {zh ? ({storage:'存储卷',route:'访问入口',quota:'调整配额',nodeport:'开放端口',release_prod:'生产发布',production_change:'生产变更'}[r.type]||r.type) : r.type}
                              {r.protocol ? `/${r.protocol}` : ''}
                            </span>
                            {r.riskTier && (
                              <span className="px-2 py-0.5 rounded-full kb-mono bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-zinc-300 uppercase">
                                {zh ? ({red:'人工审批',yellow:'临时授权',green:'自动审批'}[r.riskTier]||r.riskTier) : r.riskTier}
                              </span>
                            )}
                            <span className="font-medium text-slate-900 dark:text-zinc-100">
                              {r.trackName ? r.trackName+' · '+r.releaseVersion : [r.volumeName || r.serviceName || r.resourceName || r.id, r.size].filter(Boolean).join(' · ')}
                            </span>
                          </div>
                          <div className="text-slate-500 dark:text-zinc-400 mt-1">
                            {formatMemberLabel(r.username, memberNames)} · {r.reason} {r.accessUrl && <span className="kb-mono text-cyan-600 dark:text-cyan-400 ml-2">{r.accessUrl}</span>}
                          </div>
                        </div>
                        <span className="px-2.5 py-0.5 rounded-full kb-mono bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-zinc-200">
                          {zh ? ({approved:'已通过',rejected:'已驳回',pending:'待审批',expired:'已到期',executing:'执行中',failed:'执行失败'}[r.status]||r.status) : r.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeGov === 'audit' && (
              <div className="kb-card p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{zh ? '最近空间操作记录' : 'Recent Activity'}</h2>
                  {canExecute && (
                    <a href={`#/audit?space=${encodeURIComponent(activeSpace.id)}`} className="kb-text-link text-xs">
                      {zh ? '前往完整操作审计 →' : 'Full Audit Log →'}
                    </a>
                  )}
                </div>
                {curAudit.length === 0 ? (
                  <div className={`text-xs py-8 text-center ${auditState === 'error' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-400'}`}>
                    {auditState === 'loading'
                      ? t.common.loading
                      : auditState === 'error'
                        ? (zh ? '无法读取空间操作记录。' : 'Space audit unavailable.')
                        : t.common.empty}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                    {curAudit.map((ev) => (
                      <div key={ev.id} className="py-2.5 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <span
                            className={`px-2 py-0.5 rounded-md kb-mono font-semibold shrink-0 ${
                              ev.denied
                                ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : 'bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-zinc-300'
                            }`}
                          >
                            {ev.denied ? (zh?'已拦截':'Blocked') : zh ? ({create:'创建',delete:'删除',update:'更新',patch:'修改',restart:'滚动重启',restore:'恢复配置',scale:'调整副本'} as Record<string,string>)[ev.verb] || ev.verb : ev.verb.toUpperCase()}
                          </span>
                          <span className="text-slate-800 dark:text-zinc-200 shrink-0 font-medium">{formatMemberLabel(ev.username, memberNames)}</span>
                          <span className="kb-mono text-slate-500 dark:text-zinc-400 shrink-0">{ev.resource}</span>
                          {ev.detail && <span className="text-slate-400 truncate flex-1">{ev.detail}</span>}
                        </div>
                        <span className="kb-mono text-slate-400 shrink-0">{formatTime(ev.createdAt)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeGov === 'settings' && showSettingsSection && (() => {
              const envNormalized = environment.trim().toLowerCase();
              const isPresetEnv = !envNormalized || ENV_PRESETS.some((p) => p.key === envNormalized);
              const showCustomEnvInput = customEnvOpen || !isPresetEnv;
              const envIsProd = isProdEnvValue(environment);
              const b = computeTeamBudget(activeSpace.teamId, activeSpace.id);
              const guardrailItems: { key: keyof Pick<SpaceGuardrails, 'blockDirectPvc' | 'blockDirectExposure' | 'blockHostPath' | 'blockStatefulDelete'>; label: string; hint: string }[] = [
                {
                  key: 'blockDirectPvc',
                  label: t.spaces.guardPvc,
                  hint: zh ? '防止 AI 随意创建大额持久化存储卷，统一经资源申请审批。' : 'Require approval requests instead of direct PVC creation.',
                },
                {
                  key: 'blockDirectExposure',
                  label: t.spaces.guardExposure,
                  hint: zh ? '拦截未审批的 Gateway API 路由（HTTPRoute / TCPRoute）与 NodePort 暴露。' : 'Block unapproved Gateway API routes (HTTPRoute / TCPRoute) and NodePort services.',
                },
                {
                  key: 'blockHostPath',
                  label: t.spaces.guardHostPath,
                  hint: zh ? '禁止挂载宿主机文件系统目录，避免越权读写节点数据。' : 'Block hostPath volume mounts to protect cluster nodes.',
                },
                {
                  key: 'blockStatefulDelete',
                  label: t.spaces.guardStatefulDel,
                  hint: zh ? '保护有状态工作负载与数据盘，防止误删导致数据丢失。' : 'Prevent direct deletion of PVCs and StatefulSets.',
                },
              ];
              return (
                <form onSubmit={handleSaveSettings} className="space-y-4">
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
                    {/* Left Card: Environment & AI Guardrails */}
                    <section className="kb-card p-5 flex flex-col gap-5">
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-white/10">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                            <Shield className="w-4 h-4 text-indigo-500" />
                            {zh ? '环境定位与安全护栏' : 'Environment & Security Guardrails'}
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                            {zh ? '控制空间的环境属性、写入保护级别及 AI 代理操作边界。' : 'Control space protection level and AI agent operational guardrails.'}
                          </p>
                        </div>
                        <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                          production || envIsProd
                            ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-500/30'
                            : 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-500/30'
                        }`}>
                          {production || envIsProd ? (zh ? '生产保护' : 'Protected') : (zh ? '常规护栏' : 'Guarded')}
                        </span>
                      </div>

                      {canExecute && (
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <label className="kb-label !mb-0">{zh ? '环境标签' : 'Environment Label'}</label>
                            {environment.trim() && (
                              <span className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500">
                                {formatEnvLabel(environment, zh)} ({environment.trim()})
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() => { setEnvironment(''); setCustomEnvOpen(false); }}
                              className={`px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
                                !environment && !customEnvOpen
                                  ? 'bg-indigo-600 text-white border-indigo-600'
                                  : 'bg-slate-50 dark:bg-white/5 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-400'
                              }`}
                            >
                              {zh ? '跟随集群' : 'Follow cluster'}
                            </button>
                            {ENV_PRESETS.map((p) => (
                              <button
                                type="button"
                                key={p.key}
                                onClick={() => { setEnvironment(p.key); setCustomEnvOpen(false); }}
                                className={`px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
                                  envNormalized === p.key && !customEnvOpen
                                    ? isProdEnvValue(p.key)
                                      ? 'bg-rose-600 text-white border-rose-600'
                                      : 'bg-indigo-600 text-white border-indigo-600'
                                    : 'bg-slate-50 dark:bg-white/5 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-400'
                                }`}
                              >
                                {zh ? p.zh : p.en}
                              </button>
                            ))}
                            <button
                              type="button"
                              onClick={() => setCustomEnvOpen((v) => !v)}
                              className={`px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
                                showCustomEnvInput
                                  ? 'bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-200 border-indigo-400 dark:border-indigo-400/50'
                                  : 'bg-slate-50 dark:bg-white/5 text-slate-600 dark:text-zinc-300 border-dashed border-slate-300 dark:border-white/15 hover:border-indigo-400'
                              }`}
                            >
                              {zh ? '自定义' : 'Custom'}
                            </button>
                          </div>
                          {showCustomEnvInput && (
                            <input
                              className="kb-input !py-1.5 text-xs"
                              maxLength={24}
                              value={environment}
                              onChange={(e) => setEnvironment(e.target.value)}
                              placeholder={zh ? '输入自定义环境标签，如 联调、灰度、canary（留空跟随集群）' : 'Enter custom label, e.g. canary, sandbox'}
                            />
                          )}
                          <div className={`rounded-xl px-3 py-2 text-xs leading-relaxed border ${
                            production || envIsProd
                              ? 'bg-rose-50/70 dark:bg-rose-500/10 border-rose-200/80 dark:border-rose-500/25 text-rose-800 dark:text-rose-200'
                              : 'bg-slate-50/80 dark:bg-white/[0.03] border-slate-200/70 dark:border-white/10 text-slate-600 dark:text-zinc-300'
                          }`}>
                            {production || envIsProd
                              ? (zh ? '当前空间已启用生产保护：禁止 AI 直接写入任何资源，变更需走发布通道或受控审批；下方细粒度护栏同时作为兜底规则生效。' : 'Production protection active: direct AI writes are disabled and changes require release or controlled approval. Fine-grained guardrails below remain active as fallback.')
                              : (zh ? '常规护栏空间：环境标签可自由定义；标记为生产、关联生产发布目标或位于生产集群时将自动开启写入保护。' : 'Standard guarded space: customize labels freely. Production labels, prod release targets, and prod clusters automatically enforce write protection.')}
                          </div>
                        </div>
                      )}

                      <div className="space-y-2.5">
                        <div className="text-xs font-semibold text-slate-800 dark:text-zinc-200 flex items-center justify-between">
                          <span>{t.spaces.guardrailsTitle}</span>
                          <span className="text-[11px] font-normal text-slate-400 dark:text-zinc-500">
                            {zh ? '按项开关' : 'Per-rule toggle'}
                          </span>
                        </div>
                        <div className="space-y-2">
                          {guardrailItems.map((item) => {
                            const checked = !!editGuardrails[item.key];
                            return (
                              <label
                                key={item.key}
                                className="flex items-start justify-between gap-3 rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/40 dark:bg-white/[0.02] px-3.5 py-2.5 cursor-pointer hover:border-indigo-300/80 dark:hover:border-indigo-500/40 transition-colors"
                              >
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-slate-800 dark:text-zinc-100 leading-snug">{item.label}</div>
                                  <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-relaxed">{item.hint}</div>
                                </div>
                                <span className="relative inline-flex items-center shrink-0 mt-0.5">
                                  <input
                                    type="checkbox"
                                    className="sr-only peer"
                                    checked={checked}
                                    onChange={(e) => setEditGuardrails({ ...editGuardrails, [item.key]: e.target.checked })}
                                  />
                                  <span className="w-9 h-5 rounded-full bg-slate-200 dark:bg-zinc-700 peer-checked:bg-indigo-600 transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-4 after:h-4 after:rounded-full after:bg-white after:shadow-sm after:transition-transform peer-checked:after:translate-x-4" />
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </div>

                      <div className="mt-auto">
                        <WorkloadGuardrailsFields value={editGuardrails} saved={activeSpace.guardrails ?? editGuardrails} lang={lang} onChange={setEditGuardrails} />
                      </div>
                    </section>

                    {/* Right Card: Resource Quota & Registry Binding */}
                    <section className="kb-card p-5 flex flex-col gap-5">
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-white/10">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                            <SlidersHorizontal className="w-4 h-4 text-indigo-500" />
                            {zh ? '资源配额与镜像绑定' : 'Resource Quota & Registry'}
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                            {zh ? '限制该命名空间可申请的计算与存储上限，防止单个空间耗尽团队预算。' : 'Cap compute and storage usage in this namespace within team budget.'}
                          </p>
                        </div>
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/10 text-[11px] kb-mono text-slate-600 dark:text-zinc-300 shrink-0">
                          ns/{activeSpace.namespace}
                        </span>
                      </div>

                      <div className="space-y-3">
                        {b.hasAnyBudget && (
                          <div className="rounded-xl bg-indigo-50/70 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 px-3.5 py-2.5 space-y-1.5">
                            <div className="text-xs font-semibold text-indigo-900 dark:text-indigo-200">
                              {teamDisplayName(b.team?.name, activeSpace.teamId)} · {zh ? '本空间可分配上限（含当前空间）' : 'Available team budget (incl. this space)'}
                            </div>
                            <div className="flex flex-wrap gap-2 text-xs kb-mono text-indigo-800 dark:text-indigo-300">
                              {b.limCPU > 0 && <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-indigo-950/50 border border-indigo-200/60 dark:border-indigo-500/30">CPU {fmtNum(b.remCPU)}{zh ? ' 核' : 'c'}</span>}
                              {b.limMem > 0 && <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-indigo-950/50 border border-indigo-200/60 dark:border-indigo-500/30">{zh ? '内存' : 'Mem'} {fmtNum(b.remMem)}Gi</span>}
                              {b.limStorage > 0 && <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-indigo-950/50 border border-indigo-200/60 dark:border-indigo-500/30">{zh ? '存储' : 'Storage'} {fmtNum(b.remStorage)}Gi</span>}
                              {b.limPods > 0 && <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-indigo-950/50 border border-indigo-200/60 dark:border-indigo-500/30">{zh ? '实例' : 'Pods'} {b.remPods}</span>}
                            </div>
                          </div>
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div className="rounded-xl border border-slate-200/70 dark:border-white/10 bg-slate-50/40 dark:bg-white/[0.02] p-3">
                            <label className="kb-label !mb-1.5">{t.spaces.fieldQuotaCpu}{b.limCPU > 0 ? ' *' : ''}</label>
                            <input required={b.limCPU > 0} value={editQuota.cpuLimit} onChange={(e) => setEditQuota({ ...editQuota, cpuLimit: e.target.value })} placeholder={zh ? '如 4 或 500m' : 'e.g. 4 or 500m'} className="kb-input kb-mono" />
                            <p className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1">{zh ? '对应 ResourceQuota limits.cpu' : 'Maps to ResourceQuota limits.cpu'}</p>
                          </div>
                          <div className="rounded-xl border border-slate-200/70 dark:border-white/10 bg-slate-50/40 dark:bg-white/[0.02] p-3">
                            <label className="kb-label !mb-1.5">{t.spaces.fieldQuotaMem}{b.limMem > 0 ? ' *' : ''}</label>
                            <input required={b.limMem > 0} value={editQuota.memoryLimit} onChange={(e) => setEditQuota({ ...editQuota, memoryLimit: e.target.value })} placeholder="e.g. 4Gi" className="kb-input kb-mono" />
                            <p className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1">{zh ? '对应 ResourceQuota limits.memory' : 'Maps to ResourceQuota limits.memory'}</p>
                          </div>
                          <div className="rounded-xl border border-slate-200/70 dark:border-white/10 bg-slate-50/40 dark:bg-white/[0.02] p-3">
                            <label className="kb-label !mb-1.5">{t.spaces.fieldQuotaStorage}{b.limStorage > 0 ? ' *' : ''}</label>
                            <input required={b.limStorage > 0} value={editQuota.storageLimit} onChange={(e) => setEditQuota({ ...editQuota, storageLimit: e.target.value })} placeholder="e.g. 100Gi" className="kb-input kb-mono" />
                            <p className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1">{zh ? '对应持久化存储申请总容量' : 'Total PVC storage capacity cap'}</p>
                          </div>
                          <div className="rounded-xl border border-slate-200/70 dark:border-white/10 bg-slate-50/40 dark:bg-white/[0.02] p-3">
                            <label className="kb-label !mb-1.5">{t.spaces.fieldQuotaPods}{b.limPods > 0 ? ' *' : ''}</label>
                            <input required={b.limPods > 0} min={b.limPods > 0 ? 1 : 0} type="number" value={editQuota.maxPods} onChange={(e) => setEditQuota({ ...editQuota, maxPods: Number(e.target.value) })} placeholder="20" className="kb-input kb-mono" />
                            <p className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1">{zh ? '命名空间内允许运行的 Pod 总数' : 'Maximum concurrent Pods allowed'}</p>
                          </div>
                        </div>
                      </div>

                      <div className="pt-4 border-t border-slate-100 dark:border-white/10 space-y-3">
                        <div>
                          <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                            <GitBranch className="w-3.5 h-3.5 text-indigo-500" />
                            {zh ? '源码与镜像（可选）' : 'Source & Registry (optional)'}
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1">
                            {zh
                              ? '已有镜像可直接跳过。源码先经构建再推镜像：集群内构建由集群推送，外部构建由 CI 或本地推送。'
                              : 'Skip if deploying an existing image. In-cluster builds push from the cluster; external builds push from CI or locally.'}
                          </p>
                        </div>

                        {canExecute && (
                          <div className="space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className="kb-label !mb-0 flex items-center gap-1.5">
                                <GitBranch className="w-3.5 h-3.5 text-indigo-500" />
                                {zh ? '1. 源码仓库（留空跳过或解绑）' : '1. Source repository (leave blank to skip or unbind)'}
                              </label>
                              <a href="#/pools/registries?section=source" className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline shrink-0">
                                {zh ? '管理仓库连接 →' : 'Manage repositories →'}
                              </a>
                            </div>
                            {editSourceRepos.length > 0 && (
                              <select
                                aria-label={zh ? '从本团队已登记仓库选用' : 'Pick a team source repository'}
                                value={editSourcePresetId}
                                onChange={(e) => {
                                  const id = e.target.value;
                                  setEditSourcePresetId(id);
                                  const preset = editSourceRepos.find((r) => r.id === id);
                                  if (preset) {
                                    const next = applySourceRepoPresetSelection(preset, {
                                      sourceRef: editSourceRef,
                                      sourceBranch: editSourceBranch,
                                    });
                                    setEditSourceRef(next.sourceRef);
                                    setEditSourceBranch(next.sourceBranch);
                                    setEditSourcePresetOrigin(next.origin);
                                    setEditSourceRepoDirty(true);
                                  } else {
                                    const cleared = clearSourceRepoPresetSelection(
                                      { sourceRef: editSourceRef, sourceBranch: editSourceBranch },
                                      editSourcePresetOrigin
                                    );
                                    setEditSourcePresetOrigin(cleared.origin);
                                    if (cleared.cleared) {
                                      setEditSourceRef(cleared.sourceRef);
                                      setEditSourceBranch(cleared.sourceBranch);
                                      setEditSourceRepoDirty(true);
                                    }
                                  }
                                }}
                                className="kb-input text-xs"
                              >
                                <option value="">{zh ? '从本团队已登记仓库选用（可选）' : 'Pick a team repository (optional)'}</option>
                                {editSourceRepos.map((sr) => (
                                  <option key={sr.id} value={sr.id}>
                                    {sr.name}{sr.branch ? ` (${sr.branch})` : ''}
                                  </option>
                                ))}
                              </select>
                            )}
                            {editSourceRepoState === 'error' && (
                              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                                {zh ? '团队源码仓库列表暂不可用，可直接在下方手填 HTTPS 地址。' : 'Team source repositories unavailable; you can still enter an HTTPS URL below.'}
                              </p>
                            )}
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <input
                                value={editSourceRef}
                                onChange={(e) => { setEditSourcePresetId(''); setEditSourcePresetOrigin(null); setEditSourceRef(e.target.value); setEditSourceRepoDirty(true); }}
                                className="kb-input kb-mono sm:col-span-2 text-xs"
                                placeholder="https://github.com/org/repo.git"
                              />
                              <input
                                value={editSourceBranch}
                                onChange={(e) => { setEditSourceBranch(e.target.value); setEditSourceRepoDirty(true); }}
                                disabled={!editSourceRef.trim()}
                                className="kb-input kb-mono text-xs"
                                placeholder={zh ? '分支（如 main）' : 'Branch (e.g. main)'}
                              />
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                              {zh
                                ? '仅绑定已有 HTTPS Git 链接（勿含凭据、查询参数或 # 片段），平台不托管也不预检仓库；供空间 Skill 与源码构建预填。'
                                : 'Binds an existing HTTPS Git URL (no credentials, query, or # fragment); not hosted or pre-verified. Prefills space Skill and source builds.'}
                            </p>
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="kb-label !mb-0 flex items-center gap-1.5">
                              <Box className="w-3.5 h-3.5 text-indigo-500" />
                              {canExecute ? (zh ? '2. 镜像仓库（可选）' : '2. Container registry (optional)') : t.spaces.fieldRegistry}
                            </label>
                            {canExecute && (
                              <a href="#/pools/registries" className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline shrink-0">
                                {zh ? '管理仓库连接 →' : 'Manage repositories →'}
                              </a>
                            )}
                          </div>
                          {(() => {
                            const regState = classifySpaceRegistryBinding(editRegistryId, registries);
                            return (
                              <>
                                <select
                                  value={editRegistryId}
                                  onChange={(e) => {
                                    setEditRegistryId(e.target.value);
                                    setEditRegistryDirty(true);
                                  }}
                                  className="kb-input"
                                >
                                  <option value="">{zh ? '暂不绑定（跳过）' : 'None (skip)'}</option>
                                  {regState === 'stale' && editRegistryId && (
                                    <option value={editRegistryId} disabled>
                                      {zh ? `当前绑定已失效或不可见 (${editRegistryId})` : `Unavailable binding (${editRegistryId})`}
                                    </option>
                                  )}
                                  {registries.map((r) => (
                                    <option key={r.id} value={r.id}>
                                      {r.name} ({r.url}){r.isDefault ? (zh ? ' · 默认' : ' · Default') : ''}
                                    </option>
                                  ))}
                                </select>
                                {regState === 'stale' && (
                                  <p role="alert" className="text-[11px] text-amber-700 dark:text-amber-300">
                                    {zh
                                      ? '当前绑定的镜像仓库已失效或不可见，请重新选择有效仓库或改为「暂不绑定（跳过）」；不修改此项时仍可保存其他设置。'
                                      : 'Bound registry is missing or unavailable. Pick a valid registry or select None (skip); unrelated settings can still be saved.'}
                                  </p>
                                )}
                              </>
                            );
                          })()}
                          <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                            {zh ? '空间级绑定：作为本空间的镜像推送目标与私有镜像拉取凭据。' : 'Space-scoped binding: image push target and private pull credentials for this space.'}
                          </p>
                        </div>
                      </div>

                      <div className="mt-auto pt-3.5 border-t border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-zinc-400">
                        <span>
                          {zh ? '所属集群：' : 'Cluster: '}
                          <span className="kb-mono text-slate-700 dark:text-zinc-200">{activeSpace.clusterName || activeSpace.clusterId}</span>
                        </span>
                        <span>
                          {zh ? '空间状态：' : 'Status: '}
                          <span className={
                            activeSpace.sleeping || activeSpace.frozen
                              ? 'text-sky-600 dark:text-sky-300 font-medium'
                              : workloadState === 'error'
                                ? 'text-amber-600 dark:text-amber-400 font-medium'
                                : workloadState === 'loading'
                                  ? 'text-slate-500 dark:text-zinc-400 font-medium'
                                  : 'text-emerald-600 dark:text-emerald-400 font-medium'
                          }>
                            {activeSpace.sleeping
                              ? t.spaces.sleepingBadge
                              : activeSpace.frozen
                                ? t.spaces.frozenBadge
                                : workloadState === 'error'
                                  ? (zh ? '实时状态未获取' : 'Status unavailable')
                                  : workloadState === 'loading'
                                    ? (zh ? '读取中…' : 'Loading…')
                                    : (zh ? '运行中' : 'Active')}
                          </span>
                        </span>
                      </div>
                    </section>
                  </div>

                  {/* Full-Width Unified Save Action Bar */}
                  <div className="kb-card px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                      <ShieldCheck className="w-4 h-4 text-indigo-500 shrink-0" />
                      <span>
                        {zh
                          ? '保存后将立即同步至 Kubernetes ResourceQuota 与平台护栏策略。'
                          : 'Changes sync immediately to Kubernetes ResourceQuota and platform guardrails.'}
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      {settingsSaved && (
                        <span className="inline-flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {t.spaces.savedSuccess}
                        </span>
                      )}
                      <button type="submit" disabled={saving} className="kb-btn-primary">
                        {t.spaces.saveSettings}
                      </button>
                    </div>
                  </div>
                </form>
              );
            })()}
          </div>
        )}

        {/* Tier-2 Space Plugin Tab */}
        {spaceTab.startsWith('plugin:') && (() => {
          const pl = spacePlugins.find((p) => `plugin:${p.id}` === spaceTab);
          if (!pl) return null;
          return (
            <div className="kb-card p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{pl.displayName}</h3>
                <span className="px-2 py-0.5 text-xs kb-mono rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">{pl.type}</span>
              </div>
              <iframe
                title={pl.displayName}
                src={`${pl.endpoint}?spaceId=${encodeURIComponent(activeSpace.id)}&namespace=${encodeURIComponent(activeSpace.namespace)}`}
                sandbox="allow-scripts allow-forms allow-downloads"
                referrerPolicy="no-referrer"
                className="w-full h-[480px] border border-slate-200 dark:border-white/10 rounded-xl"
              />
            </div>
          );
        })()}

        {/* Installed Market Extension Space Tab (Sandboxed K8s Service Reverse Proxy) */}
        {spaceTab.startsWith('market-ext:') && (() => {
          const [, instId, rawIdx] = spaceTab.split(':');
          const idx = Number(rawIdx);
          const inst = marketInstalls.find((m) => m.id === instId && m.spaceId === activeSpace.id && m.extensionEnabled);
          if (!inst || Number.isNaN(idx)) return null;
          return <MarketExtensionFrame install={inst} pageIdx={idx} heightClass="h-[560px]" />;
        })()}

        {/* One-Click Diagnostics Modal */}
        {diagReport && (
          <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/15 rounded-2xl w-full max-w-3xl max-h-[85vh] overflow-y-auto p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <Stethoscope className="w-5 h-5 text-cyan-500" />
                  {t.spaces.diagTitle}
                </h3>
                <button onClick={() => setDiagReport(null)} className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              </div>
              {(() => {
                const modalDiag = summarizeSpaceDiagnosis(diagReport, diagWorkloads, workloadState === 'error', zh);
                return (
                  <div
                    className={`p-3 rounded-xl text-xs font-medium flex items-center gap-2 ${
                      modalDiag.tone === 'warning'
                        ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        : modalDiag.tone === 'neutral'
                          ? 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300'
                          : 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {modalDiag.tone === 'warning' ? (
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                    ) : modalDiag.tone === 'neutral' ? (
                      <Stethoscope className="w-4 h-4 shrink-0" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                    )}
                    <span>{modalDiag.text}</span>
                  </div>
                );
              })()}
              {diagReport.hints.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">{zh?'排查提示':'Diagnostic hints'}</div>
                  {diagReport.hints.map((h, i) => (
                    <div key={i} className="text-xs text-slate-600 dark:text-zinc-300 bg-slate-50 dark:bg-zinc-950 p-2.5 rounded-lg border border-slate-200/70 dark:border-white/10">
                      • {h}
                    </div>
                  ))}
                </div>
              )}
              {diagReport.unhealthyPods.map((p) => (
                <div key={p.podName} className="rounded-xl border border-rose-200 dark:border-rose-500/30 p-3 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="kb-mono font-semibold text-slate-900 dark:text-white">{p.podName}</span>
                    <span className="px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 kb-mono">
                      {p.issue} (restarts: {p.restartCount})
                    </span>
                  </div>
                  {p.message && <div className="text-xs text-slate-500 dark:text-zinc-400">{p.message}</div>}
                  {p.recentLogs && (
                    <pre className="p-2.5 bg-slate-950 text-zinc-200 rounded-lg text-[11px] kb-mono max-h-40 overflow-auto whitespace-pre-wrap">
                      {p.recentLogs}
                    </pre>
                  )}
                </div>
              ))}
              {diagReport.services && diagReport.services.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">{zh?'服务':'Services'} ({diagReport.services.length})</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {diagReport.services.map((sv) => (
                      <div key={sv.serviceName} className="flex items-center justify-between px-3 py-2 rounded-xl border border-slate-200/80 dark:border-white/10 text-xs">
                        <span className="kb-mono font-medium text-slate-800 dark:text-zinc-200">{sv.serviceName} ({sv.type})</span>
                        <span className={`px-2 py-0.5 rounded-full kb-mono text-[10px] ${sv.healthy ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'}`}>
                          {sv.readyCount} endpoints
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {diagReport.warningEvents && diagReport.warningEvents.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">{zh?'告警事件':'Warning events'} ({diagReport.warningEvents.length})</div>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {diagReport.warningEvents.map((ev, idx) => (
                      <div key={idx} className="p-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-400/20 text-xs space-y-0.5">
                        <div className="flex items-center justify-between gap-2 kb-mono text-[11px]">
                          <span className="font-semibold text-amber-900 dark:text-amber-200">{ev.object} · {ev.reason}</span>
                          <span className="text-amber-600 dark:text-amber-400">×{ev.count}</span>
                        </div>
                        <div className="text-slate-600 dark:text-zinc-300 break-words">{ev.message}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {prodChange && <ProductionReview space={activeSpace} change={prodChange} canExecute={canExecute} onClose={()=>setProdChange(undefined)}
          onDone={requested=>prodChangeStarted(requested, prodChange)}/>}

        {yamlModal && (
          <ResourceYamlModal
            space={activeSpace}
            mode={yamlModal.mode}
            initialKind={yamlModal.kind}
            initialName={yamlModal.name}
            defaultTemplate={yamlModal.defaultTemplate}
            workloadTargets={hpaTargets}
            production={production}
            canExecute={canExecute}
            onClose={() => setYamlModal(null)}
            onApplied={(msg) => {
              setYamlModal(null);
              setProdNoticeRequested(false);
              setProdNotice(msg);
              loadWorkbench(activeSpace);
              onRefreshGlobal();
            }}
            onRequestProdChange={(change) => {
              setYamlModal(null);
              setProdChange(change);
            }}
          />
        )}

        {/* Create Snapshot Modal */}
        {showSnapModal && (
          <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4">
            <form onSubmit={handleCreateSnapshot} className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/15 rounded-2xl w-full max-w-md p-5 space-y-3.5 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.spaces.snapCreateBtn}</h3>
                <button type="button" onClick={() => setShowSnapModal(false)} className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"><X className="w-4 h-4" /></button>
              </div>
              <div>
                <label className="kb-label">{zh ? '快照标签（留空自动按时间生成）' : 'Snapshot label (auto if blank)'}</label>
                <input value={snapForm.label} onChange={(e) => setSnapForm({ ...snapForm, label: e.target.value })} className="kb-input kb-mono" placeholder="v1-release-baseline" />
              </div>
              <div>
                <label className="kb-label">{zh ? '备注说明' : 'Note'}</label>
                <input value={snapForm.note} onChange={(e) => setSnapForm({ ...snapForm, note: e.target.value })} className="kb-input" placeholder={zh ? '上线前稳定版本备份' : 'Pre-release baseline'} />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowSnapModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
                <button type="submit" disabled={saving} className="kb-btn-primary">{t.spaces.snapCreateBtn}</button>
              </div>
            </form>
          </div>
        )}

        {/* Logs Modal */}
        {logTarget && (
          <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget) setLogTarget(null); }}>
            <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-4xl max-h-[82vh] flex flex-col overflow-hidden shadow-2xl">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-2 kb-mono min-w-0">
                  <FileText className="w-4 h-4 text-indigo-500 shrink-0" />
                  <span className="truncate">{logTarget.title}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {logTarget.podCandidates.length > 1 && (
                    <select
                      aria-label={zh ? '切换实例 Pod' : 'Select Pod'}
                      value={logTarget.podName}
                      onChange={(e) => void fetchPodLogs(e.target.value, logTarget.podCandidates)}
                      className="kb-input !w-auto !py-1 !text-xs kb-mono max-w-[240px]"
                    >
                      {logTarget.podCandidates.map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  )}
                  {logTarget.podName && !logTarget.isBuild && (
                    <button
                      type="button"
                      disabled={logTarget.loading}
                      onClick={() => void fetchPodLogs(logTarget.podName, logTarget.podCandidates)}
                      className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                    >
                      <RefreshCw size={13} className={logTarget.loading ? 'animate-spin' : ''} />
                      {t.common.refresh}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={logTarget.loading || !logTarget.logs}
                    onClick={() => {
                      navigator.clipboard?.writeText(logTarget.logs).then(() => {
                        setLogCopied(true);
                        setTimeout(() => setLogCopied(false), 1800);
                      }).catch(() => {});
                    }}
                    className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                  >
                    {logCopied ? t.common.copied : t.common.copy}
                  </button>
                  <button aria-label={t.common.close} onClick={() => setLogTarget(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <pre className="p-4 text-xs kb-mono bg-slate-950 text-zinc-100 overflow-auto flex-1 whitespace-pre-wrap">
                {logTarget.loading ? t.common.loading : logTarget.logs}
              </pre>
            </div>
          </div>
        )}

        {/* Vault Secret Modal (Multi-Key + .env Bulk Paste) */}
        {showVaultModal && (
          <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <form onSubmit={handleSaveVault} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg max-h-[88vh] overflow-y-auto p-5 space-y-3.5">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.spaces.vaultAddBtn}</h3>
                <button type="button" onClick={() => setShowVaultModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
              </div>
              {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 rounded-lg p-2">{errMsg}</div>}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="kb-label">{t.spaces.vaultSecretName}</label>
                  <input required value={vaultForm.name} onChange={(e) => setVaultForm({ ...vaultForm, name: e.target.value })} className="kb-input kb-mono" placeholder="app-secrets" />
                </div>
                <div>
                  <label className="kb-label">{t.spaces.fieldDesc}</label>
                  <input value={vaultForm.description} onChange={(e) => setVaultForm({ ...vaultForm, description: e.target.value })} className="kb-input" placeholder={lang === 'zh' ? '数据库与大模型密钥' : 'DB & LLM credentials'} />
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="kb-label mb-0">{lang === 'zh' ? '密钥键值对（支持多行）' : 'Key / Value Pairs'}</label>
                  <button
                    type="button"
                    onClick={() => setVaultForm({ ...vaultForm, entries: [...vaultForm.entries, { key: '', value: '' }] })}
                    className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    + {lang === 'zh' ? '添加字段' : 'Add Key'}
                  </button>
                </div>
                {vaultForm.entries.map((row, idx) => (
                  <div key={idx} className="grid grid-cols-[1fr_1fr_auto] gap-2 items-center">
                    <input
                      value={row.key}
                      onChange={(e) => {
                        const next = [...vaultForm.entries];
                        next[idx] = { ...next[idx], key: e.target.value };
                        setVaultForm({ ...vaultForm, entries: next });
                      }}
                      className="kb-input kb-mono text-xs"
                      placeholder="OPENAI_API_KEY"
                    />
                    <input
                      type="password"
                      value={row.value}
                      onChange={(e) => {
                        const next = [...vaultForm.entries];
                        next[idx] = { ...next[idx], value: e.target.value };
                        setVaultForm({ ...vaultForm, entries: next });
                      }}
                      className="kb-input kb-mono text-xs"
                      placeholder="sk-..."
                    />
                    {vaultForm.entries.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setVaultForm({ ...vaultForm, entries: vaultForm.entries.filter((_, i) => i !== idx) })}
                        className="p-1.5 text-slate-400 hover:text-rose-500 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '或批量粘贴 .env（每行 KEY=VALUE，可选）' : 'Or Bulk Paste .env (KEY=VALUE per line, optional)'}</label>
                <textarea
                  rows={3}
                  value={vaultForm.envPaste}
                  onChange={(e) => setVaultForm({ ...vaultForm, envPaste: e.target.value })}
                  className="kb-input kb-mono text-xs"
                  placeholder={'DATABASE_URL=postgres://...\nOPENAI_API_KEY=sk-...'}
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowVaultModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
                <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.save}</button>
              </div>
            </form>
          </div>
        )}

        {/* Source Build Modal */}
        {showBuildModal && (
          <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <form onSubmit={handleTriggerBuild} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.spaces.buildCreateBtn}</h3>
                <button type="button" onClick={() => setShowBuildModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
              </div>
              {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 rounded-lg p-2">{errMsg}</div>}
              <div>
                <label className="kb-label">{zh ? '应用名称' : 'App Name'}</label>
                <input required value={buildForm.appName} onChange={(e) => setBuildForm({ ...buildForm, appName: e.target.value })} className="kb-input kb-mono" placeholder="order-api" />
              </div>
              <div>
                <label className="kb-label">Git URL</label>
                <input
                  required
                  value={buildForm.gitUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    const boundUrl = activeSpace ? safeSourceRepoRef(activeSpace.sourceRef) : '';
                    const boundBranch = boundUrl && activeSpace ? safeSourceRepoBranch(activeSpace.sourceBranch) : '';
                    const nextRef = resolveBuildGitRefOnUrlChange({
                      nextUrl,
                      currentRef: buildForm.gitRef,
                      boundUrl,
                      boundBranch,
                      branchManuallyEdited: buildBranchManual,
                    });
                    setBuildForm({ ...buildForm, gitUrl: nextUrl, gitRef: nextRef });
                  }}
                  className="kb-input kb-mono"
                  placeholder="https://github.com/org/repo.git"
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="kb-label">{zh ? '分支或引用' : 'Branch / Ref'}</label>
                  <input
                    value={buildForm.gitRef}
                    onChange={(e) => {
                      setBuildBranchManual(true);
                      setBuildForm({ ...buildForm, gitRef: e.target.value });
                    }}
                    className="kb-input kb-mono"
                  />
                </div>
                <div>
                  <label className="kb-label">Dockerfile</label>
                  <input value={buildForm.dockerfilePath} onChange={(e) => setBuildForm({ ...buildForm, dockerfilePath: e.target.value })} className="kb-input kb-mono" />
                </div>
              </div>
              <div>
                <label className="kb-label">{zh ? '目标镜像（已绑定镜像仓库时可选）' : 'Target Image (optional if Registry bound)'}</label>
                <input value={buildForm.targetImage} onChange={(e) => setBuildForm({ ...buildForm, targetImage: e.target.value })} className="kb-input kb-mono" placeholder="registry.example.com/ai/order-api:v1" />
              </div>
              {(() => {
                const buildTarget = resolveBuildTargetSummary(activeSpace, registries, buildForm, zh);
                return (
                  <div
                    className={`rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${
                      buildTarget.tone === 'warn'
                        ? 'bg-amber-50 dark:bg-amber-500/10 border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-200'
                        : 'bg-slate-50 dark:bg-white/[0.03] border-slate-200/80 dark:border-white/10 text-slate-600 dark:text-zinc-300'
                    }`}
                  >
                    <div className="font-medium text-slate-800 dark:text-zinc-100">
                      {zh ? '构建推送说明' : 'Build push target'} · {buildTarget.pushActor}
                    </div>
                    <p className="mt-0.5 break-all">{buildTarget.detail}</p>
                  </div>
                );
              })()}
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowBuildModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
                <button type="submit" disabled={saving} className="kb-btn-primary">{t.spaces.buildCreateBtn}</button>
              </div>
            </form>
          </div>
        )}

        {/* Proactive Volume Modal */}
        {showVolModal && (
          <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <form onSubmit={handleAllocateVol} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.spaces.volModalTitle}</h3>
                <button type="button" onClick={() => setShowVolModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400">{t.spaces.volModalDesc}</p>
              {errMsg && <div className="text-xs text-rose-600 bg-rose-50 rounded-lg p-2">{errMsg}</div>}
              <div>
                <label className="kb-label">{t.spaces.volClaimName}</label>
                <input required value={volClaim} onChange={(e) => setVolClaim(e.target.value)} className="kb-input kb-mono" placeholder="pg-data" />
              </div>
              <div>
                <label className="kb-label">{t.spaces.volSize}</label>
                <input required value={volSize} onChange={(e) => setVolSize(e.target.value)} className="kb-input kb-mono" />
              </div>
              <div className="space-y-2 text-xs text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" checked={volMode === 'dynamic'} onChange={() => setVolMode('dynamic')} />
                  {t.spaces.volModeDynamic}
                </label>
                {volMode === 'dynamic' && (
                  <select value={volSC} onChange={(e) => setVolSC(e.target.value)} className="kb-input">
                    {storageClasses.map((sc) => <option key={sc} value={sc}>{sc}</option>)}
                  </select>
                )}
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" checked={volMode === 'static'} onChange={() => setVolMode('static')} />
                  {t.spaces.volModeStatic} ({staticPVs.length})
                </label>
                {volMode === 'static' && (
                  <select value={volStaticPV} onChange={(e) => setVolStaticPV(e.target.value)} className="kb-input">
                    {staticPVs.length === 0 ? <option value="">{t.approvals.noStaticPvs}</option> : staticPVs.map((pv) => <option key={pv.name} value={pv.name}>{pv.name} ({pv.capacity})</option>)}
                  </select>
                )}
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowVolModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
                <button type="submit" disabled={saving || (volMode === 'static' && !volStaticPV)} className="kb-btn-primary">{t.spaces.volSubmit}</button>
              </div>
            </form>
          </div>
        )}
      </motion.div>
    );
  }

  // --- Spaces Horizontal List View ---
  const allFilteredSpacesCount = searchFilteredSpaces.length;
  const prodSpacesCount = searchFilteredSpaces.filter((s) => isProduction(s)).length;
  const sandboxSpacesCount = allFilteredSpacesCount - prodSpacesCount;
  const hasSpaceFilters = Boolean(envFilter || teamFilter || spaceSearch.trim());
  const resetSpaceFilters = () => {
    setEnvFilter('');
    setTeamFilter('');
    setSpaceSearch('');
    setSpacePage(1);
    if (!activeSpace && window.location.hash.startsWith('#/spaces?')) {
      window.location.hash = '#/spaces';
    }
  };

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-4">
      {/* Clean Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">{t.spaces.title}</h1>
        <div className="flex items-center gap-2">
          <button onClick={loadSpaces} className="kb-btn-secondary py-1.5 px-3 text-xs">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
          {(spaces.length > 0 || hasSpaceFilters) && (
            <button onClick={openCreate} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.spaces.createBtn}
            </button>
          )}
        </div>
      </div>

      {/* Compact Single-Row Filter Bar */}
      {!spaceError && !(loading && spaces.length === 0) && (spaces.length > 0 || hasSpaceFilters) && (
        <div className="kb-card px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs">
          <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-zinc-800/90 p-0.5">
            {(
              [
                { id: '', label: `${zh ? '全部' : 'All'} (${allFilteredSpacesCount})` },
                { id: '__nonprod__', label: `${zh ? '开发/测试' : 'Dev/Test'} (${sandboxSpacesCount})` },
                { id: '__prod__', label: `${zh ? '生产保护' : 'Prod'} (${prodSpacesCount})` },
              ] as const
            ).map((item) => {
              const active = envFilter === item.id;
              return (
                <button
                  key={item.id || 'all'}
                  type="button"
                  onClick={() => { setEnvFilter(item.id); setSpacePage(1); }}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(canExecute || teams.length > 1) && (
              <select aria-label={t.spaces.filterTeam} value={teamFilter} onChange={(e) => { setTeamFilter(e.target.value); setSpacePage(1); }} className="kb-input !w-auto min-w-[124px] py-1 text-xs">
                <option value="">{zh ? '全部团队' : 'All teams'}</option>
                {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
              </select>
            )}
            {availableEnvs.length > 0 && (
              <select aria-label={zh ? '环境筛选' : 'Filter environment'} value={envFilter} onChange={(e) => { setEnvFilter(e.target.value); setSpacePage(1); }} className="kb-input !w-auto min-w-[108px] py-1 text-xs">
                <option value="">{zh ? '全部环境' : 'All envs'}</option>
                <option value="__nonprod__">{zh ? '开发/测试' : 'Dev/Test'}</option>
                <option value="__prod__">{zh ? '生产保护' : 'Prod'}</option>
                {availableEnvs.map((ev) => (
                  <option key={ev} value={ev}>{formatEnvLabel(ev, zh)}</option>
                ))}
              </select>
            )}
            <div className="relative">
              <Search size={14} className="text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={spaceSearch}
                onChange={e => { setSpaceSearch(e.target.value); setSpacePage(1); }}
                aria-label={zh ? '查找项目空间' : 'Find a space'}
                placeholder={zh ? '搜名称、命名空间或负责人…' : 'Search space or namespace…'}
                className="kb-input !pl-8 !py-1 !w-52 text-xs"
              />
            </div>
            {hasSpaceFilters && (
              <button
                type="button"
                onClick={resetSpaceFilters}
                className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                {zh ? '重置' : 'Reset'}
              </button>
            )}
          </div>
        </div>
      )}

      {loading && spaces.length === 0 ? (
        <div className="text-sm text-slate-400 py-12 text-center">{t.common.loading}</div>
      ) : spaceError ? (
        <div role="alert" className="kb-card p-5 space-y-3"><p>{spaceError}</p><button className="kb-btn-secondary" onClick={loadSpaces}>{t.common.refresh}</button></div>
      ) : spaces.length === 0 ? (
        <div className="kb-card p-10 text-center space-y-3">
          <Layers className="w-8 h-8 text-slate-300 dark:text-zinc-700 mx-auto" />
          <p className="text-sm text-slate-600 dark:text-zinc-300 max-w-md mx-auto">
            {hasSpaceFilters ? (zh ? '当前筛选条件下暂无匹配的项目空间。' : 'No spaces match the current filters.') : t.spaces.noSpaces}
          </p>
          <div className="flex flex-wrap justify-center gap-2.5 pt-1">
            {hasSpaceFilters && (
              <button type="button" onClick={resetSpaceFilters} className="kb-btn-secondary">
                {zh ? '重置筛选' : 'Reset filters'}
              </button>
            )}
            <button onClick={openCreate} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.spaces.createBtn}
            </button>
          </div>
        </div>
      ) : !visibleSpaces.length ? (
        <div className="kb-card p-8 text-center text-sm text-slate-500">
          {zh ? '没有匹配的空间。' : 'No matching spaces.'}{' '}
          <button type="button" className="kb-text-link" onClick={resetSpaceFilters}>
            {zh ? '清空筛选' : 'Clear filters'}
          </button>
        </div>
      ) : (
        <section className="kb-card kb-space-list">
          {visibleSpaces.length > 0 && (
            <div className="kb-space-cols" aria-hidden="true">
              <span>{zh ? '空间 / 命名空间' : 'Space & Namespace'}</span>
              <span>{zh ? '团队 / 负责人' : 'Team & Owner'}</span>
              <span>{zh ? '运行状态 / 护栏' : 'Runtime & Guardrails'}</span>
              <span>{zh ? '配额与实时占用' : 'Quota & Usage'}</span>
              <span className="text-right">{zh ? '操作' : 'Actions'}</span>
            </div>
          )}
          {pagedSpaces.map(sp=>{
            const prod=isProduction(sp);
            const controlled=sp.strictGuardrails || sp.guardrails?.restrictEgress || sp.guardrails?.restrictSecrets || sp.guardrails?.restrictServiceAccounts || sp.guardrails?.disableServiceAccountAutomount;
            const status=prod?(zh?'生产保护':'Prod locked'):sp.frozen?t.spaces.frozenBadge:sp.sleeping?t.spaces.sleepingBadge:controlled?t.spaces.guardrailsOn:t.spaces.guardrailsOff;
            const Icon=prod?ShieldCheck:sp.frozen?Lock:sp.sleeping?Snowflake:controlled?ShieldCheck:Shield;
            const href='#/spaces/'+sp.id;
            const boundTrack = prod ? allTracks.find((tr) => tr.prodSpaceId === sp.id) : undefined;
            const u = spaceUsageMap[sp.id];
            const grantBadge = formatSpaceGrantBadge({ prod, state: spaceGrantState, count: spaceGrantCounts[sp.id] }, zh);
            const cpuUsedMilli = u ? (u.cpuActualMilli > 0 ? u.cpuActualMilli : u.cpuRequestMilli) : 0;
            const memUsedBytes = u ? (u.memActualBytes > 0 ? u.memActualBytes : u.memRequestBytes) : 0;
            const runtimeCell = formatSpaceRuntimeCell({ sleeping: sp.sleeping, usageState: spaceUsageState, usage: u }, zh);
            const runtimeDotCls =
              runtimeCell.tone === 'sleeping'
                ? 'bg-sky-400'
                : runtimeCell.tone === 'good'
                  ? 'bg-emerald-500'
                  : runtimeCell.tone === 'attention' || runtimeCell.tone === 'error'
                    ? 'bg-amber-500'
                    : 'bg-slate-300 dark:bg-zinc-600';
            const menuOpen = rowMenu?.space.id === sp.id;
            return <article
              className="kb-space-row"
              key={sp.id}
              data-prod={prod}
              onClick={(e) => {
                if ((e.target as HTMLElement).closest('a, button, [role="menu"]')) return;
                openSpaceAtView(sp);
              }}
            >
              <div className="kb-space-id">
                <span className="kb-protected-mark">{prod?<ShieldCheck size={16}/>:<Layers size={16}/>}</span>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <a className="kb-item-name truncate" href={href}>{sp.name}</a>
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${
                      prod
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
                    }`}>
                      {prod ? (zh ? '生产' : 'Prod') : purpose(sp)}
                    </span>
                  </div>
                  <p className="truncate" title={[sp.clusterName || sp.clusterId, sp.namespace, sp.description].filter(Boolean).join(' · ')}>
                    <span className="kb-mono">{sp.clusterName || sp.clusterId} / {sp.namespace}</span>
                    {sp.description ? ` · ${sp.description}` : ''}
                  </p>
                </div>
              </div>
              <div className="min-w-0">
                <strong className="truncate block">{teamDisplayName(sp.teamName, sp.teamId)}</strong>
                <p className="truncate">{sp.ownerUsername?formatMemberLabel(sp.ownerUsername, memberNames):zh?'未指定负责人':'No owner'}</p>
              </div>
              <div className="min-w-0">
                <strong className="truncate flex items-center gap-1.5 kb-mono">
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${runtimeDotCls}`} />
                  {sp.sleeping ? t.spaces.sleepingBadge : runtimeCell.label}
                </strong>
                <p className="truncate flex items-center gap-1">
                  <Icon size={11} className="shrink-0" />
                  <span>{status}</span>
                  {grantBadge && (
                    <span
                      title={grantBadge.title}
                      className={grantBadge.tone === 'error' ? 'text-amber-600 dark:text-amber-400 kb-mono' : 'text-indigo-600 dark:text-indigo-400 kb-mono'}
                    >
                      {grantBadge.label}
                    </span>
                  )}
                </p>
              </div>
              <div
                className="min-w-0"
                title={zh ? '实时占用 / K8s ResourceQuota 硬配额上限' : 'Live usage / K8s ResourceQuota hard ceiling'}
              >
                <strong className="truncate block kb-mono">
                  {sp.quota?.cpuLimit || sp.quota?.memoryLimit
                    ? spaceUsageState === 'ready' && u
                      ? `${cpuUsedMilli > 0 ? formatCpuMilli(cpuUsedMilli) : '0m'}/${sp.quota?.cpuLimit ? `${sp.quota.cpuLimit}${zh ? '核' : 'c'}` : '∞'} · ${memUsedBytes > 0 ? formatMemBytes(memUsedBytes) : '0Mi'}/${sp.quota?.memoryLimit || '∞'}`
                      : `${spaceUsageState === 'unknown' ? '…' : '—'}/${sp.quota?.cpuLimit ? `${sp.quota.cpuLimit}${zh ? '核' : 'c'}` : '∞'} · ${spaceUsageState === 'unknown' ? '…' : '—'}/${sp.quota?.memoryLimit || '∞'}`
                    : (zh ? '未设配额' : 'No quota')}
                </strong>
                <p className="truncate">{formatTime(sp.createdAt)}</p>
              </div>
              <div className="kb-space-actions" onClick={(e) => e.stopPropagation()}>
                {prod ? (
                  boundTrack ? (
                    <a
                      href={'#/releases?track=' + encodeURIComponent(boundTrack.id)}
                      title={zh ? `前往发布通道：${boundTrack.name}` : `Open release track: ${boundTrack.name}`}
                      className="w-[92px] h-7 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200/90 dark:border-white/15 bg-slate-50/80 dark:bg-white/[0.04] text-slate-700 dark:text-zinc-200 hover:border-indigo-300 hover:text-indigo-600 dark:hover:border-indigo-400/40 dark:hover:text-indigo-300 text-xs font-medium whitespace-nowrap transition-colors shrink-0"
                    >
                      <GitBranch size={12} />
                      {zh ? '发布通道' : 'Release'}
                    </a>
                  ) : (
                    <a
                      href={href}
                      className="w-[92px] h-7 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200/90 dark:border-white/15 bg-slate-50/80 dark:bg-white/[0.04] text-slate-700 dark:text-zinc-200 hover:border-indigo-300 hover:text-indigo-600 dark:hover:border-indigo-400/40 dark:hover:text-indigo-300 text-xs font-medium whitespace-nowrap transition-colors shrink-0"
                    >
                      <ShieldCheck size={12} />
                      {zh ? '查看空间' : 'Open'}
                    </a>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={() => onGoIssuePack(sp.id)}
                    title={zh ? '为该空间签发 AI 接入包' : 'Issue AI Access Pack for this space'}
                    className="w-[92px] h-7 inline-flex items-center justify-center gap-1.5 rounded-lg border border-indigo-200/80 dark:border-indigo-400/25 bg-indigo-50/70 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100/80 dark:hover:bg-indigo-500/25 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0"
                  >
                    <KeyRound size={12} />
                    {zh ? 'AI 授权' : 'AI grant'}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={zh ? `更多操作 · ${sp.name}` : `More actions · ${sp.name}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (menuOpen) {
                      setRowMenu(null);
                      return;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    const menuW = 204;
                    const menuH = 290;
                    const flipUp = window.innerHeight - rect.bottom < menuH && rect.top > menuH;
                    const left = Math.max(12, Math.min(window.innerWidth - menuW - 12, rect.right - menuW));
                    setRowMenu({
                      space: sp,
                      top: flipUp ? rect.top - 6 : rect.bottom + 6,
                      left,
                      flipUp,
                    });
                  }}
                  className={`w-7 h-7 rounded-lg inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                    menuOpen
                      ? 'bg-indigo-50 dark:bg-indigo-500/20 text-indigo-600 dark:text-indigo-300'
                      : 'text-slate-400 dark:text-zinc-500 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10'
                  }`}
                >
                  <MoreHorizontal size={16} />
                </button>
              </div>
            </article>
          })}
          {totalSpacePages > 1 && (
            <div className="px-4 py-3 border-t border-slate-200/70 dark:border-white/10 flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
              <span>{zh ? `共 ${visibleSpaces.length} 个空间 · 第 ${safeSpacePage} / ${totalSpacePages} 页` : `${visibleSpaces.length} spaces · Page ${safeSpacePage}/${totalSpacePages}`}</span>
              <div className="flex items-center gap-1.5">
                <button type="button" disabled={safeSpacePage <= 1} onClick={() => setSpacePage((p) => Math.max(1, p - 1))} className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40">
                  {zh ? '上一页' : 'Prev'}
                </button>
                <button type="button" disabled={safeSpacePage >= totalSpacePages} onClick={() => setSpacePage((p) => Math.min(totalSpacePages, p + 1))} className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40">
                  {zh ? '下一页' : 'Next'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {rowMenu && (() => {
        const sp = rowMenu.space;
        const prod = isProduction(sp);
        const menuBtnCls = 'w-full px-3 py-1.5 text-left text-xs text-slate-700 dark:text-zinc-200 hover:bg-slate-100/90 dark:hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors cursor-pointer';
        return (
          <div
            role="menu"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              top: rowMenu.top,
              left: rowMenu.left,
              transform: rowMenu.flipUp ? 'translateY(-100%)' : undefined,
              width: 204,
            }}
            className="z-50 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-white/15 shadow-xl py-1.5"
          >
            <div className="px-3 py-1.5 text-[11px] font-medium text-slate-400 dark:text-zinc-500 border-b border-slate-100 dark:border-white/10 truncate">
              {sp.name}
            </div>
            <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); openSpaceAtView(sp); }}>
              <Layers size={13} className="text-indigo-500 shrink-0" />
              <span>{zh ? '进入空间概览' : 'Space overview'}</span>
            </button>
            <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); openSpaceAtView(sp, 'workloads'); }}>
              <Activity size={13} className="text-slate-400 shrink-0" />
              <span>{zh ? '工作负载与排障' : 'Workloads & diagnosis'}</span>
            </button>
            <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); openSpaceAtView(sp, 'network'); }}>
              <Globe size={13} className="text-slate-400 shrink-0" />
              <span>{zh ? '网络与访问入口' : 'Network & routes'}</span>
            </button>
            <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); openSpaceAtView(sp, 'storage'); }}>
              <HardDrive size={13} className="text-slate-400 shrink-0" />
              <span>{zh ? '存储与密钥' : 'Storage & secrets'}</span>
            </button>
            <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); openSpaceAtView(sp, 'snapshots'); }}>
              <History size={13} className="text-slate-400 shrink-0" />
              <span>{zh ? '配置快照与回滚' : 'Snapshots & restore'}</span>
            </button>
            <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); openSpaceAtView(sp, 'settings'); }}>
              <SlidersHorizontal size={13} className="text-slate-400 shrink-0" />
              <span>{zh ? '配额与护栏设置' : 'Quota & guardrails'}</span>
            </button>
            {prod && canExecute && (
              <>
                <div className="my-1 border-t border-slate-100 dark:border-white/10" />
                <button type="button" role="menuitem" className={menuBtnCls} onClick={() => { setRowMenu(null); onGoIssuePack(sp.id); }}>
                  <KeyRound size={13} className="text-slate-400 shrink-0" />
                  <span>{zh ? '签发只读 AI 授权' : 'Issue read-only AI grant'}</span>
                </button>
              </>
            )}
            {!prod && (
              <>
                <div className="my-1 border-t border-slate-100 dark:border-white/10" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={sp.frozen}
                  title={sp.frozen ? (zh ? '空间已冻结，请先解冻后再删除' : 'Unfreeze before deleting') : undefined}
                  onClick={async () => {
                    setRowMenu(null);
                    if (!confirm(t.common.confirmDelete + '\n' + sp.name + ' / ' + sp.namespace)) return;
                    try {
                      await api.deleteSpace(sp.id);
                      loadSpaces();
                      onRefreshGlobal();
                    } catch (err: any) {
                      alert(err?.message || (zh ? '删除未完成，请核对空间权限和保护状态。' : 'Could not delete. Check access and space protection.'));
                    }
                  }}
                  className="w-full px-3 py-1.5 text-left text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <Trash2 size={13} className="shrink-0" />
                  <span>{zh ? '删除空间' : 'Delete space'}</span>
                </button>
              </>
            )}
          </div>
        );
      })()}

      {/* Create Space Modal */}
      {showCreate && (
        <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleCreateSpace} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.spaces.modalCreateTitle}</h3>
              <button type="button" onClick={() => setShowCreate(false)} aria-label={t.common.close} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 rounded-xl p-2.5">{errMsg}</div>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{t.common.cluster}</label>
                <select required aria-label={t.common.cluster} value={form.clusterId} onChange={(e) => setForm({ ...form, clusterId: e.target.value, autoSleepSchedule:'' })} className="kb-input">
                  {clusters.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.env})</option>)}
                </select>
              </div>
              <div>
                <label className="kb-label">{t.common.team}</label>
                {canExecute && teams.length > 1 ? (
                  <select
                    required
                    aria-label={t.common.team}
                    value={form.teamId}
                    onChange={(e) => {
                      const nextTeamId = e.target.value;
                      setForm({ ...form, teamId: nextTeamId, ...clampedDefaultsForTeam(nextTeamId) });
                    }}
                    className="kb-input"
                  >
                    {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
                  </select>
                ) : (
                  <div className="kb-input flex items-center justify-between bg-slate-50/90 dark:bg-zinc-800/70 text-slate-700 dark:text-zinc-200 cursor-not-allowed">
                    <span className="truncate font-medium">
                      {teamDisplayName(teams.find((tm) => tm.id === form.teamId)?.name || teams[0]?.name, form.teamId || teams[0]?.id)}
                    </span>
                    <span className="text-[11px] text-slate-400 dark:text-zinc-400 shrink-0 ml-2">
                      {zh ? '仅限本团队' : 'Your team'}
                    </span>
                  </div>
                )}
              </div>
              <div className="sm:col-span-2 space-y-2">
                <label className="kb-label">{zh ? '环境标签（常用预设或自定义）' : 'Environment label (preset or custom)'}</label>
                <div className="flex flex-wrap gap-1.5">
                  {ENV_PRESETS.filter((p) => !isProdEnvValue(p.key) || canExecute).map((p) => (
                    <button
                      type="button"
                      key={p.key}
                      onClick={() => {
                        const slug = form.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
                        const nextPrefix = envNamespacePrefix(p.key);
                        setForm({
                          ...form,
                          environment: p.key,
                          autoSleepSchedule: isProdEnvValue(p.key) ? '' : form.autoSleepSchedule,
                          namespace: nsManual ? form.namespace : (slug ? `${nextPrefix}-${slug}` : ''),
                        });
                      }}
                      className={`px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
                        form.environment.trim().toLowerCase() === p.key
                          ? isProdEnvValue(p.key)
                            ? 'bg-rose-600 text-white border-rose-600'
                            : 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-slate-50 dark:bg-white/5 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-400'
                      }`}
                    >
                      {zh ? p.zh : p.en}
                    </button>
                  ))}
                </div>
                <input
                  className="kb-input"
                  maxLength={24}
                  value={form.environment}
                  onChange={(e) => {
                    const nextEnv = e.target.value;
                    const slug = form.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
                    const clusterEnv = clusters.find((c) => c.id === form.clusterId)?.env || 'dev';
                    const nextPrefix = envNamespacePrefix(nextEnv || clusterEnv);
                    setForm({
                      ...form,
                      environment: nextEnv,
                      autoSleepSchedule: isProdEnvValue(nextEnv) ? '' : form.autoSleepSchedule,
                      namespace: nsManual ? form.namespace : (slug ? `${nextPrefix}-${slug}` : ''),
                    });
                  }}
                  placeholder={zh ? '如 dev、uat、联调、灰度' : 'e.g. dev, uat, canary, demo'}
                />
                <p className={`text-[11px] ${isProdEnvValue(form.environment) ? 'text-rose-600 dark:text-rose-400 font-medium' : 'text-slate-500 dark:text-zinc-400'}`}>
                  {isProdEnvValue(form.environment)
                    ? (zh ? '受保护生产空间：禁止 AI 直写，变更需审批。' : 'Protected production space: direct AI writes disabled, changes require approval.')
                    : (zh ? '常规护栏空间：环境标签支持自定义；中文标签会自动使用安全前缀生成命名空间（如 dev-xxx）。' : 'Standard guarded space: custom labels supported; non-ASCII labels safely fall back to dev- prefix for namespaces.')}
                </p>
              </div>
              <div className="sm:col-span-2">
                <label className="kb-label">{t.spaces.fieldName}</label>
                <input
                  required
                  value={form.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    const slug = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
                    const clusterEnv = clusters.find((c) => c.id === form.clusterId)?.env || 'dev';
                    setForm({ ...form, name, namespace: nsManual ? form.namespace : slug ? envNamespacePrefix(form.environment || clusterEnv) + '-' + slug : '' });
                  }}
                  className="kb-input"
                  placeholder={t.spaces.fieldNamePh}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="kb-label">{t.spaces.fieldNamespace}</label>
                <input
                  required
                  value={form.namespace}
                  onChange={(e) => {
                    setNsManual(true);
                    setForm({ ...form, namespace: e.target.value });
                  }}
                  className="kb-input kb-mono"
                  placeholder={t.spaces.fieldNamespacePh}
                />
              </div>
            </div>
            <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/50 dark:bg-white/[0.02] p-3.5 space-y-3">
              <div>
                <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                  <GitBranch className="w-3.5 h-3.5 text-indigo-500" />
                  {zh ? '源码与镜像（可选）' : 'Source & Registry (optional)'}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1">
                  {zh
                    ? '已有镜像可直接跳过。源码先经构建再推镜像：集群内构建由集群推送，外部构建由 CI 或本地推送。'
                    : 'Skip if deploying an existing image. In-cluster builds push from the cluster; external builds push from CI or locally.'}
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="kb-label !mb-0">{zh ? '1. 源码仓库（已有 HTTPS Git 链接）' : '1. Source repository (existing HTTPS Git URL)'}</label>
                  {canExecute && (
                    <a href="#/pools/registries?section=source" className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline shrink-0">
                      {zh ? '管理仓库连接 →' : 'Manage repositories →'}
                    </a>
                  )}
                </div>
                {createSourceRepos.length > 0 && (
                  <select
                    aria-label={zh ? '从本团队已登记仓库选用' : 'Pick a team source repository'}
                    value={createSourcePresetId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setCreateSourcePresetId(id);
                      const preset = createSourceRepos.find((r) => r.id === id);
                      if (preset) {
                        const next = applySourceRepoPresetSelection(preset, {
                          sourceRef: form.sourceRef,
                          sourceBranch: form.sourceBranch,
                        });
                        setCreateSourcePresetOrigin(next.origin);
                        setForm((prev) => ({ ...prev, sourceRef: next.sourceRef, sourceBranch: next.sourceBranch }));
                      } else {
                        const cleared = clearSourceRepoPresetSelection(
                          { sourceRef: form.sourceRef, sourceBranch: form.sourceBranch },
                          createSourcePresetOrigin
                        );
                        setCreateSourcePresetOrigin(cleared.origin);
                        if (cleared.cleared) {
                          setForm((prev) => ({ ...prev, sourceRef: cleared.sourceRef, sourceBranch: cleared.sourceBranch }));
                        }
                      }
                    }}
                    className="kb-input text-xs"
                  >
                    <option value="">{zh ? '从本团队已登记仓库选用（可选）' : 'Pick a team repository (optional)'}</option>
                    {createSourceRepos.map((sr) => (
                      <option key={sr.id} value={sr.id}>
                        {sr.name}{sr.branch ? ` (${sr.branch})` : ''}
                      </option>
                    ))}
                  </select>
                )}
                {createSourceRepoState === 'error' && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">
                    {zh ? '团队源码仓库列表暂不可用，可直接在下方手填 HTTPS 地址或留空跳过。' : 'Team source repositories unavailable; you can still enter an HTTPS URL below or skip.'}
                  </p>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    value={form.sourceRef}
                    onChange={(e) => { setCreateSourcePresetId(''); setCreateSourcePresetOrigin(null); setForm({ ...form, sourceRef: e.target.value }); }}
                    className="kb-input kb-mono sm:col-span-2"
                    placeholder="https://github.com/org/repo.git"
                  />
                  <input
                    value={form.sourceBranch}
                    onChange={(e) => setForm({ ...form, sourceBranch: e.target.value })}
                    disabled={!form.sourceRef.trim()}
                    className="kb-input kb-mono"
                    placeholder={zh ? '分支（如 main）' : 'Branch (e.g. main)'}
                  />
                </div>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {zh
                    ? '仅绑定项目链接（勿含凭据、查询参数或 # 片段），平台不托管也不预检仓库；供空间 Skill 与源码构建预填。'
                    : 'Binds the project URL only (no credentials, query, or # fragment); not hosted or pre-verified. Prefills space Skill and source builds.'}
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="kb-label !mb-0">{zh ? '2. 镜像仓库（本空间推拉目标）' : '2. Container registry (space push/pull target)'}</label>
                  {canExecute && (
                    <a href="#/pools/registries" className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline shrink-0">
                      {zh ? '管理仓库连接 →' : 'Manage repositories →'}
                    </a>
                  )}
                </div>
                <select
                  value={resolveDefaultRegistryForCreate(registries, { currentValue: form.registryId, manuallySelected: createRegistryManual })}
                  onChange={(e) => {
                    setCreateRegistryManual(true);
                    setForm({ ...form, registryId: e.target.value });
                  }}
                  className="kb-input"
                >
                  <option value="">{zh ? '暂不绑定（跳过）' : 'None (skip)'}</option>
                  {registries.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}{r.isDefault ? (zh ? ' · 默认' : ' · Default') : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{t.spaces.fieldTtlDays}</label>
                <input type="number" value={form.ttlDays} onChange={(e) => setForm({ ...form, ttlDays: Number(e.target.value) })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{zh?'定时休眠（每天到点暂停省资源）':'Auto-sleep schedule (HH:MM, optional)'}</label>
                <input placeholder={zh?'例如 22:00（留空不自动休眠）':'22:00 (optional)'} disabled={isProdEnvValue(form.environment)||clusters.some(c=>c.id===form.clusterId&&isProdEnvValue(c.env))} value={form.autoSleepSchedule} onChange={(e) => setForm({ ...form, autoSleepSchedule: e.target.value })} className="kb-input kb-mono" />
              </div>
            </div>
            {(() => {
              const b = computeTeamBudget(form.teamId || teams[0]?.id);
              return (
                <div className="space-y-2.5">
                  {b.hasAnyBudget && (
                    <div
                      className={`rounded-xl border px-3 py-2.5 text-xs leading-relaxed ${
                        b.blockedReason
                          ? 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-400/25 text-rose-700 dark:text-rose-300'
                          : 'bg-indigo-50/70 dark:bg-indigo-500/10 border-indigo-200/70 dark:border-indigo-400/20 text-indigo-800 dark:text-indigo-200'
                      }`}
                    >
                      <div className="font-semibold">
                        {teamDisplayName(b.team?.name, form.teamId)} · {zh ? '剩余可用预算' : 'Remaining team budget'}
                      </div>
                      <div className="kb-mono text-[11px] mt-0.5">
                        {[
                          b.limSpaces > 0 ? `${zh ? '空间数' : 'Spaces'} ${b.usedSpaces}/${b.limSpaces}${zh ? `（剩 ${b.remSpaces}）` : ` (${b.remSpaces} left)`}` : '',
                          b.limCPU > 0 ? `CPU ${fmtNum(b.remCPU)}/${fmtNum(b.limCPU)}${zh ? ' 核' : 'c'}` : '',
                          b.limMem > 0 ? `${zh ? '内存' : 'Mem'} ${fmtNum(b.remMem)}/${fmtNum(b.limMem)}Gi` : '',
                          b.limStorage > 0 ? `${zh ? '存储' : 'Storage'} ${fmtNum(b.remStorage)}/${fmtNum(b.limStorage)}Gi` : '',
                          b.limPods > 0 ? `${zh ? '实例' : 'Pods'} ${b.remPods}/${b.limPods}` : '',
                        ].filter(Boolean).join(' · ')}
                      </div>
                      {b.blockedReason && <div className="mt-1 font-medium">{b.blockedReason}</div>}
                    </div>
                  )}
                  <div className="grid grid-cols-4 gap-2">
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaCpu}{b.limCPU > 0 ? ' *' : ''}</label>
                      <input required={b.limCPU > 0} value={form.cpuLimit} onChange={(e) => setForm({ ...form, cpuLimit: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaMem}{b.limMem > 0 ? ' *' : ''}</label>
                      <input required={b.limMem > 0} value={form.memoryLimit} onChange={(e) => setForm({ ...form, memoryLimit: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaStorage}{b.limStorage > 0 ? ' *' : ''}</label>
                      <input required={b.limStorage > 0} value={form.storageLimit} onChange={(e) => setForm({ ...form, storageLimit: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaPods}{b.limPods > 0 ? ' *' : ''}</label>
                      <input required={b.limPods > 0} min={b.limPods > 0 ? 1 : 0} type="number" value={form.maxPods} onChange={(e) => setForm({ ...form, maxPods: Number(e.target.value) })} className="kb-input kb-mono" />
                    </div>
                  </div>
                </div>
              );
            })()}
            <div className="bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-white/10 rounded-xl p-3 space-y-2 text-xs text-slate-700 dark:text-zinc-300">
              <div className="font-semibold text-slate-800 dark:text-white">{t.spaces.guardrailsTitle}</div>
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.blockDirectPvc} onChange={(e) => setForm({ ...form, blockDirectPvc: e.target.checked })} /> {t.spaces.guardPvc}</label>
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.blockDirectExposure} onChange={(e) => setForm({ ...form, blockDirectExposure: e.target.checked })} /> {t.spaces.guardExposure}</label>
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.blockHostPath} onChange={(e) => setForm({ ...form, blockHostPath: e.target.checked })} /> {t.spaces.guardHostPath}</label>
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.blockStatefulDelete} onChange={(e) => setForm({ ...form, blockStatefulDelete: e.target.checked })} /> {t.spaces.guardStatefulDel}</label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowCreate(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving || Boolean(computeTeamBudget(form.teamId || teams[0]?.id).blockedReason)} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
        </div>
      )}
    </motion.div>
  );
};
