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
import { api, BootstrapJobStatus, Cluster, ClusterPoolConfig } from '../api';
import { useI18n } from '../i18n';
import { copyToClipboard } from '../utils';
import { SpotlightCard } from './ui/Primitives';

interface Props {
  clusters: Cluster[];
  onRefreshGlobal: () => void;
}

export const ClustersView: React.FC<Props> = ({ clusters, onRefreshGlobal }) => {
  const { t, lang } = useI18n();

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
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {clusters.map((c) => {
          const pol = c.poolConfig?.approvalPolicy;
          return (
            <SpotlightCard key={c.id} className="p-4">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <Server className="w-4 h-4 text-indigo-500" />
                      <h3 className="font-semibold text-base text-slate-900 dark:text-white">{c.name}</h3>
                      <span className="px-2 py-0.5 text-[10px] kb-mono font-semibold rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 uppercase">
                        {c.env}
                      </span>
                    </div>
                    <div className="text-xs text-slate-500 dark:text-zinc-400 kb-mono mt-1">{c.apiServerUrl}</div>
                  </div>
                  <span
                    className={`px-2 py-0.5 text-[11px] rounded-full font-medium ${
                      c.status === 'connected'
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {c.status}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs text-slate-600 dark:text-zinc-400 bg-slate-50/80 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 rounded-xl p-3">
                  <div>K8s: <strong className="text-slate-800 dark:text-zinc-100 kb-mono">{c.k8sVersion || '-'}</strong></div>
                  <div>Arch: <strong className="text-slate-800 dark:text-zinc-100 kb-mono">{c.arch || 'amd64'}</strong></div>
                  <div>SC: <strong className="text-slate-800 dark:text-zinc-100 kb-mono">{c.defaultStorageClass || '-'}</strong></div>
                  <div>Gateway: <strong className="text-slate-800 dark:text-zinc-100 kb-mono">{c.poolConfig?.gatewayPlugin || 'None'}</strong></div>
                  <div>Domain: <strong className="text-slate-800 dark:text-zinc-100 kb-mono">*.{c.poolConfig?.baseDomain || 'dev.local'}</strong></div>
                  <div>TCP Pool: <strong className="text-slate-800 dark:text-zinc-100 kb-mono">{c.poolConfig?.nodePortStart || 30100}-{c.poolConfig?.nodePortEnd || 30500}</strong></div>
                  <div>Green Auto: <strong className="text-emerald-600 dark:text-emerald-400 kb-mono">≤{pol?.autoApproveStorageMaxGi ?? 10}Gi</strong></div>
                  <div>Yellow Lease: <strong className="text-amber-600 dark:text-amber-400 kb-mono">{pol?.defaultLeaseHours ?? 24}h</strong></div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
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

      {/* Clean-Host Single-Binary Bootstrap Guide */}
      <div className="kb-card p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-indigo-500" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              干净裸机一键部署 K8s + Gateway API + Envoy Gateway 指南
            </h2>
          </div>
          <button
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
        </div>
        <p className="text-xs text-slate-500 dark:text-zinc-400">
          在全新 Ubuntu/CentOS 裸机上，仅需将单个 <code className="kb-mono">kubeberth</code> 二进制放到 <code className="kb-mono">/usr/local/bin/kubeberth</code>，执行下方命令即可自动完成国内镜像加速、轻量 k3s、Gateway API v1.2.1 实验版 CRD、Envoy Gateway 真实数据面与 systemd 守护安装（可加 <code className="kb-mono">--dry-run</code> 先预览）。
        </p>
        <pre className="p-3.5 rounded-xl bg-slate-950 text-zinc-200 text-xs kb-mono overflow-x-auto border border-white/10">
          {bootstrapCmd}
        </pre>
      </div>

      {/* Pool, Gateway API & Tri-Color Approval Policy Modal */}
      {editingCluster && poolForm && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSavePool} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl p-5 space-y-4 max-h-[90vh] overflow-y-auto shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {t.clusters.poolModalTitle} — {editingCluster.name}
              </h3>
              <button aria-label={t.common.close} type="button" onClick={() => setEditingCluster(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div>
              <label className="kb-label">{t.clusters.activeGateway}</label>
              <select
                value={poolForm.gatewayPlugin}
                onChange={(e) => setPoolForm({ ...poolForm, gatewayPlugin: e.target.value, routeProvider: e.target.value })}
                className="kb-input"
              >
                <option value="">{t.clusters.noGateway}</option>
                <option value="gateway-api">Kubernetes Gateway API (Standard HTTPRoute v1 + TCPRoute v1alpha2)</option>
                <option value="envoy-gateway">Envoy Gateway (Gateway API)</option>
                <option value="kong">Kong Gateway (Gateway API)</option>
                <option value="istio">Istio Gateway (Gateway API)</option>
                <option value="traefik">Traefik / APISIX (Gateway API)</option>
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">Gateway Name</label>
                <input value={poolForm.gatewayName || ''} onChange={(e) => setPoolForm({ ...poolForm, gatewayName: e.target.value })} className="kb-input kb-mono" placeholder="kubeberth-gateway" />
              </div>
              <div>
                <label className="kb-label">Gateway Namespace</label>
                <input value={poolForm.gatewayNamespace || ''} onChange={(e) => setPoolForm({ ...poolForm, gatewayNamespace: e.target.value })} className="kb-input kb-mono" placeholder="kubeberth-system" />
              </div>
              <div>
                <label className="kb-label">Gateway HTTP Port (非80可填 8081)</label>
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
              <div>
                <label className="kb-label">{t.clusters.baseDomain}</label>
                <input value={poolForm.baseDomain} onChange={(e) => setPoolForm({ ...poolForm, baseDomain: e.target.value })} className="kb-input kb-mono" placeholder="dev.local" />
              </div>
              <div>
                <label className="kb-label">{t.clusters.publicHost}</label>
                <input value={poolForm.publicHost} onChange={(e) => setPoolForm({ ...poolForm, publicHost: e.target.value })} className="kb-input kb-mono" placeholder="203.0.113.10" />
              </div>
              <div>
                <label className="kb-label">TCP / NodePort Pool Start</label>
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
                <label className="kb-label">TCP / NodePort Pool End</label>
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

            {/* Tri-Color Approval Policy Editor */}
            <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-400/20 bg-indigo-50/40 dark:bg-indigo-500/5 p-3.5 space-y-3">
              <div className="text-xs font-semibold text-indigo-800 dark:text-indigo-300 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4" />
                {t.clusters.policyTitle}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="kb-label">{t.clusters.policyStorageGi}</label>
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
                    className="kb-input kb-mono"
                  />
                </div>
                <div>
                  <label className="kb-label">{t.clusters.policyLeaseHours}</label>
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
                    className="kb-input kb-mono"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer">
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
                {t.clusters.policyDevHttp}
              </label>
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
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
                {t.clusters.policyNonDev}
              </label>
            </div>

            <label className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200 bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200/80 dark:border-amber-400/20 rounded-xl p-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={poolForm.allowEmergencyNodePort}
                onChange={(e) => setPoolForm({ ...poolForm, allowEmergencyNodePort: e.target.checked })}
              />
              {t.clusters.emergencyNodePort}
            </label>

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
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">部署方式 / Mode</label>
                    <select
                      value={bootForm.mode}
                      onChange={(e) => setBootForm({ ...bootForm, mode: e.target.value as 'local' | 'ssh' })}
                      className="kb-input"
                    >
                      <option value="ssh">远程 Linux 裸机 (SSH)</option>
                      <option value="local">本机初始化 (Local Linux Host)</option>
                    </select>
                  </div>
                  <div>
                    <label className="kb-label">环境 / Env</label>
                    <select value={bootForm.env} onChange={(e) => setBootForm({ ...bootForm, env: e.target.value })} className="kb-input">
                      <option value="dev">dev</option>
                      <option value="test">test</option>
                      <option value="staging">staging</option>
                      <option value="prod">prod</option>
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">集群名称 / Cluster Name *</label>
                    <input required value={bootForm.clusterName} onChange={(e) => setBootForm({ ...bootForm, clusterName: e.target.value })} className="kb-input" />
                  </div>
                  <div>
                    <label className="kb-label">公网 IP / 域名 (生成 nip.io 路由)</label>
                    <input placeholder="203.0.113.10" value={bootForm.publicHost} onChange={(e) => setBootForm({ ...bootForm, publicHost: e.target.value })} className="kb-input kb-mono" />
                  </div>
                </div>
                {bootForm.mode === 'ssh' && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200 dark:border-white/10">
                    <div className="sm:col-span-2">
                      <label className="kb-label">SSH Host *</label>
                      <input required placeholder="203.0.113.10" value={bootForm.sshHost} onChange={(e) => setBootForm({ ...bootForm, sshHost: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">Port</label>
                      <input type="number" value={bootForm.sshPort} onChange={(e) => setBootForm({ ...bootForm, sshPort: Number(e.target.value) })} className="kb-input kb-mono" />
                    </div>
                    <div>
                      <label className="kb-label">User</label>
                      <input value={bootForm.sshUser} onChange={(e) => setBootForm({ ...bootForm, sshUser: e.target.value })} className="kb-input kb-mono" />
                    </div>
                    <div className="col-span-2 sm:col-span-4">
                      <label className="kb-label">SSH Password</label>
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
                    开始一键初始化并自动纳管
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
                    {bootJob.status}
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
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">集群名称 / Name</label>
                <input required value={clForm.name} onChange={(e) => setClForm({ ...clForm, name: e.target.value })} className="kb-input" placeholder="staging-k8s" />
              </div>
              <div>
                <label className="kb-label">环境 / Environment</label>
                <select value={clForm.env} onChange={(e) => setClForm({ ...clForm, env: e.target.value })} className="kb-input">
                  <option value="dev">dev</option>
                  <option value="test">test</option>
                  <option value="staging">staging</option>
                  <option value="prod">prod</option>
                </select>
              </div>
            </div>
            <div>
              <label className="kb-label">Kubeconfig YAML</label>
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
