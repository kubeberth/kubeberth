import React, { useEffect, useState } from 'react';
import {
  GitBranch,
  Lock,
  Package,
  Plus,
  RefreshCw,
  Rocket,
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
import { formatTime } from '../utils';
import { formatEnvLabel } from '../envLabel';
import { isProduction, ProductionReview } from './ProductionReview';
import { ReleaseHistory } from './ReleaseHistory';

interface Props {
  initialTrack?: string;
  canExecute: boolean;
  spaces: Space[];
  teams: Team[];
  onRefreshGlobal: () => void;
}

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

export const ReleasesView: React.FC<Props> = ({ initialTrack, spaces, teams, onRefreshGlobal, canExecute }) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const teamDisplayName = (name?: string, id?: string) => (zh && (name === 'Default Team' || (!name && id === 'default'))) ? '默认团队' : (!zh && (name === '默认团队' || (!name && id === 'default'))) ? 'Default Team' : (name || id || '—');
  const [tracks, setTracks] = useState<ReleaseTrack[]>([]);
  const [trackError,setTrackError]=useState(false);
  const [loading, setLoading] = useState(true);
  const [errMsg, setErrMsg] = useState('');
  const [toast, setToast] = useState('');

  // Create/Edit Track Modal
  const [showTrackModal, setShowTrackModal] = useState(false);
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
  const [restore, setRestore] = useState<{space:Space;release:AppRelease}>();
  const openTrack = () => {
    setErrMsg('');
    setTrackForm(defaults);
    setShowTrackModal(true);
  };
  const teamSpaces = spaces.filter(s => s.teamId === trackForm.teamId);
  const eligibleFor = (stage: 'dev'|'test'|'prod') => teamSpaces.filter(sp =>
    (stage === 'prod' ? !sp.sleeping : !sp.frozen && !isProduction(sp)) &&
    (stage === 'dev' || sp.id !== trackForm.devSpaceId) &&
    (stage === 'test' || sp.id !== trackForm.testSpaceId) &&
    (stage === 'prod' || sp.id !== trackForm.prodSpaceId));

  // Cut Release Modal
  const [cutTrack, setCutTrack] = useState<ReleaseTrack | null>(null);
  const [cutForm, setCutForm] = useState({ version: '', notes: '' });

  // Diff Modal
  const [diffModal, setDiffModal] = useState<{
    release: AppRelease;
    stage: 'test' | 'prod';
    targetSpaceName: string;
    targetNamespace: string;
    clusterName: string;
    diffs: ReleaseDiffItem[];
  } | null>(null);

  const [busyId, setBusyId] = useState('');

  useEffect(() => {
    if (!diffModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDiffModal(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [diffModal]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 4000);
  };

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listReleaseTracks();
      setTracks(res.items || []);
      setTrackError(false);
    } catch {
      setTracks([]);
      setTrackError(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const missingTest = !!trackForm.prodSpaceId && !trackForm.testSpaceId && trackForm.requireTestPass;
  const handleCreateTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    if (missingTest) return;
    setBusyId('create-track');
    setErrMsg('');
    try {
      await api.createReleaseTrack({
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
      });
      setShowTrackModal(false);
      if (initialTrack) window.location.hash='#/releases';
      onRefreshGlobal();
      await load();
      showToast(zh ? '已创建发布通道。' : 'Release Track created');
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
      showToast(zh
        ? `已创建版本 ${rel.version}，包含 ${rel.resources?.length || 0} 项资源配置。`
        : `Release ${rel.version} captured (${rel.resources?.length || 0} resources)`);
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
      setDiffModal({
        release: rel,
        stage,
        targetSpaceName: res.targetSpaceName,
        targetNamespace: res.targetNamespace,
        clusterName: res.clusterName,
        diffs: res.diffs || [],
      });
    } catch (e: any) {
      alert(e.message);
    } finally {
      setBusyId('');
    }
  };

  const [reviewError,setReviewError]=useState('');
  const reviewMessage=(error:unknown)=>{
    const raw=error instanceof Error?error.message:'';
    if(!zh)return raw || 'Unable to confirm the release. Check the test space.';
    if(/not ready/.test(raw))return '工作负载或服务后端尚未就绪。请在测试空间查看镜像、事件与服务状态，再确认验收。';
    if(/target changed|identity missing|configuration unavailable|identity is unavailable/.test(raw))return '测试目标已变化或缺少部署记录，请核对差异后重新部署到测试环境。';
    if(/production review/.test(raw))return '请先处理进行中的生产审批，再部署到测试环境。';
    if(/another test operation/.test(raw))return '该空间正在处理另一项测试操作，请稍后刷新。';
    return '测试操作未完成，请检查集群连接、空间状态与操作权限。';
  };

  const handlePromoteTest = async (rel: AppRelease) => {
    if (rel.testStatus === 'verified' && !confirm(zh ? '该版本已通过测试验收。重新部署将清空验收记录，是否继续？' : 'This release is QA verified. Redeploying will clear sign-off. Continue?')) {
      return;
    }
    setReviewError('');
    setBusyId(`test-${rel.id}`);
    try {
      const res = await api.promoteReleaseToTest(rel.id);
      await load();
      showToast(zh
        ? `已将版本 ${rel.version} 的 ${res.applied} 项资源配置下发到测试环境，请检查运行情况并验收。`
        : `Applied ${res.applied} resources for ${rel.version} in Test. Verify the deployment before sign-off.`);
    } catch (e: any) {
      setReviewError(reviewMessage(e));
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
      showToast(zh ? `版本 ${rel.version} 已通过测试验收。` : `QA Verified ${rel.version}`);
    } catch (e: any) {
      setReviewError(reviewMessage(e));
    } finally {
      setBusyId('');
    }
  };

  const handlePromoteProd = async (rel: AppRelease) => {
    setBusyId(`prod-${rel.id}`);
    try {
      const res = await api.promoteReleaseToProd(rel.id);
      await load();
      onRefreshGlobal();
      showToast(zh
        ? `版本 ${rel.version} 的生产发布申请编号为 ${res.request.id}，请在审批中心查看进度。`
        : `Production request ${res.request.id} for ${rel.version}. Check its status in Approvals.`);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleExportHelm = async (tr: ReleaseTrack, rel: AppRelease, stage: 'dev' | 'test' | 'prod') => {
    setBusyId(`helm-${rel.id}`);
    try {
      const safeName = tr.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      const ver = rel.version.replace(/^v/, '');
      await api.downloadReleaseHelm(rel.id, stage, `${safeName}-${ver}.tgz`);
      showToast(zh ? `已导出 Helm 包 ${safeName}-${ver}.tgz` : `Exported standard Helm Chart: ${safeName}-${ver}.tgz`);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleDeleteTrack = async (tr: ReleaseTrack) => {
    if (!confirm(zh
      ? `确认删除发布通道「${tr.name}」及其全部版本记录？此操作不可撤销。`
      : `Delete release track "${tr.name}" and all of its release records? This cannot be undone.`)) return;
    try {
      await api.deleteReleaseTrack(tr.id);
      if (initialTrack===tr.id) window.location.hash='#/releases';
      onRefreshGlobal();
      await load();
    } catch (e: any) {
      alert(e.message);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
            <Rocket className="w-5 h-5 text-indigo-500" />
            {t.releases.title}
          </h1>
          <p className="text-sm text-slate-600 dark:text-zinc-300 mt-0.5">{t.releases.subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={load} className="kb-btn-secondary">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
          <button
            onClick={() => {
              setErrMsg('');
              openTrack();
            }}
            className="kb-btn-primary"
          >
            <Plus className="w-4 h-4" />
            {t.releases.newTrack}
          </button>
        </div>
      </div>

      {reviewError && <div role="alert" className="kb-card p-4 text-sm flex items-center justify-between gap-2 flex-wrap">
        <p className="text-amber-800 dark:text-amber-200">{reviewError}</p>
        <button className="kb-text-link" onClick={()=>setReviewError('')}>{t.common.close}</button>
      </div>}
      {toast && (
        <div className="px-4 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-400/30 text-xs font-medium text-emerald-800 dark:text-emerald-200">
          {toast}
        </div>
      )}

      {trackError && <p className="kb-soft-message" role="alert">{zh?'未能读取发布通道，请刷新重试。':'Could not load tracks. Please refresh.'}</p>}
      {initialTrack && !loading && !trackError && <div className="kb-context-filter">
        <span>{tracks.some(t => t.id === initialTrack)
          ? (zh?'当前只显示所选通道。':'Showing the selected track.')
          : (zh?'该通道已不存在或无权查看。':'This track is unavailable or outside your access.')}</span>
        <a href="#/releases" className="kb-text-link">{zh?'查看全部通道':'Show all tracks'}</a>
      </div>}
      {tracks.length === 0 && !loading && !initialTrack && !trackError ? (
        <div className="kb-card p-10 text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <GitBranch className="w-6 h-6" />
          </div>
          <div className="text-base font-semibold text-slate-900 dark:text-white">{t.releases.noTracks}</div>
          <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">{t.releases.noTracksDesc}</p>
          <button onClick={openTrack} className="kb-btn-primary mx-auto mt-2">
            <Plus className="w-4 h-4" />
            {t.releases.newTrack}
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {tracks.filter(tr => !initialTrack || tr.id === initialTrack).map((tr) => {
            const rels = tr.releases || [];

            return (
              <section key={tr.id} className="kb-card kb-track-card">
                <div>
                  {/* Track Header */}
                  <div className="kb-track-header">
                    <div>
                      <div className="flex items-center flex-wrap gap-2">
                        <GitBranch className="w-4 h-4 text-indigo-500" />
                        <h2 className="text-base font-bold text-slate-900 dark:text-white">{tr.name}</h2>
                        {tr.teamName && (
                          <span className="px-2 py-0.5 text-[10px] rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                            {teamDisplayName(tr.teamName, tr.teamId)}
                          </span>
                        )}
                        {tr.prodFrozen && (
                          <span className="kb-protected-label">
                            <Lock className="w-3 h-3" />
                            {t.releases.frozenBadge}
                          </span>
                        )}
                      </div>
                      {tr.description && (
                        <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{tr.description}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          setErrMsg('');
                          setCutTrack(tr);
                          setCutForm({ version: `v1.0.${rels.length}`, notes: '' });
                        }}
                        className="kb-btn-primary py-1.5 px-3 text-xs"
                      >
                        <Package className="w-3.5 h-3.5" />
                        {t.releases.cutRelease}
                      </button>
                      <button
                        disabled={!canExecute && !!tr.prodSpaceId} aria-label={t.common.delete} onClick={() => handleDeleteTrack(tr)}
                        className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg cursor-pointer"
                        title={t.common.delete}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <ReleaseHistory track={tr} canExecute={canExecute} production={spaces.find(sp=>sp.id===tr.prodSpaceId)}
                    busy={!!busyId} onDiff={handleOpenDiff} onDeploy={handlePromoteTest} onVerify={handleVerifyTest}
                    onRequest={handlePromoteProd} onRestore={(space,release)=>setRestore({space,release})}
                    onExport={rel=>handleExportHelm(tr,rel,'prod')}/>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Create Release Track Modal */}
       {restore && <ProductionReview space={restore.space} canExecute={canExecute}
        change={{action:'restore',snapshotId:restore.release.prodPreSnapshotId!,releaseId:restore.release.id}}
        onClose={()=>setRestore(undefined)}
        onDone={requested=>{setRestore(undefined);load();onRefreshGlobal();showToast(requested?(zh?'已提交恢复申请':'Request submitted'):(zh?'配置已下发，请到生产应用验证实际状态。':'Configuration applied. Verify the service in Production.'));}} />}
      {showTrackModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
          <div className="kb-card max-w-2xl w-full p-6 space-y-4 my-8 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">{t.releases.newTrack}</h3>
              <button onClick={() => setShowTrackModal(false)} aria-label={t.common.close} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{errMsg}</div>}
            <form onSubmit={handleCreateTrack} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="kb-label">{zh ? '发布通道名称 *' : 'Track Name *'}</label>
                  <input
                    required
                    placeholder={zh ? '例如 order-app' : 'e.g. order-app'}
                    value={trackForm.name}
                    onChange={(e) => setTrackForm({ ...trackForm, name: e.target.value })}
                    className="kb-input"
                  />
                </div>
                <div>
                  <label className="kb-label">{zh ? '所属团队' : 'Team'}</label>
                  <select
                    aria-label={zh?'所属团队':'Team'} value={trackForm.teamId}
                    onChange={(e) => setTrackForm({ ...trackForm, teamId: e.target.value, devSpaceId: '', testSpaceId: '', prodSpaceId: '' })}
                    className="kb-input"
                  >
                    {teams.map((tm) => (
                      <option key={tm.id} value={tm.id}>
                        {teamDisplayName(tm.name, tm.id)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="kb-label">{zh ? '用途说明（可选）' : 'Description'}</label>
                <input
                  value={trackForm.description}
                  onChange={(e) => setTrackForm({ ...trackForm, description: e.target.value })}
                  className="kb-input"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="kb-label">{zh ? '开发空间 *' : 'Dev Space *'}</label>
                  <select
                    required
                    aria-label={zh?'开发空间':'Dev Space'} value={trackForm.devSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, devSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">{zh ? '请选择开发空间' : '-- Select Dev --'}</option>
                    {eligibleFor('dev').map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.clusterName || s.clusterId} ({formatEnvLabel(s.environment || s.clusterEnv || s.namespace, zh)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="kb-label">{zh ? '测试空间' : 'Test Space'}</label>
                  <select
                    aria-label={zh?'测试空间':'Test Space'} value={trackForm.testSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, testSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">{zh ? '可选' : '-- Optional --'}</option>
                    {eligibleFor('test').map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.clusterName || s.clusterId} ({formatEnvLabel(s.environment || s.clusterEnv || s.namespace, zh)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="kb-label">{zh ? '生产空间' : 'Prod Space'}</label>
                  <select
                    disabled={!canExecute}
                    title={!canExecute ? (zh ? '仅平台管理员可绑定生产空间' : 'Only platform admins can bind a production space') : undefined}
                    aria-label={zh?'生产空间':'Prod Space'} value={trackForm.prodSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, prodSpaceId: e.target.value })}
                    className="kb-input disabled:opacity-60"
                  >
                    <option value="">{zh ? (canExecute ? '可选' : '需平台管理员绑定') : (canExecute ? '-- Optional --' : '-- Admin only --')}</option>
                    {eligibleFor('prod').map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.clusterName || s.clusterId} ({formatEnvLabel(s.environment || s.clusterEnv || s.namespace, zh)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {eligibleFor('dev').length === 0 && (
                <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {zh
                      ? '当前所选团队还没有可用的开发空间。请先去「我的工作空间」领取或到「项目空间」创建一个开发空间。'
                      : 'This team has no eligible dev spaces yet. Claim or create a dev space first.'}
                  </span>
                  <div className="flex gap-2">
                    <a href="#/portal" onClick={() => setShowTrackModal(false)} className="underline font-medium">
                      {zh ? '去我的工作空间' : 'My Workspace'}
                    </a>
                    <a href="#/spaces" onClick={() => setShowTrackModal(false)} className="underline font-medium">
                      {zh ? '去新建空间' : 'New Space'}
                    </a>
                  </div>
                </div>
              )}
              <p className="text-xs text-slate-600 dark:text-zinc-300">{zh?'提示：开发 / 测试 / 生产需分别选择同团队的不同空间。绑定生产空间后，平台会立刻禁止 AI 直接写入该空间，并停用定时休眠。':'Each stage requires a different space in this team. Production binding restricts tool writes and disables auto-sleep.'}</p>


              {missingTest && <p role="alert" className="text-sm text-amber-800 dark:text-amber-200">{zh?'已要求验收，请选择测试空间。':'Select a test space for required verification.'}</p>}
              {trackForm.testSpaceId && (

              <div className="p-3.5 rounded-xl bg-cyan-50/40 dark:bg-cyan-500/5 border border-cyan-200/60 dark:border-cyan-500/20 space-y-2.5">
                <div className="text-xs font-bold text-cyan-800 dark:text-cyan-300">{zh ? '测试环境配置' : 'Test Environment Overlay'}</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '测试副本数' : 'Test Replicas'}</label>
                    <input
                      type="number"
                      min={1}
                      value={trackForm.testReplicas}
                      onChange={(e) => setTrackForm({ ...trackForm, testReplicas: Number(e.target.value) })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '测试访问域名' : 'Test Gateway Host'}</label>
                    <input
                      placeholder="order-test.203.0.113.10.nip.io"
                      value={trackForm.testGatewayHost}
                      onChange={(e) => setTrackForm({ ...trackForm, testGatewayHost: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                </div>
                <div>
                  <label className="kb-label">{zh ? '测试环境密钥引用（开发密钥名=测试密钥名，每行一组）' : 'Test Vault Secret Mapping (devSecret=testSecret, one per line)'}</label>
                  <textarea
                    rows={2}
                    placeholder="dev-llm-keys=test-llm-keys"
                    value={trackForm.testSecretMap}
                    onChange={(e) => setTrackForm({ ...trackForm, testSecretMap: e.target.value })}
                    className="kb-input kb-mono text-xs"
                  />
                </div>
              </div>
              )}
              {trackForm.prodSpaceId && (
                <div className="p-3.5 rounded-xl bg-rose-50/40 dark:bg-rose-500/5 border border-rose-200/60 dark:border-rose-500/20 space-y-2.5">
                <div className="text-xs font-bold text-rose-800 dark:text-rose-300">{zh ? '生产环境配置' : 'Prod Environment Overlay (Secret Isolation)'}</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '生产副本数' : 'Prod Replicas'}</label>
                    <input
                      type="number"
                      min={1}
                      value={trackForm.prodReplicas}
                      onChange={(e) => setTrackForm({ ...trackForm, prodReplicas: Number(e.target.value) })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '每个容器的 CPU 上限' : 'CPU Limit'}</label>
                    <input
                      value={trackForm.prodCpuLimit}
                      onChange={(e) => setTrackForm({ ...trackForm, prodCpuLimit: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '每个容器的内存上限' : 'Memory Limit'}</label>
                    <input
                      value={trackForm.prodMemLimit}
                      onChange={(e) => setTrackForm({ ...trackForm, prodMemLimit: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '生产访问域名' : 'Prod Gateway Host'}</label>
                    <input
                      placeholder="order-prod.203.0.113.10.nip.io"
                      value={trackForm.prodGatewayHost}
                      onChange={(e) => setTrackForm({ ...trackForm, prodGatewayHost: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '生产镜像仓库前缀（可选）' : 'Prod Registry Prefix (optional)'}</label>
                    <input
                      placeholder="harbor.corp.local/prod"
                      value={trackForm.prodRegistryPrefix}
                      onChange={(e) => setTrackForm({ ...trackForm, prodRegistryPrefix: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                </div>
                <div>
                  <label className="kb-label">{zh ? '生产环境密钥引用（开发密钥名=生产密钥名，每行一组）' : 'Prod Vault Secret Mapping (devSecret=prodSecret, one per line)'}</label>
                  <textarea
                    rows={2}
                    placeholder="dev-llm-keys=prod-llm-keys"
                    value={trackForm.prodSecretMap}
                    onChange={(e) => setTrackForm({ ...trackForm, prodSecretMap: e.target.value })}
                    className="kb-input kb-mono text-xs"
                  />
                </div>
              </div>
              )}
              <div className="flex flex-wrap gap-4 text-xs text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackForm.requireTestPass}
                    onChange={(e) => setTrackForm({ ...trackForm, requireTestPass: e.target.checked })}
                  />
                  {zh ? '生产发布前必须通过测试验收' : 'Require verification when a test space is configured'}
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackForm.autoFreezeProd}
                    onChange={(e) => setTrackForm({ ...trackForm, autoFreezeProd: e.target.checked })}
                  />
                  {zh ? '即使以后删除或解绑发布通道，仍继续禁止 AI 直接修改该生产空间（推荐）' : 'Keep blocking direct AI writes to the production space even after unbinding this track (recommended)'}
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowTrackModal(false)} className="kb-btn-secondary">
                  {t.common.cancel}
                </button>
                <button type="submit" disabled={!trackForm.devSpaceId || !trackForm.teamId || missingTest || busyId === 'create-track'} className="kb-btn-primary">
                  {t.common.create}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cut Release Modal */}
      {cutTrack && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="kb-card max-w-md w-full p-6 space-y-4">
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
                <label className="kb-label">{zh ? '版本号' : 'Version Tag'}</label>
                <input
                  required
                  placeholder="v1.0.0"
                  value={cutForm.version}
                  onChange={(e) => setCutForm({ ...cutForm, version: e.target.value })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '发布说明' : 'Release Notes'}</label>
                <textarea
                  rows={3}
                  placeholder={zh ? '说明本次发布的变更和影响' : 'What changed in this release?'}
                  value={cutForm.notes}
                  onChange={(e) => setCutForm({ ...cutForm, notes: e.target.value })}
                  className="kb-input"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setCutTrack(null)} className="kb-btn-secondary">
                  {t.common.cancel}
                </button>
                <button type="submit" disabled={busyId === 'cut'} className="kb-btn-primary">
                  {t.releases.cutRelease}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manifest Diff Modal */}
      {diffModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="kb-card max-w-4xl w-full p-6 space-y-4 max-h-[88vh] flex flex-col">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  {zh ? '资源配置变更' : 'Manifest Diff'} · {diffModal.release.version} →{' '}
                  {zh ? (diffModal.stage === 'prod' ? '生产环境' : '测试环境') : diffModal.stage.toUpperCase()}{' '}
                  ({diffModal.targetSpaceName} / ns/{diffModal.targetNamespace})
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  {zh ? '目标集群' : 'Cluster:'} {diffModal.clusterName}
                </p>
              </div>
              <button onClick={() => setDiffModal(null)} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] bg-slate-50 dark:bg-zinc-900/70 border border-slate-200/80 dark:border-white/10 rounded-xl px-3 py-2">
              {(['create', 'update', 'retain', 'unchanged'] as const).map((act) => {
                const count = diffModal.diffs.filter((item) => item.action === act).length;
                if (count === 0) return null;
                const cls =
                  act === 'create'
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                    : act === 'update'
                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                    : act === 'retain'
                    ? 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300'
                    : 'bg-slate-200 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300';
                const lbl = zh
                  ? { create: '新增', update: '更新', retain: '保留现有', unchanged: '不变' }[act]
                  : act;
                return (
                  <span key={act} className={`px-2 py-0.5 rounded-full font-semibold ${cls}`}>
                    {lbl} {count}
                  </span>
                );
              })}
              <span className="text-slate-500 dark:text-zinc-400">
                {zh
                  ? '已存在的存储卷（PVC）与卷内数据本次发布不会修改，展开详情可核对 YAML。'
                  : 'Existing PVCs and volume data are retained unchanged during release. Expand items to inspect YAML.'}
              </span>
            </div>
            <div className="overflow-y-auto space-y-3 flex-1 pr-1">
              {diffModal.diffs.map((d) => (
                <div key={d.resource} className="rounded-xl border border-slate-200 dark:border-white/10 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="kb-mono text-xs font-bold text-slate-900 dark:text-white">{d.resource}</span>
                    <span
                      className={`px-2 py-0.5 text-[10px] font-semibold rounded-full ${
                        d.action === 'create'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : d.action === 'update'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                          : d.action === 'retain'
                          ? 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400'
                      }`}
                    >
                      {zh
                        ? { create: '新增', update: '更新', retain: '保留现有 · 不修改', unchanged: '不变' }[d.action] || d.action
                        : d.action === 'retain' ? 'RETAINED · UNCHANGED' : d.action.toUpperCase()} ·{' '}
                      {zh
                        ? d.summary
                            .replace(/^New resource will be created in (.+)$/, '将在命名空间 $1 中创建')
                            .replace(/^Migration Job will run as a new timestamped Job in (.+)$/, '迁移 Job 将在 $1 中以新时间戳名称重新执行')
                            .replace(/^Existing PVC will be retained unchanged \(volume data preserved\)$/, '目标空间已存在同名存储卷，保留原数据且不修改')
                            .replace(/^Exists in (.+) and is not in this release \(kept untouched\)$/, '存在于 $1 但不在本次发布中（保持原样）')
                            .replace(/^No spec changes detected$/, '未检测到配置变化')
                            .replace(/^\+(\d+) \/ -(\d+) lines modified$/, '新增 $1 行，删除 $2 行')
                        : d.summary}
                    </span>
                  </div>
                  {(d.beforeYaml || d.afterYaml) && (
                    <details open={d.action === 'create' || d.action === 'update'}>
                      <summary className="text-[11px] text-slate-500 dark:text-zinc-400 cursor-pointer select-none hover:text-indigo-600">
                        {zh ? '展开查看配置 YAML（对比当前线上与目标版本）' : 'Inspect manifest YAML (current vs target)'}
                      </summary>
                      <div className={`mt-2 grid gap-2 ${d.beforeYaml && d.afterYaml && d.action === 'update' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
                        {d.beforeYaml && (
                          <div>
                            <div className="text-[10px] font-semibold text-slate-500 mb-1">{zh ? '当前线上 YAML' : 'Current live YAML'}</div>
                            <pre className="text-[11px] kb-mono bg-slate-900 text-slate-200 p-3 rounded-lg overflow-x-auto max-h-56">
                              {d.beforeYaml}
                            </pre>
                          </div>
                        )}
                        {d.afterYaml && (
                          <div>
                            <div className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400 mb-1">{zh ? '目标版本 YAML' : 'Incoming release YAML'}</div>
                            <pre className="text-[11px] kb-mono bg-slate-950 text-slate-100 p-3 rounded-lg overflow-x-auto max-h-56">
                              {d.afterYaml}
                            </pre>
                          </div>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
