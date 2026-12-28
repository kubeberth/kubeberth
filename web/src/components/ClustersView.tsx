import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Plus,
  RefreshCw,
  Rocket,
  Server,
  Settings,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { api, BootstrapJobStatus, Cluster, ClusterPoolConfig, Plugin, UsageMetrics } from '../api';
import { useI18n } from '../i18n';
import { copyToClipboard } from '../utils';
import { SpotlightCard } from './ui/Primitives';

interface Props {
  clusters: Cluster[];
  plugins: Plugin[];
  onRefreshGlobal: () => void;
}

export const ClustersView: React.FC<Props> = ({ clusters, plugins, onRefreshGlobal }) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const unmatched = plugins.filter(p => p.config?.installMode === 'k8s-manifest' &&
    !clusters.some(c => c.id === p.config?.clusterId));
  const environments: Record<string, string> = { dev: '开发', test: '测试', staging: '预发布', prod: '生产' };
  const envLabel = (env: string) => (zh ? environments[env] || env : env) || (zh ? '未指定' : 'Unspecified');
  const statusLabels: Record<string, string> = { connected: '已连接', disconnected: '已断开', error: '连接异常', pending: '连接中' };
  const gatewayLabels = new Map([
    ['gateway-api', zh ? 'Kubernetes Gateway API（标准）' : 'Kubernetes Gateway API (Standard)'],
    ['envoy-gateway', 'Envoy Gateway (Gateway API)'],
    ['kong', 'Kong Gateway (Gateway API)'],
    ['istio', 'Istio Gateway (Gateway API)'],
    ['traefik', 'Traefik (Gateway API)'],
  ]);

  const [showAddCluster, setShowAddCluster] = useState(false);
  const [clForm, setClForm] = useState({ name: '', env: 'dev', description: '', kubeconfig: '' });

  // v0.3.0 Web UI Cluster Bootstrap Wizard
  const [showBootstrap, setShowBootstrap] = useState(false);
  const [bootForm, setBootForm] = useState({
    mode: 'ssh' as 'local' | 'ssh',
    clusterName: 'dev-k3s',
    env: 'dev',
    sshHost: '',
    sshPort: 22,
    sshUser: 'root',
    sshPassword: '',
    githubReleaseProxy: '',
    gatewayApiSource: '',
    envoyGatewaySource: '',
    chinaMirror: true,
    withEnvoyGateway: false,
    publicHost: '',
  });
  const [bootJob, setBootJob] = useState<BootstrapJobStatus | null>(null);

  useEffect(() => {
    if (!bootJob || bootJob.status !== 'running') return;
    const timer = setInterval(async () => {
      try {
        const next = await api.getClusterBootstrapJob(bootJob.id);
        setBootJob(next);
        if (next.status === 'succeeded') {
          onRefreshGlobal();
        }
      } catch {
        // ignore transient poll error
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [bootJob?.id, bootJob?.status]);

  const handleStartBootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      const job = await api.startClusterBootstrap({
        ...bootForm,
        publicHost: bootForm.publicHost || bootForm.sshHost,
      });
      setBootJob(job);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const [editingCluster, setEditingCluster] = useState<Cluster | null>(null);
  const [poolForm, setPoolForm] = useState<ClusterPoolConfig | null>(null);

  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [clusterUsage, setClusterUsage] = useState<Record<string, { total: UsageMetrics; spaceCount: number }>>({});

  useEffect(() => {
    let cancelled = false;
    if (clusters.length === 0) {
      setClusterUsage({});
      return;
    }
    Promise.all(
      clusters.map(async (c) => {
        try {
          const res = await api.usage(c.id);
          return [c.id, { total: res.total, spaceCount: res.spaces?.length || 0 }] as const;
        } catch {
          return null;
        }
      })
    ).then((pairs) => {
      if (cancelled) return;
      const next: Record<string, { total: UsageMetrics; spaceCount: number }> = {};
      for (const p of pairs) {
        if (p) next[p[0]] = p[1];
      }
      setClusterUsage(next);
    });
    return () => {
      cancelled = true;
    };
  }, [clusters.map((c) => c.id).join(',')]);

  const bootstrapCmd = `sudo kubeberth init-cluster --china-mirror --install-systemd --public-host <SERVER_IP>
sudo kubeberth doctor --kubeconfig /etc/rancher/k3s/k3s.yaml`;

  const openPoolSettings = (c: Cluster) => {
    const policy = c.poolConfig?.approvalPolicy || {
      autoApproveStorageMaxGi: 10,
      autoApproveDevHttpRoute: true,
      defaultLeaseHours: 24,
      requireManualForNonDev: true,
    };
    setEditingCluster(c);
    setPoolForm({
      ...c.poolConfig,
      nodePortStart: c.poolConfig?.nodePortStart || 30100,
      nodePortEnd: c.poolConfig?.nodePortEnd || 30500,
      approvalPolicy: { ...policy },
    });
  };

  const handleAddCluster = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      await api.createCluster(clForm);
      setShowAddCluster(false);
      setClForm({ name: '', env: 'dev', description: '', kubeconfig: '' });
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSavePool = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCluster || !poolForm) return;
    setSaving(true);
    try {
      await api.updateClusterPoolConfig(editingCluster.id, poolForm);
      setEditingCluster(null);
      onRefreshGlobal();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.clusters.title}</h1>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              setErrMsg('');
              setBootJob(null);
              setShowBootstrap(true);
            }}
            className="kb-btn-secondary"
          >
            <Rocket className="w-4 h-4 text-indigo-500" />
            {t.clusters.bootstrapCluster}
          </button>
          <button onClick={() => { setErrMsg(''); setShowAddCluster(true); }} className="kb-btn-primary">
            <Plus className="w-4 h-4" />
            {t.clusters.addCluster}
          </button>
        </div>
      </div>

      {/* Multi-Cluster Cards */}
      <div className={clusters.length > 1 ? 'grid grid-cols-1 md:grid-cols-2 gap-4' : 'grid grid-cols-1'}>
        {clusters.length === 0 && (
          <div className="kb-card p-6 text-center text-sm text-slate-500 dark:text-zinc-400">
            {zh ? '暂无集群。可接入已有集群，或在新主机上安装。' : 'Connect an existing cluster or install one on a new host.'}
          </div>
        )}
        {clusters.map((c) => {
          const pol = c.poolConfig?.approvalPolicy;
          const manual = Boolean(pol?.requireManualForNonDev && c.env?.toLowerCase() !== 'dev');
          const gwConfigured = Boolean(c.poolConfig?.gatewayPlugin && c.poolConfig.gatewayPlugin !== 'none');
          const gwInstalledPlugin = plugins.some(
            (p) => p.config?.clusterId === c.id && /envoy|gateway/i.test(`${p.name} ${p.displayName}`)
          );
          return (
            <SpotlightCard key={c.id} className="kb-cluster-row p-5">
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <span className="w-8 h-8 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 inline-flex items-center justify-center shrink-0">
                        <Server className="w-4 h-4" />
                      </span>
                      <h3 className="font-bold text-base text-slate-900 dark:text-white">{c.name}</h3>
                      <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/20">
                        {zh ? '环境' : 'Env'} · {envLabel(c.env)}
                      </span>
                      {c.hasMetricsServer && (
                        <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200/60 dark:border-cyan-400/20">
                          Metrics Server
                        </span>
                      )}
                    </div>
                    {c.description && (
                      <p className="text-xs text-slate-500 dark:text-zinc-400 pl-10">
                        {zh && /^Auto-registered host Kubernetes cluster$/i.test(c.description.trim())
                          ? '平台自动纳管的当前宿主 Kubernetes 集群'
                          : c.description}
                      </p>
                    )}
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-full font-semibold border ${
                      c.status === 'connected'
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200/70 dark:border-emerald-400/25'
                        : 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-400/25'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${c.status === 'connected' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                    {zh ? statusLabels[c.status] || c.status : c.status}
                  </span>
                </div>

                {c.lastError && (
                  <p className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200/70 dark:border-rose-400/20 rounded-xl px-3 py-2 break-words">
                    {c.lastError}
                  </p>
                )}

                {/* 5-Tile Cluster Control Plane, Live Capacity & Governance Vitals */}
                {(() => {
                  const cu = clusterUsage[c.id];
                  const cpuCores = cu ? Math.round(((cu.total.cpuRequestMilli || cu.total.cpuActualMilli || 0) / 100)) / 10 : 0;
                  const memMi = cu ? Math.round((cu.total.memRequestBytes || cu.total.memActualBytes || 0) / (1024 * 1024)) : 0;
                  return (
                    <div
                      className={
                        clusters.length > 1
                          ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 text-xs'
                          : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs'
                      }
                    >
                      <div className="kb-cluster-tile rounded-xl bg-slate-50/90 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 p-3 space-y-1">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                          {zh ? 'Kubernetes 底座' : 'Kubernetes Runtime'}
                        </div>
                        <div className="font-bold text-sm text-slate-900 dark:text-white kb-mono">
                          {c.k8sVersion || '—'}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono truncate">
                          {zh ? '节点架构' : 'Arch'}: {c.arch || '—'}
                        </div>
                      </div>

                      <div className="kb-cluster-tile rounded-xl bg-indigo-50/55 dark:bg-indigo-500/[0.08] border border-indigo-200/70 dark:border-indigo-400/20 p-3 space-y-1">
                        <div className="text-[11px] font-medium text-indigo-700 dark:text-indigo-300">
                          {zh ? '实时沙箱与实例负载' : 'Live Sandbox Capacity'}
                        </div>
                        <div className="font-bold text-sm text-slate-900 dark:text-white kb-mono">
                          {cu ? `${cu.total.runningPods}/${cu.total.podCount} Pod` : '—'}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-zinc-300 kb-mono truncate">
                          {cu
                            ? zh
                              ? `${cu.spaceCount} 空间 · ${cu.total.workloadCount} 应用 · ${cpuCores}c/${memMi}Mi`
                              : `${cu.spaceCount} spaces · ${cu.total.workloadCount} apps`
                            : zh ? '正在采样实时指标…' : 'Sampling live usage…'}
                        </div>
                      </div>

                      <div className="kb-cluster-tile rounded-xl bg-slate-50/90 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 p-3 space-y-1">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                          {zh ? 'API 地址与默认存储' : 'API & StorageClass'}
                        </div>
                        <div className="font-semibold text-slate-800 dark:text-zinc-100 kb-mono truncate" title={c.apiServerUrl}>
                          {c.apiServerUrl || 'in-cluster'}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono truncate">
                          SC: {c.defaultStorageClass || (zh ? '未检测默认类' : 'No default')}
                        </div>
                      </div>

                      <div className="kb-cluster-tile rounded-xl bg-slate-50/90 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 p-3 space-y-1">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                          {zh ? '南北向网关与端口池' : 'Gateway & Port Pool'}
                        </div>
                        <div
                          className={`font-semibold truncate ${
                            gwConfigured
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : gwInstalledPlugin
                                ? 'text-amber-700 dark:text-amber-300'
                                : 'text-slate-700 dark:text-zinc-200'
                          }`}
                        >
                          {gwConfigured
                            ? (gatewayLabels.get(c.poolConfig.gatewayPlugin) ?? c.poolConfig.gatewayPlugin)
                            : gwInstalledPlugin
                              ? (zh ? '已安装，默认网关未选择' : 'Detected, default unset')
                              : (zh ? '未选择默认网关' : 'No default gateway')}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono truncate">
                          {c.poolConfig?.baseDomain ? `*.${c.poolConfig.baseDomain}` : (zh ? '未配开发域名' : 'No base domain')} · TCP {c.poolConfig?.nodePortStart || 30100}–{c.poolConfig?.nodePortEnd || 30500}
                        </div>
                      </div>

                      <div className="kb-cluster-tile rounded-xl bg-slate-50/90 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 p-3 space-y-1">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                          {zh ? 'AI 三色审批规则' : 'AI Tri-Color Gate'}
                        </div>
                        {!pol ? (
                          <div className="text-slate-500">{zh ? '默认人工核准' : 'Manual review'}</div>
                        ) : manual ? (
                          <div className="font-semibold text-rose-700 dark:text-rose-300">
                            {zh ? '全量人工审批（非开发集群）' : 'Strict manual gate (non-dev)'}
                          </div>
                        ) : (
                          <>
                            <div className="flex flex-wrap items-center gap-1">
                              {pol.autoApproveStorageMaxGi > 0 && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium kb-mono">
                                  PVC ≤{pol.autoApproveStorageMaxGi}Gi
                                </span>
                              )}
                              {pol.autoApproveDevHttpRoute && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium kb-mono">
                                  HTTP {pol.defaultLeaseHours || 24}h
                                </span>
                              )}
                              <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 text-[10px] font-medium">
                                {zh ? '生产人工' : 'Prod manual'}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                              {zh ? 'port-forward 本地自测免审批' : 'Local port-forward exempt'}
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })()}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
                  <button
                    onClick={async () => {
                      await api.refreshCluster(c.id);
                      onRefreshGlobal();
                    }}
                    className="kb-btn-secondary py-1.5 px-2.5 text-xs"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {t.clusters.refreshMeta}
                  </button>
                  <a
                    href={'#/clusters/components?cluster=' + encodeURIComponent(c.id)}
                    className="kb-btn-secondary py-1.5 px-2.5 text-xs"
                  >
                    {zh ? '集群组件与网关' : 'Components & Gateway'}
                  </a>
                  <button onClick={() => openPoolSettings(c)} className="kb-btn-primary py-1.5 px-2.5 text-xs">
                    <Settings className="w-3.5 h-3.5" />
                    {t.clusters.poolSettings}
                  </button>
                  {c.id !== 'host' && (
                    <button
                      aria-label={t.common.delete}
                      onClick={async () => {
                        if (confirm(t.common.confirmDelete)) {
                          await api.deleteCluster(c.id);
                          onRefreshGlobal();
                        }
                      }}
                      className="kb-btn-danger py-1.5 px-2.5 text-xs"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </SpotlightCard>
          );
        })}
      </div>

      {/* Collapsible CLI Bootstrap Reference */}
      <details className="kb-card px-4 py-3 text-xs">
        <summary className="cursor-pointer font-medium text-slate-700 dark:text-zinc-200 flex items-center gap-2 select-none">
          <Terminal className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          <span>{zh ? '命令行安装新集群参考（K3s + Gateway API）' : 'CLI cluster bootstrap command reference'}</span>
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0 ml-auto" />
        </summary>
        <div className="mt-2.5 flex items-center justify-between gap-3 bg-slate-900 dark:bg-zinc-950 text-slate-100 rounded-xl px-3.5 py-2.5 border border-slate-800 dark:border-white/10">
          <pre className="kb-mono text-[11px] leading-relaxed overflow-x-auto whitespace-pre text-cyan-200">{bootstrapCmd}</pre>
          <button
            type="button"
            onClick={async () => {
              await copyToClipboard(bootstrapCmd);
              setCopiedCmd(true);
              setTimeout(() => setCopiedCmd(false), 1800);
            }}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-medium text-white inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
          >
            {copiedCmd ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedCmd ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}
          </button>
        </div>
      </details>

      {unmatched.length > 0 && (
        <details className="kb-card p-4 text-sm">
          <summary className="cursor-pointer">{zh ? '未关联到可用集群的组件记录' : 'Component records without an available cluster'} ({unmatched.length})</summary>
          {unmatched.map(p => <p className="mt-2 break-all" key={p.id}>
            {p.displayName} · {p.config?.clusterId || (zh ? '未知集群' : 'Unknown cluster')} · {zh ? '只读' : 'Read only'}
          </p>)}
        </details>
      )}

      {/* Simplified Cluster Access & AI Approval Policy Modal */}
      {editingCluster && poolForm && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSavePool} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl p-5 space-y-4 max-h-[90vh] overflow-y-auto shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  {zh ? '集群策略与访问设置' : 'Cluster Access & Policy'} — {editingCluster.name}
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {zh ? '配置对外访问地址与 AI 审批边界；网关安装请前往「管理网关与集群组件」。' : 'Configure external entry and AI approval boundaries. Install gateways under Cluster Components.'}
                </p>
              </div>
              <button aria-label={t.common.close} type="button" onClick={() => setEditingCluster(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Section 1: Essential Access Entry (only 2 everyday fields) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '对外访问 IP / 域名' : 'Public IP or host'}</label>
                <input value={poolForm.publicHost} onChange={(e) => setPoolForm({ ...poolForm, publicHost: e.target.value })} className="kb-input kb-mono" placeholder="203.0.113.10" />
              </div>
              <div>
                <label className="kb-label">{zh ? '开发基础域名' : 'Dev base domain'}</label>
                <input value={poolForm.baseDomain} onChange={(e) => setPoolForm({ ...poolForm, baseDomain: e.target.value })} className="kb-input kb-mono" placeholder="dev.local" />
              </div>
            </div>

            {/* Section 2: Balanced AI Governance & Approval Policy */}
            <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-400/20 bg-indigo-50/40 dark:bg-indigo-500/5 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-indigo-800 dark:text-indigo-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4" />
                  {zh ? 'AI 操作与审批策略' : 'AI Operations & Approval Policy'}
                </div>
                <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {zh ? '本地自测默认支持 port-forward 免审批' : 'Local port-forward self-testing is exempt'}
                </span>
              </div>

              <label className="flex items-start gap-2 text-xs text-slate-800 dark:text-zinc-200 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={poolForm.approvalPolicy?.requireManualForNonDev ?? true}
                  onChange={(e) =>
                    setPoolForm({
                      ...poolForm,
                      approvalPolicy: {
                        ...poolForm.approvalPolicy,
                        requireManualForNonDev: e.target.checked,
                      },
                    })
                  }
                />
                <span>{zh ? '非开发集群（测试 / 预发布 / 生产）所有发布、暴露与资源申请必须人工审批' : 'Require manual approval for all releases, exposure, and resource requests on non-dev clusters'}</span>
              </label>

              <div className="pt-2 border-t border-indigo-200/50 dark:border-white/10 space-y-2.5 text-xs text-slate-700 dark:text-zinc-300">
                <div className="font-medium text-slate-800 dark:text-zinc-200">
                  {zh ? '开发集群中可自动放行的低风险项（其余均转人工审批）：' : 'Low-risk auto-approvals on dev clusters (everything else requires review):'}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={poolForm.approvalPolicy?.autoApproveDevHttpRoute ?? true}
                      onChange={(e) =>
                        setPoolForm({
                          ...poolForm,
                          approvalPolicy: {
                            ...poolForm.approvalPolicy,
                            autoApproveDevHttpRoute: e.target.checked,
                          },
                        })
                      }
                    />
                    <span>{zh ? '开发域名下的 HTTP 预览路由' : 'Dev HTTP preview routes'}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-400">
                    <span>{zh ? '临时有效期' : 'Lease TTL'}</span>
                    <input
                      type="number"
                      min={1}
                      max={720}
                      value={poolForm.approvalPolicy?.defaultLeaseHours ?? 24}
                      onChange={(e) =>
                        setPoolForm({
                          ...poolForm,
                          approvalPolicy: {
                            ...poolForm.approvalPolicy,
                            defaultLeaseHours: Number(e.target.value) || 24,
                          },
                        })
                      }
                      className="w-16 px-2 py-1 text-xs kb-mono rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/10"
                    />
                    <span>{zh ? '小时' : 'h'}</span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{zh ? '配额内小额持久化存储（PVC，填 0 则全部人工审批）' : 'Small persistent volumes within quota (0 = always review)'}</span>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-400">
                    <span>≤</span>
                    <input
                      type="number"
                      min={0}
                      max={500}
                      value={poolForm.approvalPolicy?.autoApproveStorageMaxGi ?? 10}
                      onChange={(e) =>
                        setPoolForm({
                          ...poolForm,
                          approvalPolicy: {
                            ...poolForm.approvalPolicy,
                            autoApproveStorageMaxGi: Number(e.target.value) || 0,
                          },
                        })
                      }
                      className="w-16 px-2 py-1 text-xs kb-mono rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/10"
                    />
                    <span>GiB</span>
                  </label>
                </div>

                <label className="flex items-center gap-2 cursor-pointer text-amber-800 dark:text-amber-200 pt-1">
                  <input
                    type="checkbox"
                    checked={poolForm.allowEmergencyNodePort}
                    onChange={(e) => setPoolForm({ ...poolForm, allowEmergencyNodePort: e.target.checked })}
                  />
                  <span>{zh ? '无网关时允许申请节点端口（NodePort，需审批）' : 'Allow emergency NodePort requests when no gateway is configured'}</span>
                </label>
              </div>
            </div>

            {/* Section 3: Collapsible Advanced Settings (hidden by default so 95% of users never see noise) */}
            <details className="rounded-xl border border-slate-200/80 dark:border-white/10 p-3.5 text-xs space-y-3">
              <summary className="cursor-pointer font-medium text-slate-700 dark:text-zinc-300">
                {zh ? '高级设置（网关对象、端口段与容器默认配额 — 一般无需修改）' : 'Advanced settings (gateway object, port range & default container limits)'}
              </summary>

              <div className="pt-2 space-y-3">
                <div>
                  <label className="kb-label">{t.clusters.activeGateway}</label>
                  <select
                    value={poolForm.gatewayPlugin}
                    onChange={(e) => setPoolForm({ ...poolForm, gatewayPlugin: e.target.value, routeProvider: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">{t.clusters.noGateway}</option>
                    <option value="gateway-api">Kubernetes Gateway API (HTTPRoute v1 + TCPRoute v1alpha2)</option>
                    <option value="envoy-gateway">Envoy Gateway (Gateway API)</option>
                    <option value="kong">Kong Gateway (Gateway API)</option>
                    <option value="istio">Istio Gateway (Gateway API)</option>
                    <option value="traefik">Traefik (Gateway API)</option>
                  </select>
                </div>

                {poolForm.gatewayPlugin && poolForm.gatewayPlugin !== 'none' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="kb-label">{zh ? '网关名称' : 'Gateway name'}</label>
                      <input value={poolForm.gatewayName || ''} onChange={(e) => setPoolForm({ ...poolForm, gatewayName: e.target.value })} className="kb-input kb-mono" placeholder="kubeberth-gateway" />
                    </div>
                    <div>
                      <label className="kb-label">{zh ? '网关命名空间' : 'Gateway namespace'}</label>
                      <input value={poolForm.gatewayNamespace || ''} onChange={(e) => setPoolForm({ ...poolForm, gatewayNamespace: e.target.value })} className="kb-input kb-mono" placeholder="kubeberth-system" />
                    </div>
                    <div>
                      <label className="kb-label">{zh ? 'HTTP 端口' : 'HTTP port'}</label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={poolForm.gatewayHttpPort || 80}
                        onChange={(e) => setPoolForm({ ...poolForm, gatewayHttpPort: Number(e.target.value) || 80 })}
                        className="kb-input kb-mono"
                        placeholder="80"
                      />
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">{zh ? 'TCP / NodePort 起始端口' : 'Port range start'}</label>
                    <input
                      type="number"
                      min={30000}
                      max={32767}
                      value={poolForm.nodePortStart || 30100}
                      onChange={(e) => setPoolForm({ ...poolForm, nodePortStart: Number(e.target.value) || 30100 })}
                      className="kb-input kb-mono"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? 'TCP / NodePort 结束端口' : 'Port range end'}</label>
                    <input
                      type="number"
                      min={30000}
                      max={32767}
                      value={poolForm.nodePortEnd || 30500}
                      onChange={(e) => setPoolForm({ ...poolForm, nodePortEnd: Number(e.target.value) || 30500 })}
                      className="kb-input kb-mono"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{t.clusters.defaultCpu}</label>
                    <input value={poolForm.defaultContainerCpu} onChange={(e) => setPoolForm({ ...poolForm, defaultContainerCpu: e.target.value })} className="kb-input kb-mono" placeholder="500m" />
                  </div>
                  <div>
                    <label className="kb-label">{t.clusters.defaultMem}</label>
                    <input value={poolForm.defaultContainerMemory} onChange={(e) => setPoolForm({ ...poolForm, defaultContainerMemory: e.target.value })} className="kb-input kb-mono" placeholder="512Mi" />
                  </div>
                </div>
              </div>
            </details>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditingCluster(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}

      {/* Web UI Cluster Bootstrap Wizard Modal (v0.3.0) */}
      {showBootstrap && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-2xl p-5 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Rocket className="w-4 h-4 text-indigo-500" />
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.clusters.bootstrapCluster}</h3>
              </div>
              <button type="button" onClick={() => setShowBootstrap(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2.5">{errMsg}</div>}

            {!bootJob ? (
              <form onSubmit={handleStartBootstrap} className="space-y-3.5">
                <details className="text-xs text-slate-600 dark:text-zinc-300 space-y-2">
                  <summary className="cursor-pointer font-medium">
                    <Terminal className="inline w-4 h-4 text-indigo-500 mx-1" />
                    {zh ? '在新主机上用命令行安装' : 'Install on a new host from the command line'}
                  </summary>
                  <p>{zh
                    ? '在全新的 Ubuntu 或 CentOS 主机上，将 kubeberth 放入 /usr/local/bin/。替换示例中的服务器地址后，运行命令安装 k3s（如需对外访问，可加 --with-envoy-gateway，或稍后接入已有网关）。可在初始化命令中加入 --dry-run 预览。'
                    : 'On a fresh Ubuntu or CentOS host, place kubeberth in /usr/local/bin/. Replace the server address to install k3s (add --with-envoy-gateway if you need external access now, or connect an existing gateway later). Add --dry-run to preview changes.'}</p>
                  <pre className="p-3 rounded-xl bg-slate-950 text-zinc-200 text-xs kb-mono overflow-x-auto">{bootstrapCmd}</pre>
                  <button
                    type="button"
                    onClick={async () => {
                      if (await copyToClipboard(bootstrapCmd)) {
                        setCopiedCmd(true);
                        setTimeout(() => setCopiedCmd(false), 2000);
                      }
                    }}
                    className="kb-btn-secondary py-1 px-2.5 text-xs"
                  >
                    {copiedCmd ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedCmd ? t.common.copied : t.common.copy}
                  </button>
                </details>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '安装方式' : 'Deployment method'}</label>
                    <select
                      value={bootForm.mode}
                      onChange={(e) => setBootForm({ ...bootForm, mode: e.target.value as 'local' | 'ssh' })}
                      className="kb-input"
                    >
                      <option value="ssh">{zh ? '远程 Linux 主机（SSH）' : 'Remote Linux host (SSH)'}</option>
                      <option value="local">{zh ? '本机安装（Linux）' : 'Local Linux host'}</option>
                    </select>
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '集群环境' : 'Environment'}</label>
                    <select
                      value={bootForm.env}
                      onChange={(e) => {
                        const nextEnv = e.target.value;
                        const isAutoName = /^(dev|test|staging|prod)-k3s$/.test(bootForm.clusterName);
                        setBootForm({
                          ...bootForm,
                          env: nextEnv,
                          clusterName: isAutoName ? `${nextEnv}-k3s` : bootForm.clusterName,
                        });
                      }}
                      className="kb-input"
                    >
                      <option value="dev">{envLabel('dev')}</option>
                      <option value="test">{envLabel('test')}</option>
                      <option value="staging">{envLabel('staging')}</option>
                      <option value="prod">{envLabel('prod')}</option>
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '集群名称 *' : 'Cluster name *'}</label>
                    <input required value={bootForm.clusterName} onChange={(e) => setBootForm({ ...bootForm, clusterName: e.target.value })} className="kb-input" />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '服务器公网 IP 或域名（用于自动生成访问域名）' : 'Public IP or domain (auto test routes)'}</label>
                    <input placeholder="203.0.113.10" value={bootForm.publicHost} onChange={(e) => setBootForm({ ...bootForm, publicHost: e.target.value })} className="kb-input kb-mono" />
                  </div>
                </div>
                {bootForm.mode === 'ssh' && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200 dark:border-white/10">
                    <div className="sm:col-span-2">
                      <label className="kb-label">{zh ? 'SSH 主机 *' : 'SSH host *'}</label>
                      <input required placeholder="203.0.113.10" value={bootForm.sshHost} onChange={(e) => setBootForm({ ...bootForm, sshHost: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{zh ? '端口' : 'Port'}</label>
                      <input type="number" value={bootForm.sshPort} onChange={(e) => setBootForm({ ...bootForm, sshPort: Number(e.target.value) })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">{zh ? '用户名' : 'User'}</label>
                      <input value={bootForm.sshUser} onChange={(e) => setBootForm({ ...bootForm, sshUser: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div className="col-span-2 sm:col-span-4">
                      <label className="kb-label">{zh ? 'SSH 密码' : 'SSH password'}</label>
                      <input type="password" required value={bootForm.sshPassword} onChange={(e) => setBootForm({ ...bootForm, sshPassword: e.target.value })} className="kb-input" />
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap gap-4 text-xs text-slate-700 dark:text-zinc-300">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={bootForm.chinaMirror} onChange={(e) => setBootForm({ ...bootForm, chinaMirror: e.target.checked })} />
                    {lang === 'zh' ? '启用国内镜像加速（推荐国内服务器勾选）' : 'China image & k3s mirrors'}
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={bootForm.withEnvoyGateway} onChange={(e) => setBootForm({ ...bootForm, withEnvoyGateway: e.target.checked })} />
                    {zh
                      ? '一并安装 Envoy Gateway（可选，对外访问时需要；也可稍后接入已有网关）'
                      : 'Install Envoy Gateway (optional, needed for external access; you can connect an existing gateway later)'}
                  </label>
                </div>
                <details className="min-w-0 rounded-xl border border-slate-200 dark:border-white/10 p-3">
                  <summary className="cursor-pointer text-xs font-semibold text-slate-700 dark:text-zinc-200">
                    {lang === 'zh' ? '高级选项：内网离线 / 自定义代理安装源（选填，普通体验无需展开）' : 'Advanced: custom proxy or offline manifest sources (optional)'}
                  </summary>
                  <div className="space-y-3 mt-3">
                  {([
                    ['githubReleaseProxy', lang === 'zh' ? 'GitHub 发行资源代理前缀' : 'GitHub release proxy prefix', 'https://proxy.example.com'],
                    ['gatewayApiSource', lang === 'zh' ? 'Gateway API 文件来源' : 'Gateway API manifest source', '/opt/kubeberth/experimental-install.yaml'],
                    ['envoyGatewaySource', lang === 'zh' ? 'Envoy Gateway 文件来源' : 'Envoy Gateway manifest source', '/opt/kubeberth/envoy-install.yaml'],
                  ] as const).map(([key, label, placeholder]) => (
                    <label key={key} className="block min-w-0">
                      <span className="kb-label">{label}</span>
                      <input value={bootForm[key]} onChange={e => setBootForm({ ...bootForm, [key]: e.target.value })} placeholder={placeholder} className="kb-input kb-mono w-full min-w-0" autoComplete="off" spellCheck={false} />
                    </label>
                  ))}
                  <p className="text-xs text-slate-500 dark:text-zinc-400 break-words">{lang === 'zh'
                    ? '仅在受限内网或离线部署时填写。留空则直连官方源；单项来源可填内网 HTTP(S) 地址或目标机绝对路径。'
                    : 'Only needed in air-gapped or proxied networks. Leave blank to use default official sources.'}</p>
                  </div>
                </details>
                <div className="flex justify-end gap-2 pt-2">
                  <button type="button" onClick={() => setShowBootstrap(false)} className="kb-btn-secondary">{t.common.cancel}</button>
                  <button type="submit" disabled={saving} className="kb-btn-primary">
                    <Rocket className="w-4 h-4" />
                    {zh ? '开始安装并接入集群' : 'Install and connect cluster'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-900 dark:text-white">{bootJob.step}</span>
                  <span
                    className={`px-2 py-0.5 rounded-full font-semibold uppercase ${
                      bootJob.status === 'succeeded'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                        : bootJob.status === 'failed'
                        ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                        : 'bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300'
                    }`}
                  >
                    {zh ? { running: '安装中', succeeded: '安装成功', failed: '安装失败' }[bootJob.status] : bootJob.status}
                  </span>
                </div>
                <pre className="text-[11px] kb-mono bg-slate-950 text-emerald-300 p-3.5 rounded-xl overflow-auto max-h-80 leading-relaxed">
                  {(bootJob.logs || []).join('\n')}
                </pre>
                <div className="flex justify-end">
                  <button type="button" onClick={() => setShowBootstrap(false)} className="kb-btn-primary">
                    {t.common.close}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Connect New Cluster Modal */}
      {showAddCluster && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleAddCluster} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.clusters.addCluster}</h3>
              <button aria-label={t.common.close} type="button" onClick={() => setShowAddCluster(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2.5">{errMsg}</div>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '集群名称' : 'Cluster name'}</label>
                <input required value={clForm.name} onChange={(e) => setClForm({ ...clForm, name: e.target.value })} className="kb-input" placeholder="staging-k8s" />
              </div>
              <div>
                <label className="kb-label">{zh ? '集群环境' : 'Environment'}</label>
                <select value={clForm.env} onChange={(e) => setClForm({ ...clForm, env: e.target.value })} className="kb-input">
                  <option value="dev">{envLabel('dev')}</option>
                  <option value="test">{envLabel('test')}</option>
                  <option value="staging">{envLabel('staging')}</option>
                  <option value="prod">{envLabel('prod')}</option>
                </select>
              </div>
            </div>
            <div>
              <label className="kb-label">{zh ? '集群连接配置（kubeconfig YAML）' : 'Kubeconfig YAML'}</label>
              <textarea required rows={6} value={clForm.kubeconfig} onChange={(e) => setClForm({ ...clForm, kubeconfig: e.target.value })} className="kb-input kb-mono text-xs" placeholder="apiVersion: v1..." />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowAddCluster(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
