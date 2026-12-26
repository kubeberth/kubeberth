import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { api, RolloutWorkload, SpaceRolloutStatus } from '../api';
import { shortTime } from './workbench';
import { ComponentChangeSummary, shortImage } from './ReleaseActionModal';

export interface ActiveRolloutSession {
  id: string;
  stage: 'dev' | 'test' | 'prod';
  actionType: 'upgrade' | 'rollback' | 'inspect';
  version: string;
  fromVersion?: string;
  spaceId: string;
  spaceName: string;
  clusterId: string;
  namespace: string;
  startedAt: number;
  changedItems: ComponentChangeSummary[];
  drawerOpen: boolean;
}

interface Props {
  session: ActiveRolloutSession;
  zh: boolean;
  canVerifyTest?: boolean;
  canRollback?: boolean;
  busy?: boolean;
  onToggleDrawer: (open: boolean) => void;
  onVerifyTest?: () => void;
  onRequestRollback?: () => void;
  onRolloutSettled?: () => void;
  onStatusLoaded?: (spaceId: string, status: SpaceRolloutStatus) => void;
  onDismiss: () => void;
}

type DrawerFilter = 'all' | 'changed' | 'updating' | 'failed' | 'ready';

function podReasonLabel(reason: string, terminating: boolean, zh: boolean): string {
  if (terminating) return zh ? '旧实例下线中' : 'Terminating';
  if (!zh) return reason || 'Pending';
  const map: Record<string, string> = {
    Running: '就绪',
    ContainerCreating: '拉取镜像 / 启动中',
    PodInitializing: '初始化中',
    Pending: '等待调度',
    ImagePullBackOff: '镜像拉取失败',
    ErrImagePull: '镜像拉取错误',
    CrashLoopBackOff: '容器崩溃重启',
    OOMKilled: '内存超限 (OOM)',
    CreateContainerConfigError: '配置或密钥错误',
    Unschedulable: '资源不足无法调度',
  };
  return map[reason] || reason || '启动中';
}

export function hasQuotaOrCreateFailureEvent(status?: SpaceRolloutStatus | null): boolean {
  if (!status || !status.events || status.events.length === 0) return false;
  const hasUnreadyWorkload = (status.workloads || []).some((w) => w.desired > 0 && w.ready < w.desired);
  if (!hasUnreadyWorkload) return false;
  return status.events.some((ev) => {
    const reason = (ev.reason || '').toLowerCase();
    const message = (ev.message || '').toLowerCase();
    return (
      reason === 'failedcreate' ||
      reason === 'replicafailure' ||
      message.includes('exceeded quota') ||
      message.includes('forbidden: exceeded quota')
    );
  });
}

function workloadSeverity(w: RolloutWorkload, isChanged: boolean): number {
  if (w.status === 'failed') return 0;
  if (w.status === 'updating' || w.status === 'not_ready') return 1;
  if (isChanged) return 2;
  if (w.status === 'stopped') return 3;
  return 4;
}

export const RolloutMonitorPanel: React.FC<Props> = ({
  session,
  zh,
  canVerifyTest,
  canRollback,
  busy,
  onToggleDrawer,
  onVerifyTest,
  onRequestRollback,
  onRolloutSettled,
  onStatusLoaded,
  onDismiss,
}) => {
  const [status, setStatus] = useState<SpaceRolloutStatus | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [polling, setPolling] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [filter, setFilter] = useState<DrawerFilter>(session.changedItems.length > 0 ? 'changed' : 'all');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showEvents, setShowEvents] = useState(false);
  const [logModal, setLogModal] = useState<{ pod: string; logs: string; loading: boolean } | null>(null);
  const settledNotified = useRef(false);
  const autoExpandedOnce = useRef(false);
  const fetchSeq = useRef(0);

  const changeByName = useMemo(() => {
    const map = new Map<string, ComponentChangeSummary>();
    for (const item of session.changedItems) {
      map.set(`${item.kind}:${item.name}`, item);
      map.set(item.name, item);
    }
    return map;
  }, [session.changedItems]);

  const fetchStatus = async () => {
    const seq = ++fetchSeq.current;
    const targetSpaceId = session.spaceId;
    setRefreshing(true);
    try {
      const data = await api.spaceRolloutStatus(targetSpaceId);
      if (seq !== fetchSeq.current) return;
      setStatus(data);
      setError('');
      onStatusLoaded?.(targetSpaceId, data);

      // Smart auto-expand: open failed workloads, or up to 2 updating/small-set workloads (never explode 30 rows!)
      if (!autoExpandedOnce.current && data.workloads.length > 0) {
        autoExpandedOnce.current = true;
        const init: Record<string, boolean> = {};
        const failed = data.workloads.filter((w) => w.status === 'failed');
        const updating = data.workloads.filter((w) => w.status === 'updating' || w.status === 'not_ready');
        for (const w of failed.slice(0, 3)) init[`${w.kind}/${w.name}`] = true;
        if (failed.length === 0 && updating.length > 0 && updating.length <= 2) {
          for (const w of updating) init[`${w.kind}/${w.name}`] = true;
        } else if (failed.length === 0 && updating.length === 0 && data.workloads.length <= 2) {
          init[`${data.workloads[0].kind}/${data.workloads[0].name}`] = true;
        }
        setExpanded(init);
      }

      const hasActive =
        data.summary.updating > 0 ||
        data.workloads.some((w) => w.status === 'updating' || w.status === 'not_ready');
      const hasFailed = data.summary.failed > 0;
      const hasQuotaBlock = hasQuotaOrCreateFailureEvent(data);
      const inGrace = session.actionType !== 'inspect' && Date.now() - session.startedAt < 8000;
      if (hasFailed || hasQuotaBlock) setShowEvents(true);
      if (!hasActive && !inGrace) {
        setPolling(false);
        if (!settledNotified.current && session.actionType !== 'inspect') {
          settledNotified.current = true;
          onRolloutSettled?.();
        }
      }
    } catch (err: any) {
      if (seq !== fetchSeq.current) return;
      setError(err?.message || (zh ? '无法读取实时组件状态' : 'Unable to read live rollout status'));
      if (session.actionType === 'inspect') {
        setPolling(false);
      }
    } finally {
      if (seq === fetchSeq.current) {
        setInitialLoading(false);
        setRefreshing(false);
      }
    }
  };

  useEffect(() => {
    ++fetchSeq.current;
    settledNotified.current = false;
    autoExpandedOnce.current = false;
    setStatus(null);
    setError('');
    setInitialLoading(true);
    setFilter(session.changedItems.length > 0 ? 'changed' : 'all');
    setSearch('');
    setPolling(true);
    setElapsedSec(0);
    void fetchStatus();
  }, [session.id]);

  useEffect(() => {
    if (!polling) return;
    const pollTimer = window.setInterval(fetchStatus, 2000);
    const tickTimer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000)));
    }, 1000);
    return () => {
      window.clearInterval(pollTimer);
      window.clearInterval(tickTimer);
    };
  }, [polling, session.id, session.startedAt]);

  useEffect(() => {
    if (!session.drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (logModal) setLogModal(null);
        else onToggleDrawer(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session.drawerOpen, logModal, onToggleDrawer]);

  const openPodLogs = async (podName: string) => {
    setLogModal({ pod: podName, logs: '', loading: true });
    try {
      const res = await api.getPodLogs(
        status?.clusterId || session.clusterId,
        status?.namespace || session.namespace,
        podName,
        200
      );
      setLogModal({ pod: podName, logs: res.logs || (zh ? '（暂无日志输出）' : '(No logs)'), loading: false });
    } catch (err: any) {
      setLogModal({ pod: podName, logs: err?.message || (zh ? '读取日志失败' : 'Failed to load logs'), loading: false });
    }
  };

  const workloads = status?.workloads || [];
  const changedWorkloadsCount = useMemo(
    () => workloads.filter((w) => changeByName.has(`${w.kind}:${w.name}`) || changeByName.has(w.name)).length,
    [workloads, changeByName]
  );

  // If "changed" filter has 0 matches (e.g. only ConfigMap changed or inspect mode), seamlessly show all
  const effectiveFilter: DrawerFilter = filter === 'changed' && changedWorkloadsCount === 0 ? 'all' : filter;

  const filteredWorkloads = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...workloads]
      .filter((w) => {
        const isChanged = changeByName.has(`${w.kind}:${w.name}`) || changeByName.has(w.name);
        if (effectiveFilter === 'changed' && !isChanged) return false;
        if (effectiveFilter === 'updating' && w.status !== 'updating' && w.status !== 'not_ready') return false;
        if (effectiveFilter === 'failed' && w.status !== 'failed') return false;
        if (effectiveFilter === 'ready' && w.status !== 'ready') return false;
        if (q && !w.name.toLowerCase().includes(q) && !w.kind.toLowerCase().includes(q) && !(w.images || []).some((i) => i.toLowerCase().includes(q))) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const ca = changeByName.has(`${a.kind}:${a.name}`) || changeByName.has(a.name);
        const cb = changeByName.has(`${b.kind}:${b.name}`) || changeByName.has(b.name);
        const diff = workloadSeverity(a, ca) - workloadSeverity(b, cb);
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      });
  }, [workloads, effectiveFilter, search, changeByName]);

  const hasFailed = (status?.summary.failed || 0) > 0;
  const hasQuotaBlock = hasQuotaOrCreateFailureEvent(status);
  const statusUnavailable = !status && Boolean(error) && !initialLoading;
  const isUpdating =
    !statusUnavailable &&
    !hasQuotaBlock &&
    ((polling && session.actionType !== 'inspect') || (status?.summary.updating || 0) > 0);
  const allReady =
    !!status &&
    !isUpdating &&
    !hasFailed &&
    !hasQuotaBlock &&
    status.summary.total > 0 &&
    status.summary.ready === status.summary.total;
  const isRollback = session.actionType === 'rollback';
  const stageName =
    session.stage === 'prod'
      ? (zh ? '生产环境' : 'Production')
      : session.stage === 'test'
        ? (zh ? '测试环境' : 'Test')
        : (zh ? '开发环境' : 'Development');

  const summaryTitle =
    session.actionType === 'inspect'
      ? zh
        ? `${stageName}组件状态`
        : `${stageName} Components`
      : hasFailed
        ? zh
          ? `${stageName}${isRollback ? '回滚' : '升级'}异常`
          : `${stageName} ${isRollback ? 'rollback' : 'upgrade'} issue`
        : hasQuotaBlock
          ? zh
            ? `${stageName}部分就绪（创建受阻）`
            : `${stageName} partially ready (blocked)`
          : allReady
            ? zh
              ? `${stageName}${isRollback ? '回滚' : '升级'}完成`
              : `${stageName} ${isRollback ? 'rollback' : 'upgrade'} ready`
            : zh
              ? `正在${isRollback ? '回滚' : '升级'}${stageName}`
              : `${isRollback ? 'Rolling back' : 'Upgrading'} ${stageName}`;

  return (
    <>
      {/* 1. COMPACT SINGLE-LINE STATUS BAR ON MAIN PAGE (never explodes regardless of component count!) */}
      {session.actionType !== 'inspect' && (
        <div
          className={`kb-card px-4 py-3 flex flex-wrap items-center justify-between gap-3 border-l-4 ${
            hasFailed
              ? 'border-l-rose-500'
              : hasQuotaBlock || statusUnavailable
                ? 'border-l-amber-500'
                : allReady
                  ? 'border-l-emerald-500'
                  : isRollback
                    ? 'border-l-amber-500'
                    : 'border-l-indigo-500'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0 flex-wrap">
            {hasFailed ? (
              <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />
            ) : hasQuotaBlock || statusUnavailable ? (
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            ) : allReady ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            ) : (
              <Loader2 className={`w-4 h-4 animate-spin shrink-0 ${isRollback ? 'text-amber-500' : 'text-indigo-500'}`} />
            )}
            <span className="text-sm font-semibold text-slate-900 dark:text-white">
              {summaryTitle}
              {session.version && (
                <span className="ml-1.5 kb-mono font-semibold text-slate-600 dark:text-zinc-300">{session.version}</span>
              )}
            </span>
            {status ? (
              <span className="text-xs text-slate-500 dark:text-zinc-400 kb-mono">
                {zh
                  ? `就绪 ${status.summary.ready}/${status.summary.total}`
                  : `${status.summary.ready}/${status.summary.total} ready`}
                {status.summary.updating > 0 ? (zh ? ` · 滚动中 ${status.summary.updating}` : ` · ${status.summary.updating} updating`) : ''}
                {status.summary.failed > 0 ? (zh ? ` · 异常 ${status.summary.failed}` : ` · ${status.summary.failed} failed`) : ''}
              </span>
            ) : statusUnavailable ? (
              <span className="text-xs text-amber-700 dark:text-amber-300">
                {zh ? '实时组件状态读取失败' : 'Live component status unavailable'}
              </span>
            ) : null}
            {isUpdating && <span className="text-xs kb-mono text-slate-400">· {elapsedSec}s</span>}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {statusUnavailable && (
              <button
                type="button"
                disabled={refreshing}
                onClick={() => {
                  setPolling(true);
                  void fetchStatus();
                }}
                className="kb-btn-secondary py-1 px-2.5 text-xs"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                {zh ? '重试' : 'Retry'}
              </button>
            )}
            {session.stage === 'test' && canVerifyTest && allReady && onVerifyTest && (
              <button type="button" disabled={busy} onClick={onVerifyTest} className="kb-btn-primary py-1 px-2.5 text-xs">
                <CheckCircle2 className="w-3.5 h-3.5" />
                {zh ? '确认验收通过' : 'Verify QA'}
              </button>
            )}
            <button type="button" onClick={() => onToggleDrawer(true)} className="kb-btn-secondary py-1 px-2.5 text-xs">
              {zh ? '查看组件进度' : 'Inspect components'}
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onDismiss}
              aria-label={zh ? '隐藏状态条' : 'Dismiss'}
              className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* 2. CENTERED ROLLOUT PROGRESS MODAL (scales cleanly from 1 to 100 components!) */}
      {session.drawerOpen && (
        <div
          className="fixed inset-0 !m-0 z-50 bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => onToggleDrawer(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={summaryTitle}
            className="w-full max-w-3xl max-h-[84vh] bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Header */}
            <div className="px-5 py-4 border-b border-slate-200/80 dark:border-white/10 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  {hasFailed ? (
                    <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />
                  ) : hasQuotaBlock || (statusUnavailable && !refreshing) ? (
                    <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                  ) : allReady ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                  ) : (
                    <Loader2 className={`w-4 h-4 animate-spin shrink-0 ${isRollback ? 'text-amber-500' : 'text-indigo-500'}`} />
                  )}
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">{summaryTitle}</h2>
                  {session.fromVersion && session.fromVersion !== session.version ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-xs kb-mono text-slate-700 dark:text-zinc-200">
                      {session.fromVersion}
                      <ArrowRight className="w-3 h-3 text-slate-400" />
                      <span className="font-semibold text-slate-900 dark:text-white">{session.version}</span>
                    </span>
                  ) : session.version ? (
                    <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-xs kb-mono font-semibold text-slate-700 dark:text-zinc-200">
                      {session.version}
                    </span>
                  ) : null}
                </div>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                  {session.spaceName} <span className="kb-mono">({session.namespace})</span>
                  {status?.sampledAt && ` · ${shortTime(status.sampledAt, false)}`}
                  {isUpdating && (zh ? ` · 2s 自动刷新 (${elapsedSec}s)` : ` · Live (${elapsedSec}s)`)}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  aria-label={zh ? '立即刷新' : 'Refresh'}
                  onClick={() => {
                    setPolling(true);
                    void fetchStatus();
                  }}
                  title={zh ? '立即刷新' : 'Refresh'}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-white/10 text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isUpdating || refreshing ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => onToggleDrawer(false)}
                  aria-label={zh ? '关闭弹窗' : 'Close'}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Filter Pills & Search Toolbar */}
            <div className="px-5 py-3 border-b border-slate-100 dark:border-white/5 flex flex-wrap items-center justify-between gap-2 shrink-0 bg-slate-50/60 dark:bg-zinc-950/30">
              {status ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {([
                    ['all', zh ? `全部 ${status.summary.total}` : `All ${status.summary.total}`],
                    ...(changedWorkloadsCount > 0 ? [['changed', zh ? `本次变更 ${changedWorkloadsCount}` : `Changed ${changedWorkloadsCount}`]] : []),
                    ...(status.summary.failed > 0 ? [['failed', zh ? `异常 ${status.summary.failed}` : `Failed ${status.summary.failed}`]] : []),
                    ...(status.summary.updating > 0 ? [['updating', zh ? `滚动中 ${status.summary.updating}` : `Updating ${status.summary.updating}`]] : []),
                    ['ready', zh ? `已就绪 ${status.summary.ready}` : `Ready ${status.summary.ready}`],
                  ] as [DrawerFilter, string][]).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setFilter(key)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                        effectiveFilter === key
                          ? key === 'failed'
                            ? 'bg-rose-600 text-white'
                            : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                          : 'bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-white/10 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-slate-500 dark:text-zinc-400">
                  {initialLoading || refreshing
                    ? (zh ? '正在获取组件状态…' : 'Checking component status…')
                    : (zh ? '组件状态未获取（未能连接目标集群）' : 'Component status unavailable')}
                </span>
              )}
              {workloads.length >= 5 && (
                <div className="relative w-full sm:w-44">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={zh ? '搜组件名…' : 'Filter component…'}
                    className="kb-input !pl-8 py-1 text-xs"
                  />
                </div>
              )}
            </div>

            {/* Scrollable Compact Component Accordion Table */}
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-white/5">
              {hasQuotaBlock && status && (
                <div role="alert" className="m-4 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                  <span>
                    {zh
                      ? '检测到实例创建受阻（如配额不足 FailedCreate），部分副本未就绪。请展开下方集群事件查看原因。'
                      : 'Pod creation appears blocked (e.g. FailedCreate / quota exceeded). Expand Cluster events below for details.'}
                  </span>
                </div>
              )}

              {error && status && (
                <div role="alert" className="m-4 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2">
                  <span>{zh ? `最新刷新失败，下方显示上次采样结果：${error}` : `Latest refresh failed (showing last sample): ${error}`}</span>
                  <button
                    type="button"
                    disabled={refreshing}
                    onClick={() => {
                      setPolling(true);
                      void fetchStatus();
                    }}
                    className="kb-btn-secondary py-1 px-2 text-xs shrink-0"
                  >
                    {zh ? '重试' : 'Retry'}
                  </button>
                </div>
              )}

              {!status ? (
                initialLoading || refreshing ? (
                  <div className="py-12 flex items-center justify-center gap-2 text-xs text-slate-400">
                    <Loader2 className="w-4 h-4 animate-spin text-indigo-500" />
                    {zh ? '正在读取组件滚动状态…' : 'Loading live components…'}
                  </div>
                ) : (
                  <div role="alert" className="m-5 rounded-xl bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 p-5 text-center space-y-2.5">
                    <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                      {zh ? '实时组件状态读取失败' : 'Failed to load live component status'}
                    </div>
                    <p className="text-xs text-amber-800 dark:text-amber-300">
                      {error || (zh ? '请检查集群连接与空间权限后重试。' : 'Check cluster connectivity and retry.')}
                    </p>
                    <button
                      type="button"
                      disabled={refreshing}
                      onClick={() => {
                        setPolling(true);
                        void fetchStatus();
                      }}
                      className="kb-btn-secondary py-1 px-3 text-xs mx-auto"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                      {zh ? '重试' : 'Retry'}
                    </button>
                  </div>
                )
              ) : filteredWorkloads.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-400">
                  {workloads.length === 0
                    ? (zh ? '该空间暂无 Deployment / StatefulSet 工作负载。' : 'No workloads in this space.')
                    : (zh ? '当前筛选条件下没有匹配的组件。' : 'No components match this filter.')}
                </div>
              ) : (
                filteredWorkloads.map((w) => {
                  const key = `${w.kind}/${w.name}`;
                  const isOpen = !!expanded[key];
                  const change = changeByName.get(`${w.kind}:${w.name}`) || changeByName.get(w.name);
                  const pct = w.desired > 0 ? Math.min(100, Math.round((w.ready / w.desired) * 100)) : 100;
                  const dotCls =
                    w.status === 'failed'
                      ? 'bg-rose-500'
                      : w.status === 'ready'
                        ? 'bg-emerald-500'
                        : w.status === 'stopped'
                          ? 'bg-slate-400'
                          : isRollback
                            ? 'bg-amber-500 animate-pulse'
                            : 'bg-indigo-500 animate-pulse';
                  const barCls =
                    w.status === 'failed'
                      ? 'bg-rose-500'
                      : w.status === 'ready'
                        ? 'bg-emerald-500'
                        : isRollback
                          ? 'bg-amber-500'
                          : 'bg-indigo-500';
                  const statusText =
                    w.status === 'failed'
                      ? (zh ? '异常' : 'Failed')
                      : w.status === 'ready'
                        ? (zh ? '就绪' : 'Ready')
                        : w.status === 'stopped'
                          ? (zh ? '已停止' : 'Stopped')
                          : isRollback
                            ? (zh ? '回滚中' : 'Reverting')
                            : (zh ? '升级中' : 'Updating');

                  return (
                    <div key={key}>
                      {/* Compact 1-Line Component Row */}
                      <button
                        type="button"
                        onClick={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
                        className="w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50/80 dark:hover:bg-white/[0.025] cursor-pointer transition-colors"
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          {isOpen ? (
                            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          )}
                          <span className={`w-2 h-2 rounded-full shrink-0 ${dotCls}`} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-sm font-semibold text-slate-900 dark:text-white truncate">{w.name}</span>
                              {change && (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                    isRollback
                                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
                                      : 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                                  }`}
                                >
                                  {change.badge}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-400 kb-mono truncate max-w-[340px]" title={(w.images || []).join(', ')}>
                              {change?.detail || (w.images?.length ? w.images.map(shortImage).join(', ') : w.kind)}
                            </div>
                          </div>
                        </div>

                        {/* Compact 56px inline progress pill + tabular count + concise state */}
                        <div className="flex items-center gap-3 shrink-0">
                          <div className="hidden sm:flex items-center gap-2">
                            <div className="w-14 h-1.5 rounded-full bg-slate-200 dark:bg-zinc-800 overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-500 ${barCls}`}
                                style={{ width: `${Math.max(pct, w.status === 'ready' ? 100 : 18)}%` }}
                              />
                            </div>
                            <span className="text-xs kb-mono text-slate-600 dark:text-zinc-300 w-9 text-right">
                              {w.ready}/{w.desired}
                            </span>
                          </div>
                          <span
                            className={`text-xs font-medium w-12 text-right ${
                              w.status === 'failed'
                                ? 'text-rose-600 dark:text-rose-400'
                                : w.status === 'ready'
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : isRollback
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-indigo-600 dark:text-indigo-400'
                            }`}
                          >
                            {statusText}
                          </span>
                        </div>
                      </button>

                      {/* Expanded Pod Details (only for rows user clicked or auto-expanded failures) */}
                      {isOpen && (
                        <div className="px-5 pb-3.5 pt-1 pl-11 bg-slate-50/80 dark:bg-zinc-950/50 space-y-2 text-xs">
                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-zinc-400 kb-mono">
                            <span>{w.kind}</span>
                            <span>{zh ? `更新 ${w.updated}/${w.desired}` : `Updated ${w.updated}/${w.desired}`}</span>
                            <span>{zh ? `就绪 ${w.ready}/${w.desired}` : `Ready ${w.ready}/${w.desired}`}</span>
                            <span>rev {w.observedGeneration}/{w.generation}</span>
                          </div>

                          {w.message && (
                            <div className="rounded-lg bg-rose-50 dark:bg-rose-500/15 border border-rose-200 dark:border-rose-400/25 px-2.5 py-1.5 text-rose-700 dark:text-rose-300 break-words">
                              {w.message}
                            </div>
                          )}

                          {w.pods && w.pods.length > 0 ? (
                            <div className="rounded-lg border border-slate-200/80 dark:border-white/10 bg-white dark:bg-zinc-900 divide-y divide-slate-100 dark:divide-white/5">
                              {w.pods.map((pod) => (
                                <div key={pod.name} className="px-3 py-2 flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                        pod.terminating
                                          ? 'bg-slate-400'
                                          : pod.ready
                                            ? 'bg-emerald-500'
                                            : pod.stateReason.includes('BackOff') || pod.stateReason.includes('Err') || pod.stateReason === 'OOMKilled'
                                              ? 'bg-rose-500'
                                              : 'bg-indigo-500 animate-pulse'
                                      }`}
                                    />
                                    <span className="kb-mono text-slate-700 dark:text-zinc-200 truncate">{pod.name}</span>
                                    <span className="text-[10px] text-slate-400 shrink-0">
                                      {pod.terminating
                                        ? (zh ? '旧实例下线中' : 'Old terminating')
                                        : pod.isNew
                                          ? (isRollback ? (zh ? '还原实例' : 'Restored') : (zh ? '新实例' : 'New'))
                                          : (zh ? '旧实例' : 'Old')}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2.5 shrink-0">
                                    <span
                                      className={`text-[11px] ${
                                        pod.ready
                                          ? 'text-emerald-700 dark:text-emerald-400'
                                          : pod.terminating
                                            ? 'text-slate-400'
                                            : 'text-amber-700 dark:text-amber-300'
                                      }`}
                                    >
                                      {podReasonLabel(pod.stateReason, pod.terminating, zh)}
                                      {pod.restarts > 0 ? ` (${pod.restarts})` : ''}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => openPodLogs(pod.name)}
                                      className="inline-flex items-center gap-1 text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                    >
                                      <FileText className="w-3 h-3" />
                                      {zh ? '日志' : 'Logs'}
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="text-slate-400">{zh ? '暂无运行中 Pod' : 'No pods'}</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Collapsible Events Strip */}
            {status?.events && status.events.length > 0 && (
              <div className="border-t border-slate-200/80 dark:border-white/10 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowEvents((v) => !v)}
                  className="w-full px-5 py-2 text-xs text-slate-500 dark:text-zinc-400 flex items-center justify-between hover:bg-slate-50 dark:hover:bg-white/[0.02] cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {showEvents ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    <Terminal className="w-3.5 h-3.5" />
                    {zh ? `集群事件 (${status.events.length})` : `Cluster events (${status.events.length})`}
                  </span>
                  {status.events.some((e) => e.type === 'Warning') && (
                    <span className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">{zh ? '含告警' : 'Warnings'}</span>
                  )}
                </button>
                {showEvents && (
                  <div className="px-5 pb-3 max-h-36 overflow-y-auto divide-y divide-slate-100 dark:divide-white/5 text-[11px]">
                    {status.events.slice(0, 8).map((ev, i) => (
                      <div key={`${ev.object}-${ev.reason}-${i}`} className="py-1.5 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className={`font-semibold mr-1.5 ${ev.type === 'Warning' ? 'text-rose-600' : 'text-slate-700 dark:text-zinc-200'}`}>
                            {ev.reason}
                          </span>
                          <span className="text-slate-500 dark:text-zinc-400 break-words">{ev.message}</span>
                        </div>
                        <span className="kb-mono text-slate-400 shrink-0">{shortTime(ev.lastSeen, false)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Sticky Footer */}
            <div className="px-5 py-3.5 border-t border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/40 flex items-center justify-between gap-2 shrink-0">
              <a
                href={(session.stage === 'prod' ? '#/production/' : '#/spaces/') + session.spaceId}
                className="text-xs text-slate-600 dark:text-zinc-300 hover:text-indigo-600 inline-flex items-center gap-1"
              >
                {session.stage === 'prod' ? (zh ? '打开生产应用页' : 'Open Production') : (zh ? '打开空间工作台' : 'Open Space')}
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
              <div className="flex items-center gap-2">
                {canRollback && onRequestRollback && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      onToggleDrawer(false);
                      onRequestRollback();
                    }}
                    className="kb-btn-secondary py-1.5 px-3 text-xs text-amber-700 dark:text-amber-300"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {zh ? '回滚' : 'Roll back'}
                  </button>
                )}
                {session.stage === 'test' && canVerifyTest && allReady && onVerifyTest && (
                  <button type="button" disabled={busy} onClick={onVerifyTest} className="kb-btn-primary py-1.5 px-3 text-xs">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {zh ? '确认验收通过' : 'Verify QA'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onToggleDrawer(false)}
                  className="kb-btn-secondary py-1.5 px-3 text-xs"
                >
                  {session.actionType === 'inspect' ? (zh ? '关闭' : 'Close') : (zh ? '后台查看' : 'Minimize')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pod Logs Modal */}
      {logModal && (
        <div className="fixed inset-0 !m-0 z-[60] bg-slate-950/60 backdrop-blur-[2px] flex items-center justify-center p-4" onClick={() => setLogModal(null)}>
          <div
            className="bg-slate-950 text-zinc-100 rounded-2xl border border-white/15 w-full max-w-3xl max-h-[80vh] flex flex-col overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
              <span className="text-xs kb-mono font-semibold flex items-center gap-2">
                <Terminal className="w-4 h-4 text-cyan-400" />
                {logModal.pod}
              </span>
              <button type="button" onClick={() => setLogModal(null)} className="p-1 text-zinc-400 hover:text-white cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="p-4 text-xs kb-mono overflow-auto flex-1 whitespace-pre-wrap leading-relaxed text-zinc-200">
              {logModal.loading ? (zh ? '正在加载日志…' : 'Loading logs…') : logModal.logs}
            </pre>
          </div>
        </div>
      )}
    </>
  );
};
