import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FileDiff,
  History,
  Loader2,
  MoreHorizontal,
  Package,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { AppRelease, ReleaseTrack, Space, SpaceRolloutStatus } from '../api';
import { api } from '../api';
import { useI18n } from '../i18n';
import { shortTime, Stage } from './workbench';
import { formatEnvLabel } from '../envLabel';
import type { ReleaseActionMode } from './ReleaseActionModal';
import { sanitizeDisplayReason } from './QuotaCheckNotice';
import { ActiveRolloutSession, hasQuotaOrCreateFailureEvent, RolloutMonitorPanel } from './RolloutMonitorPanel';

interface Props {
  track: ReleaseTrack;
  canExecute: boolean;
  production?: Space;
  testSpace?: Space;
  devSpace?: Space;
  busy: boolean;
  refreshTick: number;
  activeRollout: ActiveRolloutSession | null;
  onToggleRolloutDrawer: (open: boolean) => void;
  onDismissRollout: () => void;
  onInspectStageRollout: (stage: 'dev' | 'test' | 'prod', version: string) => void;
  onCutRelease: () => void;
  onOpenAction: (rel: AppRelease, mode: ReleaseActionMode, currentVersion?: string) => void;
  onDiff: (rel: AppRelease, stage: 'test' | 'prod') => void;
  onVerify: (rel: AppRelease) => void;
  onRestoreSnapshot: (space: Space, rel: AppRelease) => void;
  onExport: (rel: AppRelease) => void;
  onRolloutSettled: () => void;
}

type VersionFilter = 'all' | 'active' | 'live' | 'issue';
const PAGE_SIZE = 10;

function ts(value?: string): number {
  return value ? Date.parse(value) || 0 : 0;
}

function summarizeComponents(rel: AppRelease, zh: boolean): string {
  const resources = rel.resources || [];
  const workloads = resources.filter((r) => /^(Deployment|StatefulSet|DaemonSet|CronJob)\//i.test(r));
  const list = workloads.length > 0 ? workloads : resources;
  const names: string[] = [];
  for (const item of list) {
    const name = item.includes('/') ? item.split('/').slice(1).join('/') : item;
    if (name && !names.includes(name)) names.push(name);
  }
  if (names.length === 0) return '';
  if (names.length <= 2) return names.join(', ');
  return zh ? `${names.slice(0, 2).join(', ')} 等 ${names.length} 项` : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
}

export type StageRolloutEntry =
  | { state: 'loading' }
  | { state: 'error'; retrying?: boolean; error?: string }
  | { state: 'ready'; data: SpaceRolloutStatus };

export function summarizeLiveWorkloads(entry: StageRolloutEntry | undefined, zh: boolean): string {
  if (!entry || entry.state === 'loading' || (entry.state === 'error' && entry.retrying)) {
    return zh ? '正在读取运行组件…' : 'Loading live components…';
  }
  if (entry.state === 'error') {
    return zh ? '实时组件状态读取失败' : 'Component status unavailable';
  }
  const live = entry.data;
  if (!live.workloads || live.workloads.length === 0) {
    return zh ? '暂无运行组件' : 'No workloads';
  }
  const names = live.workloads.map((w) => w.name);
  if (names.length === 1) return zh ? `1 个组件 · ${names[0]}` : `1 component · ${names[0]}`;
  if (names.length === 2) return zh ? `2 个组件 · ${names.join(', ')}` : `2 components · ${names.join(', ')}`;
  return zh
    ? `${names.length} 个组件 · ${names.slice(0, 2).join(', ')} 等`
    : `${names.length} components · ${names.slice(0, 2).join(', ')} +${names.length - 2}`;
}

function StageHealthButton({
  entry,
  zh,
  onClick,
}: {
  entry?: StageRolloutEntry;
  zh: boolean;
  onClick: () => void;
}) {
  if (!entry || entry.state === 'loading' || (entry.state === 'error' && entry.retrying)) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
        <Loader2 className="w-3 h-3 animate-spin" />
        {zh ? '检测中' : 'Checking'}
      </span>
    );
  }

  let dot = 'bg-slate-300 dark:bg-zinc-600';
  let textCls = 'text-slate-500 dark:text-zinc-400';
  let label = zh ? '查看组件' : 'Inspect';

  if (entry.state === 'error') {
    dot = 'bg-amber-500';
    textCls = 'text-amber-700 dark:text-amber-300 font-medium';
    label = zh ? '状态未获取' : 'Unavailable';
  } else {
    const status = entry.data;
    if (status.summary.total === 0) {
      label = zh ? '0 组件' : '0 workloads';
    } else if (status.summary.failed > 0) {
      dot = 'bg-rose-500';
      textCls = 'text-rose-600 dark:text-rose-400 font-medium';
      label = zh ? `${status.summary.failed} 异常` : `${status.summary.failed} failed`;
    } else if (hasQuotaOrCreateFailureEvent(status)) {
      dot = 'bg-amber-500';
      textCls = 'text-amber-700 dark:text-amber-300 font-medium';
      label = zh ? `${status.summary.ready}/${status.summary.total} 部分就绪` : `${status.summary.ready}/${status.summary.total} blocked`;
    } else if (status.summary.updating > 0) {
      dot = 'bg-indigo-500 animate-pulse';
      textCls = 'text-indigo-600 dark:text-indigo-400 font-medium';
      label = zh ? `${status.summary.ready}/${status.summary.total} 滚动中` : `${status.summary.ready}/${status.summary.total} updating`;
    } else {
      dot = 'bg-emerald-500';
      textCls = 'text-slate-600 dark:text-zinc-300';
      label = zh ? `${status.summary.ready}/${status.summary.total} 就绪` : `${status.summary.ready}/${status.summary.total} ready`;
    }
  }

  return (
    <button
      type="button"
      onClick={onClick}
      title={zh ? '点击查看该环境所有组件运行与滚动进度' : 'Inspect all live components in this environment'}
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 -mr-1 rounded-md text-[11px] hover:bg-slate-100 dark:hover:bg-white/10 transition-colors cursor-pointer shrink-0 ${textCls}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dot}`} />
      <span className="kb-mono">{label}</span>
      <ChevronRight className="w-3 h-3 text-slate-400" />
    </button>
  );
}

export function ReleaseHistory({
  track: tr,
  production,
  canExecute,
  busy,
  refreshTick,
  activeRollout,
  onToggleRolloutDrawer,
  onDismissRollout,
  onInspectStageRollout,
  onCutRelease,
  onOpenAction,
  onDiff,
  onVerify,
  onRestoreSnapshot,
  onExport,
  onRolloutSettled,
}: Props) {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<VersionFilter>('all');
  const [page, setPage] = useState(1);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [showRollbackModal, setShowRollbackModal] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  // Live rollout snapshots for dev / test / prod columns (single source of truth; zero duplicate probes)
  const [stageLive, setStageLive] = useState<Record<string, StageRolloutEntry>>({});
  const stageFetchSeq = useRef(0);

  const boundStageIds = useMemo(
    () => Array.from(new Set([tr.devSpaceId, tr.testSpaceId, tr.prodSpaceId].filter((id): id is string => Boolean(id)))),
    [tr.devSpaceId, tr.testSpaceId, tr.prodSpaceId]
  );

  const fetchStageRollouts = (targetIds: string[]) => {
    if (targetIds.length === 0) return;
    const seq = ++stageFetchSeq.current;
    setStageLive((prev) => {
      const next = { ...prev };
      for (const id of targetIds) {
        const cur = prev[id];
        if (cur?.state === 'error') {
          next[id] = { state: 'error', retrying: true, error: cur.error };
        } else if (cur?.state !== 'ready') {
          next[id] = { state: 'loading' };
        }
      }
      return next;
    });
    Promise.allSettled(targetIds.map((id) => api.spaceRolloutStatus(id).then((data) => [id, data] as const))).then(
      (results) => {
        if (seq !== stageFetchSeq.current) return;
        setStageLive((prev) => {
          const next = { ...prev };
          for (let i = 0; i < targetIds.length; i++) {
            const id = targetIds[i];
            const r = results[i];
            next[id] =
              r.status === 'fulfilled'
                ? { state: 'ready', data: r.value[1] }
                : {
                    state: 'error',
                    error: r.reason instanceof Error ? r.reason.message : String(r.reason || ''),
                  };
          }
          return next;
        });
      }
    );
  };

  useEffect(() => {
    if (boundStageIds.length === 0) {
      ++stageFetchSeq.current;
      setStageLive({});
      return;
    }
    fetchStageRollouts(boundStageIds);
    return () => {
      ++stageFetchSeq.current;
    };
  }, [boundStageIds.join(','), refreshTick]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (openMenuId && menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenuId(null);
        setShowRollbackModal(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenuId]);

  const runs = tr.releases || [];

  // Unambiguous current live production release: latest prodDeployedAt among prodStatus === 'deployed'
  const liveRelease = useMemo(() => {
    const deployed = runs.filter((r) => r.prodStatus === 'deployed');
    if (deployed.length === 0) return null;
    return [...deployed].sort((a, b) => ts(b.prodDeployedAt || b.updatedAt) - ts(a.prodDeployedAt || a.updatedAt))[0];
  }, [runs]);

  // Current test release: latest release deployed or verified in test
  const currentTestRelease = useMemo(() => {
    if (!tr.testSpaceId) return null;
    const inTest = runs.filter((r) => r.testStatus === 'deployed' || r.testStatus === 'verified');
    if (inTest.length === 0) return null;
    return [...inTest].sort((a, b) => ts(b.testVerifiedAt || b.updatedAt || b.createdAt) - ts(a.testVerifiedAt || a.updatedAt || a.createdAt))[0];
  }, [runs, tr.testSpaceId]);

  const deployingRelease = useMemo(() => runs.find((r) => r.prodStatus === 'deploying') || null, [runs]);
  const pendingApproval = useMemo(() => runs.find((r) => r.prodStatus === 'approval_pending') || null, [runs]);

  // Latest release waiting to be deployed to Test
  const nextToTest = useMemo(() => {
    if (!tr.testSpaceId) return null;
    return runs.find((r) => r.testStatus === 'pending' || r.testStatus === 'failed') || null;
  }, [runs, tr.testSpaceId]);

  // Latest release eligible to promote to Production
  const readyForProd = useMemo(() => {
    if (!tr.prodSpaceId || deployingRelease) return null;
    return (
      runs.find(
        (r) =>
          r.id !== liveRelease?.id &&
          (!tr.requireTestPass || !tr.testSpaceId || r.testStatus === 'verified') &&
          ['pending', 'failed'].includes(r.prodStatus)
      ) || null
    );
  }, [runs, tr.prodSpaceId, tr.requireTestPass, tr.testSpaceId, liveRelease?.id, deployingRelease]);

  // Historical versions available for production rollback
  const prodRollbackTargets = useMemo(() => {
    if (!tr.prodSpaceId) return [];
    return runs.filter(
      (r) =>
        r.id !== liveRelease?.id &&
        r.prodStatus !== 'approval_pending' &&
        (Boolean(r.prodDeployedAt) || r.prodStatus === 'deployed' || r.prodStatus === 'rolled_back' || r.testStatus === 'verified')
    );
  }, [runs, tr.prodSpaceId, liveRelease?.id]);

  const canRollbackProd = Boolean(tr.prodSpaceId && (prodRollbackTargets.length > 0 || (liveRelease?.prodPreSnapshotId && production)));

  const stages: { stage: Stage; title: string; id?: string; name?: string; ns?: string }[] = [
    { stage: 'dev', title: formatEnvLabel(tr.devEnv || 'dev', zh), id: tr.devSpaceId, name: tr.devSpaceName, ns: tr.devNamespace },
    ...(tr.testSpaceId
      ? [{ stage: 'test' as Stage, title: formatEnvLabel(tr.testEnv || 'test', zh), id: tr.testSpaceId, name: tr.testSpaceName, ns: tr.testNamespace }]
      : []),
    { stage: 'prod', title: formatEnvLabel(tr.prodEnv || 'prod', zh), id: tr.prodSpaceId, name: tr.prodSpaceName, ns: tr.prodNamespace },
  ];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return runs.filter((rel) => {
      if (q) {
        const hit =
          rel.version.toLowerCase().includes(q) ||
          (rel.notes || '').toLowerCase().includes(q) ||
          (rel.createdBy || '').toLowerCase().includes(q) ||
          (rel.resources || []).some((r) => r.toLowerCase().includes(q)) ||
          (rel.images || []).some((img) => img.toLowerCase().includes(q));
        if (!hit) return false;
      }
      if (statusFilter === 'live') return rel.id === liveRelease?.id;
      if (statusFilter === 'issue')
        return rel.prodStatus === 'failed' || rel.prodStatus === 'rolled_back' || rel.testStatus === 'failed';
      if (statusFilter === 'active')
        return (
          rel.prodStatus === 'deploying' ||
          rel.prodStatus === 'approval_pending' ||
          (!!tr.testSpaceId && (rel.testStatus === 'pending' || rel.testStatus === 'deployed'))
        );
      return true;
    });
  }, [runs, query, statusFilter, tr.testSpaceId, liveRelease?.id]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const devLive = tr.devSpaceId ? stageLive[tr.devSpaceId] : undefined;
  const testLive = tr.testSpaceId ? stageLive[tr.testSpaceId] : undefined;
  const prodLive = tr.prodSpaceId ? stageLive[tr.prodSpaceId] : undefined;

  const failedStageLabels = useMemo(() => {
    const labels: string[] = [];
    if (tr.devSpaceId && stageLive[tr.devSpaceId]?.state === 'error') {
      labels.push(formatEnvLabel(tr.devEnv || 'dev', zh));
    }
    if (tr.testSpaceId && stageLive[tr.testSpaceId]?.state === 'error') {
      labels.push(formatEnvLabel(tr.testEnv || 'test', zh));
    }
    if (tr.prodSpaceId && stageLive[tr.prodSpaceId]?.state === 'error') {
      labels.push(formatEnvLabel(tr.prodEnv || 'prod', zh));
    }
    return labels;
  }, [tr.devSpaceId, tr.devEnv, tr.testSpaceId, tr.testEnv, tr.prodSpaceId, tr.prodEnv, stageLive, zh]);

  const anyStageLoading = boundStageIds.some((id) => {
    const entry = stageLive[id];
    return !entry || entry.state === 'loading' || (entry.state === 'error' && Boolean(entry.retrying));
  });

  const retryFailedStages = () => {
    const failedIds = boundStageIds.filter((id) => stageLive[id]?.state !== 'ready');
    fetchStageRollouts(failedIds.length > 0 ? failedIds : boundStageIds);
  };

  // Calm secondary action + clean "..." overflow menu per version row (never competes with Pipeline Card!)
  const renderRowActions = (rel: AppRelease) => {
    const isLive = rel.id === liveRelease?.id;
    const isDeploying = rel.prodStatus === 'deploying';
    const isApprovalPending = rel.prodStatus === 'approval_pending';
    const prodBlocked = Boolean(deployingRelease);
    const isTestDeployed = !!tr.testSpaceId && rel.testStatus === 'deployed';
    const isTestPending = !!tr.testSpaceId && (rel.testStatus === 'pending' || rel.testStatus === 'failed');
    const canPromoteThisToProd =
      !!tr.prodSpaceId &&
      !isLive &&
      !isDeploying &&
      (!tr.requireTestPass || !tr.testSpaceId || rel.testStatus === 'verified') &&
      ['pending', 'failed'].includes(rel.prodStatus);
    const canRollbackProdToThis =
      !!tr.prodSpaceId &&
      !isLive &&
      !isDeploying &&
      !isApprovalPending &&
      (Boolean(rel.prodDeployedAt) || rel.prodStatus === 'deployed' || rel.prodStatus === 'rolled_back' || rel.testStatus === 'verified');
    const isMenuOpen = openMenuId === rel.id;

    return (
      <div className="flex items-center justify-end gap-1.5 relative">
        {isDeploying && tr.prodSpaceId ? (
          <button
            type="button"
            onClick={() => onInspectStageRollout('prod', rel.version)}
            className="kb-btn-secondary py-1 px-2.5 text-xs text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-500/30 hover:bg-indigo-50 dark:hover:bg-indigo-500/10"
          >
            <Loader2 className="w-3 h-3 animate-spin" />
            {text('查看进度', 'Track')}
          </button>
        ) : isApprovalPending && tr.prodSpaceId ? (
          canExecute ? (
            <button
              type="button"
              disabled={busy || prodBlocked}
              title={prodBlocked ? text('已有生产版本正在部署中，暂不可重复上线', 'Another production rollout is in progress') : undefined}
              onClick={() => onOpenAction(rel, 'prod_approve', liveRelease?.version)}
              className="kb-btn-secondary py-1 px-2.5 text-xs text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-500/30 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 disabled:opacity-50"
            >
              {text('批准上线', 'Approve')}
            </button>
          ) : (
            <a
              className="kb-btn-secondary py-1 px-2.5 text-xs text-amber-700 dark:text-amber-300"
              href={'#/approvals?space=' + encodeURIComponent(tr.prodSpaceId) + '&q=' + encodeURIComponent(rel.prodApprovalRequestId || tr.name)}
            >
              <Clock className="w-3 h-3" />
              {text('查看审批', 'In review')}
            </a>
          )
        ) : isTestPending ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onOpenAction(rel, 'test_deploy', currentTestRelease?.version)}
            className="kb-btn-secondary py-1 px-2.5 text-xs text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-500/30 hover:bg-indigo-50 dark:hover:bg-indigo-500/10"
          >
            {text('升级测试', 'To Test')}
          </button>
        ) : isTestDeployed ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onVerify(rel)}
            className="kb-btn-secondary py-1 px-2.5 text-xs text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/30 hover:bg-emerald-50 dark:hover:bg-emerald-500/10"
          >
            {text('确认验收', 'Verify')}
          </button>
        ) : canPromoteThisToProd ? (
          <button
            type="button"
            disabled={busy || prodBlocked}
            title={prodBlocked ? text('已有生产版本正在部署中，暂不可重复上线', 'Another production rollout is in progress') : undefined}
            onClick={() => onOpenAction(rel, 'prod_promote', liveRelease?.version)}
            className="kb-btn-secondary py-1 px-2.5 text-xs text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-500/30 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 disabled:opacity-50"
          >
            {canExecute ? text('升级生产', 'To Prod') : text('申请上线', 'Request')}
          </button>
        ) : null}

        <div className="relative" ref={isMenuOpen ? menuContainerRef : undefined}>
          <button
            type="button"
            disabled={busy}
            aria-label={text('更多操作', 'More actions')}
            aria-expanded={isMenuOpen}
            onClick={() => setOpenMenuId(isMenuOpen ? null : rel.id)}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer transition-colors"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
          {isMenuOpen && (
            <div className="absolute right-0 mt-1 w-48 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/15 shadow-xl py-1.5 z-30 text-left text-xs">
              {tr.testSpaceId && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenuId(null);
                    onDiff(rel, 'test');
                  }}
                  className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-white/5 flex items-center gap-2 text-slate-700 dark:text-zinc-200 cursor-pointer"
                >
                  <FileDiff className="w-3.5 h-3.5 text-slate-400" />
                  {text('查看测试 YAML 差异', 'Compare with Test')}
                </button>
              )}
              {tr.prodSpaceId && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenuId(null);
                    onDiff(rel, 'prod');
                  }}
                  className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-white/5 flex items-center gap-2 text-slate-700 dark:text-zinc-200 cursor-pointer"
                >
                  <FileDiff className="w-3.5 h-3.5 text-slate-400" />
                  {text('查看生产 YAML 差异', 'Compare with Prod')}
                </button>
              )}
              {tr.testSpaceId && !isTestPending && !isApprovalPending && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenuId(null);
                    onOpenAction(
                      rel,
                      currentTestRelease && currentTestRelease.id !== rel.id ? 'test_rollback' : 'test_deploy',
                      currentTestRelease?.version
                    );
                  }}
                  className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-white/5 flex items-center gap-2 text-slate-700 dark:text-zinc-200 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5 text-slate-400" />
                  {currentTestRelease && currentTestRelease.id !== rel.id
                    ? text('回滚测试到此版本', 'Roll back Test here')
                    : text('重新部署到测试', 'Redeploy to Test')}
                </button>
              )}
              {canRollbackProdToThis && (
                <button
                  type="button"
                  disabled={prodBlocked}
                  onClick={() => {
                    setOpenMenuId(null);
                    onOpenAction(rel, 'prod_rollback', liveRelease?.version);
                  }}
                  className="w-full px-3 py-2 hover:bg-amber-50 dark:hover:bg-amber-500/10 flex items-center gap-2 text-amber-700 dark:text-amber-300 font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {canExecute ? text('回滚生产到此版本', 'Roll back Prod here') : text('申请回滚生产到此版', 'Req. Prod rollback')}
                </button>
              )}
              {isLive && rel.prodPreSnapshotId && production && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenuId(null);
                    onRestoreSnapshot(production, rel);
                  }}
                  className="w-full px-3 py-2 hover:bg-amber-50 dark:hover:bg-amber-500/10 flex items-center gap-2 text-amber-700 dark:text-amber-300 cursor-pointer"
                >
                  <History className="w-3.5 h-3.5" />
                  {text('恢复发布前快照', 'Restore pre-snapshot')}
                </button>
              )}
              <div className="my-1 border-t border-slate-100 dark:border-white/10" />
              <button
                type="button"
                onClick={() => {
                  setOpenMenuId(null);
                  onExport(rel);
                }}
                className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-white/5 flex items-center gap-2 text-slate-600 dark:text-zinc-300 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-slate-400" />
                {text('导出 Helm v3 包 (.tgz)', 'Export Helm v3 (.tgz)')}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {failedStageLabels.length > 0 && (
        <div
          role="alert"
          className="kb-card px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2 border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 text-amber-800 dark:text-amber-200"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            {text(
              `未能读取实时组件状态（${failedStageLabels.join('、')}），请检查目标集群连接后重试。`,
              `Could not load live component status (${failedStageLabels.join(', ')}). Check cluster connectivity and retry.`
            )}
          </span>
          <button
            type="button"
            disabled={anyStageLoading}
            onClick={retryFailedStages}
            className="kb-btn-secondary !py-1 !px-2.5 text-xs"
          >
            <RefreshCw className={`w-3 h-3 ${anyStageLoading ? 'animate-spin' : ''}`} />
            {text('重试组件状态', 'Retry status')}
          </button>
        </div>
      )}

      {/* ZONE 1: Single Clean Monochrome Pipeline Card (Hairline Dividers, Zero Box-in-Box) */}
      <section className="kb-card overflow-hidden">
        <div
          className={`grid grid-cols-1 ${
            tr.testSpaceId ? 'lg:grid-cols-3' : 'lg:grid-cols-2'
          } divide-y lg:divide-y-0 lg:divide-x divide-slate-200/80 dark:divide-white/10`}
        >
          {/* Stage 1: Development */}
          <div className="p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-5 h-5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] font-semibold flex items-center justify-center shrink-0">
                    1
                  </span>
                  <span className="text-xs font-semibold text-slate-900 dark:text-white shrink-0">
                    {formatEnvLabel(tr.devEnv || 'dev', zh)}
                  </span>
                  <a
                    href={'#/spaces/' + tr.devSpaceId}
                    className="text-xs text-slate-400 hover:text-indigo-600 dark:text-zinc-400 truncate inline-flex items-center gap-0.5"
                    title={tr.devNamespace}
                  >
                    <span className="truncate">{tr.devSpaceName || tr.devSpaceId}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </a>
                </div>
                {tr.devSpaceId && (
                  <StageHealthButton
                    entry={devLive}
                    zh={zh}
                    onClick={() => onInspectStageRollout('dev', runs[0]?.version || '')}
                  />
                )}
              </div>

              <div className="mt-4">
                <div className="text-[11px] text-slate-400">{text('最新打包快照', 'Latest snapshot')}</div>
                <div className="flex items-baseline gap-2 mt-1">
                  <span className="text-xl font-bold kb-mono tracking-tight text-slate-900 dark:text-white">
                    {runs[0]?.version || text('尚未打包', 'None')}
                  </span>
                  {runs[0]?.createdAt && (
                    <span className="text-xs text-slate-400">{shortTime(runs[0].createdAt)}</span>
                  )}
                </div>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 truncate">
                  {summarizeLiveWorkloads(devLive, zh)}
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 dark:border-white/5 flex items-center justify-between gap-2 min-h-[36px]">
              {runs.length === 0 ? (
                <button type="button" disabled={busy} onClick={onCutRelease} className="kb-btn-primary py-1.5 px-3 text-xs">
                  <Package className="w-3.5 h-3.5" />
                  {text('打包首个版本', 'Cut first version')}
                </button>
              ) : (
                <span className="text-xs text-slate-400">
                  {text(`共 ${runs.length} 个历史版本 · 改好后点右上角打包`, `${runs.length} versions · Cut new version top-right`)}
                </span>
              )}
            </div>
          </div>

          {/* Stage 2: Test (optional) */}
          {tr.testSpaceId && (
            <div className="p-5 flex flex-col justify-between gap-4">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-5 h-5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] font-semibold flex items-center justify-center shrink-0">
                      2
                    </span>
                    <span className="text-xs font-semibold text-slate-900 dark:text-white shrink-0">
                      {formatEnvLabel(tr.testEnv || 'test', zh)}
                    </span>
                    <a
                      href={'#/spaces/' + tr.testSpaceId}
                      className="text-xs text-slate-400 hover:text-indigo-600 dark:text-zinc-400 truncate inline-flex items-center gap-0.5"
                      title={tr.testNamespace}
                    >
                      <span className="truncate">{tr.testSpaceName || tr.testSpaceId}</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  </div>
                  <StageHealthButton
                    entry={testLive}
                    zh={zh}
                    onClick={() => onInspectStageRollout('test', currentTestRelease?.version || runs[0]?.version || '')}
                  />
                </div>

                <div className="mt-4">
                  <div className="text-[11px] text-slate-400">{text('当前运行版本', 'Running in Test')}</div>
                  <div className="flex items-center gap-2.5 mt-1 flex-wrap">
                    <span className="text-xl font-bold kb-mono tracking-tight text-slate-900 dark:text-white">
                      {currentTestRelease?.version || text('未部署', 'Not deployed')}
                    </span>
                    {currentTestRelease && (
                      <span
                        className={`inline-flex items-center gap-1 text-xs font-medium ${
                          currentTestRelease.testStatus === 'verified'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            currentTestRelease.testStatus === 'verified' ? 'bg-emerald-500' : 'bg-amber-500'
                          }`}
                        />
                        {currentTestRelease.testStatus === 'verified' ? text('已验收', 'Verified') : text('待验收', 'Awaiting QA')}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 truncate">
                    {summarizeLiveWorkloads(testLive, zh)}
                  </p>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 dark:border-white/5 flex items-center justify-between gap-2 min-h-[36px]">
                {currentTestRelease?.testStatus === 'deployed' ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onVerify(currentTestRelease)}
                    className="kb-btn-primary !bg-emerald-600 hover:!bg-emerald-700 py-1.5 px-3 text-xs"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {text(`确认验收 ${currentTestRelease.version}`, `Verify ${currentTestRelease.version}`)}
                  </button>
                ) : nextToTest ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenAction(nextToTest, 'test_deploy', currentTestRelease?.version)}
                    className="kb-btn-primary py-1.5 px-3 text-xs"
                  >
                    <ArrowRight className="w-3.5 h-3.5" />
                    {text(`升级到 ${nextToTest.version}`, `Upgrade to ${nextToTest.version}`)}
                  </button>
                ) : (
                  <span className="text-xs text-slate-400">
                    {currentTestRelease ? text('已同步最新版本', 'Up to date') : text('打包版本后可推送测试', 'Ready once a version is cut')}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Stage 3: Production */}
          <div className="p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-5 h-5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] font-semibold flex items-center justify-center shrink-0">
                    {tr.testSpaceId ? 3 : 2}
                  </span>
                  <span className="text-xs font-semibold text-slate-900 dark:text-white shrink-0">
                    {formatEnvLabel(tr.prodEnv || 'prod', zh)}
                  </span>
                  {tr.prodSpaceId ? (
                    <a
                      href={'#/production/' + tr.prodSpaceId}
                      className="text-xs text-slate-400 hover:text-indigo-600 dark:text-zinc-400 truncate inline-flex items-center gap-0.5"
                      title={tr.prodNamespace}
                    >
                      <span className="truncate">{tr.prodSpaceName || tr.prodSpaceId}</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  ) : (
                    <span className="text-xs text-slate-400">{text('未绑定空间', 'Not bound')}</span>
                  )}
                </div>
                {tr.prodSpaceId && (
                  <StageHealthButton
                    entry={prodLive}
                    zh={zh}
                    onClick={() => onInspectStageRollout('prod', liveRelease?.version || pendingApproval?.version || '')}
                  />
                )}
              </div>

              <div className="mt-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="text-[11px] text-slate-400">{text('当前线上版本', 'Currently live')}</div>
                    <div className="flex items-baseline gap-2 mt-1 flex-wrap">
                      <span className="text-xl font-bold kb-mono tracking-tight text-slate-900 dark:text-white">
                        {liveRelease?.version || text('尚未上线', 'Not live')}
                      </span>
                      {liveRelease?.prodDeployedAt && (
                        <span className="text-xs text-slate-400">{shortTime(liveRelease.prodDeployedAt)}</span>
                      )}
                    </div>
                  </div>
                  {deployingRelease && (
                    <div className="px-2.5 py-1.5 rounded-lg bg-indigo-50/90 dark:bg-indigo-500/15 border border-indigo-200/80 dark:border-indigo-400/25">
                      <div className="text-[10px] font-medium text-indigo-700 dark:text-indigo-300 flex items-center gap-1">
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        {text('部署中（未就绪）', 'Deploying (not ready)')}
                      </div>
                      <div className="text-sm font-bold kb-mono text-indigo-900 dark:text-indigo-100 mt-0.5">
                        {deployingRelease.version}
                      </div>
                    </div>
                  )}
                  {pendingApproval && (
                    <div className="px-2.5 py-1.5 rounded-lg bg-amber-50/90 dark:bg-amber-500/15 border border-amber-200/80 dark:border-amber-400/25">
                      <div className="text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        {text('待审批版本', 'Pending approval')}
                      </div>
                      <div className="text-sm font-bold kb-mono text-amber-900 dark:text-amber-100 mt-0.5">
                        {pendingApproval.version}
                      </div>
                    </div>
                  )}
                </div>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 truncate">
                  {tr.prodSpaceId ? summarizeLiveWorkloads(prodLive, zh) : text('在右上角「编辑通道」绑定生产空间', 'Bind prod space in Edit track')}
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 dark:border-white/5 flex items-center justify-between gap-2 flex-wrap min-h-[36px]">
              <div className="flex items-center gap-2">
                {deployingRelease && tr.prodSpaceId ? (
                  <button
                    type="button"
                    onClick={() => onInspectStageRollout('prod', deployingRelease.version)}
                    className="kb-btn-secondary py-1.5 px-3 text-xs text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-500/30"
                  >
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    {text(`追踪部署 ${deployingRelease.version}`, `Track ${deployingRelease.version}`)}
                  </button>
                ) : pendingApproval && tr.prodSpaceId ? (
                  canExecute ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onOpenAction(pendingApproval, 'prod_approve', liveRelease?.version)}
                      className="kb-btn-primary py-1.5 px-3 text-xs"
                    >
                      <Rocket className="w-3.5 h-3.5" />
                      {text(`批准上线 ${pendingApproval.version}`, `Approve ${pendingApproval.version}`)}
                    </button>
                  ) : (
                    <a
                      href={'#/approvals?space=' + encodeURIComponent(tr.prodSpaceId)}
                      className="kb-btn-secondary py-1.5 px-2.5 text-xs text-amber-700 dark:text-amber-300"
                    >
                      <Clock className="w-3.5 h-3.5" />
                      {text(`审批中 ${pendingApproval.version}`, `In review ${pendingApproval.version}`)}
                    </a>
                  )
                ) : readyForProd ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenAction(readyForProd, 'prod_promote', liveRelease?.version)}
                    className="kb-btn-primary py-1.5 px-3 text-xs"
                  >
                    <Rocket className="w-3.5 h-3.5" />
                    {canExecute
                      ? text(`升级到 ${readyForProd.version}`, `Release ${readyForProd.version}`)
                      : text(`申请上线 ${readyForProd.version}`, `Request ${readyForProd.version}`)}
                  </button>
                ) : !tr.prodSpaceId ? (
                  <span className="text-xs text-slate-400">{text('需平台管理员绑定', 'Admin required')}</span>
                ) : runs[0] && runs[0].id !== liveRelease?.id && runs[0].prodStatus === 'rolled_back' ? (
                  <span className="text-xs text-amber-600 dark:text-amber-400">
                    {text(`${runs[0].version} 已回滚（可在下方重发或打包新版）`, `${runs[0].version} was rolled back`)}
                  </span>
                ) : runs[0] && runs[0].id !== liveRelease?.id && tr.requireTestPass && tr.testSpaceId && runs[0].testStatus !== 'verified' ? (
                  <span className="text-xs text-slate-400">
                    {text(`需先在测试验收 ${runs[0].version}`, `Verify ${runs[0].version} in Test first`)}
                  </span>
                ) : (
                  <span className="text-xs text-slate-400">
                    {liveRelease ? text('线上已是最新版本', 'Live is up to date') : text('暂无可发布版本', 'No release ready')}
                  </span>
                )}
              </div>

              {canRollbackProd && (
                <button
                  type="button"
                  disabled={busy || Boolean(deployingRelease)}
                  title={deployingRelease ? text('当前版本正在部署中，请等待滚动结束', 'Wait until the active rollout settles') : undefined}
                  onClick={() => setShowRollbackModal(true)}
                  className="kb-btn-secondary py-1.5 px-2.5 text-xs text-slate-600 dark:text-zinc-300 hover:text-amber-700 dark:hover:text-amber-300 disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {text('回滚', 'Rollback')}
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ZONE 2: Compact 1-Line Live Status Bar (on upgrade/rollback) + Right-Side Component Rollout Drawer */}
      {activeRollout && (
        <RolloutMonitorPanel
          session={activeRollout}
          zh={zh}
          busy={busy}
          canVerifyTest={
            activeRollout.stage === 'test' &&
            !!currentTestRelease &&
            currentTestRelease.version === activeRollout.version &&
            currentTestRelease.testStatus === 'deployed'
          }
          canRollback={
            activeRollout.stage === 'prod'
              ? canRollbackProd
              : activeRollout.stage === 'test'
                ? runs.some((r) => r.version !== activeRollout.version && (r.testStatus === 'verified' || r.testStatus === 'deployed'))
                : false
          }
          onToggleDrawer={onToggleRolloutDrawer}
          onVerifyTest={() => currentTestRelease && onVerify(currentTestRelease)}
          onRequestRollback={() => {
            if (activeRollout.stage === 'prod') {
              setShowRollbackModal(true);
            } else if (activeRollout.stage === 'test') {
              const prevTest = runs.find(
                (r) => r.version !== activeRollout.version && (r.testStatus === 'verified' || r.testStatus === 'deployed')
              );
              if (prevTest) onOpenAction(prevTest, 'test_rollback', activeRollout.version);
            }
          }}
          onRolloutSettled={onRolloutSettled}
          onStatusLoaded={(spaceId, status) =>
            setStageLive((prev) => ({
              ...prev,
              [spaceId]: { state: 'ready', data: status },
            }))
          }
          onDismiss={onDismissRollout}
        />
      )}

      {/* ZONE 3: Standalone Clean Version History Card */}
      <section className="kb-card">
        {!runs.length ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-semibold text-slate-800 dark:text-zinc-100">
              {text('还没有版本记录', 'No release versions yet')}
            </p>
            <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">
              {text('在开发环境确认服务正常后，点击右上角「打包新版本」生成不可变快照，即可按阶段可控升级与回滚。', 'Cut an immutable version from Dev to preview diffs, roll out safely, and track live component progress.')}
            </p>
          </div>
        ) : (
          <>
            {/* Table Toolbar */}
            <div className="px-5 py-3.5 border-b border-slate-100 dark:border-white/5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  {text('版本历史', 'Version History')}
                </h2>
                <span className="text-xs kb-mono text-slate-400">{runs.length}</span>
                <div className="h-3.5 w-px bg-slate-200 dark:bg-white/10 mx-1 hidden sm:block" />
                <div className="flex flex-wrap items-center gap-1">
                  {([
                    ['all', text('全部', 'All')],
                    ['active', text('待推进', 'Action needed')],
                    ['live', text('线上', 'Live')],
                    ['issue', text('回滚 / 失败', 'Rolled back / Failed')],
                  ] as [VersionFilter, string][]).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setStatusFilter(key);
                        setPage(1);
                      }}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                        statusFilter === key
                          ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                          : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-white/10'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="relative w-full sm:w-60">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(1);
                  }}
                  placeholder={text('搜版本号、说明或组件…', 'Search version or component…')}
                  className="kb-input !pl-8 py-1.5 text-xs"
                />
              </div>
            </div>

            {/* Clean Table */}
            <div className="overflow-x-auto md:overflow-visible">
              <table className="w-full text-xs">
                <thead className="bg-slate-50/70 dark:bg-zinc-900/60 text-slate-500 dark:text-zinc-400 text-left border-b border-slate-100 dark:border-white/5">
                  <tr>
                    <th className="py-2.5 px-5 font-medium whitespace-nowrap">{text('版本', 'Version')}</th>
                    {tr.testSpaceId && <th className="py-2.5 px-4 font-medium whitespace-nowrap">{formatEnvLabel(tr.testEnv || 'test', zh)}</th>}
                    {tr.prodSpaceId && <th className="py-2.5 px-4 font-medium whitespace-nowrap">{formatEnvLabel(tr.prodEnv || 'prod', zh)}</th>}
                    <th className="py-2.5 px-4 font-medium whitespace-nowrap">{text('打包时间', 'Created')}</th>
                    <th className="py-2.5 px-5 font-medium text-right whitespace-nowrap">{text('操作', 'Action')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                  {pageItems.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-400">
                        {text('没有匹配筛选条件的版本。', 'No releases match this filter.')}
                      </td>
                    </tr>
                  ) : (
                    pageItems.map((rel) => {
                      const isLive = rel.id === liveRelease?.id;
                      const isCurrentTest = rel.id === currentTestRelease?.id;
                      const compText = summarizeComponents(rel, zh);

                      const testDot =
                        rel.testStatus === 'verified'
                          ? 'bg-emerald-500'
                          : rel.testStatus === 'deployed'
                            ? 'bg-indigo-500'
                            : rel.testStatus === 'failed'
                              ? 'bg-rose-500'
                              : 'bg-slate-300 dark:bg-zinc-600';
                      const testLabel =
                        rel.testStatus === 'verified'
                          ? (isCurrentTest ? text('当前测试 · 已验收', 'In Test · Verified') : text('已验收', 'Verified'))
                          : rel.testStatus === 'deployed'
                            ? (isCurrentTest ? text('当前测试 · 待验收', 'In Test · QA') : text('待验收', 'Awaiting QA'))
                            : rel.testStatus === 'failed'
                              ? text('部署失败', 'Failed')
                              : text('未部署', 'Pending');

                      const prodDot = isLive
                        ? 'bg-emerald-500'
                        : rel.prodStatus === 'deploying'
                          ? 'bg-indigo-500 animate-pulse'
                          : rel.prodStatus === 'approval_pending'
                            ? 'bg-amber-500'
                            : rel.prodStatus === 'rolled_back'
                              ? 'bg-amber-400'
                              : rel.prodStatus === 'failed'
                                ? 'bg-rose-500'
                                : 'bg-slate-300 dark:bg-zinc-600';
                      const prodLabel = isLive
                        ? text('当前线上', 'Live now')
                        : rel.prodStatus === 'deploying'
                          ? text('部署中（未就绪）', 'Deploying (not ready)')
                          : rel.prodStatus === 'approval_pending'
                            ? text('等待审批', 'In review')
                            : rel.prodStatus === 'rolled_back'
                              ? text('已回滚', 'Rolled back')
                              : rel.prodStatus === 'deployed'
                                ? text('曾上线', 'Prior live')
                                : rel.prodStatus === 'failed'
                                  ? text('发布失败', 'Failed')
                                  : text('未发布', 'Not released');

                      return (
                        <tr key={rel.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02] align-middle">
                          <td className="py-3.5 px-5 min-w-[200px] max-w-[360px]">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-semibold kb-mono text-sm text-slate-900 dark:text-white">{rel.version}</span>
                              {rel.hasMigration && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                                  {t.releases.migrationBadge}
                                </span>
                              )}
                            </div>
                            {rel.notes && (
                              <p className="text-slate-600 dark:text-zinc-300 mt-0.5 line-clamp-1">{rel.notes}</p>
                            )}
                            {compText && (
                              <p className="text-[11px] text-slate-400 kb-mono mt-0.5 truncate" title={(rel.images || []).join('\n')}>
                                {compText}
                              </p>
                            )}
                          </td>

                          {tr.testSpaceId && (
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5 text-slate-700 dark:text-zinc-200">
                                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${testDot}`} />
                                <span className={isCurrentTest ? 'font-medium text-slate-900 dark:text-white' : ''}>{testLabel}</span>
                              </div>
                              {rel.testVerifiedBy && (
                                <div className="text-[11px] text-slate-400 mt-0.5 pl-3">@{rel.testVerifiedBy}</div>
                              )}
                            </td>
                          )}

                          {tr.prodSpaceId && (
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <div
                                className={`inline-flex items-center gap-1.5 ${
                                  isLive
                                    ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                                    : rel.prodStatus === 'approval_pending'
                                      ? 'font-medium text-amber-700 dark:text-amber-300'
                                      : 'text-slate-600 dark:text-zinc-300'
                                }`}
                              >
                                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${prodDot}`} />
                                <span>{prodLabel}</span>
                              </div>
                              {rel.prodDeployedBy && (
                                <div className="text-[11px] text-slate-400 mt-0.5 pl-3">
                                  @{rel.prodDeployedBy}
                                  {rel.prodDeployedAt ? ` · ${shortTime(rel.prodDeployedAt)}` : ''}
                                </div>
                              )}
                              {rel.prodStatusReason && (rel.prodStatus === 'failed' || rel.prodStatus === 'deploying') && (
                                <p
                                  className={`text-[11px] mt-1 pl-3 max-w-[260px] whitespace-normal break-words leading-snug ${
                                    rel.prodStatus === 'failed'
                                      ? 'text-rose-600 dark:text-rose-400'
                                      : 'text-indigo-600 dark:text-indigo-300'
                                  }`}
                                >
                                  {sanitizeDisplayReason(rel.prodStatusReason)}
                                </p>
                              )}
                            </td>
                          )}

                          <td className="py-3.5 px-4 whitespace-nowrap text-slate-500 dark:text-zinc-400">
                            <div>{shortTime(rel.createdAt)}</div>
                            {rel.createdBy && <div className="text-[11px] text-slate-400 mt-0.5">@{rel.createdBy}</div>}
                          </td>

                          <td className="py-3.5 px-5 whitespace-nowrap">{renderRowActions(rel)}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="px-5 py-3 border-t border-slate-100 dark:border-white/5 flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>
                  {text(`共 ${filtered.length} 个版本 · 第 ${safePage} / ${totalPages} 页`, `${filtered.length} versions · Page ${safePage}/${totalPages}`)}
                </span>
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
          </>
        )}
      </section>

      {/* Subtle Collapsed Environment Rules Footer */}
      <details className="kb-card px-5 py-3 text-xs text-slate-500 dark:text-zinc-400">
        <summary className="cursor-pointer font-medium text-slate-700 dark:text-zinc-300 select-none">
          {text('环境覆盖规则与发布约束', 'Environment overlay rules & release guardrails')}
        </summary>
        <div className="mt-3 pt-3 border-t border-slate-100 dark:border-white/5 space-y-2">
          <p>
            {tr.requireTestPass
              ? text('生产发布前须通过测试验收。版本为不可变快照，修改配置请在开发空间调整后打包更高版本。', 'Test verification is required before production. Versions are immutable snapshots.')
              : text('此通道未强制测试验收门禁，可在编辑通道中调整。版本为不可变快照。', 'Test gate is optional on this track. Versions are immutable snapshots.')}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 pt-1">
            {stages.map(({ stage, id, name, title, ns }) => {
              if (!id) return null;
              const changes = stage === 'prod' ? tr.prodOverlay : stage === 'test' ? tr.testOverlay : null;
              const refs = Object.entries(changes?.vaultSecretMap || {});
              return (
                <div key={stage} className="rounded-xl bg-slate-50 dark:bg-zinc-950/40 px-3 py-2 space-y-1">
                  <div className="font-medium text-slate-800 dark:text-zinc-200">
                    {title} · {name || id}
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500 dark:text-zinc-400">
                    {ns && <span className="kb-mono">{ns}</span>}
                    {!!changes && <span>{text('副本 ', 'Replicas ')}{changes.replicas ?? text('沿用', 'Inherit')}</span>}
                    {changes?.cpuLimit && <span>CPU ≤ {changes.cpuLimit}</span>}
                    {changes?.memoryLimit && <span>{text('内存', 'Mem')} ≤ {changes.memoryLimit}</span>}
                    {changes?.gatewayHost && <span className="kb-mono">{changes.gatewayHost}</span>}
                    {refs.length > 0 && <span>{refs.map(([k, v]) => `${k}→${v}`).join(', ')}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </details>

      {/* Clean Centered Rollback Target Picker Modal */}
      {showRollbackModal && (
        <div
          className="fixed inset-0 !m-0 z-50 bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setShowRollbackModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={text('选择生产回滚目标', 'Choose production rollback target')}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-100 dark:border-white/10 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 text-amber-600" />
                  {text('选择生产回滚目标', 'Choose Rollback Target')}
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                  {liveRelease
                    ? text(`当前线上 ${liveRelease.version} · 选定后将先预览受影响组件差异`, `Currently live: ${liveRelease.version} · Preview diffs next`)
                    : text('选定版本后将先预览受影响组件差异', 'Select a version to preview diffs before applying')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowRollbackModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 max-h-[60vh] overflow-y-auto space-y-1.5">
              {prodRollbackTargets.map((target) => (
                <button
                  key={target.id}
                  type="button"
                  onClick={() => {
                    setShowRollbackModal(false);
                    onOpenAction(target, 'prod_rollback', liveRelease?.version);
                  }}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200/70 dark:border-white/10 hover:border-amber-300 dark:hover:border-amber-500/40 hover:bg-amber-50/50 dark:hover:bg-amber-500/10 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold kb-mono text-sm text-slate-900 dark:text-white">{target.version}</span>
                      <span className="text-[11px] text-slate-400">{shortTime(target.createdAt)}</span>
                    </div>
                    {target.notes && (
                      <p className="text-xs text-slate-500 dark:text-zinc-400 truncate mt-0.5">{target.notes}</p>
                    )}
                  </div>
                  <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                    {target.prodDeployedAt ? text('曾上线', 'Prior live') : text('已验收', 'Verified')}
                  </span>
                </button>
              ))}

              {liveRelease?.prodPreSnapshotId && production && (
                <button
                  type="button"
                  onClick={() => {
                    setShowRollbackModal(false);
                    onRestoreSnapshot(production, liveRelease);
                  }}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-dashed border-slate-200 dark:border-white/15 hover:bg-slate-50 dark:hover:bg-white/5 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer mt-2"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <History className="w-4 h-4 text-slate-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-800 dark:text-zinc-100">
                        {text(`恢复 ${liveRelease.version} 上线前自动快照`, `Restore pre-${liveRelease.version} snapshot`)}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {text('按原样恢复本次发布前的线上配置', 'Restore exact config captured before this deploy')}
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                </button>
              )}

              {prodRollbackTargets.length === 0 && !(liveRelease?.prodPreSnapshotId && production) && (
                <div className="py-8 text-center text-xs text-slate-400 flex flex-col items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4" />
                  {text('暂无可回滚的历史版本或快照', 'No rollback targets available')}
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-100 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/40 flex justify-end">
              <button type="button" onClick={() => setShowRollbackModal(false)} className="kb-btn-secondary py-1.5 px-3 text-xs">
                {text('取消', 'Cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
