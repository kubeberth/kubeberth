import { useEffect, useState } from 'react';
import {
  ArrowRight,
  ChevronRight,
  CircleAlert,
  ClipboardCheck,
  Clock3,
  Cpu,
  GitBranch,
  History,
  KeyRound,
  Layers,
  Lock,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Snowflake,
  Sparkles,
  Users,
  XCircle,
  Check,
} from 'lucide-react';
import {
  AIKitSummary,
  api,
  AuditEvent,
  Cluster,
  ProductionWorkload,
  ReleaseTrack,
  ResourceRequest,
  Space,
  Team,
  TokenSummary,
  UsageMetrics,
  UsageSummary,
} from '../api';
import { useI18n } from '../i18n';
import { isProduction, changeLabel } from './ProductionReview';
import { FirstDeployment, MemberChecklist, OnboardContinuationCard } from './FirstDeployment';
import { GatewayHealthState, gatewayStateLabel, toLegacyGatewayChecks } from './onboardState';
import { resourceLabels, shortLabel, verbLabels } from './auditLabels';
import {
  auditOutcome,
  BudgetDimension,
  buildReminders,
  computeTeamBudget,
  describeTrackNextStep,
  formatAIKitSummary,
  formatAudit24hWindow,
  formatCpuMilli,
  formatMemBytes,
  pendingForScope,
  Reminder,
  shortTime,
  TeamBudgetSnapshot,
  tracksForScope,
} from './workbench';
import { useWorkbench } from './useWorkbench';
import { formatMemberLabel } from '../memberDisplay';
import { formatEnvLabel } from '../envLabel';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  spaces: Space[];
  teams: Team[];
  pendingRequests: ResourceRequest[];
  memberNames?: Record<string, string>;
  admin: boolean;
  currentTeamId?: string;
  currentUserKey?: string;
  loading?: boolean;
  dataError: boolean;
  onGuide: () => void;
  onGoIssuePack?: (spaceId?: string) => void;
  onRefreshGlobal: () => void;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : Number(n.toFixed(1)).toString();
}

function teamDisplayName(name: string | undefined, id: string | undefined, zh: boolean): string {
  if (zh && (name === 'Default Team' || (!name && id === 'default'))) return '默认团队';
  if (!zh && (name === '默认团队' || (!name && id === 'default'))) return 'Default Team';
  return name || id || '—';
}

function peakDimensionSummary(b: TeamBudgetSnapshot, zh: boolean): string {
  const dim: BudgetDimension | null = b.peakDimension;
  if (!dim) return '';
  if (dim === 'pods') return `Pod ${b.podsUsed}/${b.podsLimit}`;
  if (dim === 'cpu') return `CPU ${fmtNum(b.cpuUsed)}/${fmtNum(b.cpuLimit)}c`;
  if (dim === 'memory') return `${zh ? '内存' : 'Mem'} ${fmtNum(b.memUsedGi)}/${fmtNum(b.memLimitGi)}Gi`;
  if (dim === 'storage') return `${zh ? '存储' : 'Storage'} ${fmtNum(b.storageUsedGi)}/${fmtNum(b.storageLimitGi)}Gi`;
  return `${zh ? '空间' : 'Spaces'} ${b.spacesUsed}/${b.spacesLimit}`;
}

function formatUsagePair(u: UsageMetrics | undefined, hasLiveMetrics: boolean, zh: boolean): string {
  if (!u) return '—';
  if (hasLiveMetrics && (u.cpuActualMilli > 0 || u.memActualBytes > 0)) {
    return `${zh ? '实时 ' : 'Live '}${formatCpuMilli(u.cpuActualMilli)} / ${formatMemBytes(u.memActualBytes)}`;
  }
  if (u.cpuRequestMilli > 0 || u.memRequestBytes > 0) {
    return `${zh ? '预留 ' : 'Req '}${formatCpuMilli(u.cpuRequestMilli)} / ${formatMemBytes(u.memRequestBytes)}`;
  }
  return '—';
}

function usagePairTooltip(hasLiveMetrics: boolean, zh: boolean): string {
  return hasLiveMetrics
    ? zh
      ? '集群 Metrics Server 实时监控到的 CPU / 内存消耗'
      : 'Live CPU / memory usage from metrics-server'
    : zh
      ? '未安装 Metrics Server，当前展示运行中 Pod 声明的 CPU / 内存保底预留量（不是上限）'
      : 'Metrics-server unavailable; showing active Pod resource requests (not hard quota)';
}

function sourceBadgeMeta(source: string | undefined, zh: boolean): { label: string; cls: string } {
  if (source === 'mcp') {
    return {
      label: 'AI · MCP',
      cls: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20',
    };
  }
  if (source === 'proxy' || source === 'agent') {
    return {
      label: 'AI · kubectl',
      cls: 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/70 dark:border-cyan-400/20',
    };
  }
  return {
    label: zh ? '控制台' : 'Console',
    cls: 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border-slate-200/70 dark:border-white/10',
  };
}

function pendingRow(
  r: ResourceRequest,
  zh: boolean,
  canApprove: boolean,
  memberNames?: Record<string, string>
): Reminder {
  const labels = zh
    ? {
        storage: '申请存储卷',
        route: '申请访问入口',
        nodeport: '申请外部端口',
        quota: '调整资源配额',
        release_prod: '生产发布',
        production_change: '生产变更',
      }
    : {
        storage: 'Storage request',
        route: 'Route request',
        nodeport: 'External port',
        quota: 'Quota change',
        release_prod: 'Production release',
        production_change: 'Production change',
      };
  const action = r.change
    ? changeLabel(r.change.action, zh)
    : labels[r.type] || (zh ? '变更申请' : 'Change request');
  const name = r.change
    ? r.change.action === 'restore'
      ? r.spaceName
      : r.change.name
    : r.trackName || r.volumeName || r.serviceName || r.resourceName;
  const detail =
    r.change?.action === 'scale' ? r.change.replicas + (zh ? ' 个副本' : ' replicas') : r.size || r.releaseVersion;
  return {
    key: 'request-' + r.id,
    heading: [action, name, detail].filter(Boolean).join(' · '),
    context: [
      r.spaceName || r.namespace,
      r.username && formatMemberLabel(r.username, memberNames),
      !canApprove ? (zh ? '待管理员审批' : 'Awaiting admin') : '',
    ]
      .filter(Boolean)
      .join(' · '),
    timestamp: r.createdAt ? shortTime(r.createdAt) : undefined,
    action: canApprove ? (zh ? '去处理' : 'Review') : zh ? '查看申请' : 'View request',
    tone: 'info',
    href: '#/approvals?q=' + encodeURIComponent(r.id),
  };
}

type ScopedReminder = Reminder & {
  scopeLabel?: string;
  isOtherTeam?: boolean;
};

/* ==================== BAND 2: ACTION / HEALTH BAR ==================== */
function ActionStatusBand({
  entries,
  bounded,
  dataError,
  busy,
  admin,
  zh,
  scopeNote,
  focusSignal = 0,
}: {
  entries: ScopedReminder[];
  bounded: boolean;
  dataError: boolean;
  busy: boolean;
  admin: boolean;
  zh: boolean;
  scopeNote?: string;
  focusSignal?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const [highlighted, setHighlighted] = useState(false);
  const text = (cn: string, en: string) => (zh ? cn : en);

  useEffect(() => {
    if (!focusSignal) return;
    if (entries.length > 5) setExpanded(true);
    setHighlighted(true);
    const timer = window.setTimeout(() => setHighlighted(false), 1800);
    return () => window.clearTimeout(timer);
  }, [focusSignal, entries.length]);

  // Compact factual status bar when no pending items or errors exist (zero overclaiming compliance)
  if (!entries.length && !dataError) {
    return (
      <div
        id="kb-action-status-band"
        className={`rounded-xl border border-slate-200/85 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.03] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 transition-all duration-300 ${
          highlighted ? 'ring-2 ring-indigo-400/80 dark:ring-indigo-400/70 shadow-sm' : ''
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0 text-xs">
          {busy ? (
            <RefreshCw size={15} className="text-indigo-500 animate-spin shrink-0" />
          ) : (
            <ClipboardCheck size={15} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
          )}
          <span className="font-semibold text-slate-800 dark:text-zinc-100 whitespace-nowrap">
            {busy ? text('正在核对巡检项…', 'Checking status…') : text('当前无待处理项', 'No pending items')}
          </span>
          <span className="text-slate-500 dark:text-zinc-400 truncate">
            {admin
              ? bounded
                ? text(
                    '未发现待审批单、已抽样生产空间异常或 7 天内过期凭据（首页默认抽样前 6 个生产空间与前 4 个网关集群）。',
                    'No pending approvals, sampled prod alerts, or grants expiring in 7d (up to 6 prod spaces & 4 gateway clusters).'
                  )
                : text('未发现待审批申请、生产空间异常或 7 天内过期的 AI 凭据。', 'No pending approvals, production alerts, or grants expiring in 7d.')
              : text('未发现待审批申请、待测试验收版本或 7 天内过期的 AI 凭据。', 'No pending requests, unverified test releases, or grants expiring in 7d.')}
          </span>
        </div>
        <a
          href="#/approvals/history"
          className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap shrink-0"
        >
          {text('申请记录', 'Request history')}
          <ChevronRight size={14} />
        </a>
      </div>
    );
  }

  const visible = expanded ? entries : entries.slice(0, 5);
  const urgentCount = entries.filter((e) => e.tone === 'danger').length;
  const toneMeta = (tone: Reminder['tone']) => {
    if (tone === 'danger') {
      return {
        label: text('告警', 'Alert'),
        cls: 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-400/20',
      };
    }
    if (tone === 'info') {
      return {
        label: text('待审批', 'Approval'),
        cls: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20',
      };
    }
    return {
      label: text('提醒', 'Notice'),
      cls: 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-200/70 dark:border-amber-400/20',
    };
  };

  return (
    <section
      id="kb-action-status-band"
      className={`kb-card overflow-hidden transition-all duration-300 ${
        urgentCount > 0
          ? 'border-rose-200/90 dark:border-rose-500/30'
          : 'border-amber-200/90 dark:border-amber-500/30'
      } ${
        highlighted
          ? urgentCount > 0
            ? 'ring-2 ring-rose-400/95 dark:ring-rose-400/80 shadow-lg shadow-rose-500/15 scale-[1.004]'
            : 'ring-2 ring-amber-400/95 dark:ring-amber-400/80 shadow-lg shadow-amber-500/15 scale-[1.004]'
          : ''
      }`}
    >
      <div
        className={`px-4 py-2.5 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-3 transition-colors duration-300 ${
          highlighted
            ? urgentCount > 0
              ? 'bg-rose-50/90 dark:bg-rose-500/15'
              : 'bg-amber-50/90 dark:bg-amber-500/15'
            : 'bg-slate-50/70 dark:bg-white/[0.02]'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <CircleAlert
            size={15}
            className={urgentCount > 0 ? 'text-rose-500 shrink-0' : 'text-amber-500 shrink-0'}
          />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            {text('待处理', 'Needs attention')}
          </h2>
          <span className="px-1.5 py-0.5 rounded-md text-[11px] font-semibold kb-mono bg-amber-100/80 dark:bg-amber-500/20 text-amber-800 dark:text-amber-200">
            {entries.length}
          </span>
          {scopeNote && (
            <span className="px-2 py-0.5 rounded-md text-[11px] text-slate-600 dark:text-zinc-300 bg-slate-100/90 dark:bg-zinc-800 border border-slate-200/80 dark:border-white/10">
              {scopeNote}
            </span>
          )}
          {highlighted && (
            <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300 animate-pulse truncate">
              {admin
                ? text('点击下方具体条目可跳转处理', 'Click any item below to act')
                : text('点击下方具体条目可查看或跟进', 'Click any item below to view or follow up')}
            </span>
          )}
          {dataError && (
            <span className="text-xs text-rose-600 dark:text-rose-400 truncate">
              {text('部分巡检未完成，建议刷新核对', 'Some checks incomplete, refresh to confirm')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {entries.length > 5 && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-xs text-slate-500 hover:text-indigo-600 dark:text-zinc-400 dark:hover:text-indigo-400 cursor-pointer"
            >
              {expanded ? text('收起', 'Collapse') : text(`展开全部 (${entries.length})`, `Show all (${entries.length})`)}
            </button>
          )}
          <a href="#/approvals" className="kb-text-link text-xs inline-flex items-center gap-1 whitespace-nowrap">
            {text('审批中心', 'Approvals')}
            <ArrowRight size={13} />
          </a>
        </div>
      </div>

      {visible.length > 0 && (
        <div className="divide-y divide-slate-100 dark:divide-white/5">
          {visible.map((item) => {
            const tm = toneMeta(item.tone);
            return (
              <a
                key={item.key}
                href={item.href}
                className="flex items-center justify-between gap-2.5 px-3.5 sm:px-4 py-2.5 text-xs hover:bg-slate-50/80 dark:hover:bg-white/[0.025] transition-colors"
              >
                <div className="min-w-0 flex-1 space-y-1 sm:space-y-0 sm:flex sm:items-center sm:gap-2">
                  <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 min-w-0">
                    <span className={`px-2 py-0.5 rounded-md border text-[11px] font-medium whitespace-nowrap shrink-0 ${tm.cls}`}>
                      {tm.label}
                    </span>
                    {item.scopeLabel && (
                      <span
                        title={item.scopeLabel}
                        className={`px-1.5 py-0.5 rounded text-[11px] max-w-[165px] sm:max-w-[210px] truncate shrink-0 border ${
                          item.isOtherTeam
                            ? 'bg-slate-100 dark:bg-zinc-800/90 text-slate-600 dark:text-zinc-300 border-slate-300/80 dark:border-white/15'
                            : 'bg-indigo-50/70 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20'
                        }`}
                      >
                        {item.scopeLabel}
                      </span>
                    )}
                    <span
                      className={`font-medium text-slate-900 dark:text-zinc-100 truncate ${
                        item.scopeLabel ? 'basis-full sm:basis-auto min-w-0' : ''
                      }`}
                    >
                      {item.heading}
                    </span>
                  </div>
                  {item.context && (
                    <span className="text-[11px] sm:text-xs text-slate-500 dark:text-zinc-400 truncate block sm:inline">
                      <span className="hidden sm:inline">· </span>
                      {item.context}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  {item.timestamp && (
                    <time className="text-[11px] text-slate-400 dark:text-zinc-500 kb-mono whitespace-nowrap hidden sm:inline">
                      {item.timestamp}
                    </time>
                  )}
                  <span className="text-indigo-600 dark:text-indigo-400 font-medium inline-flex items-center gap-0.5 whitespace-nowrap">
                    {item.action}
                    <ChevronRight size={14} />
                  </span>
                </div>
              </a>
            );
          })}
        </div>
      )}

      {bounded && (
        <div className="px-4 py-2 border-t border-slate-100 dark:border-white/5 text-[11px] text-slate-500 dark:text-zinc-400 bg-slate-50/40 dark:bg-white/[0.01]">
          {text(
            '首页默认巡检前 6 个生产空间与前 4 个网关集群，更多对象请前往对应页面查看。',
            'Home checks cover up to 6 production spaces and 4 gateway clusters.'
          )}
        </div>
      )}
    </section>
  );
}

/* ==================== BAND 3 (ADMIN): CLUSTERS INFRA TABLE ==================== */
function ClustersHealthTable({
  clusters,
  spaces,
  usage,
  gateways,
  zh,
}: {
  clusters: Cluster[];
  spaces: Space[];
  usage?: UsageSummary | null;
  gateways: Record<string, GatewayHealthState>;
  zh: boolean;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  if (!clusters.length) return null;

  // Compact single-line infrastructure strip when running a single healthy cluster
  // to avoid repeating the exact Pod/workload/usage totals already shown in KPI 1 & 2.
  if (clusters.length === 1) {
    const c = clusters[0];
    const connected = c.status === 'connected';
    const gwPlugin = c.poolConfig?.gatewayPlugin;
    const gwCheck: GatewayHealthState =
      !gwPlugin || gwPlugin === 'none' ? 'unconfigured' : gateways[c.id] || 'unknown';
    const gwWarn = gwCheck === 'crd-only' || gwCheck === 'not-ready' || gwCheck === 'unknown';
    if (connected && !gwWarn) {
      const cSpaces = spaces.filter((s) => s.clusterId === c.id);
      const gwGood = gwCheck === 'ok';
      const gwInfo = gatewayStateLabel(gwCheck, zh);
      const gwLabel = gwCheck === 'unconfigured' ? gwInfo.label : `${gwPlugin} · ${gwInfo.label}`;
      return (
        <section className="kb-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5 flex-wrap min-w-0">
            <Server size={15} className="text-indigo-500 shrink-0" />
            <span className="font-semibold text-slate-900 dark:text-white whitespace-nowrap">
              {text('集群', 'Cluster')}
            </span>
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800 dark:text-zinc-100">
              <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
              {c.name}
            </span>
            <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] font-medium">
              {formatEnvLabel(c.env, zh)}
            </span>
            {c.k8sVersion && (
              <span className="kb-mono text-slate-500 dark:text-zinc-400">{c.k8sVersion}</span>
            )}
            <span className="text-slate-300 dark:text-zinc-700">·</span>
            <span
              className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${
                gwGood
                  ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
              }`}
            >
              {gwLabel}
            </span>
            <span className="text-slate-300 dark:text-zinc-700 hidden sm:inline">·</span>
            <span className="text-slate-500 dark:text-zinc-400 hidden sm:inline">
              {text(`${cSpaces.length} 个托管空间`, `${cSpaces.length} managed spaces`)}
            </span>
          </div>
          <div className="flex items-center gap-0 shrink-0 whitespace-nowrap">
            <a
              href={`#/clusters/components?cluster=${encodeURIComponent(c.id)}`}
              className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
            >
              {text('组件管理', 'Add-ons')}
            </a>
            <span className="mx-2 text-slate-300 dark:text-zinc-700">|</span>
            <a
              href="#/clusters"
              className="kb-text-link inline-flex items-center gap-1 font-medium"
            >
              {text('集群管理', 'Clusters')}
              <ArrowRight size={13} />
            </a>
          </div>
        </section>
      );
    }
  }

  const usageByCluster = new Map<string, UsageMetrics>();
  for (const spu of usage?.spaces || []) {
    const prev = usageByCluster.get(spu.clusterId) || {
      cpuRequestMilli: 0,
      cpuLimitMilli: 0,
      cpuActualMilli: 0,
      memRequestBytes: 0,
      memLimitBytes: 0,
      memActualBytes: 0,
      storageBytes: 0,
      podCount: 0,
      runningPods: 0,
      workloadCount: 0,
    };
    prev.cpuRequestMilli += spu.usage.cpuRequestMilli;
    prev.cpuActualMilli += spu.usage.cpuActualMilli;
    prev.memRequestBytes += spu.usage.memRequestBytes;
    prev.memActualBytes += spu.usage.memActualBytes;
    prev.podCount += spu.usage.podCount;
    prev.runningPods += spu.usage.runningPods;
    prev.workloadCount += spu.usage.workloadCount;
    usageByCluster.set(spu.clusterId, prev);
  }

  return (
    <section className="kb-card overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Server size={15} className="text-indigo-500 shrink-0" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            {text('集群', 'Clusters')}
          </h2>
          <span className="px-1.5 py-0.5 rounded-md text-[11px] font-medium kb-mono bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
            {clusters.length}
          </span>
        </div>
        <a href="#/clusters" className="kb-text-link text-xs inline-flex items-center gap-1 whitespace-nowrap">
          {text('集群管理', 'Clusters')}
          <ArrowRight size={13} />
        </a>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
              <th className="py-2 pl-4 pr-3 whitespace-nowrap">{text('集群名称', 'Cluster')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('环境', 'Env')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('K8s 版本', 'Version')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('Gateway 网关', 'Gateway API')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('托管空间', 'Spaces')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('运行中 Pod / 应用', 'Pods / Workloads')}</th>
              <th className="py-2 px-3 whitespace-nowrap" title={usagePairTooltip(Boolean(usage?.hasLiveMetrics), zh)}>{text('当前运行', 'Running')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('连接状态', 'Status')}</th>
              <th className="py-2 pl-3 pr-4 text-right whitespace-nowrap">{text('操作', 'Action')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-white/5">
            {clusters.slice(0, 6).map((c) => {
              const cSpaces = spaces.filter((s) => s.clusterId === c.id);
              const cu = usageByCluster.get(c.id);
              const gwPlugin = c.poolConfig?.gatewayPlugin;
              const gwCheck: GatewayHealthState =
                !gwPlugin || gwPlugin === 'none' ? 'unconfigured' : gateways[c.id] || 'unknown';
              const connected = c.status === 'connected';
              const gwInfo = gatewayStateLabel(gwCheck, zh);
              const gwLabel = gwCheck === 'unconfigured' ? gwInfo.label : `${gwPlugin} · ${gwInfo.label}`;
              const gwGood = gwCheck === 'ok';
              const gwWarn = gwCheck === 'crd-only' || gwCheck === 'not-ready' || gwCheck === 'unknown';
              return (
                <tr key={c.id} className="h-[44px] hover:bg-slate-50/70 dark:hover:bg-white/[0.02] transition-colors">
                  <td className="py-2 pl-4 pr-3 whitespace-nowrap font-semibold text-slate-900 dark:text-white">
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          connected ? 'bg-emerald-500' : 'bg-rose-500'
                        }`}
                      />
                      <span>{c.name}</span>
                    </div>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] font-medium">
                      {formatEnvLabel(c.env, zh)}
                    </span>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap kb-mono text-slate-600 dark:text-zinc-300">
                    {c.k8sVersion || '—'}
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium ${
                        gwGood
                          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : gwWarn
                            ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                      }`}
                    >
                      {gwLabel}
                    </span>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap kb-mono text-slate-700 dark:text-zinc-200">
                    {cSpaces.length}
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap kb-mono text-slate-700 dark:text-zinc-200">
                    {cu
                      ? `${cu.runningPods}/${cu.podCount} Pod · ${cu.workloadCount} ${text('应用', 'apps')}`
                      : usage === undefined
                        ? '…'
                        : usage === null
                          ? text('读取失败', 'Unavailable')
                          : '0/0 Pod'}
                  </td>
                  <td
                    className="py-2 px-3 whitespace-nowrap kb-mono text-slate-600 dark:text-zinc-300"
                    title={usagePairTooltip(Boolean(usage?.hasLiveMetrics), zh)}
                  >
                    {formatUsagePair(cu, Boolean(usage?.hasLiveMetrics), zh)}
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-medium ${
                        connected
                          ? 'text-emerald-700 dark:text-emerald-300'
                          : 'text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      {connected ? text('在线', 'Connected') : text('异常', 'Error')}
                    </span>
                  </td>
                  <td className="py-2 pl-3 pr-4 text-right whitespace-nowrap">
                    <a
                      href={`#/clusters/components?cluster=${encodeURIComponent(c.id)}`}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                    >
                      {text('组件', 'Add-ons')}
                    </a>
                    <span className="mx-2 text-slate-300 dark:text-zinc-700">|</span>
                    <a href="#/clusters" className="text-slate-600 dark:text-zinc-300 hover:text-indigo-600 dark:hover:text-indigo-400 font-medium">
                      {text('管理', 'Manage')}
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ==================== BAND 3 (LEAD): TEAM BUDGET STRIP (SINGLE SELECTED TEAM, NO DUPLICATE TEAM BUTTONS) ==================== */
function LeadTeamBudgetStrip({
  team,
  spaces,
  zh,
}: {
  team?: Team;
  spaces: Space[];
  zh: boolean;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  if (!team) return null;
  const b = computeTeamBudget(team, spaces.filter((s) => s.teamId === team.id));
  const peakDetail = peakDimensionSummary(b, zh);
  const teamLabel = teamDisplayName(team.name, team.id, zh);
  const items = [
    {
      label: text('空间数', 'Spaces'),
      used: b.spacesUsed,
      limit: b.spacesLimit,
      unit: zh ? ' 个' : '',
    },
    {
      label: 'CPU',
      used: b.cpuUsed,
      limit: b.cpuLimit,
      unit: 'c',
    },
    {
      label: text('内存', 'Memory'),
      used: b.memUsedGi,
      limit: b.memLimitGi,
      unit: 'Gi',
    },
    {
      label: text('存储', 'Storage'),
      used: b.storageUsedGi,
      limit: b.storageLimitGi,
      unit: 'Gi',
    },
    {
      label: 'Pod',
      used: b.podsUsed,
      limit: b.podsLimit,
      unit: '',
    },
  ];

  return (
    <section className="kb-card overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <Users size={15} className="text-indigo-500 shrink-0" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {text('团队配额', 'Team quota')}
            </h2>
          </div>
          <span
            title={teamLabel}
            className="text-xs text-slate-500 dark:text-zinc-400 max-w-[180px] sm:max-w-[280px] truncate"
          >
            {teamLabel}
          </span>
          {b.peakPct !== null && (
            <span
              className={`px-2 py-0.5 rounded-full text-[11px] font-medium kb-mono border ${
                b.peakPct >= 95
                  ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-400/20'
                  : b.peakPct >= 80
                    ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-200/70 dark:border-amber-400/20'
                    : 'bg-slate-50 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border-slate-200/70 dark:border-white/10'
              }`}
            >
              {text(`最高 ${b.peakPct}%`, `Peak ${b.peakPct}%`)}
              {peakDetail ? ` · ${peakDetail}` : ''}
            </span>
          )}
        </div>
        <a href="#/teams" className="kb-text-link text-xs inline-flex items-center gap-1 whitespace-nowrap shrink-0">
          {text('团队与配额', 'Team settings')}
          <ArrowRight size={13} />
        </a>
      </div>
      <div className="p-4 grid grid-cols-2 sm:grid-cols-5 gap-4">
        {items.map((it) => {
          const pct = it.limit > 0 ? Math.min(100, Math.round((it.used / it.limit) * 100)) : 0;
          const barColor =
            it.limit <= 0
              ? 'bg-slate-300 dark:bg-zinc-700'
              : pct >= 95
                ? 'bg-rose-500'
                : pct >= 80
                  ? 'bg-amber-500'
                  : 'bg-indigo-500';
          return (
            <div key={it.label} className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between text-[11px] gap-1">
                <span className="font-medium text-slate-600 dark:text-zinc-300">{it.label}</span>
                <span className="kb-mono text-slate-800 dark:text-zinc-100 whitespace-nowrap">
                  {it.limit > 0
                    ? `${fmtNum(it.used)}/${fmtNum(it.limit)}${it.unit}`
                    : `${fmtNum(it.used)}${it.unit} / ${text('不限', '∞')}`}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${barColor}`}
                  style={{ width: it.limit > 0 ? `${Math.max(pct, it.used > 0 ? 4 : 0)}%` : it.used > 0 ? '20%' : '0%' }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* ==================== BAND 4: SPACES & TEAM BUDGET TABLE ==================== */
function SpacesAndBudgetSection({
  admin,
  clusterCount,
  spaces,
  teams,
  tracks,
  tokenSummary,
  usage,
  live,
  aiKitSummaries,
  memberNames,
  zh,
  onGoIssuePack,
}: {
  admin: boolean;
  clusterCount: number;
  spaces: Space[];
  teams: Team[];
  tracks: ReleaseTrack[];
  tokenSummary?: TokenSummary | null;
  usage?: UsageSummary | null;
  live: Record<string, ProductionWorkload[] | null | undefined>;
  aiKitSummaries?: Record<string, AIKitSummary> | null;
  memberNames?: Record<string, string>;
  zh: boolean;
  onGoIssuePack?: (spaceId?: string) => void;
}) {
  const [viewMode, setViewMode] = useState<'spaces' | 'teams'>(admin ? 'teams' : 'spaces');
  const [filter, setFilter] = useState<'all' | 'dev' | 'prod'>('all');
  const text = (cn: string, en: string) => (zh ? cn : en);
  const activeBySpace = new Map<string, number>();
  const activeByTeam = new Map<string, number>();
  const spaceTeamMap = new Map(spaces.map((s) => [s.id, s.teamId]));
  const teamsById = new Map(teams.map((tm) => [tm.id, teamDisplayName(tm.name, tm.id, zh)]));
  const usageByTeam = new Map((usage?.teams || []).map((t) => [t.teamId, t.usage]));
  for (const row of tokenSummary?.spaces || []) {
    if (row.active > 0 && row.spaceId) {
      activeBySpace.set(row.spaceId, (activeBySpace.get(row.spaceId) || 0) + row.active);
      const tid = spaceTeamMap.get(row.spaceId);
      if (tid) activeByTeam.set(tid, (activeByTeam.get(tid) || 0) + row.active);
    }
  }

  const usageBySpace = new Map((usage?.spaces || []).map((s) => [s.spaceId, s.usage]));
  const trackStageBySpace = new Map<string, string>();
  for (const tr of tracks) {
    if (tr.devSpaceId && !trackStageBySpace.has(tr.devSpaceId)) trackStageBySpace.set(tr.devSpaceId, 'dev');
    if (tr.testSpaceId) trackStageBySpace.set(tr.testSpaceId, 'test');
    if (tr.prodSpaceId) trackStageBySpace.set(tr.prodSpaceId, 'prod');
  }

  const filtered = spaces
    .filter((sp) => (filter === 'prod' ? isProduction(sp) : filter === 'dev' ? !isProduction(sp) : true))
    .sort((a, b) => {
      const aGrants = activeBySpace.get(a.id) || 0;
      const bGrants = activeBySpace.get(b.id) || 0;
      if (aGrants !== bGrants) return bGrants - aGrants;
      return Number(isProduction(a)) - Number(isProduction(b)) || (b.createdAt || '').localeCompare(a.createdAt || '');
    });
  const shownSpaces = filtered.slice(0, 8);

  const envBadge = (sp: Space) => {
    if (isProduction(sp)) {
      return {
        label: text('生产保护', 'Prod'),
        cls: 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-400/20',
      };
    }
    const resolvedEnv = (sp.environment || trackStageBySpace.get(sp.id) || sp.clusterEnv || '').trim();
    const label = formatEnvLabel(resolvedEnv, zh);
    const raw = resolvedEnv.toLowerCase();
    if (raw === 'test' || raw === 'staging' || raw === 'uat') {
      return {
        label,
        cls: 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/70 dark:border-cyan-400/20',
      };
    }
    return {
      label,
      cls: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20',
    };
  };

  const renderSpaceHealth = (sp: Space) => {
    if (sp.sleeping) {
      return (
        <span className="inline-flex items-center gap-1.5 text-sky-600 dark:text-sky-300">
          <Snowflake size={12} />
          {text('已休眠', 'Sleeping')}
        </span>
      );
    }
    const u = usageBySpace.get(sp.id);
    if (u) {
      if (u.podCount === 0 && u.workloadCount === 0) {
        return <span className="text-slate-400 dark:text-zinc-500">{text('暂无负载', 'No workloads')}</span>;
      }
      if (u.podCount === 0 && u.workloadCount > 0) {
        return (
          <span className="text-slate-500 dark:text-zinc-400 kb-mono">
            0 Pod · {u.workloadCount} {text('应用', 'apps')}
          </span>
        );
      }
      const healthy = u.podCount > 0 && u.runningPods >= u.podCount;
      const degraded = u.podCount > 0 && u.runningPods < u.podCount;
      return (
        <span className="inline-flex items-center gap-1.5 kb-mono">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              healthy ? 'bg-emerald-500' : degraded ? 'bg-amber-500' : 'bg-slate-300 dark:bg-zinc-600'
            }`}
          />
          <span className={degraded ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-slate-700 dark:text-zinc-200'}>
            {u.runningPods}/{u.podCount} Pod
          </span>
          <span className="text-slate-400 dark:text-zinc-500">· {u.workloadCount} {text('应用', 'apps')}</span>
        </span>
      );
    }
    const wl = live[sp.id];
    if (wl && wl.length > 0) {
      const ready = wl.reduce((n, w) => n + w.ready, 0);
      const desired = wl.reduce((n, w) => n + w.desired, 0);
      const ok = desired > 0 && ready >= desired;
      return (
        <span className="inline-flex items-center gap-1.5 kb-mono">
          <span className={`w-1.5 h-1.5 rounded-full ${ok ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          <span>{ready}/{desired} {text('副本', 'rep')}</span>
        </span>
      );
    }
    if (usage === null || wl === null) {
      return <span className="text-amber-600 dark:text-amber-400">{text('读取失败', 'Unavailable')}</span>;
    }
    return <span className="text-slate-400 dark:text-zinc-500">{usage === undefined ? '…' : text('状态未知', 'Unknown')}</span>;
  };

  const MiniBar = ({ used, limit, unit }: { used: number; limit: number; unit: string }) => {
    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
    const barColor = pct >= 95 ? 'bg-rose-500' : pct >= 80 ? 'bg-amber-500' : 'bg-indigo-500';
    return (
      <div className="flex items-center gap-1.5 min-w-[96px]">
        <div className="w-10 h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden shrink-0">
          {limit > 0 && <div className={`h-full rounded-full ${barColor}`} style={{ width: `${Math.max(pct, used > 0 ? 5 : 0)}%` }} />}
        </div>
        <span className="kb-mono text-[11px] text-slate-700 dark:text-zinc-200 whitespace-nowrap">
          {limit > 0 ? `${fmtNum(used)}/${fmtNum(limit)}${unit}` : `${fmtNum(used)}${unit}`}
        </span>
      </div>
    );
  };

  const activeView = admin ? viewMode : 'spaces';
  const showTeamColumn = admin || teams.length > 1;

  return (
    <section className="kb-card overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="flex items-center gap-2">
            <Layers size={15} className="text-indigo-500 shrink-0" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {admin
                ? text('团队配额与空间', 'Teams & spaces')
                : text('项目空间', 'Project spaces')}
            </h2>
          </div>

          {admin && (
            <div className="inline-flex items-center rounded-lg bg-slate-100 dark:bg-zinc-800/90 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setViewMode('teams')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  activeView === 'teams'
                    ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700 dark:hover:text-zinc-200'
                }`}
              >
                {text('团队配额', 'Team quotas')} ({teams.length})
              </button>
              <button
                type="button"
                onClick={() => setViewMode('spaces')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  activeView === 'spaces'
                    ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700 dark:hover:text-zinc-200'
                }`}
              >
                {text('项目空间', 'Spaces')} ({spaces.length})
              </button>
            </div>
          )}

          {activeView === 'spaces' && (
            <div className="inline-flex items-center gap-1 text-[11px]">
              {(
                [
                  { id: 'all', label: text('全部', 'All') },
                  { id: 'dev', label: text('开发/测试', 'Dev/Test') },
                  { id: 'prod', label: text('生产保护', 'Prod') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilter(opt.id)}
                  className={`px-2 py-0.5 rounded-full font-medium transition-colors cursor-pointer ${
                    filter === opt.id
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <a
          href={activeView === 'teams' ? '#/teams' : '#/spaces'}
          className="kb-text-link text-xs inline-flex items-center gap-1 whitespace-nowrap shrink-0"
        >
          {activeView === 'teams' ? text('团队管理', 'Manage teams') : text('全部空间', 'All spaces')}
          <ArrowRight size={13} />
        </a>
      </div>

      {activeView === 'spaces' ? (
        shownSpaces.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-slate-500 dark:text-zinc-400">
            {text('当前筛选下暂无项目空间。', 'No spaces match this filter.')}{' '}
            <a href="#/spaces" className="text-indigo-600 dark:text-indigo-400 hover:underline">
              {text('前往项目空间 →', 'Open Spaces →')}
            </a>
          </div>
        ) : (
          <>
            {/* Mobile (<768px): zero-horizontal-scroll space rows keeping name, status, and actions immediately visible */}
            <div className="md:hidden divide-y divide-slate-100 dark:divide-white/5">
              {shownSpaces.map((sp) => {
                const prod = isProduction(sp);
                const grantCount = activeBySpace.get(sp.id) || 0;
                const badge = envBadge(sp);
                const href = '#/spaces/' + encodeURIComponent(sp.id);
                const ownerText = sp.ownerUsername ? formatMemberLabel(sp.ownerUsername, memberNames, { compact: true }) : '—';
                const tmLabel = teamsById.get(sp.teamId) || teamDisplayName(sp.teamName, sp.teamId, zh);
                return (
                  <div key={sp.id} className="px-3.5 py-2.5 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <a
                          href={href}
                          title={sp.name}
                          className="font-semibold text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 truncate"
                        >
                          {sp.name}
                        </a>
                        <span className={`px-1.5 py-0.5 text-[10px] font-medium rounded border shrink-0 ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 whitespace-nowrap">
                        {!prod && onGoIssuePack && (
                          <button
                            type="button"
                            onClick={() => onGoIssuePack(sp.id)}
                            className="text-slate-600 dark:text-zinc-300 hover:text-indigo-600 dark:hover:text-indigo-400 font-medium cursor-pointer"
                          >
                            {text('发授权', 'Grant')}
                          </button>
                        )}
                        <a href={href} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-0.5">
                          {text('进入', 'Open')}
                          <ChevronRight size={13} />
                        </a>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500 dark:text-zinc-400">
                      <span>{renderSpaceHealth(sp)}</span>
                      <span>·</span>
                      <span>
                        {tokenSummary === undefined
                          ? '…'
                          : tokenSummary === null
                            ? text('授权未获取', 'Grants N/A')
                            : text(`AI 授权 ${grantCount}`, `${grantCount} AI`)}
                      </span>
                      {showTeamColumn ? (
                        <>
                          <span>·</span>
                          <span className="max-w-[140px] truncate" title={tmLabel}>
                            {tmLabel}
                          </span>
                        </>
                      ) : ownerText !== '—' ? (
                        <>
                          <span>·</span>
                          <span className="max-w-[120px] truncate">{ownerText}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop (>=768px): compact horizontal table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
                    <th className="py-2 pl-4 pr-3 whitespace-nowrap">{text('项目空间', 'Space')}</th>
                    <th className="py-2 px-3 whitespace-nowrap">{text('环境', 'Env')}</th>
                    <th className="py-2 px-3 whitespace-nowrap">
                      {showTeamColumn ? text('所属团队 / 负责人', 'Team / Owner') : text('负责人', 'Owner')}
                    </th>
                    <th className="py-2 px-3 whitespace-nowrap">{text('运行态', 'Runtime')}</th>
                    <th className="py-2 px-3 whitespace-nowrap" title={usagePairTooltip(Boolean(usage?.hasLiveMetrics), zh)}>{text('当前运行', 'Running')}</th>
                    <th className="py-2 px-3 whitespace-nowrap">{text('AI 授权', 'AI grants')}</th>
                    <th className="py-2 pl-3 pr-4 text-right whitespace-nowrap">{text('操作', 'Action')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                  {shownSpaces.map((sp) => {
                    const prod = isProduction(sp);
                    const grantCount = activeBySpace.get(sp.id) || 0;
                    const badge = envBadge(sp);
                    const href = '#/spaces/' + encodeURIComponent(sp.id);
                    const spUsage = usageBySpace.get(sp.id);
                    const ownerText = sp.ownerUsername ? formatMemberLabel(sp.ownerUsername, memberNames, { compact: true }) : '—';
                    const tmLabel = teamsById.get(sp.teamId) || teamDisplayName(sp.teamName, sp.teamId, zh);
                    return (
                      <tr key={sp.id} className="h-[44px] hover:bg-slate-50/70 dark:hover:bg-white/[0.02] transition-colors">
                        <td className="py-2 pl-4 pr-3 whitespace-nowrap">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`w-6 h-6 rounded-lg shrink-0 grid place-items-center ${
                                prod
                                  ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                  : sp.sleeping
                                    ? 'bg-sky-50 dark:bg-sky-500/15 text-sky-600 dark:text-sky-300'
                                    : 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                              }`}
                            >
                              {prod ? <ShieldCheck size={13} /> : sp.frozen ? <Lock size={13} /> : sp.sleeping ? <Snowflake size={13} /> : <Layers size={13} />}
                            </span>
                            <a
                              href={href}
                              title={sp.name}
                              className="font-semibold text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 max-w-[240px] truncate"
                            >
                              {sp.name}
                            </a>
                            <span className="text-[11px] text-slate-400 dark:text-zinc-500 kb-mono hidden xl:inline max-w-[140px] truncate">
                              ns/{sp.namespace}
                            </span>
                            {admin && clusterCount > 1 && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] text-slate-500 dark:text-zinc-400 kb-mono hidden 2xl:inline">
                                {sp.clusterName || sp.clusterId}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className={`px-2 py-0.5 text-[11px] font-medium rounded-full border ${badge.cls}`}>
                              {badge.label}
                            </span>
                            {sp.frozen && !prod && (
                              <span className="px-1.5 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                {text('已冻结', 'Frozen')}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap text-slate-600 dark:text-zinc-300">
                          {showTeamColumn ? (
                            <span className="inline-flex items-center max-w-[230px]">
                              <span className="font-medium text-slate-700 dark:text-zinc-200 truncate" title={tmLabel}>
                                {tmLabel}
                              </span>
                              <span className="mx-1.5 text-slate-300 dark:text-zinc-700 shrink-0">·</span>
                              <span className="text-slate-500 dark:text-zinc-400 shrink-0">{ownerText}</span>
                            </span>
                          ) : (
                            <span>{ownerText}</span>
                          )}
                        </td>
                      <td className="py-2 px-3 whitespace-nowrap">{renderSpaceHealth(sp)}</td>
                      <td
                        className="py-2 px-3 whitespace-nowrap kb-mono text-slate-600 dark:text-zinc-300"
                        title={usagePairTooltip(Boolean(usage?.hasLiveMetrics), zh)}
                      >
                        {formatUsagePair(spUsage, Boolean(usage?.hasLiveMetrics), zh)}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {tokenSummary === undefined ? (
                          <span className="text-slate-400 dark:text-zinc-500 kb-mono">…</span>
                        ) : tokenSummary === null ? (
                          <span className="text-amber-600 dark:text-amber-400 text-[11px]">{text('读取失败', 'Unavailable')}</span>
                        ) : onGoIssuePack && !prod ? (
                          <button
                            type="button"
                            onClick={() => onGoIssuePack(sp.id)}
                            title={text('点击签发或管理 AI 接入包', 'Issue or manage AI Access Pack')}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                              grantCount > 0
                                ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-500/25'
                                : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-300'
                            }`}
                          >
                            <KeyRound size={11} />
                            {grantCount > 0 ? text(`${grantCount} 个生效`, `${grantCount} active`) : text('0 个', '0')}
                          </button>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium ${
                              grantCount > 0
                                ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                            }`}
                          >
                            <KeyRound size={11} />
                            {text(`${grantCount} 个`, `${grantCount}`)}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pl-3 pr-4 text-right whitespace-nowrap">
                        {!prod && onGoIssuePack && (
                          <>
                            <button
                              type="button"
                              onClick={() => onGoIssuePack(sp.id)}
                              className="text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-400 font-medium cursor-pointer"
                            >
                              {text('发授权', 'Grant')}
                            </button>
                            <span className="mx-2 text-slate-300 dark:text-zinc-700">|</span>
                          </>
                        )}
                        <a href={href} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-0.5">
                          {text('进入空间', 'Open')}
                          <ChevronRight size={13} />
                        </a>
                      </td>
                    </tr>
                  );
                })}
                </tbody>
              </table>
            </div>
          </>
        )
      ) : (
        (() => {
          const sortedTeams = [...teams]
            .map((tm) => {
              const tmSpaces = spaces.filter((s) => s.teamId === tm.id);
              return { tm, b: computeTeamBudget(tm, tmSpaces) };
            })
            .sort((x, y) => (y.b.peakPct ?? -1) - (x.b.peakPct ?? -1));
          const shownTeams = sortedTeams.slice(0, 8);
          return (
            <>
              {/* Mobile (<768px): zero-horizontal-scroll team rows */}
              <div className="md:hidden divide-y divide-slate-100 dark:divide-white/5">
                {shownTeams.map(({ tm, b }) => {
                  const tmGrants = activeByTeam.get(tm.id) || 0;
                  const tu = usageByTeam.get(tm.id);
                  const kitSummary = formatAIKitSummary(aiKitSummaries, tm.id, zh);
                  const tmName = teamDisplayName(tm.name, tm.id, zh);
                  const peakSummary = peakDimensionSummary(b, zh);
                  return (
                    <div key={tm.id} className="px-3.5 py-2.5 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span title={tmName} className="font-semibold text-slate-900 dark:text-white truncate">
                            {tmName}
                          </span>
                          {b.peakPct !== null && (
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold kb-mono shrink-0 ${
                                b.peakPct >= 85
                                  ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
                              }`}
                            >
                              {b.peakPct}%
                            </span>
                          )}
                        </div>
                        <a href="#/teams" className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium shrink-0 whitespace-nowrap">
                          {text('配置', 'Edit')}
                        </a>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500 dark:text-zinc-400 kb-mono">
                        <span>{text('空间', 'Spaces')} {b.spacesLimit > 0 ? `${b.spacesUsed}/${b.spacesLimit}` : b.spacesUsed}</span>
                        <span>·</span>
                        <span>
                          Pod{' '}
                          {tu
                            ? `${tu.runningPods}/${tu.podCount}`
                            : usage === undefined
                              ? '…'
                              : usage === null
                                ? text('读取失败', 'N/A')
                                : '0/0'}
                        </span>
                        {peakSummary && (
                          <>
                            <span>·</span>
                            <span>{peakSummary}</span>
                          </>
                        )}
                        <span>·</span>
                        <a href={`#/teams/aikit?team=${encodeURIComponent(tm.id)}`} className="text-indigo-600 dark:text-indigo-400 hover:underline">
                          {tokenSummary === undefined ? '…' : tokenSummary === null ? kitSummary.label : `${tmGrants} AI · ${kitSummary.label}`}
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr
                      className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10"
                      title={text('下属所有项目空间硬配额之和 ÷ 团队配额上限', 'Sum of child space quotas ÷ team quota cap')}
                    >
                      <th className="py-2 pl-4 pr-3 whitespace-nowrap">{text('团队', 'Team')}</th>
                      <th className="py-2 px-3 whitespace-nowrap">{text('空间数', 'Spaces')}</th>
                      <th className="py-2 px-3 whitespace-nowrap">{text('运行 Pod', 'Live pods')}</th>
                      <th className="py-2 px-3 whitespace-nowrap">CPU</th>
                      <th className="py-2 px-3 whitespace-nowrap">{text('内存', 'Memory')}</th>
                      <th className="py-2 px-3 whitespace-nowrap">{text('存储', 'Storage')}</th>
                      <th className="py-2 px-3 whitespace-nowrap">Pod</th>
                      <th className="py-2 px-3 whitespace-nowrap">{text('AI 授权 / Skill', 'AI & Skills')}</th>
                      <th className="py-2 pl-3 pr-4 text-right whitespace-nowrap">{text('操作', 'Action')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {shownTeams.map(({ tm, b }) => {
                      const tmGrants = activeByTeam.get(tm.id) || 0;
                      const tu = usageByTeam.get(tm.id);
                      const kitSummary = formatAIKitSummary(aiKitSummaries, tm.id, zh);
                      const hot = (b.peakPct ?? 0) >= 85;
                      const tmName = teamDisplayName(tm.name, tm.id, zh);
                      return (
                        <tr key={tm.id} className="h-[44px] hover:bg-slate-50/70 dark:hover:bg-white/[0.02] transition-colors">
                          <td className="py-2 pl-4 pr-3 whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5 max-w-[240px]">
                              <span title={tmName} className="font-semibold text-slate-900 dark:text-white truncate">
                                {tmName}
                              </span>
                              {hot && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold kb-mono bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 shrink-0">
                                  {b.peakPct}%
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap kb-mono text-slate-700 dark:text-zinc-200">
                            {b.spacesLimit > 0 ? `${b.spacesUsed}/${b.spacesLimit}` : b.spacesUsed}
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap kb-mono text-slate-700 dark:text-zinc-200">
                            {tu
                              ? `${tu.runningPods}/${tu.podCount}`
                              : usage === undefined
                                ? '…'
                                : usage === null
                                  ? text('读取失败', 'Unavailable')
                                  : '0/0'}
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <MiniBar used={b.cpuUsed} limit={b.cpuLimit} unit="c" />
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <MiniBar used={b.memUsedGi} limit={b.memLimitGi} unit="Gi" />
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <MiniBar used={b.storageUsedGi} limit={b.storageLimitGi} unit="Gi" />
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <MiniBar used={b.podsUsed} limit={b.podsLimit} unit="" />
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap kb-mono text-slate-600 dark:text-zinc-300">
                            <span>
                              {tokenSummary === undefined
                                ? '…'
                                : tokenSummary === null
                                  ? text('授权读取失败', 'Grants N/A')
                                  : `${tmGrants} ${text('份', 'grants')}`}
                            </span>
                            <span className="mx-1.5 text-slate-300 dark:text-zinc-700">·</span>
                            <a href={`#/teams/aikit?team=${encodeURIComponent(tm.id)}`} className="text-indigo-600 dark:text-indigo-400 hover:underline">
                              {kitSummary.label}
                            </a>
                          </td>
                          <td className="py-2 pl-3 pr-4 text-right whitespace-nowrap">
                            <a href="#/teams" className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                              {text('配置', 'Edit')}
                            </a>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {sortedTeams.length > 8 && (
                <div className="px-4 py-2 border-t border-slate-100 dark:border-white/5 text-right bg-slate-50/40 dark:bg-white/[0.01]">
                  <a href="#/teams" className="kb-text-link text-xs inline-flex items-center gap-1">
                    {text(`查看全部 ${sortedTeams.length} 个团队`, `View all ${sortedTeams.length} teams`)}
                    <ArrowRight size={13} />
                  </a>
                </div>
              )}
            </>
          );
        })()
      )}

      {activeView === 'spaces' && filtered.length > 8 && (
        <div className="px-4 py-2 border-t border-slate-100 dark:border-white/5 text-right bg-slate-50/40 dark:bg-white/[0.01]">
          <a href="#/spaces" className="kb-text-link text-xs inline-flex items-center gap-1">
            {text(`查看全部 ${filtered.length} 个项目空间`, `View all ${filtered.length} spaces`)}
            <ArrowRight size={13} />
          </a>
        </div>
      )}
    </section>
  );
}

/* ==================== BAND 5: CONVERGED 4-COLUMN RELEASE TRACKS ==================== */
function ReleaseTracksSection({
  tracks,
  canApproveProd,
  zh,
}: {
  tracks: ReleaseTrack[];
  canApproveProd: boolean;
  zh: boolean;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  if (!tracks.length) return null;

  const resolveTrackActionLabel = (row: ReturnType<typeof describeTrackNextStep>) =>
    row.primaryHighlight === 'approval' && !canApproveProd
      ? text('查看进度', 'View status')
      : row.actionLabel;

  const renderNextStage = (row: ReturnType<typeof describeTrackNextStep>) => {
    const primaryNode = row.primaryVersion ? (
      row.primaryHighlight === 'approval' ? (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-200/80 dark:border-amber-400/25 font-medium text-[11px]">
          <span className="kb-mono font-semibold">{row.primaryVersion}</span>
          <span>· {row.primaryStageLabel}</span>
        </span>
      ) : row.primaryHighlight === 'danger' ? (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-400/25 font-medium text-[11px]">
          <span className="kb-mono font-semibold">{row.primaryVersion}</span>
          <span>· {row.primaryStageLabel}</span>
        </span>
      ) : (
        <span className="text-slate-700 dark:text-zinc-200 text-xs">
          <span className="kb-mono font-medium text-slate-900 dark:text-white">{row.primaryVersion}</span>
          <span className="text-slate-500 dark:text-zinc-400"> · {row.primaryStageLabel}</span>
        </span>
      )
    ) : (
      <span className="text-slate-400 dark:text-zinc-500">{row.primaryStageLabel}</span>
    );

    return (
      <div className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        {primaryNode}
        {row.secondaryCandidateText && (
          <span
            className={
              row.secondaryHighlight === 'danger'
                ? 'px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/70 dark:border-rose-400/25 text-[11px] font-medium'
                : 'text-[11px] text-slate-500 dark:text-zinc-400'
            }
          >
            {row.secondaryCandidateText}
          </span>
        )}
      </div>
    );
  };

  return (
    <section className="kb-card overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <GitBranch size={15} className="text-indigo-500 shrink-0" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            {text('发布通道', 'Release tracks')}
          </h2>
          <span className="px-1.5 py-0.5 rounded-md text-[11px] font-medium kb-mono bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
            {tracks.length}
          </span>
        </div>
        <a href="#/releases" className="kb-text-link text-xs inline-flex items-center gap-1 whitespace-nowrap shrink-0">
          {text('版本发布', 'Releases')}
          <ArrowRight size={13} />
        </a>
      </div>

      {/* Mobile (<768px): zero-horizontal-scroll list showing track name, live/next version state, and next action upfront */}
      <div className="md:hidden divide-y divide-slate-100 dark:divide-white/5">
        {tracks.slice(0, 6).map((tr) => {
          const row = describeTrackNextStep(tr, zh);
          const actionLabel = resolveTrackActionLabel(row);
          const href = '#/releases?track=' + encodeURIComponent(tr.id);
          return (
            <div key={tr.id} className="px-3.5 py-2.5 space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <a
                  href={href}
                  title={tr.name}
                  className="font-semibold text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 truncate min-w-0 flex-1"
                >
                  {tr.name}
                </a>
                <a
                  href={href}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-0.5 shrink-0 whitespace-nowrap"
                >
                  {actionLabel}
                  <ChevronRight size={13} />
                </a>
              </div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px]">
                <span className="text-slate-500 dark:text-zinc-400">
                  {text('当前线上：', 'Live: ')}
                  <span className={row.hasLive ? 'kb-mono font-medium text-slate-800 dark:text-zinc-100' : 'text-slate-400 dark:text-zinc-500'}>
                    {row.liveText}
                  </span>
                </span>
                <span className="text-slate-300 dark:text-zinc-700">·</span>
                {renderNextStage(row)}
              </div>
            </div>
          );
        })}
      </div>

      {/* Desktop (>=768px): 4 converged columns (Track | Current Live | Pending Version & Stage | Action) */}
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
              <th className="py-2 pl-4 pr-3 whitespace-nowrap">{text('通道', 'Track')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('当前线上', 'Current live')}</th>
              <th className="py-2 px-3 whitespace-nowrap">{text('待推进版本与当前阶段', 'Pending version & stage')}</th>
              <th className="py-2 pl-3 pr-4 text-right whitespace-nowrap">{text('操作', 'Action')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-white/5">
            {tracks.slice(0, 6).map((tr) => {
              const row = describeTrackNextStep(tr, zh);
              const actionLabel = resolveTrackActionLabel(row);
              const href = '#/releases?track=' + encodeURIComponent(tr.id);
              return (
                <tr key={tr.id} className="h-[44px] hover:bg-slate-50/70 dark:hover:bg-white/[0.02] transition-colors">
                  <td className="py-2 pl-4 pr-3 whitespace-nowrap max-w-[260px]">
                    <a
                      href={href}
                      title={tr.name}
                      className="font-semibold text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 block truncate"
                    >
                      {tr.name}
                    </a>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span
                      className={
                        row.hasLive
                          ? 'kb-mono font-medium text-slate-800 dark:text-zinc-100'
                          : 'text-slate-400 dark:text-zinc-500'
                      }
                    >
                      {row.liveText}
                    </span>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">{renderNextStage(row)}</td>
                  <td className="py-2 pl-3 pr-4 text-right whitespace-nowrap">
                    <a
                      href={href}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-0.5"
                    >
                      {actionLabel}
                      <ChevronRight size={13} />
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ==================== BAND 6: RECENT ACTIVITY TABLE ==================== */
function RecentActivitySection({
  events,
  blocked24hEvents,
  spaces,
  zh,
  admin,
  memberNames,
  onGuide,
  sectionId,
  blockedSignal,
}: {
  events?: AuditEvent[] | null;
  blocked24hEvents?: AuditEvent[] | null;
  spaces: Space[];
  zh: boolean;
  admin: boolean;
  memberNames?: Record<string, string>;
  onGuide: () => void;
  sectionId?: string;
  blockedSignal?: number;
}) {
  const [onlyBlocked, setOnlyBlocked] = useState(false);
  useEffect(() => {
    if (blockedSignal && blockedSignal > 0) setOnlyBlocked(true);
  }, [blockedSignal]);
  const text = (cn: string, en: string) => (zh ? cn : en);
  const entries = (events || []).slice(0, 6);
  const blocked24hList = blocked24hEvents || [];
  const blocked24hBadge =
    blocked24hEvents === undefined
      ? '…'
      : blocked24hEvents === null
        ? '—'
        : blocked24hList.length >= 200
          ? '200+'
          : String(blocked24hList.length);
  const visible = onlyBlocked ? blocked24hList.slice(0, 8) : entries;
  const spacesById = new Map(spaces.map((s) => [s.id, s.name]));

  const outcomePill = (tone: string) => {
    if (tone === 'good') return 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
    if (tone === 'danger') return 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300';
    if (tone === 'attention') return 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
    if (tone === 'info') return 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
    return 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300';
  };

  return (
    <section id={sectionId} className="kb-card overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <div className="flex items-center gap-2">
            <History size={15} className="text-indigo-500 shrink-0" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {text('近期动态', 'Recent activity')}
            </h2>
          </div>
          {(entries.length > 0 || blocked24hList.length > 0 || onlyBlocked) && (
            <div className="inline-flex items-center gap-1 text-[11px]">
              <button
                type="button"
                onClick={() => setOnlyBlocked(false)}
                className={`px-2 py-0.5 rounded-full font-medium cursor-pointer transition-colors ${
                  !onlyBlocked
                    ? 'bg-slate-900 dark:bg-white text-white dark:text-zinc-900'
                    : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800'
                }`}
              >
                {text('最新', 'Latest')} {events == null ? '' : entries.length}
              </button>
              <button
                type="button"
                onClick={() => setOnlyBlocked(true)}
                className={`px-2 py-0.5 rounded-full font-medium cursor-pointer transition-colors ${
                  onlyBlocked
                    ? 'bg-rose-600 text-white'
                    : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800'
                }`}
              >
                {text('近 24h 拦截', '24h blocked')} {blocked24hBadge}
              </button>
            </div>
          )}
        </div>
        {admin && (
          <a
            href={onlyBlocked ? '#/audit?denied=1&hours=24' : '#/audit'}
            className="kb-text-link text-xs inline-flex items-center gap-1 whitespace-nowrap"
          >
            {onlyBlocked ? text('近 24h 拦截详情', '24h blocked log') : text('操作审计', 'Audit log')}
            <ArrowRight size={13} />
          </a>
        )}
      </div>

      {visible.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
                <th className="py-2 pl-4 pr-3 whitespace-nowrap">{text('时间', 'Time')}</th>
                <th className="py-2 px-3 whitespace-nowrap">{text('操作者', 'Actor')}</th>
                <th className="py-2 px-3 whitespace-nowrap">{text('来源', 'Source')}</th>
                <th className="py-2 px-3 whitespace-nowrap">{text('项目空间', 'Space')}</th>
                <th className="py-2 px-3 whitespace-nowrap">{text('动作与对象', 'Action & target')}</th>
                <th className="py-2 px-3 whitespace-nowrap">{text('结果', 'Outcome')}</th>
                <th className="py-2 pl-3 pr-4 text-right whitespace-nowrap">{text('操作', 'Detail')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-white/5">
              {visible.map((ev) => {
                const outcome = auditOutcome(ev, zh);
                const verb = zh
                  ? verbLabels[ev.verb] || shortLabel(ev.verb)
                  : ev.verb === 'verify_service'
                    ? 'Verify'
                    : shortLabel(ev.verb);
                const resource = zh
                  ? resourceLabels[ev.resource?.toLowerCase()] || shortLabel(ev.resource)
                  : shortLabel(ev.resource);
                const target = ev.name ? shortLabel(ev.name) : '';
                const src = sourceBadgeMeta(ev.source, zh);
                const params = new URLSearchParams();
                if (ev.spaceId) params.set('space', ev.spaceId);
                if (ev.denied) params.set('denied', '1');
                if (onlyBlocked) params.set('hours', '24');
                if (ev.id) params.set('event', String(ev.id));
                const href = admin
                  ? '#/audit?' + params
                  : ev.spaceId
                    ? '#/spaces/' + encodeURIComponent(ev.spaceId)
                    : '#/spaces';
                const Icon = ev.denied
                  ? ShieldAlert
                  : outcome.tone === 'danger'
                    ? XCircle
                    : outcome.tone === 'good'
                      ? Check
                      : Clock3;
                const isApprovalDecision =
                  ev.resource?.toLowerCase() === 'requests' && (ev.verb === 'approve' || ev.verb === 'reject');
                const actionSummary = isApprovalDecision
                  ? ev.verb === 'approve'
                    ? text('批准审批', 'Approve request')
                    : text('驳回审批', 'Reject request')
                  : `${verb}${zh ? ' · ' : ' '}${resource}`;
                return (
                  <tr
                    key={ev.id}
                    className={`h-[40px] transition-colors ${
                      ev.denied
                        ? 'bg-rose-50/40 dark:bg-rose-500/[0.06] hover:bg-rose-50/75 dark:hover:bg-rose-500/[0.11]'
                        : 'hover:bg-slate-50/70 dark:hover:bg-white/[0.02]'
                    }`}
                  >
                    <td className={`py-1.5 pl-4 pr-3 whitespace-nowrap kb-mono text-[11px] text-slate-500 dark:text-zinc-400 ${ev.denied ? 'border-l-2 border-l-rose-500' : ''}`}>
                      {shortTime(ev.createdAt)}
                    </td>
                    <td className="py-1.5 px-3 whitespace-nowrap font-medium text-slate-800 dark:text-zinc-200">
                      {ev.username ? formatMemberLabel(shortLabel(ev.username), memberNames, { compact: true }) : '—'}
                    </td>
                    <td className="py-1.5 px-3 whitespace-nowrap">
                      <span className={`px-1.5 py-0.5 rounded-md border text-[10px] font-medium ${src.cls}`}>
                        {src.label}
                      </span>
                    </td>
                    <td className="py-1.5 px-3 whitespace-nowrap text-slate-600 dark:text-zinc-300 max-w-[180px] truncate">
                      {shortLabel(spacesById.get(ev.spaceId) || ev.namespace) || '—'}
                    </td>
                    <td className="py-1.5 px-3 whitespace-nowrap max-w-[300px] truncate">
                      <span className="font-medium text-slate-900 dark:text-zinc-100">{actionSummary}</span>
                      {target && (
                        <span className="text-slate-500 dark:text-zinc-400 kb-mono ml-1.5">{target}</span>
                      )}
                    </td>
                    <td className="py-1.5 px-3 whitespace-nowrap">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${outcomePill(outcome.tone)}`}>
                        <Icon size={11} />
                        {outcome.label}
                      </span>
                    </td>
                    <td className="py-1.5 pl-3 pr-4 text-right whitespace-nowrap">
                      <a href={href} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                        {admin ? text('详情', 'View') : text('查看空间', 'Space')}
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="px-4 py-6 text-xs text-slate-500 dark:text-zinc-400 flex items-center justify-between gap-3">
          <span>
            {onlyBlocked
              ? blocked24hEvents === null
                ? text('近 24 小时拦截记录读取失败，请刷新重试。', 'Unable to load 24h blocked events.')
                : blocked24hEvents === undefined
                  ? text('正在读取近 24 小时拦截记录…', 'Loading 24h blocked events…')
                  : text('近 24 小时内无护栏拦截记录。', 'No blocked operations in the last 24 hours.')
              : events === null
                ? text('未能读取操作记录，请刷新核对权限。', 'Unable to load activity.')
                : events === undefined
                  ? text('正在读取操作记录…', 'Loading activity…')
                  : text('当前范围内暂无操作记录，通过 AI 接入包部署后可在此追踪。', 'No activity yet. Deploy via an AI access pack to track operations here.')}
          </span>
          {!onlyBlocked && events && (
            <button type="button" onClick={onGuide} className="kb-text-link text-xs whitespace-nowrap cursor-pointer">
              {text('查看部署步骤', 'View steps')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/* ==================== MAIN WORKBENCH VIEW ==================== */
export function OverviewView({
  selectedClusterId,
  clusters,
  spaces,
  teams,
  pendingRequests,
  memberNames,
  admin,
  currentTeamId,
  currentUserKey,
  loading = false,
  onGuide,
  onGoIssuePack,
  dataError,
  onRefreshGlobal,
}: Props) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);

  const scoped = spaces.filter((s) => !selectedClusterId || s.clusterId === selectedClusterId);
  const selected = clusters.filter((c) => !selectedClusterId || c.id === selectedClusterId);
  const production = scoped.filter(isProduction);
  const devTestCount = scoped.length - production.length;
  const firstRun = !loading && !spaces.length && !dataError;

  const { data, reload, bounded } = useWorkbench(
    selectedClusterId,
    production,
    selected,
    admin,
    firstRun,
    onRefreshGlobal
  );

  const tracks = tracksForScope(data.tracks || [], scoped, Boolean(selectedClusterId));
  const pending = pendingForScope(pendingRequests, selectedClusterId);
  const issues = buildReminders(
    production,
    tracks,
    data.live,
    selected,
    toLegacyGatewayChecks(data.gateways),
    zh,
    admin,
    data.serviceReports
  );

  const scopedSpaceIds = new Set(scoped.map((s) => s.id));
  const scopedTokenRows =
    data.tokenSummary == null
      ? null
      : (data.tokenSummary.spaces || []).filter((row) => !selectedClusterId || scopedSpaceIds.has(row.spaceId));
  const totalTokenCount =
    scopedTokenRows === null ? null : scopedTokenRows.reduce((sum, row) => sum + (row.total || 0), 0);
  const activeTokenCount =
    scopedTokenRows === null ? null : scopedTokenRows.reduce((sum, row) => sum + (row.active || 0), 0);
  const expiringSoonCount =
    scopedTokenRows === null ? 0 : scopedTokenRows.reduce((sum, row) => sum + (row.expiringSoon || 0), 0);
  const expiringSamples =
    data.tokenSummary == null
      ? []
      : (data.tokenSummary.expiringSamples || []).filter((tk) => !selectedClusterId || (tk.spaceId && scopedSpaceIds.has(tk.spaceId)));

  // Add expiring-token & high-budget team warnings cleanly into the unified action list
  const extraReminders: Reminder[] = [];
  if (expiringSoonCount > 0) {
    extraReminders.push({
      key: 'tokens-expiring-soon',
      tone: 'attention',
      heading: text(
        `${expiringSoonCount} 个 AI 接入凭据将在 7 天内过期`,
        `${expiringSoonCount} AI access grant(s) expire within 7 days`
      ),
      context: expiringSamples
        .slice(0, 2)
        .map((tk) => tk.name || tk.spaceName || tk.username)
        .filter(Boolean)
        .join(' · '),
      action: text('去轮换', 'Rotate'),
      href: '#/teams/access',
    });
  }
  for (const tm of teams) {
    const tmSpaces = scoped.filter((s) => s.teamId === tm.id);
    const b = computeTeamBudget(tm, tmSpaces);
    if (b.peakPct !== null && b.peakPct >= 85) {
      const hotParts: string[] = [];
      if (b.cpuLimit > 0 && Math.round((b.cpuUsed / b.cpuLimit) * 100) >= 85) {
        hotParts.push(`CPU ${fmtNum(b.cpuUsed)}/${fmtNum(b.cpuLimit)}c`);
      }
      if (b.memLimitGi > 0 && Math.round((b.memUsedGi / b.memLimitGi) * 100) >= 85) {
        hotParts.push(`${text('内存', 'Mem')} ${fmtNum(b.memUsedGi)}/${fmtNum(b.memLimitGi)}Gi`);
      }
      if (b.storageLimitGi > 0 && Math.round((b.storageUsedGi / b.storageLimitGi) * 100) >= 85) {
        hotParts.push(`${text('存储', 'Storage')} ${fmtNum(b.storageUsedGi)}/${fmtNum(b.storageLimitGi)}Gi`);
      }
      if (b.spacesLimit > 0 && Math.round((b.spacesUsed / b.spacesLimit) * 100) >= 85) {
        hotParts.push(`${text('空间', 'Spaces')} ${b.spacesUsed}/${b.spacesLimit}`);
      }
      if (b.podsLimit > 0 && Math.round((b.podsUsed / b.podsLimit) * 100) >= 85) {
        hotParts.push(`Pod ${b.podsUsed}/${b.podsLimit}`);
      }
      const tmName = teamDisplayName(tm.name, tm.id, zh);
      extraReminders.push({
        key: 'budget-' + tm.id,
        tone: b.peakPct >= 95 ? 'danger' : 'attention',
        heading: text(
          `${tmName} 资源预算已达 ${b.peakPct}%`,
          `${tmName} budget at ${b.peakPct}%`
        ),
        context: hotParts.join(' · '),
        action: admin ? text('调整配额', 'Adjust quota') : text('查看预算', 'View budget'),
        href: '#/teams',
      });
    }
  }

  const spaceTeamLookup = new Map(scoped.map((s) => [s.id, s.teamId]));
  const trackTeamLookup = new Map<string, string | undefined>(
    tracks.map((tr) => [
      tr.id,
      tr.teamId ||
        (tr.devSpaceId ? spaceTeamLookup.get(tr.devSpaceId) : undefined) ||
        (tr.prodSpaceId ? spaceTeamLookup.get(tr.prodSpaceId) : undefined),
    ])
  );
  const trackNameTeamLookup = new Map<string, string>();
  const releaseTeamLookup = new Map<string, string>();
  for (const tr of tracks) {
    const tid = trackTeamLookup.get(tr.id);
    if (!tid) continue;
    if (tr.name) trackNameTeamLookup.set(tr.name, tid);
    const summaryRels = [
      ...(tr.releases || []),
      tr.latestRelease,
      tr.activeProdRelease,
      tr.deployingProdRelease,
      tr.releaseSummary?.latestTestRelease,
      tr.releaseSummary?.latestProdAttempt,
      tr.releaseSummary?.deployingProdRelease,
      tr.releaseSummary?.pendingApprovalRelease,
      tr.releaseSummary?.failedRelease,
      tr.releaseSummary?.testPendingVerifyRelease,
    ];
    for (const r of summaryRels) {
      if (r?.id) releaseTeamLookup.set(r.id, tid);
    }
  }
  const requestTeamLookup = new Map<string, string>();
  for (const r of pending) {
    const tid =
      (r.spaceId ? spaceTeamLookup.get(r.spaceId) : undefined) ||
      (r.trackName ? trackNameTeamLookup.get(r.trackName) : undefined);
    if (tid) requestTeamLookup.set(r.id, tid);
  }
  const expiringTokenTeamIds = new Set(
    (scopedTokenRows || [])
      .filter((row) => (row.expiringSoon || 0) > 0)
      .map((row) => (row.spaceId ? spaceTeamLookup.get(row.spaceId) : row.teamId))
      .filter((tid): tid is string => Boolean(tid))
  );

  const resolveReminderTeamId = (key: string): string | undefined => {
    if (key.startsWith('budget-')) return key.slice('budget-'.length);
    if (key.startsWith('space-')) return spaceTeamLookup.get(key.slice('space-'.length));
    if (key.startsWith('services-')) return spaceTeamLookup.get(key.slice('services-'.length));
    if (key.startsWith('release-')) return releaseTeamLookup.get(key.slice('release-'.length));
    if (key.startsWith('verify-test-')) return releaseTeamLookup.get(key.slice('verify-test-'.length));
    if (key.startsWith('request-')) return requestTeamLookup.get(key.slice('request-'.length));
    if (key === 'tokens-expiring-soon') {
      if (expiringTokenTeamIds.size === 1) return Array.from(expiringTokenTeamIds)[0];
      if (expiringTokenTeamIds.size > 1) return '__multi__';
    }
    return undefined;
  };

  const managedTeamIdSet = new Set(teams.map((tm) => tm.id));
  const spaceLookupById = new Map(spaces.map((s) => [s.id, s]));
  const canApproveRequest = (r: ResourceRequest): boolean => {
    if (r.status !== 'pending') return false;
    if (admin) return true;
    if (r.type === 'release_prod' || r.type === 'production_change') return false;
    const targetSpace = r.spaceId ? spaceLookupById.get(r.spaceId) : undefined;
    if (!targetSpace || isProduction(targetSpace)) return false;
    const reqTeamId = r.teamId || targetSpace.teamId;
    return Boolean(reqTeamId && managedTeamIdSet.has(reqTeamId));
  };

  const allIssues = [...issues, ...extraReminders];
  const urgentIssues = allIssues.filter((i) => i.tone === 'danger');
  const nonUrgentIssues = allIssues.filter((i) => i.tone !== 'danger');
  const actionEntries: Reminder[] = [
    ...urgentIssues,
    ...pending.map((r) => pendingRow(r, zh, canApproveRequest(r), memberNames)),
    ...nonUrgentIssues,
  ];

  // Real 24h guardrail metrics (strictly separating unknown / error / empty / zero / value)
  const audit24hWindow = formatAudit24hWindow(data.audit24hDenied, data.audit24h, zh);
  const audit24hBlocked = audit24hWindow.blockedCount;

  // Real live usage metrics (strictly separating unknown / error / empty / zero)
  const usageState: 'unknown' | 'error' | 'ready' =
    data.usage === undefined ? 'unknown' : data.usage === null ? 'error' : 'ready';
  const totalUsage = data.usage?.total;
  const runningPods = totalUsage?.runningPods ?? 0;
  const totalPods = totalUsage?.podCount ?? 0;
  const workloadCount = totalUsage?.workloadCount ?? 0;

  // Cluster summary (admin)
  const connectedClusters = selected.filter((c) => c.status === 'connected').length;
  const gwValues = Object.values(data.gateways);
  const gwDegraded = gwValues.filter((v) => v === 'crd-only' || v === 'not-ready' || v === 'unknown').length;
  const gwReadyCount = gwValues.filter((v) => v === 'ok').length;
  const firstK8sVer = selected.find((c) => c.k8sVersion)?.k8sVersion || '';

  // Lead team & budget
  const [blockedSignal, setBlockedSignal] = useState(0);
  const [actionFocusSignal, setActionFocusSignal] = useState(0);
  const [aiKitSummaries, setAiKitSummaries] = useState<Record<string, AIKitSummary> | undefined | null>(undefined);
  const [leadSelectedTeamId, setLeadSelectedTeamId] = useState<string>(currentTeamId || teams[0]?.id || '');

  useEffect(() => {
    let active = true;
    api
      .listTeamAIKitSummaries()
      .then((r) => {
        if (active) setAiKitSummaries(r.items || {});
      })
      .catch(() => {
        if (active) setAiKitSummaries(null);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (teams.length > 0 && !teams.some((tm) => tm.id === leadSelectedTeamId)) {
      setLeadSelectedTeamId(currentTeamId && teams.some((tm) => tm.id === currentTeamId) ? currentTeamId : teams[0].id);
    }
  }, [teams, currentTeamId, leadSelectedTeamId]);

  const myTeam = teams.find((tm) => tm.id === leadSelectedTeamId) || teams.find((tm) => (currentTeamId ? tm.id === currentTeamId : true)) || teams[0];
  const defaultIssueSpaceId =
    scoped.find((sp) => myTeam && sp.teamId === myTeam.id && !isProduction(sp))?.id ||
    scoped.find((sp) => !isProduction(sp))?.id;

  const usageBySpaceMap = new Map((data.usage?.spaces || []).map((s) => [s.spaceId, s.usage]));

  const anyDataError =
    dataError ||
    data.tracks === null ||
    data.audit === null ||
    data.audit24hDenied === null ||
    data.usage === null ||
    data.tokenSummary === null;
  const initialChecking = data.busy && !data.updated;

  const adminTodoSummary =
    actionEntries.length > 0
      ? [
          pending.length > 0 ? text(`${pending.length} 待审批`, `${pending.length} approvals`) : '',
          urgentIssues.length > 0 ? text(`${urgentIssues.length} 项告警`, `${urgentIssues.length} alerts`) : '',
          nonUrgentIssues.length > 0 ? text(`${nonUrgentIssues.length} 项提醒`, `${nonUrgentIssues.length} notices`) : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : initialChecking
        ? text('正在核对审批与巡检项…', 'Checking approvals & alerts…')
        : anyDataError
          ? text('部分状态读取失败，请刷新确认', 'Some checks failed to load')
          : text('当前无待审批与异常提醒', 'No pending approvals or alerts');

  const leadTodoSummary =
    actionEntries.length > 0
      ? [
          pending.length > 0 ? text(`${pending.length} 待审批`, `${pending.length} pending`) : '',
          urgentIssues.length > 0 ? text(`${urgentIssues.length} 项告警`, `${urgentIssues.length} alerts`) : '',
          nonUrgentIssues.length > 0 ? text(`${nonUrgentIssues.length} 项提醒`, `${nonUrgentIssues.length} notices`) : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : initialChecking
        ? text('正在核对待办事项…', 'Checking items…')
        : anyDataError
          ? text('部分状态读取失败，请刷新确认', 'Some checks failed to load')
          : text('当前无待处理项', 'No pending items');

  const focusActionBand = () => {
    setActionFocusSignal((n) => n + 1);
    const el = document.getElementById('kb-action-status-band');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const jumpToTeamGuardrails = () => {
    setBlockedSignal((n) => n + 1);
    const el = document.getElementById('kb-recent-activity');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="space-y-4 min-w-0 max-w-full">
      {/* ==================== FIRST RUN / LOADING / ERROR ==================== */}
      {loading && !spaces.length ? (
        <div className="kb-card p-10 text-center text-sm text-slate-500 dark:text-zinc-400">
          {text('正在读取项目空间与集群状态…', 'Loading spaces and cluster status…')}
        </div>
      ) : dataError && !spaces.length ? (
        <div className="kb-card p-10 text-center text-sm text-slate-500 dark:text-zinc-400">
          {text('未能确认当前环境，请刷新重试。', 'Could not load your environment. Try refreshing.')}
        </div>
      ) : firstRun ? (
        <div className="kb-workbench">
          <div className="kb-operations">
            <FirstDeployment
              clusters={clusters}
              zh={zh}
              admin={admin}
              teams={teams}
              spaces={scoped}
              tokenSummary={data.tokenSummary}
              registries={data.registries}
              gatewayStates={data.gateways}
              onGuide={onGuide}
              templates={data.templates}
            />
            {!issues.length && !pending.length && data.tracks !== null ? (
              <MemberChecklist zh={zh} />
            ) : (
              <ActionStatusBand
                entries={actionEntries}
                bounded={bounded}
                dataError={anyDataError}
                busy={data.busy}
                admin={admin}
                zh={zh}
              />
            )}
          </div>
        </div>
      ) : admin ? (
        <>
          {/* CLEAN PAGE HEADER — ZERO BOX WRAPPER, ZERO ROLE BADGE */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
              {t.nav.overview}
            </h1>
            <div className="flex items-center gap-2.5">
              {data.updated && (
                <time dateTime={data.updated} className="text-xs text-slate-400 dark:text-zinc-500 kb-mono">
                  {text('更新于 ', 'Updated ')}{shortTime(data.updated, false)}
                </time>
              )}
              <button
                type="button"
                className="kb-btn-secondary text-xs py-1.5 px-3 cursor-pointer"
                disabled={data.busy}
                onClick={reload}
              >
                <RefreshCw size={13} className={data.busy ? 'animate-spin' : ''} />
                {t.common.refresh}
              </button>
            </div>
          </div>

          {/* 4 COMPACT KPI CELLS — PENDING & 24H GUARDRAILS PRIORITIZED FIRST */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={focusActionBand}
              className="kb-card p-3.5 text-left hover:border-amber-300 dark:hover:border-amber-500/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>{text('待处理', 'Pending')}</span>
                <ClipboardCheck size={14} className={actionEntries.length > 0 ? 'text-amber-500' : anyDataError ? 'text-amber-500' : 'text-slate-400'} />
              </div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                {initialChecking && actionEntries.length === 0 ? (
                  <span className="text-xl font-bold kb-mono text-slate-400">…</span>
                ) : actionEntries.length === 0 && anyDataError ? (
                  <span className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                    {text('待核对', 'Verify')}
                  </span>
                ) : (
                  <>
                    <span className={`text-xl font-bold kb-mono ${actionEntries.length > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-white'}`}>
                      {actionEntries.length}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-zinc-400">{text('项', 'items')}</span>
                  </>
                )}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                {adminTodoSummary}
              </div>
            </button>

            <a href="#/audit?denied=1&hours=24" className="kb-card p-3.5 hover:border-rose-300 dark:hover:border-rose-500/40 transition-colors">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>{text('近 24h 拦截', '24h blocked')}</span>
                <ShieldAlert
                  size={14}
                  className={
                    audit24hWindow.state === 'error'
                      ? 'text-amber-500'
                      : (audit24hBlocked || 0) > 0
                        ? 'text-rose-500'
                        : 'text-slate-400'
                  }
                />
              </div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                <span
                  className={`${
                    audit24hWindow.state === 'error'
                      ? 'text-sm font-semibold text-amber-600 dark:text-amber-400'
                      : (audit24hBlocked || 0) > 0
                        ? 'text-xl font-bold kb-mono text-rose-600 dark:text-rose-400'
                        : 'text-xl font-bold kb-mono text-slate-900 dark:text-white'
                  }`}
                >
                  {audit24hWindow.value}
                </span>
                {audit24hWindow.totalLabel && (
                  <span className="text-xs text-slate-500 dark:text-zinc-400 kb-mono">/ {audit24hWindow.totalLabel}</span>
                )}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                {audit24hWindow.state === 'error' || audit24hWindow.state === 'empty'
                  ? audit24hWindow.subtitle
                  : data.tokenSummary === undefined
                    ? `${audit24hWindow.subtitle} · …`
                    : data.tokenSummary === null
                      ? text('AI 授权读取失败', 'AI grants unavailable')
                      : totalTokenCount === 0
                        ? text('尚未签发 AI 授权', 'No AI grants issued')
                        : text(`${activeTokenCount} 份生效 AI 授权`, `${activeTokenCount} active AI grants`)}
              </div>
            </a>

            <a href="#/clusters" className="kb-card p-3.5 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>{text('集群', 'Clusters')}</span>
                <Server size={14} className={selected.length === 0 ? 'text-slate-400' : connectedClusters === selected.length ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'} />
              </div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                <span className="text-xl font-bold text-slate-900 dark:text-white kb-mono">
                  {selected.length === 0 ? '0' : `${connectedClusters} / ${selected.length}`}
                </span>
                <span className="text-xs text-slate-500 dark:text-zinc-400">
                  {selected.length === 0 ? text('未接入', 'none') : text('在线', 'online')}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate kb-mono">
                {selected.length === 0
                  ? text('暂无已接入集群', 'No clusters connected')
                  : [
                      firstK8sVer,
                      gwDegraded > 0
                        ? text(`${gwDegraded} 网关异常`, `${gwDegraded} gateway warn`)
                        : gwReadyCount > 0
                          ? text('网关就绪', 'Gateway ready')
                          : text('网关未配置', 'No gateway'),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
              </div>
            </a>

            <a href="#/spaces" className="kb-card p-3.5 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>{text('运行实例', 'Running pods')}</span>
                <Cpu size={14} className={usageState === 'error' ? 'text-amber-500' : 'text-indigo-500'} />
              </div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                {usageState === 'unknown' ? (
                  <span className="text-xl font-bold text-slate-400 kb-mono">…</span>
                ) : usageState === 'error' ? (
                  <span className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                    {text('读取失败', 'Unavailable')}
                  </span>
                ) : (
                  <>
                    <span className="text-xl font-bold text-slate-900 dark:text-white kb-mono">
                      {`${runningPods}/${totalPods}`}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-zinc-400">Pod</span>
                  </>
                )}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate kb-mono">
                {usageState === 'unknown'
                  ? text('正在读取实例用量…', 'Loading pod metrics…')
                  : usageState === 'error'
                    ? text(`${scoped.length} 空间 · 用量未获取`, `${scoped.length} spaces · metrics N/A`)
                    : totalPods === 0 && workloadCount === 0
                      ? text(`${scoped.length} 空间 · 暂无负载`, `${scoped.length} spaces · no workloads`)
                      : text(`${scoped.length} 空间 · ${workloadCount} 应用`, `${scoped.length} spaces · ${workloadCount} apps`)}
              </div>
            </a>
          </div>

          <ActionStatusBand
            entries={actionEntries}
            bounded={bounded}
            dataError={anyDataError}
            busy={data.busy}
            admin={true}
            zh={zh}
            focusSignal={actionFocusSignal}
          />

          <OnboardContinuationCard
            zh={zh}
            admin={true}
            clusters={selected}
            teams={teams}
            spaces={scoped}
            tokenSummary={data.tokenSummary}
            registries={data.registries}
            gatewayStates={data.gateways}
            userScope={currentUserKey || ''}
            selectedClusterId={selectedClusterId || 'all'}
            isExistingEnv={scoped.length > 1 || tracks.length > 0 || (activeTokenCount !== null && activeTokenCount > 0)}
          />

          <ReleaseTracksSection tracks={tracks} canApproveProd={true} zh={zh} />

          <SpacesAndBudgetSection
            admin={true}
            clusterCount={selected.length}
            spaces={scoped}
            teams={teams}
            tracks={tracks}
            tokenSummary={data.tokenSummary}
            usage={data.usage}
            live={data.live}
            aiKitSummaries={aiKitSummaries}
            memberNames={memberNames}
            zh={zh}
            onGoIssuePack={onGoIssuePack}
          />

          <ClustersHealthTable
            clusters={selected}
            spaces={scoped}
            usage={data.usage}
            gateways={data.gateways}
            zh={zh}
          />

          <RecentActivitySection
            events={data.audit}
            blocked24hEvents={data.audit24hDenied}
            spaces={scoped}
            zh={zh}
            admin={true}
            memberNames={memberNames}
            onGuide={onGuide}
          />
        </>
      ) : (
        <>
          {(() => {
            const multiTeamLead = teams.length > 1;
            const myTeamName = myTeam ? teamDisplayName(myTeam.name, myTeam.id, zh) : '';
            const teamOptionBudgets = multiTeamLead
              ? teams.map((tm) => ({
                  tm,
                  label: teamDisplayName(tm.name, tm.id, zh),
                  peakPct: computeTeamBudget(tm, scoped.filter((s) => s.teamId === tm.id)).peakPct,
                }))
              : [];
            const leadActionEntries: ScopedReminder[] = multiTeamLead
              ? actionEntries
                  .map((entry): ScopedReminder => {
                    const tid = resolveReminderTeamId(entry.key);
                    if (!tid) return entry;
                    if (tid === '__multi__') {
                      return { ...entry, scopeLabel: text('跨团队', 'Multi-team'), isOtherTeam: true };
                    }
                    const tmObj = teams.find((x) => x.id === tid);
                    const tmName = teamDisplayName(tmObj?.name, tid, zh);
                    if (myTeam && tid === myTeam.id) {
                      return { ...entry, scopeLabel: `${text('当前', 'Current')} · ${tmName}`, isOtherTeam: false };
                    }
                    return { ...entry, scopeLabel: `${text('其他', 'Other')} · ${tmName}`, isOtherTeam: true };
                  })
                  .sort((a, b) => Number(Boolean(a.isOtherTeam)) - Number(Boolean(b.isOtherTeam)))
              : actionEntries;
            const currentTeamTodoCount = multiTeamLead
              ? leadActionEntries.filter((e) => !e.isOtherTeam).length
              : leadActionEntries.length;
            const otherTeamTodoCount = multiTeamLead
              ? leadActionEntries.filter((e) => e.isOtherTeam).length
              : 0;
            const leadScopedSummary =
              multiTeamLead && leadActionEntries.length > 0
                ? text(
                    `当前团队 ${currentTeamTodoCount} · 其他团队 ${otherTeamTodoCount}`,
                    `Current ${currentTeamTodoCount} · Other teams ${otherTeamTodoCount}`
                  )
                : leadTodoSummary;

            const leadTeamSpaces = myTeam ? scoped.filter((s) => s.teamId === myTeam.id) : scoped;
            const leadKitSummary = formatAIKitSummary(aiKitSummaries, myTeam?.id, zh);
            const leadSpaceIds = new Set(leadTeamSpaces.map((s) => s.id));
            const leadTotalTokenCount =
              scopedTokenRows === null
                ? null
                : scopedTokenRows
                    .filter((row) => row.spaceId && leadSpaceIds.has(row.spaceId))
                    .reduce((sum, row) => sum + (row.total || 0), 0);
            const leadActiveTokenCount =
              scopedTokenRows === null
                ? null
                : scopedTokenRows
                    .filter((row) => row.spaceId && leadSpaceIds.has(row.spaceId))
                    .reduce((sum, row) => sum + (row.active || 0), 0);
            const leadTracks = tracks.filter(
              (tr) => !myTeam || tr.teamId === myTeam.id || leadSpaceIds.has(tr.devSpaceId) || (tr.prodSpaceId && leadSpaceIds.has(tr.prodSpaceId))
            );
            let leadRunningPods = 0;
            let leadTotalPods = 0;
            let leadWorkloads = 0;
            for (const sp of leadTeamSpaces) {
              const u = usageBySpaceMap.get(sp.id);
              if (u) {
                leadRunningPods += u.runningPods;
                leadTotalPods += u.podCount;
                leadWorkloads += u.workloadCount;
              }
            }

            return (
              <>
                {/* CLEAN TEAM LEAD HEADER WITH SINGLE TOP CURRENT-TEAM SELECTOR */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight shrink-0">
                        {t.nav.overview}
                      </h1>
                      {multiTeamLead ? (
                        <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
                          <span className="text-xs text-slate-500 dark:text-zinc-400 shrink-0">
                            {text('当前团队', 'Team')}
                          </span>
                          <select
                            aria-label={text('当前团队', 'Current team')}
                            value={myTeam?.id || ''}
                            onChange={(e) => setLeadSelectedTeamId(e.target.value)}
                            className="kb-input !w-auto min-w-[132px] max-w-[220px] sm:max-w-[300px] truncate py-1 pl-2.5 pr-7 text-xs font-medium"
                          >
                            {teamOptionBudgets.map(({ tm, label, peakPct }) => (
                              <option key={tm.id} value={tm.id}>
                                {label}{peakPct !== null ? ` (${peakPct}%)` : ''}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : myTeam ? (
                        <span
                          title={myTeamName}
                          className="px-2 py-0.5 rounded-md text-xs font-medium bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 max-w-[220px] sm:max-w-[300px] truncate"
                        >
                          {myTeamName}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {onGoIssuePack ? (
                        <button
                          type="button"
                          onClick={() => onGoIssuePack(defaultIssueSpaceId)}
                          className="kb-btn-primary text-xs py-1.5 px-3 cursor-pointer"
                        >
                          <KeyRound size={13} />
                          {text('签发 AI 包', 'Issue AI pack')}
                        </button>
                      ) : (
                        <a href="#/teams/access" className="kb-btn-primary text-xs py-1.5 px-3">
                          <KeyRound size={13} />
                          {text('签发 AI 包', 'Issue AI pack')}
                        </a>
                      )}
                      {myTeam && (
                        <a href={`#/teams/aikit?team=${encodeURIComponent(myTeam.id)}`} className="kb-btn-secondary text-xs py-1.5 px-3">
                          <Sparkles size={13} className="text-indigo-500" />
                          {text('团队 AI 能力包', 'Team AI Kit')}
                        </a>
                      )}
                      <button
                        type="button"
                        className="kb-btn-secondary text-xs py-1.5 px-3 cursor-pointer"
                        disabled={data.busy}
                        onClick={reload}
                      >
                        <RefreshCw size={13} className={data.busy ? 'animate-spin' : ''} />
                        {t.common.refresh}
                      </button>
                    </div>
                  </div>
                  {multiTeamLead && myTeam && (
                    <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed">
                      {text(
                        `当前团队影响下方发布通道、项目空间、团队配额与 AI 规范；待处理与近 24h 拦截汇总你负责的全部 ${teams.length} 个团队。`,
                        `Selected team scopes releases, spaces, quota, and AI kit below; pending items and 24h blocks span all ${teams.length} teams you lead.`
                      )}
                    </p>
                  )}
                </div>

                {/* 4 COMPACT TEAM KPI CELLS — PENDING & 24H BLOCKS FIRST, CLEAR SCOPE */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <button
                    type="button"
                    onClick={focusActionBand}
                    className="kb-card p-3.5 text-left hover:border-amber-300 dark:hover:border-amber-500/40 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-zinc-400">
                      <span className="truncate">
                        {multiTeamLead ? text(`待处理（${teams.length} 团队）`, `Pending (${teams.length} teams)`) : text('待处理', 'Pending')}
                      </span>
                      <ClipboardCheck size={14} className={`shrink-0 ${leadActionEntries.length > 0 || anyDataError ? 'text-amber-500' : 'text-slate-400'}`} />
                    </div>
                    <div className="mt-1.5 flex items-baseline gap-1.5">
                      {initialChecking && leadActionEntries.length === 0 ? (
                        <span className="text-xl font-bold kb-mono text-slate-400">…</span>
                      ) : leadActionEntries.length === 0 && anyDataError ? (
                        <span className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                          {text('待核对', 'Verify')}
                        </span>
                      ) : (
                        <>
                          <span className={`text-xl font-bold kb-mono ${leadActionEntries.length > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-white'}`}>
                            {leadActionEntries.length}
                          </span>
                          <span className="text-xs text-slate-500 dark:text-zinc-400">{text('项', 'items')}</span>
                        </>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                      {leadScopedSummary}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={jumpToTeamGuardrails}
                    className="kb-card p-3.5 text-left hover:border-rose-300 dark:hover:border-rose-500/40 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-zinc-400">
                      <span className="truncate">
                        {multiTeamLead ? text(`近 24h 拦截（${teams.length} 团队）`, `24h blocked (${teams.length} teams)`) : text('近 24h 拦截', '24h blocked')}
                      </span>
                      <ShieldAlert
                        size={14}
                        className={`shrink-0 ${
                          audit24hWindow.state === 'error'
                            ? 'text-amber-500'
                            : (audit24hBlocked || 0) > 0
                              ? 'text-rose-500'
                              : 'text-slate-400'
                        }`}
                      />
                    </div>
                    <div className="mt-1.5 flex items-baseline gap-1.5">
                      <span
                        className={
                          audit24hWindow.state === 'error'
                            ? 'text-sm font-semibold text-amber-600 dark:text-amber-400'
                            : (audit24hBlocked || 0) > 0
                              ? 'text-xl font-bold kb-mono text-rose-600 dark:text-rose-400'
                              : 'text-xl font-bold kb-mono text-slate-900 dark:text-white'
                        }
                      >
                        {audit24hWindow.value}
                      </span>
                      {audit24hWindow.totalLabel && (
                        <span className="text-xs text-slate-500 dark:text-zinc-400 kb-mono">/ {audit24hWindow.totalLabel}</span>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                      {audit24hWindow.subtitle}
                    </div>
                  </button>

                  <a href="#/spaces" className="kb-card p-3.5 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors">
                    <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-zinc-400">
                      <span className="truncate">{multiTeamLead ? text('当前团队空间', 'Current team spaces') : text('项目空间', 'Spaces')}</span>
                      <Layers size={14} className="text-indigo-500 shrink-0" />
                    </div>
                    <div className="mt-1.5 flex items-baseline gap-1.5">
                      <span className="text-xl font-bold text-slate-900 dark:text-white kb-mono">{leadTeamSpaces.length}</span>
                      <span className="text-xs text-slate-500 dark:text-zinc-400">{text('个空间', 'spaces')}</span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate kb-mono">
                      {usageState === 'unknown'
                        ? text('正在读取实例…', 'Loading pods…')
                        : usageState === 'error'
                          ? text('实例状态读取失败', 'Pod metrics unavailable')
                          : leadTotalPods === 0 && leadWorkloads === 0
                            ? text('暂无工作负载', 'No workloads')
                            : `${leadRunningPods}/${leadTotalPods} Pod · ${leadWorkloads} ${text('应用', 'apps')}`}
                    </div>
                  </a>

                  <a href={myTeam ? `#/teams/aikit?team=${encodeURIComponent(myTeam.id)}` : '#/teams'} className="kb-card p-3.5 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors">
                    <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-zinc-400">
                      <span className="truncate">{multiTeamLead ? text('当前团队 AI 规范', 'Current team AI kit') : text('AI 授权与规范', 'AI grants & kit')}</span>
                      <Sparkles size={14} className="text-indigo-500 shrink-0" />
                    </div>
                    <div className="mt-1.5 flex items-baseline gap-1.5">
                      {data.tokenSummary === undefined ? (
                        <span className="text-xl font-bold text-slate-400 kb-mono">…</span>
                      ) : data.tokenSummary === null ? (
                        <span className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                          {text('读取失败', 'Unavailable')}
                        </span>
                      ) : (
                        <>
                          <span className="text-xl font-bold text-slate-900 dark:text-white kb-mono">{leadActiveTokenCount ?? 0}</span>
                          <span className="text-xs text-slate-500 dark:text-zinc-400">
                            {leadTotalTokenCount === 0 ? text('尚未签发', 'none issued') : text('份生效', 'active')}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400 truncate kb-mono">
                      {leadKitSummary.label}
                    </div>
                  </a>
                </div>

                <ActionStatusBand
                  entries={leadActionEntries}
                  bounded={bounded}
                  dataError={anyDataError}
                  busy={data.busy}
                  admin={false}
                  zh={zh}
                  scopeNote={
                    multiTeamLead
                      ? text(
                          `覆盖负责的 ${teams.length} 个团队（当前团队 ${currentTeamTodoCount} · 其他团队 ${otherTeamTodoCount}）`,
                          `All ${teams.length} led teams (current ${currentTeamTodoCount} · other ${otherTeamTodoCount})`
                        )
                      : undefined
                  }
                  focusSignal={actionFocusSignal}
                />

                <ReleaseTracksSection tracks={leadTracks} canApproveProd={false} zh={zh} />

                <SpacesAndBudgetSection
                  admin={false}
                  clusterCount={selected.length}
                  spaces={leadTeamSpaces}
                  teams={myTeam ? [myTeam] : teams}
                  tracks={leadTracks}
                  tokenSummary={data.tokenSummary}
                  usage={data.usage}
                  live={data.live}
                  memberNames={memberNames}
                  zh={zh}
                  onGoIssuePack={onGoIssuePack}
                />

                <LeadTeamBudgetStrip
                  team={myTeam}
                  spaces={scoped}
                  zh={zh}
                />

                <RecentActivitySection
                  sectionId="kb-recent-activity"
                  blockedSignal={blockedSignal}
                  events={data.audit}
                  blocked24hEvents={data.audit24hDenied}
                  spaces={scoped}
                  zh={zh}
                  admin={false}
                  memberNames={memberNames}
                  onGuide={onGuide}
                />
              </>
            );
          })()}
        </>
      )}
    </div>
  );
}
