import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Download,
  FileDiff,
  GitBranch,
  Lock,
  Package,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldAlert,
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
import { SpotlightCard } from './ui/Primitives';

interface Props {
  spaces: Space[];
  teams: Team[];
  onNavigate: (tab: string) => void;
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

export const ReleasesView: React.FC<Props> = ({ spaces, teams, onNavigate, onRefreshGlobal }) => {
  const { t } = useI18n();
  const [tracks, setTracks] = useState<ReleaseTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [errMsg, setErrMsg] = useState('');
  const [toast, setToast] = useState('');

  // Create/Edit Track Modal
  const [showTrackModal, setShowTrackModal] = useState(false);
  const [trackForm, setTrackForm] = useState({
    name: '',
    description: '',
    teamId: 'default',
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
  });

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

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 4000);
  };

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listReleaseTracks();
      setTracks(res.items || []);
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleCreateTrack = async (e: React.FormEvent) => {
    e.preventDefault();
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
      await load();
      showToast('Release Track created');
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
      showToast(`Release ${rel.version} captured (${rel.resources?.length || 0} resources)`);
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

  const handlePromoteTest = async (rel: AppRelease) => {
    setBusyId(`test-${rel.id}`);
    try {
      const res = await api.promoteReleaseToTest(rel.id);
      await load();
      showToast(`Deployed ${rel.version} to Test (${res.applied} resources)`);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleVerifyTest = async (rel: AppRelease) => {
    setBusyId(`verify-${rel.id}`);
    try {
      await api.verifyReleaseTest(rel.id);
      await load();
      showToast(`QA Verified ${rel.version}`);
    } catch (e: any) {
      alert(e.message);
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
      showToast(`${res.message} (${res.request.id})`);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleRollbackProd = async (rel: AppRelease) => {
    if (!confirm(`Rollback Production Space using pre-deploy snapshot for ${rel.version}?`)) return;
    setBusyId(`rb-${rel.id}`);
    try {
      const res = await api.rollbackReleaseProd(rel.id);
      await load();
      showToast(`Rolled back Prod (${res.restoredCount} resources restored from ${res.snapshotLabel})`);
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
      showToast(`Exported standard Helm Chart: ${safeName}-${ver}.tgz`);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setBusyId('');
    }
  };

  const handleDeleteTrack = async (tr: ReleaseTrack) => {
    if (!confirm(t.common.confirmDelete)) return;
    try {
      await api.deleteReleaseTrack(tr.id);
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
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.releases.subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={load} className="kb-btn-secondary">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
          <button
            onClick={() => {
              setErrMsg('');
              setTrackForm((f) => ({
                ...f,
                devSpaceId: f.devSpaceId || spaces[0]?.id || '',
                teamId: teams[0]?.id || 'default',
              }));
              setShowTrackModal(true);
            }}
            className="kb-btn-primary"
          >
            <Plus className="w-4 h-4" />
            {t.releases.newTrack}
          </button>
        </div>
      </div>

      {toast && (
        <div className="px-4 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-400/30 text-xs font-medium text-emerald-800 dark:text-emerald-200">
          {toast}
        </div>
      )}

      {tracks.length === 0 && !loading ? (
        <div className="kb-card p-10 text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <GitBranch className="w-6 h-6" />
          </div>
          <div className="text-base font-semibold text-slate-900 dark:text-white">{t.releases.noTracks}</div>
          <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">{t.releases.noTracksDesc}</p>
          <button onClick={() => setShowTrackModal(true)} className="kb-btn-primary mx-auto mt-2">
            <Plus className="w-4 h-4" />
            {t.releases.newTrack}
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {tracks.map((tr) => {
            const rels = tr.releases || [];
            const latestTest = rels.find((r) => r.testStatus === 'deployed' || r.testStatus === 'verified');
            const latestProd = rels.find((r) => r.prodStatus === 'deployed' || r.prodStatus === 'approval_pending');
            const secretMapEntries = Object.entries(tr.prodOverlay?.vaultSecretMap || {});

            return (
              <SpotlightCard key={tr.id} className="p-5">
                <div className="space-y-4">
                  {/* Track Header */}
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200/70 dark:border-white/10">
                    <div>
                      <div className="flex items-center gap-2">
                        <GitBranch className="w-4 h-4 text-indigo-500" />
                        <h2 className="text-base font-bold text-slate-900 dark:text-white">{tr.name}</h2>
                        {tr.teamName && (
                          <span className="px-2 py-0.5 text-[10px] rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                            {tr.teamName}
                          </span>
                        )}
                        {tr.prodFrozen && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-400/25">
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
                        onClick={() => handleDeleteTrack(tr)}
                        className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg cursor-pointer"
                        title={t.common.delete}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {/* 3-Column Environment Swimlane: Dev -> Test -> Prod */}
                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    {/* Column 1: DEV */}
                    <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-900/60 p-3.5 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300 uppercase tracking-wide">
                          1. {t.releases.colDev}
                        </span>
                        <span className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400">
                          {tr.devSpaceName || tr.devSpaceId} (ns/{tr.devNamespace || '?'})
                        </span>
                      </div>

                      {rels.length === 0 ? (
                        <div className="text-xs text-slate-400 dark:text-zinc-500 py-6 text-center">
                          Click "{t.releases.cutRelease}" to snapshot Dev workloads.
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {rels.slice(0, 5).map((rel) => (
                            <div
                              key={rel.id}
                              className="p-3 rounded-xl bg-white dark:bg-zinc-950 border border-slate-200/80 dark:border-white/10 space-y-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <span className="px-2 py-0.5 text-xs kb-mono font-bold rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                                    {rel.version}
                                  </span>
                                  {rel.hasMigration && (
                                    <span className="px-1.5 py-0.5 text-[10px] rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                      {t.releases.migrationBadge}
                                    </span>
                                  )}
                                </div>
                                <span className="text-[10px] text-slate-400 kb-mono">{formatTime(rel.createdAt)}</span>
                              </div>
                              {rel.notes && <div className="text-xs text-slate-600 dark:text-zinc-300">{rel.notes}</div>}
                              <div className="flex flex-wrap gap-1">
                                {(rel.images || []).slice(0, 2).map((img) => (
                                  <span key={img} className="text-[10px] kb-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400 truncate max-w-full">
                                    {img}
                                  </span>
                                ))}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                {tr.testSpaceId && (
                                  <>
                                    <button
                                      onClick={() => handleOpenDiff(rel, 'test')}
                                      disabled={busyId === `diff-${rel.id}-test`}
                                      className="kb-btn-secondary py-1 px-2 text-[11px]"
                                    >
                                      <FileDiff className="w-3 h-3" />
                                      {t.releases.diffPreview}
                                    </button>
                                    <button
                                      onClick={() => handlePromoteTest(rel)}
                                      disabled={busyId === `test-${rel.id}`}
                                      className="kb-btn-primary py-1 px-2 text-[11px]"
                                    >
                                      {t.releases.promoteTest}
                                      <ArrowRight className="w-3 h-3" />
                                    </button>
                                  </>
                                )}
                                <button
                                  onClick={() => handleExportHelm(tr, rel, 'prod')}
                                  disabled={busyId === `helm-${rel.id}`}
                                  className="kb-btn-secondary py-1 px-2 text-[11px]"
                                  title="Export standard Helm v3 .tgz"
                                >
                                  <Download className="w-3 h-3" />
                                  {t.releases.exportHelm}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Column 2: TEST */}
                    <div className="rounded-xl border border-cyan-200/70 dark:border-cyan-500/20 bg-cyan-50/30 dark:bg-cyan-950/10 p-3.5 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-cyan-700 dark:text-cyan-300 uppercase tracking-wide">
                          2. {t.releases.colTest}
                        </span>
                        <span className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400">
                          {tr.testSpaceName ? `${tr.testSpaceName} (ns/${tr.testNamespace})` : 'Not Bound'}
                        </span>
                      </div>

                      {tr.testOverlay?.gatewayHost && (
                        <div className="text-[11px] kb-mono text-cyan-700 dark:text-cyan-300 bg-white/80 dark:bg-zinc-900/80 px-2.5 py-1.5 rounded-lg border border-cyan-200/60 dark:border-cyan-500/20">
                          Host: {tr.testOverlay.gatewayHost} · Replicas: {tr.testOverlay.replicas || 'inherit'}
                        </div>
                      )}

                      {!latestTest ? (
                        <div className="text-xs text-slate-400 dark:text-zinc-500 py-6 text-center">
                          No release promoted to Test yet.
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {rels
                            .filter((r) => r.testStatus !== 'pending')
                            .slice(0, 4)
                            .map((rel) => (
                              <div
                                key={rel.id}
                                className="p-3 rounded-xl bg-white dark:bg-zinc-950 border border-cyan-200/70 dark:border-cyan-500/20 space-y-2"
                              >
                                <div className="flex items-center justify-between">
                                  <span className="px-2 py-0.5 text-xs kb-mono font-bold rounded-md bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300">
                                    {rel.version}
                                  </span>
                                  {rel.testStatus === 'verified' ? (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                                      <CheckCircle2 className="w-3 h-3" />
                                      {t.releases.verifiedBadge} (@{rel.testVerifiedBy})
                                    </span>
                                  ) : (
                                    <span className="text-[10px] kb-mono text-cyan-600 dark:text-cyan-400">
                                      {rel.testStatus}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap gap-1.5 pt-1">
                                  {rel.testStatus === 'deployed' && (
                                    <button
                                      onClick={() => handleVerifyTest(rel)}
                                      disabled={busyId === `verify-${rel.id}`}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                                    >
                                      <CheckCircle2 className="w-3 h-3" />
                                      {t.releases.verifyTest}
                                    </button>
                                  )}
                                  {tr.prodSpaceId && (
                                    <>
                                      <button
                                        onClick={() => handleOpenDiff(rel, 'prod')}
                                        disabled={busyId === `diff-${rel.id}-prod`}
                                        className="kb-btn-secondary py-1 px-2 text-[11px]"
                                      >
                                        <FileDiff className="w-3 h-3" />
                                        Prod Diff
                                      </button>
                                      <button
                                        onClick={() => handlePromoteProd(rel)}
                                        disabled={
                                          busyId === `prod-${rel.id}` ||
                                          (tr.requireTestPass && rel.testStatus !== 'verified') ||
                                          rel.prodStatus === 'approval_pending'
                                        }
                                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white cursor-pointer"
                                      >
                                        <ShieldAlert className="w-3 h-3" />
                                        {t.releases.promoteProd}
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>
                            ))}
                        </div>
                      )}
                    </div>

                    {/* Column 3: PROD */}
                    <div className="rounded-xl border border-rose-200/70 dark:border-rose-500/20 bg-rose-50/30 dark:bg-rose-950/10 p-3.5 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-rose-700 dark:text-rose-300 uppercase tracking-wide">
                          3. {t.releases.colProd}
                        </span>
                        <span className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400">
                          {tr.prodSpaceName ? `${tr.prodSpaceName} (ns/${tr.prodNamespace})` : 'Not Bound'}
                        </span>
                      </div>

                      <div className="text-[11px] kb-mono text-slate-600 dark:text-zinc-300 bg-white/80 dark:bg-zinc-900/80 px-2.5 py-1.5 rounded-lg border border-rose-200/60 dark:border-rose-500/20 space-y-0.5">
                        <div>
                          Replicas: {tr.prodOverlay?.replicas || 'inherit'} · CPU: {tr.prodOverlay?.cpuLimit || '-'} · Mem:{' '}
                          {tr.prodOverlay?.memoryLimit || '-'}
                        </div>
                        {tr.prodOverlay?.gatewayHost && <div>Host: {tr.prodOverlay.gatewayHost}</div>}
                        {secretMapEntries.length > 0 && (
                          <div className="text-emerald-700 dark:text-emerald-400">
                            Vault Map: {secretMapEntries.map(([k, v]) => `${k} → ${v}`).join(', ')}
                          </div>
                        )}
                      </div>

                      {!latestProd ? (
                        <div className="text-xs text-slate-400 dark:text-zinc-500 py-6 text-center">
                          No production deployment yet (Red-light manual approval required).
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {rels
                            .filter((r) => r.prodStatus !== 'pending')
                            .slice(0, 4)
                            .map((rel) => (
                              <div
                                key={rel.id}
                                className="p-3 rounded-xl bg-white dark:bg-zinc-950 border border-rose-200/70 dark:border-rose-500/20 space-y-2"
                              >
                                <div className="flex items-center justify-between">
                                  <span className="px-2 py-0.5 text-xs kb-mono font-bold rounded-md bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300">
                                    {rel.version}
                                  </span>
                                  {rel.prodStatus === 'approval_pending' && (
                                    <button
                                      onClick={() => onNavigate('approvals')}
                                      className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-200 cursor-pointer"
                                    >
                                      <Clock className="w-3 h-3" />
                                      {t.releases.prodPending} →
                                    </button>
                                  )}
                                  {rel.prodStatus === 'deployed' && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                                      <CheckCircle2 className="w-3 h-3" />
                                      {t.releases.prodLive}
                                    </span>
                                  )}
                                  {rel.prodStatus === 'rolled_back' && (
                                    <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                                      Rolled Back
                                    </span>
                                  )}
                                </div>

                                {rel.prodDeployedBy && (
                                  <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                    Approved by @{rel.prodDeployedBy} · {rel.prodDeployedAt ? formatTime(rel.prodDeployedAt) : ''}
                                  </div>
                                )}

                                <div className="flex flex-wrap gap-1.5 pt-1">
                                  {rel.prodStatus === 'deployed' && rel.prodPreSnapshotId && (
                                    <button
                                      onClick={() => handleRollbackProd(rel)}
                                      disabled={busyId === `rb-${rel.id}`}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-amber-600 hover:bg-amber-700 text-white cursor-pointer"
                                    >
                                      <RotateCcw className="w-3 h-3" />
                                      {t.releases.rollbackProd}
                                    </button>
                                  )}
                                  <button
                                    onClick={() => handleExportHelm(tr, rel, 'prod')}
                                    className="kb-btn-secondary py-1 px-2 text-[11px]"
                                  >
                                    <Download className="w-3 h-3" />
                                    Helm .tgz
                                  </button>
                                </div>
                              </div>
                            ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </SpotlightCard>
            );
          })}
        </div>
      )}

      {/* Create Release Track Modal */}
      {showTrackModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
          <div className="kb-card max-w-2xl w-full p-6 space-y-4 my-8 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">{t.releases.newTrack}</h3>
              <button onClick={() => setShowTrackModal(false)} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{errMsg}</div>}
            <form onSubmit={handleCreateTrack} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="kb-label">Track Name *</label>
                  <input
                    required
                    placeholder="e.g. order-app"
                    value={trackForm.name}
                    onChange={(e) => setTrackForm({ ...trackForm, name: e.target.value })}
                    className="kb-input"
                  />
                </div>
                <div>
                  <label className="kb-label">Team</label>
                  <select
                    value={trackForm.teamId}
                    onChange={(e) => setTrackForm({ ...trackForm, teamId: e.target.value })}
                    className="kb-input"
                  >
                    {teams.map((tm) => (
                      <option key={tm.id} value={tm.id}>
                        {tm.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="kb-label">Description</label>
                <input
                  value={trackForm.description}
                  onChange={(e) => setTrackForm({ ...trackForm, description: e.target.value })}
                  className="kb-input"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="kb-label">Dev Space *</label>
                  <select
                    required
                    value={trackForm.devSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, devSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">-- Select Dev --</option>
                    {spaces.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} (ns/{s.namespace})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="kb-label">Test Space</label>
                  <select
                    value={trackForm.testSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, testSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">-- Optional --</option>
                    {spaces.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} (ns/{s.namespace})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="kb-label">Prod Space</label>
                  <select
                    value={trackForm.prodSpaceId}
                    onChange={(e) => setTrackForm({ ...trackForm, prodSpaceId: e.target.value })}
                    className="kb-input"
                  >
                    <option value="">-- Optional --</option>
                    {spaces.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} (ns/{s.namespace})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Test Overlay */}
              <div className="p-3.5 rounded-xl bg-cyan-50/40 dark:bg-cyan-500/5 border border-cyan-200/60 dark:border-cyan-500/20 space-y-2.5">
                <div className="text-xs font-bold text-cyan-800 dark:text-cyan-300">Test Environment Overlay</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">Test Replicas</label>
                    <input
                      type="number"
                      min={1}
                      value={trackForm.testReplicas}
                      onChange={(e) => setTrackForm({ ...trackForm, testReplicas: Number(e.target.value) })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">Test Gateway Host</label>
                    <input
                      placeholder="order-test.14.103.236.225.nip.io"
                      value={trackForm.testGatewayHost}
                      onChange={(e) => setTrackForm({ ...trackForm, testGatewayHost: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                </div>
                <div>
                  <label className="kb-label">Test Vault Secret Mapping (devSecret=testSecret, one per line)</label>
                  <textarea
                    rows={2}
                    placeholder="dev-llm-keys=test-llm-keys"
                    value={trackForm.testSecretMap}
                    onChange={(e) => setTrackForm({ ...trackForm, testSecretMap: e.target.value })}
                    className="kb-input kb-mono text-xs"
                  />
                </div>
              </div>

              {/* Prod Overlay */}
              <div className="p-3.5 rounded-xl bg-rose-50/40 dark:bg-rose-500/5 border border-rose-200/60 dark:border-rose-500/20 space-y-2.5">
                <div className="text-xs font-bold text-rose-800 dark:text-rose-300">Prod Environment Overlay (Secret Isolation)</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="kb-label">Prod Replicas</label>
                    <input
                      type="number"
                      min={1}
                      value={trackForm.prodReplicas}
                      onChange={(e) => setTrackForm({ ...trackForm, prodReplicas: Number(e.target.value) })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">CPU Limit</label>
                    <input
                      value={trackForm.prodCpuLimit}
                      onChange={(e) => setTrackForm({ ...trackForm, prodCpuLimit: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">Memory Limit</label>
                    <input
                      value={trackForm.prodMemLimit}
                      onChange={(e) => setTrackForm({ ...trackForm, prodMemLimit: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="kb-label">Prod Gateway Host</label>
                    <input
                      placeholder="order-prod.14.103.236.225.nip.io"
                      value={trackForm.prodGatewayHost}
                      onChange={(e) => setTrackForm({ ...trackForm, prodGatewayHost: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">Prod Registry Prefix (optional)</label>
                    <input
                      placeholder="harbor.corp.local/prod"
                      value={trackForm.prodRegistryPrefix}
                      onChange={(e) => setTrackForm({ ...trackForm, prodRegistryPrefix: e.target.value })}
                      className="kb-input"
                    />
                  </div>
                </div>
                <div>
                  <label className="kb-label">Prod Vault Secret Mapping (devSecret=prodSecret, one per line)</label>
                  <textarea
                    rows={2}
                    placeholder="dev-llm-keys=prod-llm-keys"
                    value={trackForm.prodSecretMap}
                    onChange={(e) => setTrackForm({ ...trackForm, prodSecretMap: e.target.value })}
                    className="kb-input kb-mono text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-4 text-xs text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackForm.requireTestPass}
                    onChange={(e) => setTrackForm({ ...trackForm, requireTestPass: e.target.checked })}
                  />
                  Require QA Verification before Prod
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackForm.autoFreezeProd}
                    onChange={(e) => setTrackForm({ ...trackForm, autoFreezeProd: e.target.checked })}
                  />
                  Auto-Freeze Prod Space after Deploy
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowTrackModal(false)} className="kb-btn-secondary">
                  {t.common.cancel}
                </button>
                <button type="submit" disabled={busyId === 'create-track'} className="kb-btn-primary">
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
                <label className="kb-label">Version Tag</label>
                <input
                  required
                  placeholder="v1.0.0"
                  value={cutForm.version}
                  onChange={(e) => setCutForm({ ...cutForm, version: e.target.value })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">Release Notes</label>
                <textarea
                  rows={3}
                  placeholder="What changed in this release?"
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
                  Manifest Diff · {diffModal.release.version} → {diffModal.stage.toUpperCase()} ({diffModal.targetSpaceName} / ns/{diffModal.targetNamespace})
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Cluster: {diffModal.clusterName}
                </p>
              </div>
              <button onClick={() => setDiffModal(null)} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-y-auto space-y-3 flex-1 pr-1">
              {diffModal.diffs.map((d) => (
                <div key={d.resource} className="rounded-xl border border-slate-200 dark:border-white/10 p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="kb-mono text-xs font-bold text-slate-900 dark:text-white">{d.resource}</span>
                    <span
                      className={`px-2 py-0.5 text-[10px] font-semibold rounded-full uppercase ${
                        d.action === 'create'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : d.action === 'update'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400'
                      }`}
                    >
                      {d.action} · {d.summary}
                    </span>
                  </div>
                  {d.afterYaml && (
                    <pre className="text-[11px] kb-mono bg-slate-950 text-slate-100 p-3 rounded-lg overflow-x-auto max-h-56">
                      {d.afterYaml}
                    </pre>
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
