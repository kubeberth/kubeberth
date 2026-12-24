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
  Rocket,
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
import { stageStatus } from './workbench';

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

function trackSummaryState(tr: ReleaseTrack): { hasLive: boolean; hasApproval: boolean; hasVerify: boolean; hasIssue: boolean; liveVersion: string } {
  const rels = tr.releases || [];
  const liveRel = rels.find((r) => r.prodStatus === 'deployed');
  const hasApproval = rels.some((r) => r.prodStatus === 'approval_pending');
  const hasVerify = !!tr.testSpaceId && rels.some((r) => r.testStatus === 'deployed' && !r.testVerifiedAt && r.prodStatus !== 'deployed');
  const hasIssue = rels.some((r) => r.prodStatus === 'failed' || r.testStatus === 'failed');
  return { hasLive: !!liveRel, hasApproval, hasVerify, hasIssue, liveVersion: liveRel?.version || '' };
}

export const ReleasesView: React.FC<Props> = ({ initialTrack, spaces, teams, onRefreshGlobal, canExecute }) => {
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

  const activeTrack = initialTrack ? tracks.find((tr) => tr.id === initialTrack) || null : null;

  const filteredTracks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tracks.filter((tr) => {
      if (teamFilter && tr.teamId !== teamFilter) return false;
      if (q) {
        const hit =
          tr.name.toLowerCase().includes(q) ||
          (tr.description || '').toLowerCase().includes(q) ||
          (tr.teamName || '').toLowerCase().includes(q) ||
          (tr.devSpaceName || '').toLowerCase().includes(q) ||
          (tr.prodSpaceName || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      const st = trackSummaryState(tr);
      if (statusFilter === 'live') return st.hasLive;
      if (statusFilter === 'review') return st.hasApproval || st.hasVerify;
      if (statusFilter === 'issue') return st.hasIssue;
      return true;
    });
  }, [tracks, search, teamFilter, statusFilter]);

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

  const handlePromoteTest = async (rel: AppRelease) => {
    if (
      rel.testStatus === 'verified' &&
      !confirm(zh ? '该版本已通过测试验收。重新部署将清空验收记录，是否继续？' : 'This release is QA verified. Redeploying will clear sign-off. Continue?')
    ) {
      return;
    }
    setReviewError('');
    setBusyId(`test-${rel.id}`);
    try {
      const res = await api.promoteReleaseToTest(rel.id);
      await load();
      showToast(
        zh
          ? `已将版本 ${rel.version} 的 ${res.applied} 项资源配置下发到测试环境，请检查运行情况并验收。`
          : `Applied ${res.applied} resources for ${rel.version} in Test. Verify the deployment before sign-off.`
      );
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
    setReviewError('');
    try {
      await api.promoteReleaseToProd(rel.id, `Request production rollout for ${rel.version}`);
      await load();
      onRefreshGlobal();
      showToast(zh ? `已提交 ${rel.version} 生产发布审批申请。` : `Submitted ${rel.version} for production approval.`);
    } catch (e: any) {
      setReviewError(e.message || (zh ? '提交生产发布申请失败。' : 'Failed to submit production request.'));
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
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
            <Rocket className="w-5 h-5 text-indigo-500" />
            {activeTrack ? (
              <span className="flex items-center gap-2 flex-wrap">
                <a href="#/releases" className="text-slate-400 hover:text-indigo-600 font-medium text-base inline-flex items-center gap-1">
                  <ArrowLeft className="w-4 h-4" />
                  {t.releases.title}
                </a>
                <span className="text-slate-300 dark:text-zinc-600">/</span>
                <span>{activeTrack.name}</span>
              </span>
            ) : (
              t.releases.title
            )}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
            {text(
              '团队管理员负责日常通道、切版本与测试验收；平台管理员负责绑定生产空间并最终放行上线（同时拥有全局兜底视角）。',
              'Team admins manage tracks, cut versions, and verify tests. Platform admins bind production spaces and approve releases.'
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={load} className="kb-btn-secondary">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
          {!activeTrack && (
            <button onClick={openCreateTrack} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.releases.newTrack}
            </button>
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
      {trackError && (
        <p className="kb-soft-message" role="alert">
          {text('未能读取发布通道，请刷新重试。', 'Could not load tracks. Please refresh.')}
        </p>
      )}

      {/* DETAIL VIEW (single selected track) */}
      {initialTrack && !loading && !trackError && !activeTrack ? (
        <div className="kb-card p-8 text-center space-y-3">
          <p className="text-sm text-slate-600 dark:text-zinc-300">
            {text('该发布通道已不存在或不在当前访问范围内。', 'This track is unavailable or outside your access.')}
          </p>
          <a href="#/releases" className="kb-btn-secondary inline-flex">
            <ArrowLeft className="w-3.5 h-3.5" />
            {text('返回发布通道列表', 'Back to tracks')}
          </a>
        </div>
      ) : activeTrack ? (
        <section className="kb-card kb-track-card">
          <div>
            <div className="kb-track-header">
              <div>
                <div className="flex items-center flex-wrap gap-2">
                  <GitBranch className="w-4 h-4 text-indigo-500" />
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">{activeTrack.name}</h2>
                  {activeTrack.teamName && (
                    <span className="px-2 py-0.5 text-[10px] rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                      {teamDisplayName(activeTrack.teamName, activeTrack.teamId)}
                    </span>
                  )}
                  {activeTrack.prodFrozen && (
                    <span className="kb-protected-label">
                      <Lock className="w-3 h-3" />
                      {t.releases.frozenBadge}
                    </span>
                  )}
                </div>
                {activeTrack.description && (
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{activeTrack.description}</p>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button onClick={() => openEditTrack(activeTrack)} className="kb-btn-secondary py-1.5 px-3 text-xs">
                  <Pencil className="w-3.5 h-3.5" />
                  {text('编辑通道', 'Edit track')}
                </button>
                <button
                  onClick={() => {
                    setErrMsg('');
                    setCutTrack(activeTrack);
                    setCutForm({ version: `v1.0.${(activeTrack.releases || []).length}`, notes: '' });
                  }}
                  className="kb-btn-primary py-1.5 px-3 text-xs"
                >
                  <Package className="w-3.5 h-3.5" />
                  {t.releases.cutRelease}
                </button>
                <button
                  disabled={!canExecute && !!activeTrack.prodSpaceId}
                  title={!canExecute && !!activeTrack.prodSpaceId ? text('含生产空间的通道仅平台管理员可删除', 'Only platform admins can delete tracks linked to production') : t.common.delete}
                  aria-label={t.common.delete}
                  onClick={() => handleDeleteTrack(activeTrack)}
                  className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            <ReleaseHistory
              track={activeTrack}
              canExecute={canExecute}
              production={spaces.find((sp) => sp.id === activeTrack.prodSpaceId)}
              busy={!!busyId}
              onDiff={handleOpenDiff}
              onDeploy={handlePromoteTest}
              onVerify={handleVerifyTest}
              onRequest={handlePromoteProd}
              onRestore={(space, release) => setRestore({ space, release })}
              onExport={(rel) => handleExportHelm(activeTrack, rel, 'prod')}
            />
          </div>
        </section>
      ) : tracks.length === 0 && !loading && !trackError ? (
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
        /* MASTER LIST VIEW (scales cleanly to dozens/hundreds of projects) */
        <section className="kb-card overflow-hidden">
          <div className="p-4 border-b border-slate-200/70 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                ['all', text(`全部 (${tracks.length})`, `All (${tracks.length})`)],
                ['review', text('待验收 / 审批中', 'Pending')],
                ['live', text('已上线', 'Live')],
                ['issue', text('有异常', 'Issues')],
              ] as [TrackFilter, string][]).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => { setStatusFilter(key); setPage(1); }}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                    statusFilter === key
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
              {(canExecute || teams.length > 1) && (
                <select
                  aria-label={t.spaces.filterTeam}
                  value={teamFilter}
                  onChange={(e) => { setTeamFilter(e.target.value); setPage(1); }}
                  className="kb-input !w-auto min-w-[130px] py-1.5 text-xs"
                >
                  <option value="">{text('全部团队', 'All teams')}</option>
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>
                  ))}
                </select>
              )}
              <div className="relative flex-1 sm:w-56">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                  placeholder={text('搜索通道或项目空间…', 'Search tracks or spaces…')}
                  className="kb-input pl-8 py-1.5 text-xs"
                />
              </div>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50/80 dark:bg-zinc-900/60 text-xs text-slate-500 dark:text-zinc-400 text-left border-b border-slate-200/70 dark:border-white/10">
                <tr>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">{text('发布通道', 'Track')}</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">{text('团队', 'Team')}</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">{text('线上版本', 'Live')}</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">{text('环境状态', 'Stages')}</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">{text('版本数', 'Versions')}</th>
                  <th className="py-2.5 px-4 font-medium text-right whitespace-nowrap">{text('操作', 'Action')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {loading && !tracks.length ? (
                  <tr><td colSpan={6} className="py-10 text-center text-xs text-slate-400">{t.common.loading}</td></tr>
                ) : pageTracks.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
                      {text('没有匹配的发布通道。', 'No matching release tracks.')}{' '}
                      <button type="button" className="kb-text-link" onClick={() => { setSearch(''); setTeamFilter(''); setStatusFilter('all'); }}>
                        {text('清空筛选', 'Reset filters')}
                      </button>
                    </td>
                  </tr>
                ) : (
                  pageTracks.map((tr) => {
                    const rels = tr.releases || [];
                    const latest = rels[0];
                    const st = trackSummaryState(tr);
                    const devSt = stageStatus('dev', tr, latest, zh);
                    const testSt = tr.testSpaceId ? stageStatus('test', tr, latest, zh) : null;
                    const prodSt = tr.prodSpaceId ? stageStatus('prod', tr, latest, zh) : null;
                    return (
                      <tr
                        key={tr.id}
                        className="hover:bg-slate-50/80 dark:hover:bg-white/[0.025] cursor-pointer"
                        onClick={() => openTrackDetail(tr.id)}
                      >
                        <td className="py-3.5 px-4 min-w-[200px]">
                          <div className="flex items-center gap-2 flex-wrap">
                            <GitBranch className="w-4 h-4 text-indigo-500 shrink-0" />
                            <span className="font-semibold text-slate-900 dark:text-white">{tr.name}</span>
                            {st.hasApproval && (
                              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                                {text('审批中', 'Pending')}
                              </span>
                            )}
                            {!st.hasApproval && st.hasVerify && (
                              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300">
                                {text('待验收', 'Sign-off')}
                              </span>
                            )}
                            {st.hasIssue && (
                              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300">
                                {text('异常', 'Issue')}
                              </span>
                            )}
                          </div>
                          {tr.description && (
                            <p className="text-xs text-slate-500 dark:text-zinc-400 truncate max-w-xs mt-0.5">{tr.description}</p>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-xs text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                          {teamDisplayName(tr.teamName, tr.teamId)}
                        </td>
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          {st.liveVersion ? (
                            <span className="kb-mono px-2 py-0.5 rounded-md text-xs font-medium bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                              {st.liveVersion}
                            </span>
                          ) : (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <div className="flex items-center gap-3 text-xs text-slate-600 dark:text-zinc-300">
                            <span className="inline-flex items-center gap-1.5">
                              <span className={`w-2 h-2 rounded-full ${stageDotTone(devSt.tone)}`} />
                              {formatEnvLabel(tr.devEnv || 'dev', zh)}
                            </span>
                            {testSt && (
                              <span className="inline-flex items-center gap-1.5">
                                <span className={`w-2 h-2 rounded-full ${stageDotTone(testSt.tone)}`} />
                                {formatEnvLabel(tr.testEnv || 'test', zh)}
                              </span>
                            )}
                            {prodSt && (
                              <span className="inline-flex items-center gap-1.5">
                                <span className={`w-2 h-2 rounded-full ${stageDotTone(prodSt.tone)}`} />
                                {formatEnvLabel(tr.prodEnv || 'prod', zh)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 text-xs kb-mono text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                          {rels.length}
                        </td>
                        <td className="py-3.5 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openTrackDetail(tr.id)}
                              className="kb-btn-secondary py-1 px-2.5 text-xs"
                            >
                              {text('管理版本', 'Open')}
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditTrack(tr)}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 cursor-pointer"
                              aria-label={text('编辑通道', 'Edit track')}
                              title={text('编辑通道', 'Edit track')}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="px-4 py-3 border-t border-slate-200/70 dark:border-white/10 flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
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

      {/* Restore Modal */}
      {restore && (
        <ProductionReview
          space={restore.space}
          canExecute={canExecute}
          change={{ action: 'restore', snapshotId: restore.release.prodPreSnapshotId!, releaseId: restore.release.id }}
          onClose={() => setRestore(undefined)}
          onDone={async (requested) => {
            setRestore(undefined);
            await load();
            onRefreshGlobal();
            showToast(requested ? text('已提交配置恢复申请。', 'Restore request submitted.') : text('配置恢复已下发。', 'Restore applied.'));
          }}
        />
      )}

      {/* Create / Edit Release Track Modal */}
      {showTrackModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setShowTrackModal(false)}>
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
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setCutTrack(null)}>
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
