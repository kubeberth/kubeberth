import React, { useEffect, useState } from 'react';
import { ArrowRight, KeyRound, Layers, Moon, Plus, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import { api, Cluster, RegistryConfig, SpaceTemplate, Team } from '../api';
import { useI18n } from '../i18n';

interface Props {
  clusters: Cluster[];
  teams: Team[];
  registries: RegistryConfig[];
  onRefreshGlobal: () => void;
  onCountChange?: (count: number) => void;
}

const DEFAULT_FORM = {
  name: '',
  description: '',
  clusterId: '',
  teamId: '',
  registryId: '',
  cpuLimit: '2',
  memoryLimit: '4Gi',
  storageLimit: '20Gi',
  maxPods: 20,
  ttlDays: 14,
  maxActivePerMember: 2,
  defaultPreset: 'deploy',
  defaultTokenDays: 30,
  autoSleepSchedule: '',
  blockDirectPvc: true,
  blockDirectExposure: true,
  blockHostPath: true,
  blockStatefulDelete: true,
};

export const SpaceTemplatesPanel: React.FC<Props> = ({
  clusters,
  teams,
  registries,
  onRefreshGlobal,
  onCountChange,
}) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const environments: Record<string, string> = { dev: '开发', test: '测试', staging: '预发布', prod: '生产' };
  const envLabel = (env?: string) => (env ? (zh ? environments[env] || env : env) : zh ? '未指定' : 'Unspecified');
  const teamDisplayName = (name?: string, id?: string) => {
    if (zh && (name === 'Default Team' || (!name && id === 'default'))) return '默认团队';
    if (!zh && (name === '默认团队' || (!name && id === 'default'))) return 'Default Team';
    return name || id || '—';
  };

  const normalizePreset = (preset?: string): 'deploy' | 'edit' | 'readonly' => {
    const p = (preset || '').trim().toLowerCase();
    if (p === 'edit' || p === 'dev_full') return 'edit';
    if (p === 'readonly' || p === 'read_only') return 'readonly';
    return 'deploy';
  };

  const presetMeta = (preset?: string) => {
    const norm = normalizePreset(preset);
    if (norm === 'edit') {
      return {
        label: zh ? '开发调试' : 'Dev Debug',
        cls: 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/70 dark:border-cyan-400/20',
      };
    }
    if (norm === 'readonly') {
      return {
        label: zh ? '只读排查' : 'Read-only',
        cls: 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border-slate-200/70 dark:border-white/10',
      };
    }
    return {
      label: zh ? '应用部署' : 'App Deploy',
      cls: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20',
    };
  };

  const [templates, setTemplates] = useState<SpaceTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [showTplModal, setShowTplModal] = useState(false);
  const [editingTplId, setEditingTplId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [tplForm, setTplForm] = useState({ ...DEFAULT_FORM });

  const templateClusters = clusters.filter((c) => !['prod', 'production'].includes((c.env || '').trim().toLowerCase()));
  const templateCluster = templateClusters.find((c) => c.id === tplForm.clusterId);
  const clustersById = new Map(clusters.map((c) => [c.id, c]));

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listSpaceTemplates();
      const items = res.items || [];
      setTemplates(items);
      onCountChange?.(items.length);
    } catch {
      setTemplates([]);
      onCountChange?.(0);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!showTplModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowTplModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showTplModal]);

  const openCreateModal = () => {
    setErrMsg('');
    setEditingTplId(null);
    setTplForm({
      ...DEFAULT_FORM,
      clusterId: templateClusters[0]?.id || '',
    });
    setShowTplModal(true);
  };

  const openEditModal = (tpl: SpaceTemplate) => {
    setErrMsg('');
    setEditingTplId(tpl.id);
    setTplForm({
      name: tpl.name || '',
      description: tpl.description || '',
      clusterId: tpl.clusterId || templateClusters[0]?.id || '',
      teamId: tpl.teamId || '',
      registryId: tpl.registryId || '',
      cpuLimit: tpl.quota?.cpuLimit || '2',
      memoryLimit: tpl.quota?.memoryLimit || '4Gi',
      storageLimit: tpl.quota?.storageLimit || '20Gi',
      maxPods: tpl.quota?.maxPods || 20,
      ttlDays: tpl.ttlDays || 14,
      maxActivePerMember: tpl.maxActivePerMember || 2,
      defaultPreset: normalizePreset(tpl.defaultPreset),
      defaultTokenDays: tpl.defaultTokenDays || 30,
      autoSleepSchedule: tpl.autoSleepSchedule || '',
      blockDirectPvc: tpl.guardrails?.blockDirectPvc ?? true,
      blockDirectExposure: tpl.guardrails?.blockDirectExposure ?? true,
      blockHostPath: tpl.guardrails?.blockHostPath ?? true,
      blockStatefulDelete: tpl.guardrails?.blockStatefulDelete ?? true,
    });
    setShowTplModal(true);
  };

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!templateCluster || loading) return;
    setSaving(true);
    setErrMsg('');
    const payload = {
      name: tplForm.name,
      description: tplForm.description,
      clusterId: templateCluster.id,
      teamId: tplForm.teamId || undefined,
      registryId: tplForm.registryId || undefined,
      quota: {
        cpuLimit: tplForm.cpuLimit,
        memoryLimit: tplForm.memoryLimit,
        storageLimit: tplForm.storageLimit,
        maxPods: Number(tplForm.maxPods) || 20,
      },
      guardrails: {
        blockDirectPvc: tplForm.blockDirectPvc,
        blockDirectExposure: tplForm.blockDirectExposure,
        blockHostPath: tplForm.blockHostPath,
        blockStatefulDelete: tplForm.blockStatefulDelete,
      },
      ttlDays: Number(tplForm.ttlDays) || 14,
      maxActivePerMember: Number(tplForm.maxActivePerMember) || 2,
      defaultPreset: tplForm.defaultPreset,
      defaultTokenDays: Number(tplForm.defaultTokenDays) || 30,
      autoSleepSchedule: tplForm.autoSleepSchedule.trim() || undefined,
    };
    try {
      if (editingTplId) {
        await api.updateSpaceTemplate(editingTplId, payload);
      } else {
        await api.createSpaceTemplate(payload);
      }
      setShowTplModal(false);
      await load();
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const countGuardrails = (tpl: SpaceTemplate) => {
    const g = tpl.guardrails;
    if (!g) return { enabled: 0, labels: [] as string[] };
    const rules: Array<[boolean, string]> = [
      [Boolean(g.blockDirectPvc), zh ? '禁直建 PVC' : 'Block PVC'],
      [Boolean(g.blockDirectExposure), zh ? '禁直开公网入口' : 'Block Exposure'],
      [Boolean(g.blockHostPath), zh ? '禁挂宿主机目录' : 'Block HostPath'],
      [Boolean(g.blockStatefulDelete), zh ? '禁删有状态资源' : 'Protect Stateful'],
    ];
    const active = rules.filter(([on]) => on).map(([, label]) => label);
    return { enabled: active.length, labels: active };
  };

  return (
    <div className="space-y-4">
      <section className="kb-card overflow-hidden">
        {/* Compact integrated toolbar */}
        <div className="px-4 py-3 border-b border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                {zh ? '自助空间模板' : 'Self-service Space Templates'}
              </h2>
              <span className="px-1.5 py-0.5 rounded-md text-[11px] font-medium kb-mono bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                {templates.length}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
              {zh
                ? '预设成员在「我的工作空间」一键领取个人研发沙盒时的配额、有效期、默认 AI 权限与安全护栏。'
                : 'Define quota, TTL, default AI grant preset, and safety guardrails for self-service sandboxes in My Workspace.'}
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <a href="#/portal" className="kb-text-link text-xs whitespace-nowrap inline-flex items-center gap-1">
              <Sparkles className="w-3.5 h-3.5" />
              {zh ? '预览「我的工作空间」' : 'Preview My Workspace'}
              <ArrowRight className="w-3.5 h-3.5" />
            </a>
            <button type="button" onClick={openCreateModal} className="kb-btn-primary text-xs py-1.5 px-3 cursor-pointer">
              <Plus className="w-3.5 h-3.5" />
              {zh ? '新建自助模板' : 'New Template'}
            </button>
          </div>
        </div>

        {templates.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-zinc-400 space-y-3">
            <p>
              {loading
                ? t.common.loading
                : zh
                  ? '还没有自助空间模板。新建一个模板后，团队成员就能在「我的工作空间」一键领取独立沙盒和 AI 接入包。'
                  : 'No self-service templates yet. Create one so team members can claim isolated dev spaces and AI access packs.'}
            </p>
            {!loading && (
              <div className="flex flex-wrap justify-center gap-2">
                <button type="button" onClick={openCreateModal} className="kb-btn-primary text-xs py-1.5 px-3 cursor-pointer">
                  <Plus className="w-3.5 h-3.5" />
                  {zh ? '新建自助模板' : 'New Template'}
                </button>
                <a href="#/portal" className="kb-btn-secondary text-xs py-1.5 px-3">
                  {zh ? '查看我的工作空间' : 'View My Workspace'}
                </a>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
                  <th className="py-2.5 pl-4 pr-2.5 whitespace-nowrap">{zh ? '模板名称' : 'Template'}</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">{zh ? '适用团队' : 'Team'}</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">{zh ? '目标集群' : 'Cluster'}</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">{zh ? '配额 (CPU/内存/存储)' : 'Quota'}</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">{zh ? '有效期 / 上限' : 'TTL / Cap'}</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">{zh ? '默认 AI 权限' : 'AI Preset'}</th>
                  <th className="py-2.5 px-2.5 whitespace-nowrap">{zh ? '安全护栏' : 'Guardrails'}</th>
                  <th className="py-2.5 pl-2.5 pr-4 text-right whitespace-nowrap">{t.common.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {templates.map((tpl) => {
                  const cl = clustersById.get(tpl.clusterId);
                  const clName = tpl.clusterName || cl?.name || tpl.clusterId || '—';
                  const clEnv = cl?.env ? envLabel(cl.env) : '';
                  const pm = presetMeta(tpl.defaultPreset);
                  const gr = countGuardrails(tpl);
                  return (
                    <tr
                      key={tpl.id}
                      className="h-[52px] hover:bg-slate-50/80 dark:hover:bg-white/[0.02] transition-colors"
                    >
                      <td className="py-2 pl-4 pr-2.5 whitespace-nowrap" title={tpl.description || undefined}>
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="w-7 h-7 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 grid place-items-center shrink-0">
                            <Layers size={14} />
                          </span>
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-white truncate max-w-[180px]">
                              {tpl.name}
                            </div>
                            {tpl.description && (
                              <div className="text-[11px] text-slate-400 dark:text-zinc-500 truncate max-w-[190px]">
                                {tpl.description}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 text-[11px] font-medium">
                          {tpl.teamId
                            ? teamDisplayName(teams.find((tm) => tm.id === tpl.teamId)?.name, tpl.teamId)
                            : zh
                              ? '全部团队'
                              : 'All teams'}
                        </span>
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap">
                        <span className="kb-mono text-slate-700 dark:text-zinc-200">{clName}</span>
                        {clEnv && (
                          <span className="ml-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] text-slate-500 dark:text-zinc-400">
                            {clEnv}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap kb-mono text-[11px] text-slate-700 dark:text-zinc-200">
                        {tpl.quota?.cpuLimit || '2'} / {tpl.quota?.memoryLimit || '4Gi'}
                        {tpl.quota?.storageLimit ? ` / ${tpl.quota.storageLimit}` : ''}
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap kb-mono text-[11px] text-slate-600 dark:text-zinc-300">
                        <div className="inline-flex items-center gap-1.5">
                          <span>{zh ? `${tpl.ttlDays}天 · ≤${tpl.maxActivePerMember}个` : `${tpl.ttlDays}d · ≤${tpl.maxActivePerMember}`}</span>
                          {tpl.autoSleepSchedule && (
                            <span
                              title={zh ? `每日 ${tpl.autoSleepSchedule} 自动休眠` : `Auto-sleep daily at ${tpl.autoSleepSchedule}`}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300 text-[10px]"
                            >
                              <Moon size={10} />
                              {tpl.autoSleepSchedule}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium ${pm.cls}`}>
                          <KeyRound size={11} />
                          {pm.label}
                        </span>
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap" title={gr.labels.join(' · ') || undefined}>
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                            gr.enabled >= 4
                              ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : gr.enabled > 0
                                ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                          }`}
                        >
                          <ShieldCheck size={11} />
                          {gr.enabled}/4
                        </span>
                      </td>
                      <td className="py-2 pl-2.5 pr-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => openEditModal(tpl)}
                            className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                          >
                            {t.common.edit}
                          </button>
                          <span className="text-slate-300 dark:text-zinc-700 select-none">|</span>
                          <button
                            type="button"
                            aria-label={t.common.delete}
                            title={t.common.delete}
                            onClick={async () => {
                              if (confirm(t.common.confirmDelete)) {
                                try {
                                  await api.deleteSpaceTemplate(tpl.id);
                                  await load();
                                  onRefreshGlobal();
                                } catch (err: any) {
                                  alert(err?.message || (zh ? '删除模板失败' : 'Failed to delete template'));
                                }
                              }
                            }}
                            className="w-6 h-6 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {showTplModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveTemplate}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl max-h-[90vh] overflow-y-auto p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-100 dark:border-white/10">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  {editingTplId
                    ? zh ? '编辑自助空间模板' : 'Edit Self-service Template'
                    : zh ? '新建自助空间模板' : 'New Self-service Template'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {zh
                    ? '配置成员在「我的工作空间」自助领取研发沙盒时的默认配额、AI 权限与安全护栏。'
                    : 'Configure default quota, AI grant preset, and guardrails for self-service sandboxes.'}
                </p>
              </div>
              <button type="button" onClick={() => setShowTplModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 p-2.5 rounded-xl">{errMsg}</div>}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="kb-label">{zh ? '模板名称 *' : 'Template Name *'}</label>
                <input
                  required
                  placeholder={zh ? '如 标准微服务研发沙盒' : 'e.g. Standard dev sandbox'}
                  value={tplForm.name}
                  onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })}
                  className="kb-input"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '目标集群 *' : 'Target Cluster *'}</label>
                <select
                  required
                  value={tplForm.clusterId}
                  onChange={(e) => setTplForm({ ...tplForm, clusterId: e.target.value })}
                  className="kb-input"
                >
                  {!templateCluster && (
                    <option value="">
                      {templateClusters.length
                        ? zh ? '请选择集群' : 'Select a cluster'
                        : zh ? '暂无非生产集群' : 'No non-production clusters available'}
                    </option>
                  )}
                  {templateClusters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({envLabel(c.env)})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="kb-label">{zh ? '适用团队' : 'Team Scope'}</label>
                <select
                  value={tplForm.teamId}
                  onChange={(e) => setTplForm({ ...tplForm, teamId: e.target.value })}
                  className="kb-input"
                >
                  <option value="">{zh ? '全部团队可用' : 'All teams'}</option>
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>
                      {teamDisplayName(tm.name, tm.id)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">{zh ? '默认镜像仓库' : 'Default Registry'}</label>
                <select
                  value={tplForm.registryId}
                  onChange={(e) => setTplForm({ ...tplForm, registryId: e.target.value })}
                  className="kb-input"
                >
                  <option value="">{zh ? '暂不绑定' : 'None'}</option>
                  {registries.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="kb-label">{zh ? '模板说明' : 'Description'}</label>
              <input
                value={tplForm.description}
                onChange={(e) => setTplForm({ ...tplForm, description: e.target.value })}
                placeholder={zh ? '说明该模板适用场景，例如：适合研发同学开通临时联调沙盒' : 'When team members should use this template'}
                className="kb-input"
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="kb-label">{zh ? 'CPU 配额' : 'CPU Limit'}</label>
                <input
                  value={tplForm.cpuLimit}
                  onChange={(e) => setTplForm({ ...tplForm, cpuLimit: e.target.value })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '内存配额' : 'Memory Limit'}</label>
                <input
                  value={tplForm.memoryLimit}
                  onChange={(e) => setTplForm({ ...tplForm, memoryLimit: e.target.value })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '存储上限' : 'Storage Limit'}</label>
                <input
                  value={tplForm.storageLimit}
                  onChange={(e) => setTplForm({ ...tplForm, storageLimit: e.target.value })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? 'Pod 上限' : 'Max Pods'}</label>
                <input
                  type="number"
                  min={1}
                  value={tplForm.maxPods}
                  onChange={(e) => setTplForm({ ...tplForm, maxPods: Number(e.target.value) })}
                  className="kb-input kb-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="kb-label">{zh ? '沙盒有效期 (天)' : 'TTL (Days)'}</label>
                <input
                  type="number"
                  min={1}
                  value={tplForm.ttlDays}
                  onChange={(e) => setTplForm({ ...tplForm, ttlDays: Number(e.target.value) })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '每人最多同时持有' : 'Max / Member'}</label>
                <input
                  type="number"
                  min={1}
                  value={tplForm.maxActivePerMember}
                  onChange={(e) => setTplForm({ ...tplForm, maxActivePerMember: Number(e.target.value) })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '每日自动休眠 (可选)' : 'Daily Auto-Sleep'}</label>
                <input
                  value={tplForm.autoSleepSchedule}
                  onChange={(e) => setTplForm({ ...tplForm, autoSleepSchedule: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="22:00"
                />
              </div>
            </div>

            {/* Default AI Permission Preset — 3 crisp cards matching Issue Modal */}
            <div>
              <label className="kb-label">{zh ? '默认 AI 权限预设' : 'Default AI Grant Preset'}</label>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'deploy', title: zh ? '应用部署（推荐）' : 'App Deploy', desc: zh ? '可部署与端口转发，禁 exec' : 'Deploy & port-forward, no exec' },
                    { id: 'edit', title: zh ? '开发调试' : 'Dev Debug', desc: zh ? '含部署权限 + 容器内 exec' : 'Deploy + container exec' },
                    { id: 'readonly', title: zh ? '只读排查' : 'Read-only', desc: zh ? '仅查状态与日志，禁写入' : 'Inspect & logs only' },
                  ] as const
                ).map((opt) => {
                  const active = tplForm.defaultPreset === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setTplForm({ ...tplForm, defaultPreset: opt.id })}
                      className={`text-left px-3 py-2 rounded-xl border transition-colors cursor-pointer ${
                        active
                          ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-500/15'
                          : 'border-slate-200/80 dark:border-white/10 bg-slate-50/50 dark:bg-white/[0.02] hover:border-slate-300 dark:hover:border-white/20'
                      }`}
                    >
                      <div className={`text-xs font-semibold ${active ? 'text-indigo-700 dark:text-indigo-300' : 'text-slate-800 dark:text-zinc-100'}`}>
                        {opt.title}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
                        {opt.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50/80 dark:bg-zinc-800/60 border border-slate-200/70 dark:border-white/10 space-y-2">
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-200">
                {zh ? 'AI 安全护栏（4 项默认拦截规则）' : 'Default Security Guardrails'}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tplForm.blockDirectPvc}
                    onChange={(e) => setTplForm({ ...tplForm, blockDirectPvc: e.target.checked })}
                  />
                  <span>{zh ? '禁止直建数据盘（PVC，须走审批）' : 'Block Direct PVC'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tplForm.blockDirectExposure}
                    onChange={(e) => setTplForm({ ...tplForm, blockDirectExposure: e.target.checked })}
                  />
                  <span>{zh ? '禁止直接暴露公网入口（须走申请）' : 'Block Direct Exposure'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tplForm.blockHostPath}
                    onChange={(e) => setTplForm({ ...tplForm, blockHostPath: e.target.checked })}
                  />
                  <span>{zh ? '禁止挂载宿主机目录 (HostPath)' : 'Block HostPath Mounts'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tplForm.blockStatefulDelete}
                    onChange={(e) => setTplForm({ ...tplForm, blockStatefulDelete: e.target.checked })}
                  />
                  <span>{zh ? '禁止删除有状态数据库与 PVC' : 'Protect Stateful Workloads'}</span>
                </label>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-100 dark:border-white/10">
              <button type="button" onClick={() => setShowTplModal(false)} className="kb-btn-secondary">
                {t.common.cancel}
              </button>
              <button type="submit" disabled={saving || loading || !templateCluster} className="kb-btn-primary">
                {editingTplId ? t.common.save : zh ? '创建自助模板' : 'Create Template'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
