import { ResourceGovernance } from './ResourceGovernance';
import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Box,
  CheckCircle2,
  Cpu,
  HardDrive,
  Layers,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Server,
  Users,
} from 'lucide-react';
import { api, AuditEvent, Cluster, MetricPoint, ResourceRequest, Space, UsageSummary } from '../api';
import { useI18n } from '../i18n';
import { formatBytes, formatCPU, formatTime } from '../utils';
import { BorderBeamCard, MiniSparkline, NumberTicker, SpotlightCard } from './ui/Primitives';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  spaces: Space[];
  pendingRequests: ResourceRequest[];
  onNavigate: (tab: string) => void;
  onRefreshGlobal: () => void;
}

export const OverviewView: React.FC<Props> = ({
  selectedClusterId,
  clusters,
  spaces,
  pendingRequests,
  onNavigate,
  onRefreshGlobal,
}) => {
  const { t } = useI18n();
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [series, setSeries] = useState<MetricPoint[]>([]);
  const [audits, setAudits] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [livePoll, setLivePoll] = useState(true);

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const cid = selectedClusterId || undefined;
      const [u, s, a] = await Promise.all([
        api.usage(cid),
        api.metricsSeries(cid).catch(() => ({ items: [] })),
        api.listAudit({ clusterId: cid, limit: 25 }),
      ]);
      setUsage(u);
      setSeries(s.items || []);
      setAudits((a.items || []).slice(0, 8));
    } catch {
      // ignore
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    load(false);
  }, [selectedClusterId]);

  // Real 10-second live polling for Telemetry & Metrics when enabled
  useEffect(() => {
    if (!livePoll) return;
    const timer = setInterval(() => {
      load(true);
    }, 10000);
    return () => clearInterval(timer);
  }, [livePoll, selectedClusterId]);

  const visibleClusters = selectedClusterId ? clusters.filter((c) => c.id === selectedClusterId) : clusters;
  const visibleSpaces = selectedClusterId ? spaces.filter((s) => s.clusterId === selectedClusterId) : spaces;
  const filteredPending = selectedClusterId
    ? pendingRequests.filter((r) => r.clusterId === selectedClusterId)
    : pendingRequests;

  const frozenCount = visibleSpaces.filter((s) => s.frozen).length;
  const sleepingCount = visibleSpaces.filter((s) => s.sleeping).length;
  const hasCluster = clusters.length > 0;
  const hasGateway = clusters.some((c) => Boolean(c.poolConfig?.gatewayPlugin));
  const hasSpace = spaces.length > 0;
  const showOnboarding = !hasCluster || !hasGateway || !hasSpace;

  // 100% real time-series points from SQLite (never hardcoded/fabricated arrays!)
  const spacePoints = series.length >= 2 ? series.map((p) => p.spaceCount) : null;
  const podPoints = series.length >= 2 ? series.map((p) => p.runningPods) : null;
  const storagePoints =
    series.length >= 2 ? series.map((p) => Math.round(p.storageBytes / (1024 * 1024))) : null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25 }}
      className="space-y-4"
    >
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.overview.title}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.overview.subtitle}</p>
        </div>
        <button
          onClick={() => {
            onRefreshGlobal();
            load(false);
          }}
          className="kb-btn-secondary"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          {t.common.refresh}
        </button>
      </div>

      {/* 3-Step First-Time Onboarding Checklist (auto-hides once all 3 steps are done) */}
      {showOnboarding && (
        <div className="kb-card p-5 space-y-3 border-indigo-200/80 dark:border-indigo-400/25">
          <div className="text-sm font-bold text-slate-900 dark:text-white">
            快速上手引导 · 3 步完成 KubeBerth 治理闭环 ({[hasCluster, hasGateway, hasSpace].filter(Boolean).length}/3)
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            {[
              { done: hasCluster, title: '1. 接入或初始化 K8s 集群', desc: '导入 kubeconfig 或在网页一键 SSH 安装 k3s + Envoy Gateway', tab: 'clusters' },
              { done: hasGateway, title: '2. 启用 Gateway API / 插件', desc: '在插件中心一键初始化 Gateway 或离线导入 Zot 镜像仓', tab: 'plugins' },
              { done: hasSpace, title: '3. 创建空间或分享员工门户', desc: '新建项目空间并签发 AI 接入包，或生成团队邀请码自助申领', tab: 'spaces' },
            ].map((st) => (
              <button
                key={st.title}
                onClick={() => onNavigate(st.tab)}
                className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
                  st.done
                    ? 'bg-emerald-50/60 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-400/25'
                    : 'bg-white/80 dark:bg-zinc-900/70 border-slate-200 dark:border-white/10 hover:border-indigo-400'
                }`}
              >
                <div className="flex items-center justify-between font-semibold text-slate-900 dark:text-white">
                  <span>{st.title}</span>
                  {st.done ? <CheckCircle2 className="w-4 h-4 text-emerald-500" /> : <ArrowRight className="w-3.5 h-3.5 text-indigo-500" />}
                </div>
                <p className="text-slate-500 dark:text-zinc-400 mt-1">{st.desc}</p>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Pending Red-Light Approvals Alert with Border Beam */}
      {filteredPending.length > 0 && (
        <BorderBeamCard variant="amber">
          <div className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <div className="text-sm font-semibold text-slate-900 dark:text-white">
                  {t.overview.pendingBannerTitle.replace('{count}', String(filteredPending.length))}
                </div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.overview.pendingBannerDesc}</div>
              </div>
            </div>
            <button
              onClick={() => onNavigate('approvals')}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-400 hover:to-orange-500 rounded-xl shadow-sm transition-all whitespace-nowrap cursor-pointer"
            >
              {t.overview.goApprove}
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </BorderBeamCard>
      )}

      {/* Asymmetric Bento KPI Grid with Real SQLite Time-Series Sparklines */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3.5">
        <SpotlightCard onClick={() => onNavigate('spaces')} className="lg:col-span-3 p-4">
          <div className="flex items-center justify-between text-slate-500 dark:text-zinc-400 text-xs font-medium">
            <span>{t.overview.kpiSpaces}</span>
            <Layers className="w-4 h-4 text-indigo-500 shrink-0" />
          </div>
          <div className="flex items-end justify-between gap-2 mt-2.5">
            <NumberTicker value={visibleSpaces.length} className="text-3xl font-bold text-slate-900 dark:text-white" />
            {spacePoints && (
              <div className="shrink-0">
                <MiniSparkline points={spacePoints} color="#4F46E5" />
              </div>
            )}
          </div>
          <div className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 mt-1.5 flex items-center gap-1.5 whitespace-nowrap">
            <span>{t.overview.frozenCount}: {frozenCount}</span>
            <span>·</span>
            <span>{t.overview.sleepingCount}: {sleepingCount}</span>
          </div>
        </SpotlightCard>

        <SpotlightCard className="lg:col-span-3 p-4">
          <div className="flex items-center justify-between text-slate-500 dark:text-zinc-400 text-xs font-medium">
            <span>{t.overview.kpiPods}</span>
            <Box className="w-4 h-4 text-emerald-500 shrink-0" />
          </div>
          <div className="flex items-end justify-between gap-2 mt-2.5">
            {loading && !usage ? (
              <div className="h-9 w-20 rounded-lg bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
            ) : (
              <div className="text-3xl font-bold text-slate-900 dark:text-white tabular-nums whitespace-nowrap">
                <NumberTicker value={usage?.total.runningPods ?? 0} />
                <span className="text-sm font-normal text-slate-400 dark:text-zinc-500"> / {usage?.total.podCount ?? 0}</span>
              </div>
            )}
            {podPoints && (
              <div className="shrink-0">
                <MiniSparkline points={podPoints} color="#10B981" />
              </div>
            )}
          </div>
          <div className="text-[11px] kb-mono text-emerald-600 dark:text-emerald-400 mt-1.5 whitespace-nowrap truncate">
            {usage?.hasLiveMetrics ? t.overview.kpiLiveMetrics : t.overview.kpiRequestsOnly}
          </div>
        </SpotlightCard>

        <SpotlightCard onClick={() => onNavigate('pools')} className="lg:col-span-3 p-4">
          <div className="flex items-center justify-between text-slate-500 dark:text-zinc-400 text-xs font-medium">
            <span>{t.overview.kpiStorage}</span>
            <HardDrive className="w-4 h-4 text-cyan-500 shrink-0" />
          </div>
          <div className="flex items-end justify-between gap-2 mt-2.5">
            {loading && !usage ? (
              <div className="h-8 w-24 rounded-lg bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
            ) : (
              <div className="text-2xl font-bold text-slate-900 dark:text-white kb-mono whitespace-nowrap">
                {formatBytes(usage?.total.storageBytes ?? 0)}
              </div>
            )}
            {storagePoints && (
              <div className="shrink-0">
                <MiniSparkline points={storagePoints} color="#06B6D4" />
              </div>
            )}
          </div>
          <div className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 mt-2 whitespace-nowrap">
            CPU {formatCPU(usage?.hasLiveMetrics ? usage.total.cpuActualMilli : usage?.total.cpuRequestMilli ?? 0)}
          </div>
        </SpotlightCard>

        <SpotlightCard onClick={() => onNavigate('approvals')} className="lg:col-span-3 p-4">
          <div className="flex items-center justify-between text-slate-500 dark:text-zinc-400 text-xs font-medium">
            <span>{t.overview.kpiPending}</span>
            <Activity className={`w-4 h-4 ${filteredPending.length > 0 ? 'text-amber-500' : 'text-slate-400'}`} />
          </div>
          <div className="flex items-end justify-between mt-2.5">
            <NumberTicker
              value={filteredPending.length}
              className={`text-3xl font-bold ${
                filteredPending.length > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-white'
              }`}
            />
          </div>
          <div className="text-[11px] text-indigo-600 dark:text-indigo-400 mt-1.5 font-medium whitespace-nowrap">
            {t.overview.kpiClusters}: {visibleClusters.length} · {t.overview.goApprove} →
          </div>
        </SpotlightCard>
      </div>

      {/* Middle Asymmetric Bento Row: Live-Polled AI Telemetry Pulse + Multi-Cluster Health (items-start prevents empty vertical stretch) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
        <BorderBeamCard className="lg:col-span-7">
          <div className="p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <span className="relative flex h-2.5 w-2.5">
                  {livePoll && (
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75" />
                  )}
                  <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${livePoll ? 'bg-indigo-500' : 'bg-slate-400'}`} />
                </span>
                <Radio className="w-4 h-4 text-indigo-500" />
                {t.overview.liveTelemetry}
              </h2>
              <button
                onClick={() => setLivePoll((v) => !v)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] kb-mono bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700 cursor-pointer"
                title="Toggle 10s auto-refresh"
              >
                {livePoll ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                {livePoll ? '10s LIVE' : 'PAUSED'}
              </button>
            </div>

            {audits.length === 0 ? (
              <div className="text-xs text-slate-400 dark:text-zinc-500 py-8 text-center">{t.overview.noTelemetry}</div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/5">
                {audits.map((ev) => (
                  <div key={ev.id} className="py-2 flex items-center justify-between gap-3 text-xs" title={ev.detail || ''}>
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span
                        className={`px-2 py-0.5 rounded-md kb-mono text-[10px] font-semibold whitespace-nowrap shrink-0 ${
                          ev.denied
                            ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-500/30'
                            : ev.isExec
                            ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {ev.denied ? 'BLOCKED' : ev.verb.toUpperCase()}
                      </span>
                      <span className="font-medium text-slate-800 dark:text-zinc-200 kb-mono shrink-0">@{ev.username}</span>
                      <span className="text-slate-500 dark:text-zinc-400 kb-mono shrink-0">
                        {ev.namespace}/{ev.resource}
                      </span>
                      {ev.detail && <span className="text-slate-400 dark:text-zinc-500 truncate min-w-0 flex-1">{ev.detail}</span>}
                    </div>
                    <span className="text-slate-400 dark:text-zinc-500 kb-mono text-[11px] whitespace-nowrap shrink-0">
                      {formatTime(ev.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </BorderBeamCard>

        {/* Multi-Cluster Health */}
        <SpotlightCard className="lg:col-span-5 p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 min-w-0 truncate">
                <Server className="w-4 h-4 text-indigo-500 shrink-0" />
                <span className="truncate">{t.overview.clusterHealth}</span>
              </h2>
              <button
                onClick={() => onNavigate('clusters')}
                className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer whitespace-nowrap shrink-0"
              >
                {t.nav.clusters} →
              </button>
            </div>
            <div className="space-y-2.5">
              {visibleClusters.map((c) => (
                <div
                  key={c.id}
                  className="rounded-xl border border-slate-200/80 dark:border-white/10 p-3 bg-slate-50/70 dark:bg-zinc-950/60 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${c.status === 'connected' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                      <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{c.name}</span>
                    </div>
                    <span className="px-2 py-0.5 text-[10px] kb-mono font-semibold rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 uppercase shrink-0">
                      {c.env}
                    </span>
                  </div>
                  <div className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 flex flex-wrap gap-x-3 gap-y-1">
                    <span>{c.k8sVersion || '-'}</span>
                    <span>{c.arch || 'amd64'}</span>
                    {c.defaultStorageClass && <span>SC: {c.defaultStorageClass}</span>}
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span
                      className={`inline-block px-2 py-0.5 text-[11px] kb-mono font-medium rounded-full whitespace-nowrap ${
                        c.poolConfig?.gatewayPlugin
                          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-slate-200/70 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400'
                      }`}
                    >
                      {c.poolConfig?.gatewayPlugin ? c.poolConfig.gatewayPlugin : t.overview.gatewayNone}
                    </span>
                    <span className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500 truncate">
                      *.{c.poolConfig?.baseDomain || 'dev.local'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </SpotlightCard>
      </div>

      <ResourceGovernance clusterId={selectedClusterId} />

      {/* Team & Member Resource Usage */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SpotlightCard className="p-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
            <Users className="w-4 h-4 text-indigo-500" />
            {t.overview.teamRanking}
          </h2>
          {!usage || usage.teams.length === 0 ? (
            <div className="text-xs text-slate-400 dark:text-zinc-500 py-8 text-center">{t.common.empty}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                    <th className="pb-2 font-medium whitespace-nowrap">{t.common.team}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.spacesCount}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.pods}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.cpu}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.memory}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.storage}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                  {usage.teams.map((tm) => (
                    <tr key={tm.teamId} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                      <td className="py-2.5 font-medium text-slate-900 dark:text-zinc-100 whitespace-nowrap">{tm.teamName}</td>
                      <td className="py-2.5 text-slate-600 dark:text-zinc-400 kb-mono text-xs">{tm.spaceCount}</td>
                      <td className="py-2.5 text-slate-600 dark:text-zinc-400 kb-mono text-xs">
                        {tm.usage.runningPods}/{tm.usage.podCount}
                      </td>
                      <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                        {formatCPU(usage.hasLiveMetrics ? tm.usage.cpuActualMilli : tm.usage.cpuRequestMilli)}
                      </td>
                      <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                        {formatBytes(usage.hasLiveMetrics ? tm.usage.memActualBytes : tm.usage.memRequestBytes)}
                      </td>
                      <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                        {formatBytes(tm.usage.storageBytes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SpotlightCard>

        <SpotlightCard className="p-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
            <Cpu className="w-4 h-4 text-cyan-500" />
            {t.overview.memberRanking}
          </h2>
          {!usage || usage.members.length === 0 ? (
            <div className="text-xs text-slate-400 dark:text-zinc-500 py-8 text-center">{t.common.empty}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                    <th className="pb-2 font-medium whitespace-nowrap">{t.common.member}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.common.team}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.workloads}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.cpu}</th>
                    <th className="pb-2 font-medium whitespace-nowrap">{t.overview.storage}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                  {usage.members.slice(0, 10).map((mb) => (
                    <tr key={mb.memberId} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                      <td className="py-2.5 font-medium text-slate-900 dark:text-zinc-100 whitespace-nowrap">
                        {mb.displayName} <span className="text-xs text-slate-400 dark:text-zinc-500 kb-mono">@{mb.username}</span>
                      </td>
                      <td className="py-2.5 text-slate-600 dark:text-zinc-400 whitespace-nowrap text-xs">{mb.teamName}</td>
                      <td className="py-2.5 text-slate-600 dark:text-zinc-400 kb-mono text-xs">{mb.usage.workloadCount}</td>
                      <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                        {formatCPU(usage.hasLiveMetrics ? mb.usage.cpuActualMilli : mb.usage.cpuRequestMilli)}
                      </td>
                      <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                        {formatBytes(mb.usage.storageBytes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SpotlightCard>
      </div>
    </motion.div>
  );
};
