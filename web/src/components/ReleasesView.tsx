import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Lock,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  AppRelease,
  ReleaseDiffItem,
  ReleaseTrack,
  Space,
  Team,
} from '../api';
import { useI18n } from '../i18n';
import { formatEnvLabel } from '../envLabel';
import { isProduction, ProductionReview } from './ProductionReview';
import { ReleaseHistory } from './ReleaseHistory';
import { ReleaseDiffModal } from './ReleaseDiffModal';
import { ComponentChangeSummary, ReleaseActionModal, ReleaseActionMode } from './ReleaseActionModal';
import { ActiveRolloutSession } from './RolloutMonitorPanel';
import { stageStatus, summarizeTrackReleases } from './workbench';

interface Props {
  initialTrack?: string;
  canExecute: boolean;
  spaces: Space[];
  teams: Team[];
  onRefreshGlobal: () => void;
}

type TrackFilter = 'all' | 'review' | 'live' | 'issue';
const TRACK_PAGE_SIZE = 10;

function parseSecretMapText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function formatSecretMapText(m?: Record<string, string>): string {
  if (!m) return '';
  return Object.entries(m)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function getTrackVersionCount(tr: ReleaseTrack): number {
  return tr.releaseTotal ?? tr.releaseSummary?.total ?? (tr.releases || []).length;
}

function trackSummaryState(tr: ReleaseTrack): {
  hasLive: boolean;
  hasDeploying: boolean;
  hasApproval: boolean;
  hasVerify: boolean;
  hasIssue: boolean;
  liveVersion: string;
  deployingVersion: string;
  pendingApprovalVersion: string;
} {
  const rels = tr.releases || [];
  const { liveProdRelease, deployingRelease, pendingApprovalRelease } = summarizeTrackReleases(tr);
  const summary = tr.releaseSummary;
  const hasDeploying = Boolean(
    deployingRelease || summary?.hasDeployingProd || (summary?.deployingProd && summary.deployingProd > 0)
  );
  const hasApproval = Boolean(summary?.hasPendingApproval || pendingApprovalRelease);
  const hasVerify =
    !!tr.testSpaceId &&
    (Boolean(summary?.hasTestPendingVerify) ||
      rels.some((r) => r.testStatus === 'deployed' && !r.testVerifiedAt && r.id !== liveProdRelease?.id));
  const hasIssue = Boolean(summary?.hasFailed || rels.some((r) => r.prodStatus === 'failed' || r.testStatus === 'failed'));
  return {
    hasLive: Boolean(liveProdRelease || (summary && summary.deployedProd > 0)),
    hasDeploying,
    hasApproval,
    hasVerify,
    hasIssue,
    liveVersion: liveProdRelease?.version || '',
    deployingVersion: deployingRelease?.version || '',
    pendingApprovalVersion: pendingApprovalRelease?.version || '',
  };
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 767px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = (ev: MediaQueryListEvent) => setIsMobile(ev.matches);
    setIsMobile(mq.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  return isMobile;
}

export const ReleasesView: React.FC<Props> = ({ initialTrack, spaces, teams, onRefreshGlobal, canExecute }) => {
  const isMobile = useIsMobileViewport();
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);
  const teamDisplayName = (name?: string, id?: string) =>
    zh && (name === 'Default Team' || (!name && id === 'default'))
      ? '默认团队'
      : !zh && (name === '默认团队' || (!name && id === 'default'))
        ? 'Default Team'
        : name || id || '—';

  const [tracks, setTracks] = useState<ReleaseTrack[]>([]);
  const [trackError, setTrackError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errMsg, setErrMsg] = useState('');
  const [toast, setToast] = useState('');

  // Master list controls
  const [search, setSearch] = useState('');
  const [teamFilter, setTeamFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<TrackFilter>('all');
  const [page, setPage] = useState(1);

  // Create / Edit Track Modal
  const [showTrackModal, setShowTrackModal] = useState(false);
  const [editTrackId, setEditTrackId] = useState<string | null>(null);
  const defaults = {
    name: '',
    description: '',
    teamId: teams[0]?.id || '',
    devSpaceId: '',
    testSpaceId: '',
    prodSpaceId: '',
    testReplicas: 1,
    testGatewayHost: '',
    testSecretMap: '',
    prodReplicas: 2,
    prodCpuLimit: '1000m',
    prodMemLimit: '1Gi',
    prodGatewayHost: '',
    prodRegistryPrefix: '',
    prodSecretMap: '',
    requireTestPass: true,
    autoFreezeProd: true,
  };
  const [trackForm, setTrackForm] = useState(defaults);
  const [restore, setRestore] = useState<{ space: Space; release: AppRelease }>();

  const openCreateTrack = () => {
    setErrMsg('');
    setEditTrackId(null);
    setTrackForm({ ...defaults, teamId: teamFilter || teams[0]?.id || '' });
    setShowTrackModal(true);
  };

  const openEditTrack = (tr: ReleaseTrack) => {
    setErrMsg('');
    setEditTrackId(tr.id);
    setTrackForm({
      name: tr.name,
      description: tr.description || '',
      teamId: tr.teamId,
      devSpaceId: tr.devSpaceId || '',
      testSpaceId: tr.testSpaceId || '',
      prodSpaceId: tr.prodSpaceId || '',
      testReplicas: tr.testOverlay?.replicas ?? 1,
      testGatewayHost: tr.testOverlay?.gatewayHost || '',
      testSecretMap: formatSecretMapText(tr.testOverlay?.vaultSecretMap),
      prodReplicas: tr.prodOverlay?.replicas ?? 2,
      prodCpuLimit: tr.prodOverlay?.cpuLimit || '',
      prodMemLimit: tr.prodOverlay?.memoryLimit || '',
      prodGatewayHost: tr.prodOverlay?.gatewayHost || '',
      prodRegistryPrefix: tr.prodOverlay?.registryPrefix || '',
      prodSecretMap: formatSecretMapText(tr.prodOverlay?.vaultSecretMap),
      requireTestPass: tr.requireTestPass,
      autoFreezeProd: tr.autoFreezeProd,
    });
    setShowTrackModal(true);
  };

  const teamSpaces = spaces.filter((s) => s.teamId === trackForm.teamId);
  const eligibleFor = (stage: 'dev' | 'test' | 'prod') =>
    teamSpaces.filter(
      (sp) =>
        (stage === 'prod' ? !sp.sleeping : sp.id === (stage === 'dev' ? trackForm.devSpaceId : trackForm.testSpaceId) || (!sp.frozen && !isProduction(sp))) &&
        (stage === 'dev' || sp.id !== trackForm.devSpaceId) &&
        (stage === 'test' || sp.id !== trackForm.testSpaceId) &&
        (stage === 'prod' || sp.id !== trackForm.prodSpaceId)
    );

  // Cut Release Modal
  const [cutTrack, setCutTrack] = useState<ReleaseTrack | null>(null);
  const [cutForm, setCutForm] = useState({ version: '', notes: '' });

  // Split-pane Diff Modal
  const [diffModal, setDiffModal] = useState<{
    release: AppRelease;
    stage: 'test' | 'prod';
    stageLabel?: string;
    targetSpaceName: string;
    targetNamespace: string;
    clusterName: string;
    diffs: ReleaseDiffItem[];
  } | null>(null);

  const [busyId, setBusyId] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [actionModal, setActionModal] = useState<{
    track: ReleaseTrack;
    release: AppRelease;
    mode: ReleaseActionMode;
    currentVersion?: string;
  } | null>(null);
  const [activeRollout, setActiveRollout] = useState<ActiveRolloutSession | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 4000);
  };

  const loadSeqRef = React.useRef(0);
  const activeLoadSeqRef = React.useRef(0);
  const activeLoadInFlightRef = React.useRef(false);
  const silentLoadInFlightRef = React.useRef(false);
  const tracksRef = React.useRef<ReleaseTrack[]>([]);
  const detailRelSeqRef = React.useRef(0);
  const [detailReleases, setDetailReleases] = useState<{ trackId: string; items: AppRelease[] } | null>(null);
  const [detailRelLoading, setDetailRelLoading] = useState(false);
  const [detailRelError, setDetailRelError] = useState(false);

  const trackPollFingerprint = (items: ReleaseTrack[]) =>
    items
      .map((tr) => {
        const s = tr.releaseSummary;
        return [
          tr.id,
          tr.activeProdRelease?.id || '',
          tr.deployingProdRelease?.id || s?.deployingProdRelease?.id || '',
          s?.hasDeployingProd ? '1' : '0',
          s?.deployingProd || 0,
          s?.failedRelease?.id || '',
        ].join(':');
      })
      .join('|');

  const load = async (silent = false) => {
    // Avoid overlapping silent polls or letting a silent poll supersede an active load.
    if (silent && (activeLoadInFlightRef.current || silentLoadInFlightRef.current)) return;

    const seq = ++loadSeqRef.current;
    const activeSeq = silent ? activeLoadSeqRef.current : ++activeLoadSeqRef.current;
    if (silent) {
      silentLoadInFlightRef.current = true;
    } else {
      activeLoadInFlightRef.current = true;
      setLoading(true);
    }

    try {
      const res = await api.listReleaseTracks({ releaseLimit: 0 });
      if (seq !== loadSeqRef.current) return;
      const nextItems = res.items || [];
      const changedState = !silent || trackPollFingerprint(tracksRef.current) !== trackPollFingerprint(nextItems);
      tracksRef.current = nextItems;
      setTracks(nextItems);
      setTrackError(false);
      // Only bump refreshTick on active loads or when deploying/live/failed state actually changed
      // so silent polling never repeatedly re-fetches full track detail history.
      if (changedState) setRefreshTick((n) => n + 1);
    } catch {
      if (seq !== loadSeqRef.current) return;
      if (!silent) {
        tracksRef.current = [];
        setTracks([]);
        setTrackError(true);
      }
    } finally {
      if (silent) {
        silentLoadInFlightRef.current = false;
      } else if (activeSeq === activeLoadSeqRef.current) {
        activeLoadInFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const hasDeployingTrack = useMemo(
    () => tracks.some((tr) => trackSummaryState(tr).hasDeploying),
    [tracks]
  );

  // Bounded refresh only when at least one track is actively deploying to production.
  // 20 polls x 10s = 200s (> 3m backend default wait), paused while document is hidden.
  useEffect(() => {
    if (!hasDeployingTrack) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      attempts += 1;
      if (attempts > 20) {
        window.clearInterval(timer);
        return;
      }
      void load(true);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [hasDeployingTrack]);

  useEffect(() => {
    setActiveRollout(null);
  }, [initialTrack]);

  const activeTrack = initialTrack ? tracks.find((tr) => tr.id === initialTrack) || null : null;
  const activeTrackNeedsHistory = Boolean(
    activeTrack &&
      (activeTrack.releasesHasMore ||
        ((activeTrack.releaseTotal ?? activeTrack.releaseSummary?.total ?? 0) > (activeTrack.releases?.length ?? 0)))
  );

  useEffect(() => {
    if (!activeTrack || !activeTrackNeedsHistory) {
      setDetailReleases(null);
      setDetailRelError(false);
      setDetailRelLoading(false);
      return;
    }
    const seq = ++detailRelSeqRef.current;
    setDetailRelLoading(true);
    setDetailRelError(false);
    api
      .listTrackReleases(activeTrack.id)
      .then((res) => {
        if (seq !== detailRelSeqRef.current) return;
        setDetailReleases({ trackId: activeTrack.id, items: res.items || [] });
      })
      .catch(() => {
        if (seq !== detailRelSeqRef.current) return;
        setDetailRelError(true);
      })
      .finally(() => {
        if (seq === detailRelSeqRef.current) setDetailRelLoading(false);
      });
  }, [activeTrack?.id, activeTrackNeedsHistory, refreshTick]);

  const hydratedActiveTrack = useMemo(() => {
    if (!activeTrack) return null;
    if (detailReleases && detailReleases.trackId === activeTrack.id) {
      return { ...activeTrack, releases: detailReleases.items, releasesHasMore: false };
    }
    return activeTrack;
  }, [activeTrack, detailReleases]);

  const spaceById = useMemo(() => new Map(spaces.map((s) => [s.id, s])), [spaces]);

  const scopeFilteredTracks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tracks.filter((tr) => {
      if (teamFilter && tr.teamId !== teamFilter) return false;
      if (q) {
        const devName = spaceById.get(tr.devSpaceId)?.name || tr.devSpaceName || '';
        const testName = (tr.testSpaceId && spaceById.get(tr.testSpaceId)?.name) || tr.testSpaceName || '';
        const prodName = (tr.prodSpaceId && spaceById.get(tr.prodSpaceId)?.name) || tr.prodSpaceName || '';
        const teamLabel = teamDisplayName(tr.teamName, tr.teamId);
        const hit =
          tr.name.toLowerCase().includes(q) ||
          (tr.description || '').toLowerCase().includes(q) ||
          (tr.teamName || '').toLowerCase().includes(q) ||
          teamLabel.toLowerCase().includes(q) ||
          devName.toLowerCase().includes(q) ||
          testName.toLowerCase().includes(q) ||
          prodName.toLowerCase().includes(q) ||
          (tr.releases || []).some((r) => (r.version || '').toLowerCase().includes(q)) ||
          [
            tr.latestRelease,
            tr.activeProdRelease,
            tr.deployingProdRelease,
            tr.releaseSummary?.deployingProdRelease,
            tr.releaseSummary?.pendingApprovalRelease,
            tr.releaseSummary?.failedRelease,
          ].some((r) => (r?.version || '').toLowerCase().includes(q));
        if (!hit) return false;
      }
      return true;
    });
  }, [tracks, spaceById, search, teamFilter, zh]);

  const filteredTracks = useMemo(() => {
    return scopeFilteredTracks.filter((tr) => {
      const st = trackSummaryState(tr);
      if (statusFilter === 'live') return st.hasLive;
      if (statusFilter === 'review') return st.hasDeploying || st.hasApproval || st.hasVerify;
      if (statusFilter === 'issue') return st.hasIssue;
      return true;
    });
  }, [scopeFilteredTracks, statusFilter]);

  const hasTrackFilters = Boolean(teamFilter || search.trim() || statusFilter !== 'all');
  const resetTrackFilters = () => {
    setSearch('');
    setTeamFilter('');
    setStatusFilter('all');
    setPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(filteredTracks.length / TRACK_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageTracks = filteredTracks.slice((safePage - 1) * TRACK_PAGE_SIZE, safePage * TRACK_PAGE_SIZE);

  const missingTest = !!trackForm.prodSpaceId && !trackForm.testSpaceId && trackForm.requireTestPass;

  const handleSaveTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    if (missingTest) return;
    setBusyId('save-track');
    setErrMsg('');
    const payload = {
      name: trackForm.name,
      description: trackForm.description,
      teamId: trackForm.teamId || undefined,
      devSpaceId: trackForm.devSpaceId,
      testSpaceId: trackForm.testSpaceId || undefined,
      prodSpaceId: trackForm.prodSpaceId || undefined,
      testOverlay: {
        replicas: Number(trackForm.testReplicas) || undefined,
        gatewayHost: trackForm.testGatewayHost.trim() || undefined,
        vaultSecretMap: parseSecretMapText(trackForm.testSecretMap),
      },
      prodOverlay: {
        replicas: Number(trackForm.prodReplicas) || undefined,
        cpuLimit: trackForm.prodCpuLimit.trim() || undefined,
        memoryLimit: trackForm.prodMemLimit.trim() || undefined,
        gatewayHost: trackForm.prodGatewayHost.trim() || undefined,
        registryPrefix: trackForm.prodRegistryPrefix.trim() || undefined,
        vaultSecretMap: parseSecretMapText(trackForm.prodSecretMap),
      },
      requireTestPass: trackForm.requireTestPass,
      autoFreezeProd: trackForm.autoFreezeProd,
    };
    try {
      if (editTrackId) {
        await api.updateReleaseTrack(editTrackId, payload);
        showToast(zh ? '已保存发布通道配置。' : 'Release track updated.');
      } else {
        await api.createReleaseTrack(payload);
        showToast(zh ? '已创建发布通道。' : 'Release track created.');
      }
      setShowTrackModal(false);
      setEditTrackId(null);
      onRefreshGlobal();
      await load();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleCutRelease = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cutTrack) return;
    setBusyId('cut');
    setErrMsg('');
    try {
      const rel = await api.cutRelease(cutTrack.id, cutForm);
      setCutTrack(null);
      setCutForm({ version: '', notes: '' });
      await load();
      showToast(
        zh
          ? `已创建版本 ${rel.version}，包含 ${rel.resources?.length || 0} 项资源配置。`
          : `Release ${rel.version} captured (${rel.resources?.length || 0} resources)`
      );
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleOpenDiff = async (rel: AppRelease, stage: 'test' | 'prod') => {
    setBusyId(`diff-${rel.id}-${stage}`);
    try {
      const res = await api.diffRelease(rel.id, stage);
      const tr = tracks.find((item) => item.id === rel.trackId);
      const rawStageEnv = stage === 'prod' ? tr?.prodEnv || 'prod' : tr?.testEnv || 'test';
      setDiffModal({
        release: rel,
        stage,
        stageLabel: formatEnvLabel(rawStageEnv, zh),
        targetSpaceName: res.targetSpaceName,
        targetNamespace: res.targetNamespace,
        clusterName: res.clusterName,
        diffs: res.diffs || [],
      });
    } catch (e: any) {
      setReviewError(e.message || (zh ? '未能获取变更差异。' : 'Could not load diff.'));
    } finally {
      setBusyId('');
    }
  };

  const reviewMessage = (error: unknown) => {
    const raw = error instanceof Error ? error.message : '';
    if (!zh) return raw || 'Unable to confirm the release. Check the test space.';
    if (/not ready/.test(raw)) return '工作负载或服务后端尚未就绪。请在测试空间查看镜像、事件与服务状态，再确认验收。';
    if (/target changed|identity missing|configuration unavailable|identity is unavailable/.test(raw)) return '测试目标已变化或缺少部署记录，请核对差异后重新部署到测试环境。';
    if (/production review/.test(raw)) return '请先处理进行中的生产审批，再部署到测试环境。';
    if (/another test operation/.test(raw)) return '该空间正在处理另一项测试操作，请稍后刷新。';
    return '测试操作未完成，请检查集群连接、空间状态与操作权限。';
  };

  const launchRolloutMonitor = (
    tr: ReleaseTrack,
    stage: 'dev' | 'test' | 'prod',
    actionType: 'upgrade' | 'rollback' | 'inspect',
    version: string,
    fromVersion: string | undefined,
    changedItems: ComponentChangeSummary[]
  ) => {
    const spaceId = stage === 'prod' ? tr.prodSpaceId : stage === 'test' ? tr.testSpaceId : tr.devSpaceId;
    if (!spaceId) return;
    const sp = spaces.find((s) => s.id === spaceId);
    setActiveRollout({
      id: `${spaceId}-${version}-${Date.now()}`,
      stage,
      actionType,
      version,
      fromVersion,
      spaceId,
      spaceName:
        (stage === 'prod' ? tr.prodSpaceName : stage === 'test' ? tr.testSpaceName : tr.devSpaceName) ||
        sp?.name ||
        spaceId,
      clusterId: sp?.clusterId || '',
      namespace:
        (stage === 'prod' ? tr.prodNamespace : stage === 'test' ? tr.testNamespace : tr.devNamespace) ||
        sp?.namespace ||
        '',
      startedAt: Date.now(),
      changedItems,
      drawerOpen: true,
    });
  };

  const handleConfirmAction = async ({
    reason,
    executeNow,
    summaries,
  }: {
    reason: string;
    executeNow: boolean;
    summaries: ComponentChangeSummary[];
  }) => {
    if (!actionModal) return;
    const { track: tr, release: rel, mode, currentVersion } = actionModal;
    const changedItems = summaries.filter((s) => s.action === 'create' || s.action === 'update');
    setReviewError('');
    setBusyId(`action-${rel.id}`);
    try {
      if (mode === 'test_deploy' || mode === 'test_rollback') {
        const res = await api.promoteReleaseToTest(rel.id);
        setActionModal(null);
        launchRolloutMonitor(tr, 'test', mode === 'test_rollback' ? 'rollback' : 'upgrade', rel.version, currentVersion, changedItems);
        await load();
        showToast(
          zh
            ? `已将 ${rel.version} 的 ${res.applied} 项资源下发到测试环境，正在追踪各组件滚动进度。`
            : `Applied ${res.applied} resources for ${rel.version} in Test. Live rollout opened.`
        );
      } else if (mode === 'prod_approve') {
        if (!rel.prodApprovalRequestId) {
          throw new Error(zh ? '找不到对应的待审批单，请刷新重试。' : 'Pending approval request not found.');
        }
        await api.approveRequest(rel.prodApprovalRequestId, { reason });
        setActionModal(null);
        launchRolloutMonitor(tr, 'prod', 'upgrade', rel.version, currentVersion, changedItems);
        await load();
        onRefreshGlobal();
        showToast(zh ? `已批准并开始将 ${rel.version} 滚动发布至生产环境。` : `Approved and started production rollout for ${rel.version}.`);
      } else if (mode === 'prod_promote' || mode === 'prod_rollback') {
        const isRollback = mode === 'prod_rollback';
        const res = await api.promoteReleaseToProd(rel.id, { reason, executeNow, rollback: isRollback });
        setActionModal(null);
        await load();
        onRefreshGlobal();
        if (res.executed) {
          launchRolloutMonitor(tr, 'prod', isRollback ? 'rollback' : 'upgrade', rel.version, currentVersion, changedItems);
          showToast(
            zh
              ? (isRollback ? `已开始将生产环境回滚至 ${rel.version}，正在实时追踪组件还原进度。` : `已开始将 ${rel.version} 滚动上线至生产环境，正在实时追踪进度。`)
              : (isRollback ? `Production rollback to ${rel.version} started.` : `Production rollout for ${rel.version} started.`)
          );
        } else {
          showToast(
            zh
              ? (isRollback ? `已提交回滚生产至 ${rel.version} 的审批申请。` : `已提交 ${rel.version} 生产上线审批申请。`)
              : (isRollback ? `Submitted rollback request for ${rel.version}.` : `Submitted ${rel.version} for production approval.`)
          );
        }
      }
    } finally {
      setBusyId('');
    }
  };

  const handleVerifyTest = async (rel: AppRelease) => {
    setReviewError('');
    setBusyId(`verify-${rel.id}`);
    try {
      await api.verifyReleaseTest(rel.id);
      await load();
      showToast(zh ? `版本 ${rel.version} 已通过测试验收，现在可发布到生产环境。` : `QA Verified ${rel.version}`);
    } catch (e: any) {
      setReviewError(reviewMessage(e));
    } finally {
      setBusyId('');
    }
  };

  const handleExportHelm = async (tr: ReleaseTrack, rel: AppRelease, stage: 'dev' | 'test' | 'prod') => {
    setBusyId(`helm-${rel.id}`);
    try {
      await api.downloadReleaseHelm(rel.id, stage, `${tr.name}-${rel.version}.tgz`);
      showToast(zh ? `已导出 Helm v3 包：${tr.name}-${rel.version}.tgz` : `Exported Helm chart ${tr.name}-${rel.version}.tgz`);
    } catch (e: any) {
      setReviewError(e.message || (zh ? '导出 Helm 包失败。' : 'Export Helm failed.'));
    } finally {
      setBusyId('');
    }
  };

  const handleDeleteTrack = async (tr: ReleaseTrack) => {
    if (!confirm(zh ? `确认删除发布通道「${tr.name}」及其版本历史？` : `Delete release track "${tr.name}" and its version history?`)) return;
    setBusyId(`del-${tr.id}`);
    try {
      await api.deleteReleaseTrack(tr.id);
      if (initialTrack === tr.id) window.location.hash = '#/releases';
      onRefreshGlobal();
      await load();
      showToast(zh ? `已删除发布通道「${tr.name}」。` : `Deleted track "${tr.name}".`);
    } catch (e: any) {
      setReviewError(e.message || (zh ? '删除发布通道失败。' : 'Failed to delete track.'));
    } finally {
      setBusyId('');
    }
  };

  const openTrackDetail = (trackId: string) => {
    setReviewError('');
    window.location.hash = '#/releases?track=' + encodeURIComponent(trackId);
  };

  const stageDotTone = (tone: string) =>
    tone === 'good'
      ? 'bg-emerald-500'
      : tone === 'danger'
        ? 'bg-rose-500'
        : tone === 'attention'
          ? 'bg-amber-500'
          : 'bg-slate-300 dark:bg-zinc-600';

  return (
    <div className="space-y-5">
      {/* Header — Single unified header (NO duplicate card header in detail view!) */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {activeTrack ? (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                <a
                  href="#/releases"
                  className="text-slate-400 hover:text-indigo-600 dark:text-zinc-400 font-medium text-sm inline-flex items-center gap-1"
                >
                  <ArrowLeft className="w-4 h-4" />
                  {t.releases.title}
                </a>
                <span className="text-slate-300 dark:text-zinc-600">/</span>
                <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                  {activeTrack.name}
                </h1>
                {activeTrack.teamName && (
                  <span className="px-2 py-0.5 text-[11px] rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                    {teamDisplayName(activeTrack.teamName, activeTrack.teamId)}
                  </span>
                )}
                {activeTrack.prodFrozen && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                    <Lock className="w-3 h-3 text-indigo-500" />
                    {text('生产受保护', 'Prod protected')}
                  </span>
                )}
              </div>
              {activeTrack.description && (
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">{activeTrack.description}</p>
              )}
            </>
          ) : (
            <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
              {t.releases.title}
            </h1>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {activeTrack ? (
            <>
              <button
                type="button"
                onClick={() => void load()}
                title={t.common.refresh}
                aria-label={t.common.refresh}
                className="kb-btn-secondary !px-2.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <button type="button" onClick={() => openEditTrack(activeTrack)} className="kb-btn-secondary">
                <Pencil className="w-3.5 h-3.5" />
                {text('编辑通道', 'Edit track')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setErrMsg('');
                  setCutTrack(activeTrack);
                  setCutForm({
                    version: `v1.0.${activeTrack.releaseTotal ?? activeTrack.releaseSummary?.total ?? (activeTrack.releases || []).length}`,
                    notes: '',
                  });
                }}
                className="kb-btn-primary"
              >
                <Package className="w-3.5 h-3.5" />
                {text('打包新版本', 'Cut version')}
              </button>
              <button
                type="button"
                disabled={!canExecute && !!activeTrack.prodSpaceId}
                title={
                  !canExecute && !!activeTrack.prodSpaceId
                    ? text('含生产空间的通道仅平台管理员可删除', 'Only platform admins can delete tracks linked to production')
                    : t.common.delete
                }
                aria-label={t.common.delete}
                onClick={() => handleDeleteTrack(activeTrack)}
                className="p-2 text-slate-400 hover:text-rose-600 rounded-xl border border-transparent hover:border-rose-200 dark:hover:border-rose-500/30 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={() => void load()} className="kb-btn-secondary">
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                {t.common.refresh}
              </button>
              <button type="button" onClick={openCreateTrack} className="kb-btn-primary">
                <Plus className="w-4 h-4" />
                {t.releases.newTrack}
              </button>
            </>
          )}
        </div>
      </div>

      {reviewError && (
        <div role="alert" className="kb-card p-3.5 text-sm flex items-center justify-between gap-2 flex-wrap border-amber-200 dark:border-amber-500/30">
          <p className="text-amber-800 dark:text-amber-200">{reviewError}</p>
          <button className="kb-text-link" onClick={() => setReviewError('')}>{t.common.close}</button>
        </div>
      )}
      {toast && (
        <div className="px-4 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-400/30 text-xs font-medium text-emerald-800 dark:text-emerald-200">
          {toast}
        </div>
      )}

      {/* DETAIL VIEW (single selected track) */}
      {trackError && !activeTrack ? (
        <div role="alert" className="kb-card p-8 text-center space-y-3">
          <p className="text-sm font-medium text-rose-700 dark:text-rose-300">
            {text('未能读取发布通道，请检查服务连接后重试。', 'Could not load release tracks. Check connectivity and retry.')}
          </p>
          <div className="flex items-center justify-center gap-2">
            <button type="button" onClick={() => void load()} disabled={loading} className="kb-btn-secondary">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              {text('重新加载', 'Retry')}
            </button>
          </div>
        </div>
      ) : initialTrack && loading && !activeTrack ? (
        <div className="kb-card p-10 text-center text-xs text-slate-400">{t.common.loading}</div>
      ) : initialTrack && !loading && !trackError && !activeTrack ? (
        <div className="kb-card p-8 text-center space-y-3">
          <p className="text-sm text-slate-600 dark:text-zinc-300">
            {text('该发布通道已不存在或不在当前访问范围内。', 'This track is unavailable or outside your access.')}
          </p>
          <a href="#/releases" className="kb-btn-secondary inline-flex">
            <ArrowLeft className="w-3.5 h-3.5" />
            {text('返回发布通道列表', 'Back to tracks')}
          </a>
        </div>
      ) : hydratedActiveTrack ? (
        detailRelLoading && (!detailReleases || detailReleases.trackId !== hydratedActiveTrack.id) ? (
          <div className="kb-card p-10 text-center text-xs text-slate-400">{t.common.loading}</div>
        ) : detailRelError && (!detailReleases || detailReleases.trackId !== hydratedActiveTrack.id) ? (
          <div role="alert" className="kb-card p-8 text-center space-y-3">
            <p className="text-sm font-medium text-rose-700 dark:text-rose-300">
              {text('未能读取该通道的历史版本，请重试。', 'Could not load release history for this track. Please retry.')}
            </p>
            <button type="button" onClick={() => void load()} className="kb-btn-secondary mx-auto">
              <RefreshCw className="w-3.5 h-3.5" />
              {text('重试', 'Retry')}
            </button>
          </div>
        ) : (
        <ReleaseHistory
          track={hydratedActiveTrack}
          canExecute={canExecute}
          production={spaces.find((sp) => sp.id === hydratedActiveTrack.prodSpaceId)}
          testSpace={spaces.find((sp) => sp.id === hydratedActiveTrack.testSpaceId)}
          devSpace={spaces.find((sp) => sp.id === hydratedActiveTrack.devSpaceId)}
          busy={!!busyId}
          refreshTick={refreshTick}
          activeRollout={activeRollout}
          onToggleRolloutDrawer={(open) => setActiveRollout((prev) => (prev ? { ...prev, drawerOpen: open } : null))}
          onDismissRollout={() => setActiveRollout(null)}
          onInspectStageRollout={(stage, version) =>
            launchRolloutMonitor(
              hydratedActiveTrack,
              stage,
              'inspect',
              version ||
                (stage === 'prod'
                  ? text('线上配置', 'Live prod')
                  : stage === 'test'
                    ? text('测试配置', 'Current test')
                    : text('开发配置', 'Current dev')),
              undefined,
              []
            )
          }
          onCutRelease={() => {
            setErrMsg('');
            setCutTrack(hydratedActiveTrack);
            setCutForm({
              version: `v1.0.${hydratedActiveTrack.releaseTotal ?? hydratedActiveTrack.releaseSummary?.total ?? (hydratedActiveTrack.releases || []).length}`,
              notes: '',
            });
          }}
          onOpenAction={(rel, mode, currentVersion) => setActionModal({ track: hydratedActiveTrack, release: rel, mode, currentVersion })}
          onDiff={handleOpenDiff}
          onVerify={handleVerifyTest}
          onRestoreSnapshot={(space, release) => setRestore({ space, release })}
          onExport={(rel) => handleExportHelm(hydratedActiveTrack, rel, 'prod')}
          onRolloutSettled={() => {
            setRefreshTick((n) => n + 1);
            load();
          }}
        />
        )
      ) : loading && tracks.length === 0 ? (
        <div className="kb-card p-10 text-center text-xs text-slate-400">{t.common.loading}</div>
      ) : tracks.length === 0 ? (
        <div className="kb-card p-10 text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <GitBranch className="w-6 h-6" />
          </div>
          <div className="text-base font-semibold text-slate-900 dark:text-white">{t.releases.noTracks}</div>
          <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">{t.releases.noTracksDesc}</p>
          <button onClick={openCreateTrack} className="kb-btn-primary mx-auto mt-2">
            <Plus className="w-4 h-4" />
            {t.releases.newTrack}
          </button>
        </div>
      ) : (
        /* HIGH-DENSITY HORIZONTAL RELEASE TRACKS LIST */
        <>
          {(() => {
            const liveCount = scopeFilteredTracks.filter((tr) => trackSummaryState(tr).hasLive).length;
            const pendingCount = scopeFilteredTracks.filter((tr) => {
              const s = trackSummaryState(tr);
              return s.hasDeploying || s.hasApproval || s.hasVerify;
            }).length;
            const issueCount = scopeFilteredTracks.filter((tr) => trackSummaryState(tr).hasIssue).length;
            const statusTabs: Array<{ id: TrackFilter; label: string }> = [
              { id: 'all', label: `${text('全部', 'All')} (${scopeFilteredTracks.length})` },
              { id: 'live', label: `${text('已上线', 'Live')} (${liveCount})` },
              { id: 'review', label: `${text('待验收/审批', 'Pending')} (${pendingCount})` },
              ...(issueCount > 0 || statusFilter === 'issue'
                ? [{ id: 'issue' as const, label: `${text('异常/失败', 'Failed')} (${issueCount})` }]
                : []),
            ];
            return (
              <div className="kb-card px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-zinc-800/90 p-0.5 flex-wrap">
                  {statusTabs.map((item) => {
                    const active = statusFilter === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => { setStatusFilter(item.id); setPage(1); }}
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
                  {scopeFilteredTracks.length !== tracks.length && (
                    <span className="text-[11px] text-slate-400 dark:text-zinc-500 whitespace-nowrap">
                      {text(`筛选结果 ${filteredTracks.length} / 总通道 ${tracks.length}`, `Showing ${filteredTracks.length} of ${tracks.length}`)}
                    </span>
                  )}
                  {(canExecute || teams.length > 1) && (
                    <select
                      aria-label={t.spaces.filterTeam}
                      value={teamFilter}
                      onChange={(e) => { setTeamFilter(e.target.value); setPage(1); }}
                      className="kb-input !w-auto min-w-[126px] py-1 text-xs"
                    >
                      <option value="">{text('全部团队', 'All teams')}</option>
                      {teams.map((tm) => (
                        <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>
                      ))}
                    </select>
                  )}
                  <div className="relative sm:w-64">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="search"
                      value={search}
                      onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                      placeholder={text('搜索通道、空间或版本…', 'Search track, space, version…')}
                      className="kb-input !pl-8 !py-1 text-xs"
                    />
                  </div>
                  {hasTrackFilters && (
                    <button
                      type="button"
                      onClick={resetTrackFilters}
                      className="kb-btn-secondary !py-1 !px-2.5 text-xs"
                    >
                      {text('重置', 'Reset')}
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {loading && !tracks.length ? (
            <div className="kb-card p-10 text-center text-xs text-slate-400">{t.common.loading}</div>
          ) : pageTracks.length === 0 ? (
            <div className="kb-card p-10 text-center text-xs text-slate-500 dark:text-zinc-400">
              {text('没有匹配的发布通道。', 'No matching release tracks.')}{' '}
              <button type="button" className="kb-text-link" onClick={resetTrackFilters}>
                {text('清空筛选', 'Reset filters')}
              </button>
            </div>
          ) : (
            <section className="kb-card overflow-hidden">
              {isMobile ? (
                /* Mobile Compact Cards (< 768px) — single mounted layout via matchMedia */
                <div className="divide-y divide-slate-100 dark:divide-white/5">
                  {pageTracks.map((tr) => {
                    const versionCount = getTrackVersionCount(tr);
                    const relSummary = summarizeTrackReleases(tr);
                    const liveRel = relSummary.liveProdRelease;
                    const deployingRel = relSummary.deployingRelease;
                    const pendingApprovalRel = relSummary.pendingApprovalRelease;
                    const prodAttempt = relSummary.latestProdAttempt;
                    const st = trackSummaryState(tr);
                    return (
                      <div
                        key={tr.id}
                        onClick={() => openTrackDetail(tr.id)}
                        className="p-4 space-y-2.5 min-w-0 overflow-hidden hover:bg-slate-50/80 dark:hover:bg-white/[0.025] transition-colors cursor-pointer"
                      >
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <div className="flex items-start gap-2 min-w-0 flex-1">
                            <span className="w-7 h-7 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 grid place-items-center shrink-0 mt-0.5">
                              <GitBranch className="w-3.5 h-3.5" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="font-semibold text-sm text-slate-900 dark:text-white break-all line-clamp-2">
                                {tr.name}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                                {teamDisplayName(tr.teamName, tr.teamId)} · {versionCount} {text('个版本', 'ver')}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditTrack(tr);
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 shrink-0"
                            title={text('编辑通道', 'Edit track')}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {tr.description && (
                          <p className="text-xs text-slate-500 dark:text-zinc-400 line-clamp-2 break-words">
                            {tr.description}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          {tr.prodSpaceId ? (
                            <>
                              {st.liveVersion ? (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono font-medium">
                                  {text('线上', 'Live')} {st.liveVersion}
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400">
                                  {text('尚未上线', 'Not live')}
                                </span>
                              )}
                              {deployingRel && (
                                <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25 kb-mono font-medium">
                                  {text(`部署中 ${deployingRel.version}`, `Deploying ${deployingRel.version}`)}
                                </span>
                              )}
                              {pendingApprovalRel && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-400/25 kb-mono font-medium">
                                  {text(`待审批 ${pendingApprovalRel.version}`, `In review ${pendingApprovalRel.version}`)}
                                </span>
                              )}
                              {prodAttempt && prodAttempt.id !== liveRel?.id && prodAttempt.id !== deployingRel?.id && prodAttempt.id !== pendingApprovalRel?.id && prodAttempt.prodStatus === 'failed' && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 kb-mono font-medium">
                                  {text(`最新失败 ${prodAttempt.version}`, `Failed ${prodAttempt.version}`)}
                                </span>
                              )}
                            </>
                          ) : (
                            <span className="text-slate-400">{text('待绑定生产空间', 'Prod unbound')}</span>
                          )}
                        </div>
                        <div className="flex items-center justify-end gap-2 pt-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => {
                              setErrMsg('');
                              setCutTrack(tr);
                              setCutForm({ version: `v1.0.${versionCount}`, notes: '' });
                            }}
                            className="kb-btn-secondary py-1 px-2.5 text-xs whitespace-nowrap"
                          >
                            <Package className="w-3.5 h-3.5 text-indigo-500" />
                            {text('打包版本', 'Cut')}
                          </button>
                          <button
                            type="button"
                            onClick={() => openTrackDetail(tr.id)}
                            className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer whitespace-nowrap"
                          >
                            {text('进入发布', 'Open')}
                            <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                /* Desktop Table (>= 768px) — single mounted layout via matchMedia */
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
                      <th className="py-2.5 pl-4 pr-3 whitespace-nowrap">{text('发布通道 / 团队', 'Track / Team')}</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">{text('1 · 开发', '1 · Dev')}</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">{text('2 · 测试验收', '2 · Test')}</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">{text('3 · 生产', '3 · Prod')}</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">{text('版本数', 'Versions')}</th>
                      <th className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">{text('操作', 'Actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {pageTracks.map((tr) => {
                      const versionCount = getTrackVersionCount(tr);
                      const relSummary = summarizeTrackReleases(tr);
                      const latest = relSummary.latestRelease;
                      const testRel = relSummary.testRelease;
                      const liveRel = relSummary.liveProdRelease;
                      const deployingRel = relSummary.deployingRelease;
                      const pendingApprovalRel = relSummary.pendingApprovalRelease;
                      const prodAttempt = relSummary.latestProdAttempt;
                      const st = trackSummaryState(tr);
                      const devSpaceObj = spaces.find((s) => s.id === tr.devSpaceId);
                      const testSpaceObj = tr.testSpaceId ? spaces.find((s) => s.id === tr.testSpaceId) : undefined;
                      const prodSpaceObj = tr.prodSpaceId ? spaces.find((s) => s.id === tr.prodSpaceId) : undefined;
                      const devSt = stageStatus('dev', tr, latest, zh);
                      const testSt = tr.testSpaceId ? stageStatus('test', tr, testRel, zh) : null;
                      const prodDotTone = deployingRel
                        ? 'info'
                        : pendingApprovalRel
                          ? 'attention'
                          : prodAttempt?.prodStatus === 'failed' && prodAttempt.id !== liveRel?.id
                            ? 'danger'
                            : liveRel
                              ? 'good'
                              : 'neutral';

                      return (
                        <tr
                          key={tr.id}
                          onClick={() => openTrackDetail(tr.id)}
                          className="hover:bg-slate-50/80 dark:hover:bg-white/[0.025] transition-colors cursor-pointer"
                        >
                          <td className="py-3 pl-4 pr-3 max-w-[260px]">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-7 h-7 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 grid place-items-center shrink-0">
                                <GitBranch className="w-3.5 h-3.5" />
                              </span>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="font-semibold text-slate-900 dark:text-white truncate" title={tr.name}>{tr.name}</span>
                                  {tr.prodSpaceId && (
                                    <span title={text('生产空间已开启写锁保护', 'Production space write-locked')}>
                                      <Lock className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate" title={tr.description || undefined}>
                                  {teamDisplayName(tr.teamName, tr.teamId)}
                                  {tr.description ? ` · ${tr.description}` : ''}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="py-3 px-3 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span className={`w-1.5 h-1.5 rounded-full ${stageDotTone(devSt.tone)}`} />
                              <span className="font-semibold kb-mono text-slate-900 dark:text-white">
                                {latest ? latest.version : text('待打包', 'Uncut')}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                              {devSpaceObj ? devSpaceObj.name : tr.devSpaceName || '—'}
                            </div>
                          </td>

                          <td className="py-3 px-3 whitespace-nowrap">
                            {tr.testSpaceId ? (
                              <>
                                <div className="flex items-center gap-1.5">
                                  <span className={`w-1.5 h-1.5 rounded-full ${stageDotTone(testSt?.tone || 'neutral')}`} />
                                  <span className="font-semibold kb-mono text-slate-900 dark:text-white">
                                    {testRel?.testStatus ? testRel.version : '—'}
                                  </span>
                                  {testSt && (
                                    <span className="text-[11px] text-slate-500 dark:text-zinc-400">· {testSt.label}</span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                                  {testSpaceObj ? testSpaceObj.name : tr.testSpaceName || '—'}
                                </div>
                              </>
                            ) : (
                              <span className="text-slate-400">{text('未配测试空间', 'No test stage')}</span>
                            )}
                          </td>

                          <td className="py-3 px-3 whitespace-nowrap">
                            {tr.prodSpaceId ? (
                              <>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className={`w-1.5 h-1.5 rounded-full ${stageDotTone(prodDotTone)}`} />
                                  {st.liveVersion ? (
                                    <>
                                      <span className="font-semibold kb-mono text-slate-900 dark:text-white">
                                        {st.liveVersion}
                                      </span>
                                      <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                                        {text('线上', 'Live')}
                                      </span>
                                    </>
                                  ) : (
                                    <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                                      {text('尚未上线', 'Not live')}
                                    </span>
                                  )}
                                  {deployingRel && (
                                    <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25 text-[10px] font-medium kb-mono">
                                      {text(`部署中 ${deployingRel.version}`, `Deploying ${deployingRel.version}`)}
                                    </span>
                                  )}
                                  {pendingApprovalRel && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-400/25 text-[10px] font-medium kb-mono">
                                      {text(`待审批 ${pendingApprovalRel.version}`, `In review ${pendingApprovalRel.version}`)}
                                    </span>
                                  )}
                                  {prodAttempt && prodAttempt.id !== liveRel?.id && prodAttempt.id !== deployingRel?.id && prodAttempt.id !== pendingApprovalRel?.id && (
                                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium kb-mono ${
                                      prodAttempt.prodStatus === 'failed'
                                        ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/70 dark:border-rose-400/25'
                                        : 'text-slate-500 dark:text-zinc-400'
                                    }`}>
                                      {prodAttempt.prodStatus === 'failed'
                                        ? text(`最新失败 ${prodAttempt.version}`, `Latest failed ${prodAttempt.version}`)
                                        : `(${prodAttempt.version} ${stageStatus('prod', tr, prodAttempt, zh).label})`}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                                  {prodSpaceObj ? prodSpaceObj.name : tr.prodSpaceName || '—'}
                                </div>
                              </>
                            ) : (
                              <span className="text-slate-400">{text('待绑定生产空间', 'Unbound')}</span>
                            )}
                          </td>

                          <td className="py-3 px-3 whitespace-nowrap kb-mono text-slate-600 dark:text-zinc-300">
                            {versionCount}
                          </td>

                          <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                            <div className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setErrMsg('');
                                  setCutTrack(tr);
                                  setCutForm({ version: `v1.0.${versionCount}`, notes: '' });
                                }}
                                className="kb-btn-secondary py-1 px-2.5 text-xs"
                              >
                                <Package className="w-3.5 h-3.5 text-indigo-500" />
                                {text('打包版本', 'Cut')}
                              </button>
                              <button
                                type="button"
                                onClick={() => openTrackDetail(tr.id)}
                                className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer"
                              >
                                {text('进入发布', 'Open')}
                                <ChevronRight className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditTrack(tr)}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer"
                                title={text('编辑通道', 'Edit track')}
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              )}

              {totalPages > 1 && (
                <div className="px-4 py-3 border-t border-slate-100 dark:border-white/10 flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                  <span>{text(`共 ${filteredTracks.length} 个通道 · 第 ${safePage} / ${totalPages} 页`, `${filteredTracks.length} tracks · Page ${safePage}/${totalPages}`)}</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40"
                    >
                      <ChevronLeft size={14} /> {text('上一页', 'Prev')}
                    </button>
                    <button
                      type="button"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40"
                    >
                      {text('下一页', 'Next')} <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      )}

      {/* Restore Modal */}
      {restore && (
        <ProductionReview
          space={restore.space}
          canExecute={canExecute}
          change={{ action: 'restore', snapshotId: restore.release.prodPreSnapshotId!, releaseId: restore.release.id }}
          onClose={() => setRestore(undefined)}
          onDone={async (requested) => {
            const restoredRel = restore.release;
            setRestore(undefined);
            if (!requested && activeTrack) {
              launchRolloutMonitor(activeTrack, 'prod', 'rollback', text('发布前快照', 'Pre-snapshot'), restoredRel.version, []);
            }
            await load();
            onRefreshGlobal();
            showToast(requested ? text('已提交配置恢复申请。', 'Restore request submitted.') : text('已下发快照恢复，正在实时追踪组件还原状态。', 'Restore applied. Live rollout opened.'));
          }}
        />
      )}

      {/* Unified Change-Preview & Release/Rollback Confirm Modal */}
      {actionModal && (
        <ReleaseActionModal
          track={actionModal.track}
          release={actionModal.release}
          currentVersion={
            actionModal.currentVersion ||
            (actionModal.mode === 'prod_promote' || actionModal.mode === 'prod_approve' || actionModal.mode === 'prod_rollback'
              ? text('尚未上线', 'Not live')
              : undefined)
          }
          mode={actionModal.mode}
          canExecute={canExecute}
          zh={zh}
          onClose={() => setActionModal(null)}
          onInspectRawDiff={(diffs, meta) =>
            setDiffModal({
              release: actionModal.release,
              stage: meta.stage,
              stageLabel: meta.stageLabel,
              targetSpaceName: meta.targetSpaceName,
              targetNamespace: meta.targetNamespace,
              clusterName: meta.clusterName,
              diffs,
            })
          }
          onConfirm={handleConfirmAction}
        />
      )}

      {/* Create / Edit Release Track Modal */}
      {showTrackModal && (
        <div className="fixed inset-0 !m-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setShowTrackModal(false)}>
          <div className="kb-card max-w-2xl w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {editTrackId ? text('编辑发布通道', 'Edit Release Track') : t.releases.newTrack}
              </h3>
              <button onClick={() => setShowTrackModal(false)} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{errMsg}</div>}
            <form onSubmit={handleSaveTrack} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="kb-label">{text('发布通道名称 *', 'Track Name *')}</label>
                  <input
                    required
                    placeholder={text('例如 order-app', 'e.g. order-app')}
                    value={trackForm.name}
                    onChange={(e) => setTrackForm({ ...trackForm, name: e.target.value })}
                    className="kb-input"
                  />
                </div>
                <div>
                  <label className="kb-label">{text('所属团队', 'Team')}</label>
                  <select
                    disabled={!!editTrackId}
                    aria-label={text('所属团队', 'Team')}
                    value={trackForm.teamId}
                    onChange={(e) => setTrackForm({ ...trackForm, teamId: e.target.value, devSpaceId: '', testSpaceId: '', prodSpaceId: '' })}
                    className="kb-input disabled:opacity-60"
                  >
                    {teams.map((tm) => (
                      <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="kb-label">{text('用途说明（可选）', 'Description')}</label>
                <input
                  value={trackForm.description}
                  onChange={(e) => setTrackForm({ ...trackForm, description: e.target.value })}
                  className="kb-input"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="kb-label">{text('开发空间 *', 'Dev Space *')}</label>
                  <select
                    required
                    aria-label={text('开发空间', 'Dev Space')}
                    value={trackForm.devSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, devSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">{text('请选择开发空间', '-- Select Dev --')}</option>
                    {eligibleFor('dev').map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.clusterName || s.clusterId} ({formatEnvLabel(s.environment || s.clusterEnv || s.namespace, zh)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="kb-label">{text('测试空间', 'Test Space')}</label>
                  <select
                    aria-label={text('测试空间', 'Test Space')}
                    value={trackForm.testSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, testSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">{text('可选（留空则为两段直通）', '-- Optional (2-stage) --')}</option>
                    {eligibleFor('test').map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.clusterName || s.clusterId} ({formatEnvLabel(s.environment || s.clusterEnv || s.namespace, zh)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="kb-label">{text('生产空间', 'Prod Space')}</label>
                  <select
                    disabled={!canExecute}
                    title={!canExecute ? text('仅平台管理员可绑定生产空间', 'Only platform admins can bind a production space') : undefined}
                    aria-label={text('生产空间', 'Prod Space')}
                    value={trackForm.prodSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, prodSpaceId: e.target.value })}
                    className="kb-input disabled:opacity-60"
                  >
                    <option value="">{canExecute ? text('可选', '-- Optional --') : text('需平台管理员绑定', '-- Admin only --')}</option>
                    {eligibleFor('prod').map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.clusterName || s.clusterId} ({formatEnvLabel(s.environment || s.clusterEnv || s.namespace, zh)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {missingTest && (
                <p role="alert" className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-500/10 p-2.5 rounded-xl">
                  {text('已勾选「生产发布前必须通过测试验收」，请选择测试空间或取消勾选。', 'Select a test space or uncheck required verification.')}
                </p>
              )}

              {trackForm.testSpaceId && (
                <div className="p-3.5 rounded-xl bg-cyan-50/40 dark:bg-cyan-500/5 border border-cyan-200/60 dark:border-cyan-500/20 space-y-2.5">
                  <div className="text-xs font-bold text-cyan-800 dark:text-cyan-300">{text('测试环境覆盖规则', 'Test Environment Overlay')}</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="kb-label">{text('测试副本数', 'Test Replicas')}</label>
                      <input type="number" min={1} value={trackForm.testReplicas} onChange={(e) => setTrackForm({ ...trackForm, testReplicas: Number(e.target.value) })} className="kb-input" />
                    </div>
                    <div>
                      <label className="kb-label">{text('测试访问域名', 'Test Gateway Host')}</label>
                      <input placeholder="order-test.example.local" value={trackForm.testGatewayHost} onChange={(e) => setTrackForm({ ...trackForm, testGatewayHost: e.target.value })} className="kb-input" />
                    </div>
                  </div>
                  <div>
                    <label className="kb-label">{text('测试环境密钥映射（开发密钥名=测试密钥名，每行一组）', 'Test Vault Secret Mapping (devSecret=testSecret)')}</label>
                    <textarea rows={2} placeholder="dev-llm-keys=test-llm-keys" value={trackForm.testSecretMap} onChange={(e) => setTrackForm({ ...trackForm, testSecretMap: e.target.value })} className="kb-input kb-mono text-xs" />
                  </div>
                </div>
              )}

              {trackForm.prodSpaceId && (
                <div className="p-3.5 rounded-xl bg-rose-50/40 dark:bg-rose-500/5 border border-rose-200/60 dark:border-rose-500/20 space-y-2.5">
                  <div className="text-xs font-bold text-rose-800 dark:text-rose-300">{text('生产环境覆盖规则', 'Prod Environment Overlay')}</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="kb-label">{text('生产副本数', 'Prod Replicas')}</label>
                      <input type="number" min={1} value={trackForm.prodReplicas} onChange={(e) => setTrackForm({ ...trackForm, prodReplicas: Number(e.target.value) })} className="kb-input" />
                    </div>
                    <div>
                      <label className="kb-label">{text('容器 CPU 上限', 'CPU Limit')}</label>
                      <input value={trackForm.prodCpuLimit} onChange={(e) => setTrackForm({ ...trackForm, prodCpuLimit: e.target.value })} className="kb-input" />
                    </div>
                    <div>
                      <label className="kb-label">{text('容器内存上限', 'Memory Limit')}</label>
                      <input value={trackForm.prodMemLimit} onChange={(e) => setTrackForm({ ...trackForm, prodMemLimit: e.target.value })} className="kb-input" />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="kb-label">{text('生产访问域名', 'Prod Gateway Host')}</label>
                      <input placeholder="order.example.com" value={trackForm.prodGatewayHost} onChange={(e) => setTrackForm({ ...trackForm, prodGatewayHost: e.target.value })} className="kb-input" />
                    </div>
                    <div>
                      <label className="kb-label">{text('生产镜像仓库前缀（可选）', 'Prod Registry Prefix (optional)')}</label>
                      <input placeholder="harbor.corp.local/prod" value={trackForm.prodRegistryPrefix} onChange={(e) => setTrackForm({ ...trackForm, prodRegistryPrefix: e.target.value })} className="kb-input" />
                    </div>
                  </div>
                  <div>
                    <label className="kb-label">{text('生产环境密钥映射（开发密钥名=生产密钥名，每行一组）', 'Prod Vault Secret Mapping (devSecret=prodSecret)')}</label>
                    <textarea rows={2} placeholder="dev-llm-keys=prod-llm-keys" value={trackForm.prodSecretMap} onChange={(e) => setTrackForm({ ...trackForm, prodSecretMap: e.target.value })} className="kb-input kb-mono text-xs" />
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-2 text-xs text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={trackForm.requireTestPass} onChange={(e) => setTrackForm({ ...trackForm, requireTestPass: e.target.checked })} />
                  {text('生产发布前必须通过测试验收', 'Require verification when a test space is configured')}
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={trackForm.autoFreezeProd} onChange={(e) => setTrackForm({ ...trackForm, autoFreezeProd: e.target.checked })} />
                  {text('解绑或删除通道后仍继续禁止 AI 直写生产空间（推荐）', 'Keep blocking direct AI writes to prod even after unbinding (recommended)')}
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowTrackModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
                <button type="submit" disabled={!trackForm.devSpaceId || !trackForm.teamId || missingTest || busyId === 'save-track'} className="kb-btn-primary">
                  {editTrackId ? t.common.save : t.common.create}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cut Release Modal */}
      {cutTrack && (
        <div className="fixed inset-0 !m-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setCutTrack(null)}>
          <div className="kb-card max-w-md w-full p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {t.releases.cutRelease} · {cutTrack.name}
              </h3>
              <button onClick={() => setCutTrack(null)} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{errMsg}</div>}
            <form onSubmit={handleCutRelease} className="space-y-3">
              <div>
                <label className="kb-label">{text('版本号', 'Version Tag')}</label>
                <input required placeholder="v1.0.0" value={cutForm.version} onChange={(e) => setCutForm({ ...cutForm, version: e.target.value })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{text('发布说明', 'Release Notes')}</label>
                <textarea rows={3} placeholder={text('说明本次发布的变更和影响', 'What changed in this release?')} value={cutForm.notes} onChange={(e) => setCutForm({ ...cutForm, notes: e.target.value })} className="kb-input" />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setCutTrack(null)} className="kb-btn-secondary">{t.common.cancel}</button>
                <button type="submit" disabled={busyId === 'cut'} className="kb-btn-primary">{t.releases.cutRelease}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* IDE-style Split-Pane Diff Modal */}
      {diffModal && (
        <ReleaseDiffModal
          {...diffModal}
          zh={zh}
          onClose={() => setDiffModal(null)}
        />
      )}
    </div>
  );
};
