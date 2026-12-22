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
import { api, BootstrapJobStatus, Cluster, ClusterPoolConfig, Plugin } from '../api';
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
    ['traefik', 'Traefik / APISIX (Gateway API)'],
  ]);

  const [showAddCluster, setShowAddCluster] = useState(false);
  const [clForm, setClForm] = useState({ name: '', env: 'dev', description: '', kubeconfig: '' });

  // v0.3.0 Web UI Cluster Bootstrap Wizard
  const [showBootstrap, setShowBootstrap] = useState(false);
  const [bootForm, setBootForm] = useState({
    mode: 'ssh' as 'local' | 'ssh',
    clusterName: 'prod-k3s',
    env: 'dev',
    sshHost: '',
    sshPort: 22,
    sshUser: 'root',
    sshPassword: '',
    githubReleaseProxy: '',
    gatewayApiSource: '',
    envoyGatewaySource: '',
    chinaMirror: true,
    withEnvoyGateway: true,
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

  const bootstrapCmd = `sudo kubeberth init-cluster --china-mirror --with-envoy-gateway --install-systemd --public-host <SERVER_IP>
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
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.clusters.title}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.clusters.subtitle}</p>
        </div>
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
          const manual = pol?.requireManualForNonDev && c.env?.toLowerCase() !== 'dev';
          return (
            <SpotlightCard key={c.id} className="kb-cluster-row p-5">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <Server className="w-4 h-4 text-indigo-500" />
                      <h3 className="font-semibold text-base text-slate-900 dark:text-white">{c.name}</h3>
                      <span className="px-2 py-0.5 text-[10px] kb-mono font-semibold rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 uppercase">
                        {zh ? '集群环境' : 'Environment'} · {envLabel(c.env)}
                      </span>
                    </div>
                  </div>
                  <span
                    className={`px-2 py-0.5 text-[11px] rounded-full font-medium ${
                      c.status === 'connected'
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {zh ? statusLabels[c.status] || c.status : c.status}
                  </span>
                </div>

                {c.lastError && <p className="text-sm text-rose-700 dark:text-rose-300 break-words">{c.lastError}</p>}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm text-slate-700 dark:text-zinc-300 bg-slate-50/80 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 rounded-xl p-3">
                  <div className="space-y-1">
                    <h4 className="font-semibold">{zh ? '网关' : 'Gateway'}</h4>
                    <p>{c.poolConfig?.gatewayPlugin && c.poolConfig.gatewayPlugin!=='none'
                      ? `${zh ? '已选用适配器' : 'Selected adapter'} · ${gatewayLabels.get(c.poolConfig.gatewayPlugin) ?? c.poolConfig.gatewayPlugin}`
                      : zh ? '未选用网关适配器' : 'No gateway adapter selected'}</p>
                    <a href={'#/clusters/components?cluster='+encodeURIComponent(c.id)} className="kb-text-link">
                      {zh?'管理网关与集群组件':'Manage gateway and cluster components'} →
                    </a>
                  </div>
                  <div className="space-y-1">
                    <h4 className="font-semibold">{zh ? 'AI 审批策略' : 'AI approval policy'}</h4>
                    {!pol ? (
                      <p>{zh ? '暂无规则信息' : 'No policy information available'}</p>
                    ) : manual ? (
                      <p>{zh ? '非开发集群：生产发布、对外访问与资源申请均需人工审批。' : 'Non-dev cluster: releases, exposure, and resource requests all require manual approval.'}</p>
                    ) : (
                      <>
                        <p>{zh ? '生产与高危变更需人工审批；本地自测支持 port-forward 免审批。' : 'Production & high-risk changes require approval; local port-forward self-testing is allowed.'}</p>
                        <p className="text-xs text-slate-500 dark:text-zinc-400">
                          {zh ? '开发自动放行：' : 'Dev auto-approve: '}
                          {[
                            pol.autoApproveDevHttpRoute
                              ? zh ? `开发路由（临时 ${pol.defaultLeaseHours || 24}h）` : `dev HTTP routes (${pol.defaultLeaseHours || 24}h TTL)`
                              : '',
                            pol.autoApproveStorageMaxGi > 0
                              ? zh ? `小额存储 ≤ ${pol.autoApproveStorageMaxGi} GiB` : `storage ≤ ${pol.autoApproveStorageMaxGi} GiB`
                              : '',
                          ].filter(Boolean).join(' · ') || (zh ? '无（全部人工审批）' : 'None (manual approval for all)')}
                        </p>
                      </>
                    )}
                  </div>
                </div>
                <details className="text-xs text-slate-600 dark:text-zinc-400">
                  <summary className="cursor-pointer font-medium">{zh ? '连接与资源详情' : 'Connection and resource details'}</summary>
                  <dl className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2 break-all">
                    {[
                      [zh ? '接口地址' : 'API server', c.apiServerUrl],
                      [zh ? 'Kubernetes 版本' : 'Kubernetes version', c.k8sVersion],
                      [zh ? '架构' : 'Architecture', c.arch],
                      [zh ? '默认存储类型' : 'Default storage class', c.defaultStorageClass],
                      [zh ? '基础域名' : 'Base domain', c.poolConfig?.baseDomain],
                      [zh ? 'TCP 端口池' : 'TCP port pool', `${c.poolConfig?.nodePortStart || 30100}–${c.poolConfig?.nodePortEnd || 30500}`],
                    ].map(([label, value]) => (
                      <div key={label}>
                        <dt className="inline">{label} </dt>
                        <dd className="inline text-slate-800 dark:text-zinc-100 kb-mono">{value || '—'}</dd>
                      </div>
                    ))}
                  </dl>
                </details>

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
                    <option value="traefik">Traefik / APISIX (Gateway API)</option>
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
                    ? '在全新的 Ubuntu 或 CentOS 主机上，将 kubeberth 放入 /usr/local/bin/。替换示例中的服务器地址后，运行命令安装 k3s、Gateway API 和 Envoy Gateway。可在初始化命令中加入 --dry-run 预览。'
                    : 'On a fresh Ubuntu or CentOS host, place kubeberth in /usr/local/bin/. Replace the server address to install k3s, Gateway API and Envoy Gateway. Add --dry-run to the initialization command to preview changes.'}</p>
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
                    <select value={bootForm.env} onChange={(e) => setBootForm({ ...bootForm, env: e.target.value })} className="kb-input">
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
                    <label className="kb-label">{zh ? '公网 IP 或域名（生成 nip.io 路由）' : 'Public IP or domain (nip.io routes)'}</label>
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
                    {lang === 'zh' ? '国内镜像与 k3s 源（不代理 GitHub 文件）' : 'China image & k3s mirrors (no GitHub file proxy)'}
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={bootForm.withEnvoyGateway} onChange={(e) => setBootForm({ ...bootForm, withEnvoyGateway: e.target.checked })} />
                    {lang === 'zh' ? '安装 Gateway API CRDs 与 Envoy Gateway (eg)' : 'Install Gateway API CRDs & Envoy Gateway (eg)'}
                  </label>
                </div>
                <fieldset className="min-w-0 space-y-3 rounded-xl border border-slate-200 dark:border-white/10 p-3">
                  <legend className="px-1 text-xs font-semibold text-slate-800 dark:text-zinc-200">{lang === 'zh' ? '可信安装文件来源（可选）' : 'Trusted manifest sources (optional)'}</legend>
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
                  <p className="text-xs text-slate-600 dark:text-zinc-300 break-words">{lang === 'zh'
                    ? '代理前缀后追加完整 GitHub URL；单项来源优先，可填内网 HTTP(S) URL 或目标服务器绝对路径（SSH 模式在远端读取）。留空直连 GitHub，不自动切换第三方代理。仅使用管理员信任的清单；URL 禁止凭据、查询参数和片段。'
                    : 'The proxy prefixes the full GitHub URL. Explicit sources override it: use an internal HTTP(S) URL or absolute target-host path (remote host for SSH). Empty means direct GitHub, with no third-party fallback. Use only administrator-trusted manifests; URLs must have no credentials, query or fragment.'}</p>
                  <p className="text-xs text-slate-600 dark:text-zinc-300">{lang === 'zh'
                    ? '连接超时 15 秒，单次下载最多 180 秒。失败即停止；请检查可信代理，或手动复制文件到目标机后重试。国内镜像不替代文件代理，已有集群与镜像配置保持不变；不兼容的既有 Gateway CRD 须由管理员手动处理。'
                    : 'Connect timeout: 15s; download limit: 180s. Failure stops bootstrap: check your trusted proxy or copy files to the target and retry. Image mirrors do not proxy files. Existing cluster/registry settings are preserved; incompatible existing Gateway CRDs require manual administrator action.'}</p>
                </fieldset>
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
