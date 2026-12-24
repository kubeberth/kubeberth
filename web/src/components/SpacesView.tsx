import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  FileText,
  Flame,
  Hammer,
  HardDrive,
  History,
  KeyRound,
  Layers,
  Lock,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldCheck,
  Snowflake,
  Stethoscope,
  Terminal,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import {
  api,
  AuditEvent,
  BuildRecord,
  Cluster,
  Plugin,
  RegistryConfig,
  ResourceItem,
  ResourceRequest,
  Space,
  SpaceDiagnosis,
  SpaceGuardrails,
  SpaceSnapshot,
  SpaceTopology,
  StaticPVInfo,
  Team,
  VaultSecretMeta,
} from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';
import { ArrowRight, Search } from 'lucide-react';
import { WorkloadGuardrailsFields } from './WorkloadGuardrailsFields';
import { isProduction, ProductionReview } from './ProductionReview';
import { SpaceTopologyCanvas } from './SpaceTopologyCanvas';
import { SpaceTemplatesPanel } from './SpaceTemplatesPanel';
import { formatMemberLabel } from '../memberDisplay';
import { ENV_PRESETS, envNamespacePrefix, formatEnvLabel, isProdEnvValue } from '../envLabel';
import type { MarketInstall } from '../market';
import { MarketExtensionFrame } from './MarketExtensionFrame';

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
  initialTab = 'spaces',
  onClearInitialSpace,
  onGoIssuePack,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceSearch,setSpaceSearch]=useState('');
  const [envFilter, setEnvFilter] = useState('');
  const [spacePage, setSpacePage] = useState(1);
  const SPACE_PAGE_SIZE = 12;
  const [spaceError,setSpaceError]=useState('');
  const listGeneration=React.useRef(0);
  const availableEnvs = Array.from(new Set(spaces.map((s) => (s.environment || s.clusterEnv || '').trim()).filter(Boolean)));
  const visibleSpaces = spaces.filter((s) => {
    const q = spaceSearch.trim().toLowerCase();
    if (q && ![s.name, s.namespace, s.clusterName, s.teamName, s.ownerUsername, s.ownerUsername && memberNames?.[s.ownerUsername]].some((x) => x?.toLowerCase().includes(q))) {
      return false;
    }
    if (envFilter === '__prod__') return isProduction(s);
    if (envFilter) return (s.environment || s.clusterEnv || '').trim() === envFilter;
    return true;
  });
  const totalSpacePages = Math.max(1, Math.ceil(visibleSpaces.length / SPACE_PAGE_SIZE));
  const safeSpacePage = Math.min(spacePage, totalSpacePages);
  const pagedSpaces = visibleSpaces.slice((safeSpacePage - 1) * SPACE_PAGE_SIZE, safeSpacePage * SPACE_PAGE_SIZE);
  const [teamFilter, setTeamFilter] = useState('');
  const [listTab, setListTab] = useState<'spaces' | 'templates'>(initialTab);
  const [templateCount, setTemplateCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    setListTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    api.listSpaceTemplates().then((r) => setTemplateCount((r.items || []).length)).catch(() => {});
  }, []);
  const [activeSpace, setActiveSpace] = useState<Space | null>(null);
  const [spaceTab, setSpaceTab] = useState<string>('overview');

  // Workbench data
  const [topology, setTopology] = useState<SpaceTopology | null>(null);
  const [resources, setResources] = useState<ResourceItem[]>([]);
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretMeta[]>([]);
  const [snapshots, setSnapshots] = useState<SpaceSnapshot[]>([]);
  const [builds, setBuilds] = useState<BuildRecord[]>([]);
  const [spaceRequests, setSpaceRequests] = useState<ResourceRequest[]>([]);
  const [spaceAudit, setSpaceAudit] = useState<AuditEvent[]>([]);
  const [wbError, setWbError] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  useEffect(() => {
    if (!routeSpaceId) setActiveSpace(null);
  }, [routeSpaceId]);
  useEffect(() => {
    if (initialSpaceId && teamFilter && !spaces.some(sp=>sp.id===initialSpaceId)) setTeamFilter('');
  }, [initialSpaceId]);

  const [wbLoading, setWbLoading] = useState(false);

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
  const [logTarget, setLogTarget] = useState<{ title: string; logs: string; loading: boolean } | null>(null);

  // Create Space modal
  const [showCreate, setShowCreate] = useState(false);
  const [nsManual, setNsManual] = useState(false);
  const [environment, setEnvironment] = useState('');
  const [restoreSnapshot,setRestoreSnapshot] = useState<string>();
  const zh = lang === 'zh';
  const defaults = {
    environment: 'dev',
    clusterId: '',
    teamId: 'default',
    name: '',
    namespace: '',
    description: '',
    registryId: '',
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
    setForm({ ...defaults, ...clamped, environment: defaultEnv, teamId: defaultTeamId, clusterId: targetClusterId });
    setShowCreate(true);
  };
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
    try {
      const res = await api.listSpaces(selectedClusterId || undefined, teamFilter || undefined);
      if(generation!==listGeneration.current) return;
      const list = res.items || [];
      setSpaces(list);
      if (activeSpace) {
        const updated = list.find((s) => s.id === activeSpace.id);
        setActiveSpace(current => current?.id === activeSpace.id ? updated || null : current);
      }
      if (initialSpaceId) {
        const found = list.find((s) => s.id === initialSpaceId);
        if (found && window.location.hash.split('?')[0] === `#/spaces/${found.id}`) {
          setActiveSpace(found);
          setSpaceTab('overview');
          onClearInitialSpace?.();
        }
      }
    } catch {
      if(generation===listGeneration.current){
        setSpaces([]);
        setActiveSpace(null);
        setSpaceError(zh?'未能读取空间列表，请刷新重试。':'Could not load spaces. Please retry.');
      }
    } finally {
      if(generation===listGeneration.current)setLoading(false);
    }
  };

  useEffect(() => {
    loadSpaces();
  }, [selectedClusterId, teamFilter, initialSpaceId]);

  useEffect(() => {
    if (!form.clusterId && clusters.length > 0) {
      setForm((f) => ({ ...f, clusterId: selectedClusterId || clusters[0].id }));
    }
  }, [clusters, selectedClusterId]);

  const loadWorkbench = async (sp: Space, signal?: AbortSignal) => {
    setWbLoading(true);
    setWbError('');
    try {
      const results = await Promise.allSettled([
        api.spaceTopology(sp.id),
        api.listClusterResources(sp.clusterId, sp.namespace, signal),
        api.listSpaceSecrets(sp.id),
        api.listSpaceSnapshots(sp.id),
        api.listSpaceBuilds(sp.id),
        api.listRequests({ spaceId: sp.id }),
        api.listAudit({ spaceId: sp.id, limit: 60 }),
      ]);
      if (signal?.aborted) return;
      const [topoR, resR, vaultR, snapR, bldR, reqR, audR] = results;
      const coreFailed = resR.status === 'rejected' || topoR.status === 'rejected';
      const failedCount = results.filter((r) => r.status === 'rejected').length;
      if (failedCount > 0) {
        const firstErr = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
        const msg = firstErr?.reason?.message || '';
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
    } finally {
      if (!signal?.aborted) setWbLoading(false);
    }
  };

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
    setKindFilter('');
    setRestoreSnapshot(undefined);
    setEditRegistryId(activeSpace.registryId || '');
    const ctrl = new AbortController();
    loadWorkbench(activeSpace, ctrl.signal);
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

  const handleTriggerBuild = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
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
        registryId: form.registryId || undefined,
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
      setForm((f) => ({ ...f, name: '', namespace: '', description: '' }));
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
    if ((isProdEnvValue(environment) || isProdEnvValue(activeSpace.environment)) && environment !== (activeSpace.environment || '') &&
        !confirm(zh ? '确认更改此空间的生产用途？生产集群或发布目标仍会受到保护。' : 'Change the explicit production setting? Cluster and track protection still apply.')) return;
    setSaving(true);
    setSettingsSaved(false);
    try {
      const updated = await api.updateSpace(activeSpace.id, {
        environment: canExecute ? environment : undefined,
        guardrails: { ...editGuardrails, allowedSecrets: editGuardrails.allowedSecrets?.filter(Boolean), allowedServiceAccounts: editGuardrails.allowedServiceAccounts?.filter(Boolean) },
        registryId: editRegistryId,
        quota: {
          cpuLimit: editQuota.cpuLimit,
          memoryLimit: editQuota.memoryLimit,
          storageLimit: editQuota.storageLimit,
          maxPods: Number(editQuota.maxPods) || 0,
        },
      });
      setActiveSpace({ ...activeSpace, ...updated });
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

  const openPodLogs = async (podOrWorkload: string) => {
    if (!activeSpace) return;
    const matchPod =
      resources.find((r) => r.kind === 'Pod' && (r.name === podOrWorkload || r.name.startsWith(podOrWorkload + '-')))?.name ||
      podOrWorkload;
    setLogTarget({ title: `Pod: ${matchPod}`, logs: '', loading: true });
    try {
      const res = await api.getPodLogs(activeSpace.clusterId, activeSpace.namespace, matchPod, 200);
      setLogTarget({ title: `Pod: ${matchPod}`, logs: res.logs || '(empty)', loading: false });
    } catch (err: any) {
      setLogTarget({ title: `Pod: ${matchPod}`, logs: `Error: ${err.message}`, loading: false });
    }
  };

  // --- Space Workbench Detail View ---
  if (activeSpace) {
    const production = isProduction(activeSpace);
    const filteredRes = kindFilter ? resources.filter((r) => r.kind === kindFilter) : resources;
    const kinds = Array.from(new Set(resources.map((r) => r.kind))).sort();

    const wbTabs = [
      { id: 'overview', label: t.spaces.tabOverview },
      { id: 'vault', label: `${t.spaces.tabVault} (${vaultSecrets.length})` },
      { id: 'snapshots', label: `${t.spaces.tabSnapshots} (${snapshots.length})` },
      { id: 'builds', label: `${t.spaces.tabBuilds} (${builds.length})` },
      { id: 'requests', label: `${t.spaces.tabRequests} (${spaceRequests.length})` },
      { id: 'audit', label: t.spaces.tabAudit },
      { id: 'settings', label: t.spaces.tabSettings },
    ].filter(tb => !production || (tb.id !== 'builds' && (canExecute || !['vault','settings'].includes(tb.id))));

    return (
      <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="space-y-4">
        {/* Workbench Header Bar */}
        <div className="kb-card p-4 flex flex-wrap lg:flex-nowrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button onClick={() => {setActiveSpace(null);setKindFilter('');window.location.hash='#/spaces';}} className="kb-btn-secondary px-2.5 py-1.5 text-xs">
              <ArrowLeft className="w-4 h-4" />
              {t.spaces.backToList}
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg font-bold text-slate-900 dark:text-white truncate">{activeSpace.name}</h1>
                <span className="px-2 py-0.5 text-[11px] kb-mono rounded-md bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-zinc-300">
                  ns/{activeSpace.namespace}
                </span>
                <span className="px-2 py-0.5 text-[11px] kb-mono rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                  {activeSpace.clusterName || activeSpace.clusterId}
                </span>
                <span className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200/70 dark:border-cyan-400/20">
                  {purpose(activeSpace)}
                </span>
                {(activeSpace.frozen || production) && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30">
                    <Lock className="w-3 h-3" /> {t.spaces.frozenBadge}
                  </span>
                )}
                {activeSpace.sleeping && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-full bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-500/30">
                    <Snowflake className="w-3 h-3" /> {t.spaces.sleepingBadge}
                  </span>
                )}
              </div>
              {activeSpace.registryUrl && (
                <div className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500 mt-0.5">
                  {zh?'镜像仓库':'Registry'} · {activeSpace.registryUrl}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            {production ? (
              <a href={'#/production/'+activeSpace.id} className="kb-btn-primary py-1.5 px-3 text-xs">{zh?'管理生产应用':'Manage production'}</a>
            ) : (
              <button onClick={() => onGoIssuePack(activeSpace.id)} className="kb-btn-primary py-1.5 px-3 text-xs">
                <KeyRound className="w-3.5 h-3.5" />
                {t.spaces.issuePackBtn}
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
            {production && activeSpace.sleeping && canExecute && <button onClick={handleToggleSleep} disabled={saving} className="kb-btn-secondary">{t.spaces.wakeBtn}</button>}
            <button aria-label={t.common.refresh} onClick={() => loadWorkbench(activeSpace)} className="kb-btn-secondary p-1.5">
              <RefreshCw className={`w-3.5 h-3.5 ${wbLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Magnetic Framer Motion Workbench Tabs (wraps cleanly on 1440px viewports without overflow) */}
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

        {/* Tab 1: React Flow Animated Particle Topology + Live Resources */}
        {spaceTab === 'overview' && (
          <div className="space-y-4">
            {wbError && (
              <div role="alert" className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
                <span>{wbError}</span>
                <button type="button" className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0" onClick={() => loadWorkbench(activeSpace)}>
                  {t.common.refresh}
                </button>
              </div>
            )}
            {resources.length === 0 && !wbLoading && !wbError ? (
              production ? (
                <div className="kb-card p-6 space-y-4">
                  <div className="space-y-1.5">
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25">
                      {zh ? '生产保护已开启 · 工具代理与 AI 禁止直接写入' : 'Production protection active · direct AI writes disabled'}
                    </div>
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white pt-1">
                      {zh
                        ? `生产空间「${activeSpace.name}」等待首次受控发布`
                        : `Production space "${activeSpace.name}" awaits its first controlled release`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {zh
                        ? '生产空间不接受 AI 接入包直写。请先完成测试验收与前置资源准备，再通过「版本发布」通道审批下发。'
                        : 'Direct AI access packs are disabled for production spaces. Complete test sign-off and prerequisites first, then promote through Releases.'}
                    </p>
                  </div>
                  <ol className="space-y-2 text-xs text-slate-700 dark:text-zinc-300 list-decimal pl-5">
                    <li>{zh ? '在「版本发布」确认开发 → 测试 → 生产发布通道，并完成测试环境验收' : 'Verify the dev → test → prod track in Releases and complete test sign-off'}</li>
                    <li>{zh ? '如需独立存储卷（PVC）或生产密钥，先在「密钥保险箱」和「资源申请」完成准备' : 'Prepare any required PVCs or production secrets under Secret Vault and Requests'}</li>
                    <li>{zh ? '提交生产发布申请，由管理员或运维审批后下发，并在「生产应用」记录业务验证' : 'Submit a production release request for admin/ops approval and verify in Production'}</li>
                  </ol>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a href="#/releases" className="kb-btn-primary text-xs">
                      {zh ? '前往版本发布' : 'Open Releases'}
                    </a>
                    <a href={`#/production/${activeSpace.id}`} className="kb-btn-secondary text-xs">
                      {zh ? '查看生产应用' : 'Open Production'}
                    </a>
                    {canExecute && (
                      <button type="button" onClick={() => setSpaceTab('vault')} className="kb-btn-secondary text-xs">
                        {zh ? '配置生产密钥' : 'Secret Vault'}
                      </button>
                    )}
                    <button type="button" onClick={() => setSpaceTab('requests')} className="kb-btn-secondary text-xs">
                      {zh ? '资源申请记录' : 'Requests'}
                    </button>
                  </div>
                </div>
              ) : ['test', 'testing', 'staging', 'qa'].includes(
                  (clusters.find((c) => c.id === activeSpace.clusterId)?.env || '').toLowerCase()
                ) || /(^|[-_])(test|testing|staging|qa)([-_]|$)/i.test(activeSpace.name) ? (
                <div className="kb-card p-6 space-y-4">
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                      {zh
                        ? `测试空间「${activeSpace.name}」已就绪，等待部署待验收版本`
                        : `Test space "${activeSpace.name}" is ready for a release candidate`}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {zh
                        ? '请从「版本发布」将开发空间切出的版本部署到此测试空间；部署就绪后即可安排测试验收与反馈。'
                        : 'Promote a release cut from development into this test space under Releases, then verify readiness and hand off to QA.'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a href="#/releases" className="kb-btn-primary text-xs">
                      {zh ? '前往版本发布' : 'Open Releases'}
                    </a>
                    <button type="button" onClick={() => setSpaceTab('settings')} className="kb-btn-secondary text-xs">
                      {zh ? '查看护栏与配额' : 'Guardrails & Quota'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="kb-card p-6 space-y-4">
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                      {zh
                        ? `开发空间「${activeSpace.name}」已就绪，等待首次应用部署`
                        : `Dev space "${activeSpace.name}" is ready for your first deployment`}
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
                <div className="kb-card p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                      {t.spaces.resourcesTitle} ({kindFilter ? filteredRes.length+' / '+resources.length : resources.length})
                    </h2>
                    {resources.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          onClick={() => setKindFilter('')}
                          className={`px-2.5 py-1 text-xs rounded-lg cursor-pointer ${
                            kindFilter === ''
                              ? 'bg-indigo-600 text-white'
                              : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-zinc-300'
                          }`}
                        >
                          {t.common.all}
                        </button>
                        {kinds.map((k) => (
                          <button
                            key={k}
                            onClick={() => setKindFilter(k)}
                            className={`px-2.5 py-1 text-xs rounded-lg cursor-pointer ${
                              kindFilter === k
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-zinc-300'
                            }`}
                          >
                            {k}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  {filteredRes.length === 0 ? (
                    <div className="text-xs text-slate-400 py-8 text-center">{wbLoading ? t.common.loading : t.common.empty}</div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-slate-400 dark:text-zinc-500 border-b border-slate-100 dark:border-white/10">
                            <th className="pb-2 pr-3 font-medium">{zh?'类型':'Kind'}</th>
                            <th className="pb-2 pr-3 font-medium">{zh?'名称':'Name'}</th>
                            <th className="pb-2 pr-3 font-medium">{t.common.status}</th>
                            <th className="pb-2 pr-3 font-medium">{t.spaces.creator}</th>
                            <th className="pb-2 text-right font-medium">{t.common.actions}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                          {filteredRes.map((it) => {
                            const stLow = (it.status || '').toLowerCase();
                            const stClass =
                              stLow === 'running' || stLow === 'healthy' || stLow === 'bound' || stLow === 'programmed' || stLow === 'accepted' || stLow === 'succeeded' || stLow === 'clusterip' || stLow === 'active'
                                ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : stLow === 'pending' || stLow === 'progressing' || stLow === 'unprogrammed'
                                ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                : stLow.includes('fail') || stLow.includes('err') || stLow === 'rejected' || stLow.includes('crash')
                                ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300';
                            return (
                              <tr key={`${it.kind}/${it.name}`} className="hover:bg-slate-50/70 dark:hover:bg-white/5">
                                <td className="py-2.5 pr-3">
                                  <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-zinc-300 kb-mono">
                                    {it.kind}
                                  </span>
                                </td>
                                <td className="py-2.5 pr-3 kb-mono text-slate-800 dark:text-zinc-200">{it.name}</td>
                                <td className="py-2.5 pr-3">
                                  <span className={`px-2 py-0.5 rounded-full kb-mono ${stClass}`}>
                                    {zh ? (it.status || '').replace(/^(\d+)\s+keys?$/i, '$1 项') : it.status} {it.ready ? `(${it.ready})` : ''}
                                  </span>
                                </td>
                                <td className="py-2.5 pr-3 kb-mono text-indigo-600 dark:text-indigo-400">
                                  {it.createdByUser ? formatMemberLabel(it.createdByUser, memberNames) : '-'}
                                </td>
                                <td className="py-2.5 text-right">
                                  {it.kind === 'Pod' && (
                                    <button
                                      onClick={() => openPodLogs(it.name)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-indigo-600 dark:text-cyan-400 hover:bg-indigo-50 dark:hover:bg-white/5 cursor-pointer"
                                    >
                                      <Terminal className="w-3.5 h-3.5" />
                                      {t.spaces.viewLogs}
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
                {(resources.length > 0 || (topology?.nodes?.length ?? 0) > 0) && (
                  <details
                    className="kb-card p-4 space-y-3"
                    open={!production}
                    onToggle={(e) => {
                      if ((e.currentTarget as HTMLDetailsElement).open) {
                        window.dispatchEvent(new Event('resize'));
                      }
                    }}
                  >
                    <summary className="cursor-pointer font-semibold text-sm flex items-center justify-between gap-2">
                      <span>{t.spaces.topologyTitle}</span>
                      {topology && (
                        <span className="flex items-center gap-3 text-xs kb-mono font-normal text-slate-500 dark:text-zinc-400">
                          <span>Pods {topology.summary.readyPods}/{topology.summary.totalPods}</span>
                          <span>Routes {topology.summary.routeCount}</span>
                          <span>PVCs {topology.summary.pvcCount}</span>
                          <span>Secrets {vaultSecrets.length}</span>
                        </span>
                      )}
                    </summary>
                    <SpaceTopologyCanvas
                      space={activeSpace}
                      topology={topology}
                      vaultSecrets={vaultSecrets}
                      onInspectLogs={(name) => openPodLogs(name)}
                    />
                  </details>
                )}
              </>
            )}
          </div>
        )}

        {/* Tab 2: Secret Vault (Blind Reference) */}
        {spaceTab === 'vault' && (
          <div className="kb-card p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <KeyRound className="w-4 h-4 text-violet-500" />
                  {t.spaces.vaultTitle}
                </h2>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 max-w-2xl">{t.spaces.vaultDesc}</p>
              </div>
              <button onClick={() => { setErrMsg(''); setShowVaultModal(true); }} className="kb-btn-primary text-xs">
                <Plus className="w-4 h-4" />
                {t.spaces.vaultAddBtn}
              </button>
            </div>
            {vaultSecrets.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
                {t.common.empty}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {vaultSecrets.map((vs) => (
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
          </div>
        )}

        {/* Tab 3: Snapshots & 1-Click Rollback */}
        {spaceTab === 'snapshots' && (
          <div className="kb-card p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <Camera className="w-4 h-4 text-indigo-500" />
                  {t.spaces.snapTitle}
                </h2>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">{t.spaces.snapDesc}</p>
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
            {snapshots.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
                {t.common.empty}
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/10">
                {snapshots.map((sn) => (
                  <div key={sn.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <div className="flex items-center gap-2">
                        <History className="w-3.5 h-3.5 text-indigo-500" />
                        <span className="font-semibold text-sm text-slate-900 dark:text-white kb-mono">{sn.label}</span>
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/10 kb-mono text-slate-600 dark:text-zinc-300">
                          {sn.resourceCount} {zh?'项配置':'objects'}{sn.resourceCount===0 && (zh?' · 无法恢复':' · Restore unavailable')}
                        </span>
                      </div>
                      <div className="text-slate-400 dark:text-zinc-500 mt-1 kb-mono">
                        {zh?'创建人':'By'} @{sn.createdBy} · {formatTime(sn.createdAt)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button onClick={() => production ? setRestoreSnapshot(sn.id) : handleRollback(sn.id)} disabled={saving || sn.resourceCount < 1 || (!production && activeSpace.frozen)} className="kb-btn-secondary py-1.5 px-3 text-xs">
                        <RotateCcw className="w-3.5 h-3.5 text-indigo-500" />
                        {production ? (canExecute ? zh?'预览配置恢复':'Review restore' : zh?'申请恢复':'Request restore') : t.spaces.snapRollbackBtn}
                      </button>
                      {!production && <button aria-label={t.common.delete}
                        onClick={async () => {
                          if (!confirm(t.common.confirmDelete)) return;
                          await api.deleteSpaceSnapshot(activeSpace.id, sn.id);
                          loadWorkbench(activeSpace);
                        }}
                        className="p-1.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 4: In-Cluster Kaniko Source Builds */}
        {spaceTab === 'builds' && (
          <div className="kb-card p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <Hammer className="w-4 h-4 text-cyan-500" />
                  {t.spaces.buildTitle}
                </h2>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">{t.spaces.buildDesc}</p>
              </div>
              <button onClick={() => { setErrMsg(''); setShowBuildModal(true); }} className="kb-btn-primary text-xs">
                <Plus className="w-4 h-4" />
                {t.spaces.buildCreateBtn}
              </button>
            </div>
            {builds.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
                {t.common.empty}
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                {builds.map((b) => (
                  <div key={b.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm text-slate-900 dark:text-white">{b.appName}</span>
                        <span className="px-2 py-0.5 rounded-full kb-mono bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                          {b.status}
                        </span>
                        <span className="kb-mono text-slate-400">{b.targetArch}</span>
                      </div>
                      <div className="kb-mono text-slate-500 dark:text-zinc-400">{b.targetImage}</div>
                      <div className="text-slate-400">{b.gitUrl} ({b.gitRef}) · @{b.triggeredBy}</div>
                    </div>
                    <button
                      onClick={async () => {
                        setLogTarget({ title: `Build: ${b.id}`, logs: '', loading: true });
                        try {
                          const res = await api.getSpaceBuildLogs(activeSpace.id, b.id);
                          setLogTarget({ title: `Build: ${b.id} (${res.status})`, logs: res.logs, loading: false });
                        } catch (err: any) {
                          setLogTarget({ title: `Build: ${b.id}`, logs: err.message, loading: false });
                        }
                      }}
                      className="kb-btn-secondary py-1.5 px-2.5 text-xs"
                    >
                      <Terminal className="w-3.5 h-3.5" />
                      {t.spaces.buildLogsBtn}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 5: Space Requests */}
        {spaceTab === 'requests' && (
          <div className="kb-card p-4">
            {spaceRequests.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center">{t.common.empty}</div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                {spaceRequests.map((r) => (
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

        {/* Tab 6: Space Audit */}
        {spaceTab === 'audit' && (
          <div className="kb-card p-4">
            {spaceAudit.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center">{t.common.empty}</div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/10 text-xs">
                {spaceAudit.map((ev) => (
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

        {/* Tab 7: Guardrails, Quota & Registry */}
        {spaceTab === 'settings' && (
          <form onSubmit={handleSaveSettings} className="kb-card p-5 space-y-5 max-w-2xl">
            {canExecute && (
              <div className="space-y-2">
                <label className="kb-label">{zh ? '环境标签（常用预设或自定义）' : 'Environment label (preset or custom)'}</label>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEnvironment('')}
                    className={`px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
                      !environment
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
                      onClick={() => setEnvironment(p.key)}
                      className={`px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
                        environment.trim().toLowerCase() === p.key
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
                  value={environment}
                  onChange={(e) => setEnvironment(e.target.value)}
                  placeholder={zh ? '如 dev、uat、联调、灰度（留空跟随集群）' : 'e.g. dev, uat, canary, demo'}
                />
                <p className="text-xs text-slate-600 dark:text-zinc-300">
                  {isProdEnvValue(environment)
                    ? (zh ? '已标记为生产空间：禁止 AI 直写，变更需审批。' : 'Marked as production: direct AI writes disabled, changes require approval.')
                    : (zh ? '常规护栏空间：环境名称可自由定义；明确标记为生产、发布通道的生产目标或生产集群内的空间均受写入保护。' : 'Standard guarded space: customize the label freely. Production labels, release targets, and prod clusters enforce write protection.')}
                </p>
              </div>
            )}

            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-3 flex items-center gap-2">
                <Shield className="w-4 h-4 text-indigo-500" />
                {t.spaces.guardrailsTitle}
              </h3>
              <div className="space-y-2.5 text-sm text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input type="checkbox" checked={editGuardrails.blockDirectPvc} onChange={(e) => setEditGuardrails({ ...editGuardrails, blockDirectPvc: e.target.checked })} />
                  {t.spaces.guardPvc}
                </label>
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input type="checkbox" checked={editGuardrails.blockDirectExposure} onChange={(e) => setEditGuardrails({ ...editGuardrails, blockDirectExposure: e.target.checked })} />
                  {t.spaces.guardExposure}
                </label>
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input type="checkbox" checked={editGuardrails.blockHostPath} onChange={(e) => setEditGuardrails({ ...editGuardrails, blockHostPath: e.target.checked })} />
                  {t.spaces.guardHostPath}
                </label>
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input type="checkbox" checked={editGuardrails.blockStatefulDelete} onChange={(e) => setEditGuardrails({ ...editGuardrails, blockStatefulDelete: e.target.checked })} />
                  {t.spaces.guardStatefulDel}
                </label>
              </div>
            </div>

            <WorkloadGuardrailsFields value={editGuardrails} saved={activeSpace.guardrails ?? editGuardrails} lang={lang} onChange={setEditGuardrails} />

            <div className="pt-4 border-t border-slate-100 dark:border-white/10">
              <label className="kb-label">{t.spaces.fieldRegistry}</label>
              <select value={editRegistryId} onChange={(e) => setEditRegistryId(e.target.value)} className="kb-input">
                <option value="">{zh ? '暂不绑定' : 'None'}</option>
                {registries.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.url})
                  </option>
                ))}
              </select>
            </div>

            {(() => {
              const b = computeTeamBudget(activeSpace.teamId, activeSpace.id);
              return (
                <div className="pt-4 border-t border-slate-100 dark:border-white/10 space-y-3">
                  {b.hasAnyBudget && (
                    <div className="rounded-xl bg-indigo-50/70 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 px-3 py-2 text-xs text-indigo-800 dark:text-indigo-200 leading-relaxed">
                      <span className="font-semibold">
                        {teamDisplayName(b.team?.name, activeSpace.teamId)} · {zh ? '本空间可分配上限（含当前空间）' : 'Available team budget (incl. this space)'}：
                      </span>
                      {[
                        b.limCPU > 0 ? `CPU ${fmtNum(b.remCPU)}${zh ? ' 核' : 'c'}` : '',
                        b.limMem > 0 ? `${zh ? '内存' : 'Mem'} ${fmtNum(b.remMem)}Gi` : '',
                        b.limStorage > 0 ? `${zh ? '存储' : 'Storage'} ${fmtNum(b.remStorage)}Gi` : '',
                        b.limPods > 0 ? `${zh ? '实例' : 'Pods'} ${b.remPods}` : '',
                      ].filter(Boolean).join(' · ')}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaCpu}{b.limCPU > 0 ? ' *' : ''}</label>
                      <input required={b.limCPU > 0} value={editQuota.cpuLimit} onChange={(e) => setEditQuota({ ...editQuota, cpuLimit: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaMem}{b.limMem > 0 ? ' *' : ''}</label>
                      <input required={b.limMem > 0} value={editQuota.memoryLimit} onChange={(e) => setEditQuota({ ...editQuota, memoryLimit: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaStorage}{b.limStorage > 0 ? ' *' : ''}</label>
                      <input required={b.limStorage > 0} value={editQuota.storageLimit} onChange={(e) => setEditQuota({ ...editQuota, storageLimit: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{t.spaces.fieldQuotaPods}{b.limPods > 0 ? ' *' : ''}</label>
                      <input required={b.limPods > 0} min={b.limPods > 0 ? 1 : 0} type="number" value={editQuota.maxPods} onChange={(e) => setEditQuota({ ...editQuota, maxPods: Number(e.target.value) })} className="kb-input kb-mono" />
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="flex items-center gap-3">
              <button type="submit" disabled={saving} className="kb-btn-primary">
                {t.spaces.saveSettings}
              </button>
              {settingsSaved && <span className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">{t.spaces.savedSuccess}</span>}
            </div>
          </form>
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
              <div
                className={`p-3 rounded-xl text-xs font-medium flex items-center gap-2 ${
                  diagReport.healthy
                    ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
                }`}
              >
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                {zh ? '实例就绪 '+diagReport.readyPods+'/'+diagReport.totalPods+' · 服务 '+diagReport.services.length+' · 告警事件 '+diagReport.warningEvents.length+'。请另行核对存储绑定和业务访问。' : diagReport.summary}
              </div>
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

        {restoreSnapshot && <ProductionReview space={activeSpace} change={{action:'restore',snapshotId:restoreSnapshot}} canExecute={canExecute} onClose={()=>setRestoreSnapshot(undefined)}
          onDone={requested=>{setRestoreSnapshot(undefined);setSnapMsg(requested?(zh?'已提交申请':'Requested'):(zh?'已下发，请验证工作负载和业务访问。':'Applied. Verify rollout and service.'));loadWorkbench(activeSpace);onRefreshGlobal();}}/>}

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
          <div className="fixed inset-0 bg-slate-950/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-4xl max-h-[80vh] flex flex-col overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-white/10 flex items-center justify-between">
                <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-2 kb-mono">
                  <FileText className="w-4 h-4 text-indigo-500" />
                  {logTarget.title}
                </div>
                <button onClick={() => setLogTarget(null)} className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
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
                <input required value={buildForm.gitUrl} onChange={(e) => setBuildForm({ ...buildForm, gitUrl: e.target.value })} className="kb-input kb-mono" placeholder="https://github.com/org/repo.git" />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="kb-label">{zh ? '分支或引用' : 'Branch / Ref'}</label>
                  <input value={buildForm.gitRef} onChange={(e) => setBuildForm({ ...buildForm, gitRef: e.target.value })} className="kb-input kb-mono" />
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

  // --- Spaces Grid List View ---
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">{t.spaces.title}</h1>
          <p className="text-sm text-slate-500 dark:text-zinc-400 mt-0.5">{t.spaces.subtitle}</p>
        </div>
        {listTab === 'spaces' && spaces.length > 0 && (
          <button onClick={openCreate} className="kb-btn-primary shrink-0">
            <Plus className="w-4 h-4" />
            {t.spaces.createBtn}
          </button>
        )}
      </div>

      <div className="kb-section-tabs">
        <button
          aria-pressed={listTab === 'spaces'}
          onClick={() => {
            setListTab('spaces');
            window.location.hash = '#/spaces';
          }}
        >
          {zh ? `项目空间 (${spaces.length})` : `Spaces (${spaces.length})`}
        </button>
        <button
          aria-pressed={listTab === 'templates'}
          onClick={() => {
            setListTab('templates');
            window.location.hash = '#/spaces/templates';
          }}
        >
          {zh
            ? `自助空间模板${templateCount !== null ? ` (${templateCount})` : ''}`
            : `Self-service Templates${templateCount !== null ? ` (${templateCount})` : ''}`}
        </button>
      </div>

      {listTab === 'templates' ? (
        <SpaceTemplatesPanel
          clusters={clusters}
          teams={teams}
          registries={registries}
          onRefreshGlobal={() => {
            loadSpaces();
            onRefreshGlobal();
          }}
          onCountChange={setTemplateCount}
        />
      ) : loading ? (
        <div className="text-sm text-slate-400 py-12 text-center">{t.common.loading}</div>
      ) : spaceError ? (
        <div role="alert" className="kb-card p-5 space-y-3"><p>{spaceError}</p><button className="kb-btn-secondary" onClick={loadSpaces}>{t.common.refresh}</button></div>
      ) : spaces.length === 0 ? (
        <div className="kb-card p-10 text-center space-y-3">
          <Layers className="w-8 h-8 text-slate-300 dark:text-zinc-700 mx-auto" />
          <p className="text-sm text-slate-600 dark:text-zinc-300 max-w-md mx-auto">
            {teamFilter ? (zh?'当前团队暂无匹配的项目空间。':'No spaces for this team.') : t.spaces.noSpaces}
          </p>
          <div className="flex flex-wrap justify-center gap-2.5 pt-1">
            <a href="#/portal" className="kb-btn-primary">
              {zh ? '去「我的工作空间」一键领取' : 'Claim in My Workspace'}
            </a>
            <button onClick={openCreate} className="kb-btn-secondary">
              <Plus className="w-4 h-4" />
              {t.spaces.createBtn}
            </button>
          </div>
        </div>
      ) : (
        <section className="kb-card kb-space-list">
          <header>
            <h2 className="shrink-0">{zh?'项目空间':'Spaces'} <span>{visibleSpaces.length}</span></h2>
            <div className="flex flex-wrap items-center gap-2">
              {(canExecute || teams.length > 1) && (
                <select aria-label={t.spaces.filterTeam} value={teamFilter} onChange={(e) => { setTeamFilter(e.target.value); setSpacePage(1); }} className="kb-input !w-auto min-w-[130px] py-1.5 text-xs">
                  <option value="">{zh ? '全部团队' : 'All teams'}</option>
                  {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
                </select>
              )}
              <select aria-label={zh ? '环境筛选' : 'Filter environment'} value={envFilter} onChange={(e) => { setEnvFilter(e.target.value); setSpacePage(1); }} className="kb-input !w-auto min-w-[110px] py-1.5 text-xs">
                <option value="">{zh ? '全部环境' : 'All envs'}</option>
                <option value="__prod__">{zh ? '生产保护' : 'Protected prod'}</option>
                {availableEnvs.map((ev) => (
                  <option key={ev} value={ev}>{formatEnvLabel(ev, zh)}</option>
                ))}
              </select>
              <label>
                <Search size={15}/>
                <input type="search" value={spaceSearch} onChange={e=>{setSpaceSearch(e.target.value);setSpacePage(1);}}
                  aria-label={zh?'查找项目空间':'Find a space'}
                  placeholder={zh?'按名称、命名空间或负责人查找':'Space, namespace or owner'}/>
              </label>
            </div>
          </header>
          {!visibleSpaces.length && <p className="p-6 text-center">{zh?'没有匹配的空间。':'No matching spaces.'} <button className="kb-text-link" onClick={()=>{setSpaceSearch('');setEnvFilter('');}}>{zh?'清空筛选':'Clear filters'}</button></p>}
          {pagedSpaces.map(sp=>{
            const prod=isProduction(sp);
            const controlled=sp.strictGuardrails || sp.guardrails?.restrictEgress || sp.guardrails?.restrictSecrets || sp.guardrails?.restrictServiceAccounts || sp.guardrails?.disableServiceAccountAutomount;
            const status=prod?(zh?'生产保护':'Production protection'):sp.frozen?t.spaces.frozenBadge:sp.sleeping?t.spaces.sleepingBadge:controlled?t.spaces.guardrailsOn:t.spaces.guardrailsOff;
            const Icon=prod?ShieldCheck:sp.frozen?Lock:sp.sleeping?Snowflake:controlled?ShieldCheck:Shield;
            const href='#/spaces/'+sp.id;
            return <article className="kb-space-row" key={sp.id} data-prod={prod}>
              <div className="kb-space-id">
                <span className="kb-protected-mark">{prod?<ShieldCheck size={16}/>:<Layers size={16}/>}</span>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <a className="kb-item-name truncate" href={href}>{sp.name}</a>
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 shrink-0">
                      {purpose(sp)}
                    </span>
                  </div>
                  <p className="truncate" title={[sp.clusterName || sp.clusterId, sp.namespace, sp.description].filter(Boolean).join(' · ')}>
                    <span className="kb-mono">{sp.clusterName || sp.clusterId} / {sp.namespace}</span>
                    {sp.description ? ` · ${sp.description}` : ''}
                  </p>
                </div>
              </div>
              <div className="min-w-0"><strong className="truncate block">{teamDisplayName(sp.teamName, sp.teamId)}</strong>
                <p className="truncate">{sp.ownerUsername?formatMemberLabel(sp.ownerUsername, memberNames):zh?'未指定负责人':'No owner'}</p></div>
              <div className="min-w-0">
                <span className="kb-space-policy truncate"><Icon size={13}/>{status}</span>
                {prod && <p className="truncate">{zh?'限制工具直写':'Direct writes restricted'}</p>}
              </div>
              <div className="min-w-0">
                <strong className="truncate block">{[sp.quota?.cpuLimit && 'CPU '+sp.quota.cpuLimit, sp.quota?.memoryLimit && (zh?'内存 ':'Mem ')+sp.quota.memoryLimit].filter(Boolean).join(' · ')|| (zh?'未设配额':'No quota')}</strong>
                <p className="truncate">{formatTime(sp.createdAt)}</p>
              </div>
              <div className="kb-space-actions">
                <a href={href} className="kb-btn-secondary !py-1 !px-2.5 !text-xs shrink-0">{zh?'查看':'Open'}</a>
                {prod ? (
                  <>
                    <a href={'#/production/'+sp.id} className="kb-text-link text-xs whitespace-nowrap w-9 justify-center">{zh?'生产':'Prod'}</a>
                    <span className="w-[22px] shrink-0" aria-hidden="true" />
                  </>
                ) : (
                  <>
                    <button onClick={()=>onGoIssuePack(sp.id)} className="kb-text-link text-xs whitespace-nowrap w-9 justify-center">{zh?'授权':'Grant'}</button>
                    <button className="kb-icon-action kb-delete !p-1 w-[22px] shrink-0 flex items-center justify-center" disabled={sp.frozen} aria-label={t.common.delete+' '+sp.name}
                      title={t.common.delete+' '+sp.name} onClick={async()=>{
                        if(!confirm(t.common.confirmDelete+'\n'+sp.name+' / '+sp.namespace)) return;
                        try { await api.deleteSpace(sp.id); loadSpaces(); onRefreshGlobal(); }
                        catch (err: any) { alert(err?.message || (zh?'删除未完成，请核对空间权限和保护状态。':'Could not delete. Check access and space protection.')); }
                      }}><Trash2 size={14}/></button>
                  </>
                )}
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
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{t.spaces.fieldRegistry}</label>
                <select value={form.registryId} onChange={(e) => setForm({ ...form, registryId: e.target.value })} className="kb-input">
                  <option value="">{zh?'暂不绑定':'Optional'}</option>
                  {registries.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </div>
              <div>
                <label className="kb-label">{t.spaces.fieldTtlDays}</label>
                <input type="number" value={form.ttlDays} onChange={(e) => setForm({ ...form, ttlDays: Number(e.target.value) })} className="kb-input kb-mono" />
              </div>
              <div className="sm:col-span-2">
                <label className="kb-label">{zh?'定时休眠（每天到点暂停省资源，次日可在空间页一键恢复）':'Auto-sleep schedule (HH:MM, optional)'}</label>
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
