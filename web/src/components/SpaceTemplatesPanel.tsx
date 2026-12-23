import React, { useEffect, useState } from 'react';
import { ArrowRight, Layers, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { api, Cluster, RegistryConfig, SpaceTemplate, Team } from '../api';
import { useI18n } from '../i18n';
import { SpotlightCard } from './ui/Primitives';

interface Props {
  clusters: Cluster[];
  teams: Team[];
  registries: RegistryConfig[];
  onRefreshGlobal: () => void;
  onCountChange?: (count: number) => void;
}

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

  const [templates, setTemplates] = useState<SpaceTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [showTplModal, setShowTplModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [tplForm, setTplForm] = useState({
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
  });

  const templateClusters = clusters.filter((c) => !['prod', 'production'].includes((c.env || '').trim().toLowerCase()));
  const templateCluster = templateClusters.find((c) => c.id === tplForm.clusterId);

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
    setTplForm((f) => ({ ...f, clusterId: templateCluster?.id || templateClusters[0]?.id || '' }));
    setShowTplModal(true);
  };

  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!templateCluster || loading) return;
    setSaving(true);
    setErrMsg('');
    try {
      await api.createSpaceTemplate({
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
      });
      setShowTplModal(false);
      await load();
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="kb-card p-4 text-xs text-slate-600 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-3">
        <span className="max-w-3xl leading-relaxed">
          {zh
            ? '自助空间模板定义了开发者一键领取空间时的默认配额、有效期与 4 项安全护栏；配好后，团队成员可在左下角「我的开发环境」按模板申请隔离空间并自动获得 AI 接入包。'
            : 'Self-service templates define default quotas, TTL, and 4 safety guardrails. Team members claim isolated spaces and AI access packs from these templates in My Dev Spaces.'}
        </span>
        <div className="flex items-center gap-2.5 shrink-0">
          <a href="#/portal" className="kb-text-link">
            <Sparkles className="w-3.5 h-3.5" />
            {zh ? '预览「我的开发环境」' : 'Preview My Dev Spaces'}
            <ArrowRight className="w-3.5 h-3.5" />
          </a>
          <button onClick={openCreateModal} className="kb-btn-primary text-xs">
            <Plus className="w-4 h-4" />
            {t.scale.newTemplate}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {templates.length === 0 ? (
          <div className="kb-card p-8 col-span-full text-center text-sm text-slate-600 dark:text-zinc-300 space-y-3">
            <p>
              {loading
                ? t.common.loading
                : zh
                  ? '还没有自助空间模板。新建一个模板后，团队成员就能在「我的开发环境」一键领取独立空间和 AI 接入包。'
                  : 'No self-service templates yet. Create one so team members can claim isolated dev spaces and AI access packs.'}
            </p>
            {!loading && (
              <div className="flex flex-wrap justify-center gap-2">
                <button onClick={openCreateModal} className="kb-btn-primary">
                  <Plus className="w-4 h-4" />
                  {t.scale.newTemplate}
                </button>
                <a href="#/portal" className="kb-btn-secondary">
                  {zh ? '查看我的开发环境' : 'View My Dev Spaces'}
                </a>
              </div>
            )}
          </div>
        ) : (
          templates.map((tpl) => (
            <SpotlightCard key={tpl.id} className="p-4">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Layers className="w-4 h-4 text-indigo-500" />
                      <h3 className="font-semibold text-sm text-slate-900 dark:text-white">{tpl.name}</h3>
                      <span className="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                        {tpl.teamId
                          ? teamDisplayName(teams.find((tm) => tm.id === tpl.teamId)?.name, tpl.teamId)
                          : zh
                            ? '全部团队可用'
                            : 'All teams'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{tpl.description || tpl.clusterName}</p>
                  </div>
                  <button
                    aria-label={t.common.delete}
                    onClick={async () => {
                      if (confirm(t.common.confirmDelete)) {
                        await api.deleteSpaceTemplate(tpl.id);
                        load();
                      }
                    }}
                    className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px] kb-mono">
                  <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                    CPU {tpl.quota.cpuLimit} / {zh ? '内存' : 'Memory'} {tpl.quota.memoryLimit}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                    {zh ? `有效期 ${tpl.ttlDays} 天` : `TTL ${tpl.ttlDays}d`}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                    {zh ? `每人最多 ${tpl.maxActivePerMember} 个` : `Max ${tpl.maxActivePerMember}/member`}
                  </span>
                </div>
              </div>
            </SpotlightCard>
          ))
        )}
      </div>

      {showTplModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateTemplate}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl max-h-[90vh] overflow-y-auto p-5 space-y-3.5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.scale.newTemplate}</h3>
              <button type="button" onClick={() => setShowTplModal(false)} className="p-1 text-slate-400 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2 rounded-xl">{errMsg}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '模板名称 *' : 'Template Name *'}</label>
                <input
                  required
                  placeholder={zh ? '产品原型环境' : 'Product prototype'}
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
                        ? zh
                          ? '请选择集群'
                          : 'Select a cluster'
                        : zh
                          ? '暂无非生产集群'
                          : 'No non-production clusters available'}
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
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '默认绑定镜像仓库' : 'Default Container Registry'}</label>
                <select
                  value={tplForm.registryId}
                  onChange={(e) => setTplForm({ ...tplForm, registryId: e.target.value })}
                  className="kb-input"
                >
                  <option value="">{zh ? '暂不绑定' : 'None'}</option>
                  {registries.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.url})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">{zh ? '每日自动休眠 (HH:MM)' : 'Daily Auto-Sleep (HH:MM)'}</label>
                <input
                  value={tplForm.autoSleepSchedule}
                  onChange={(e) => setTplForm({ ...tplForm, autoSleepSchedule: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="22:00"
                />
              </div>
            </div>
            <div>
              <label className="kb-label">{zh ? '模板说明' : 'Description'}</label>
              <input
                value={tplForm.description}
                onChange={(e) => setTplForm({ ...tplForm, description: e.target.value })}
                className="kb-input"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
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
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="kb-label">{zh ? '有效期 (天)' : 'TTL (Days)'}</label>
                <input
                  type="number"
                  min={1}
                  value={tplForm.ttlDays}
                  onChange={(e) => setTplForm({ ...tplForm, ttlDays: Number(e.target.value) })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '每人活跃上限' : 'Max / Member'}</label>
                <input
                  type="number"
                  min={1}
                  value={tplForm.maxActivePerMember}
                  onChange={(e) => setTplForm({ ...tplForm, maxActivePerMember: Number(e.target.value) })}
                  className="kb-input kb-mono"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '授权预设（AI 默认权限）' : 'Token Preset'}</label>
                <select
                  value={tplForm.defaultPreset}
                  onChange={(e) => setTplForm({ ...tplForm, defaultPreset: e.target.value })}
                  className="kb-input"
                >
                  <option value="deploy">{t.teams.presetDeploy}</option>
                  <option value="edit">{t.teams.presetEdit}</option>
                  <option value="readonly">{t.teams.presetReadonly}</option>
                </select>
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh
                ? '说明：模板默认面向全部团队开放；推荐选「应用部署」（AI 可部署与排查，但不能进容器敲命令）；若需要让 AI 进容器调试，选「开发调试」。自动休眠到点后会暂停实例，次日可在空间页一键恢复。'
                : 'Templates created by admins are available to all teams. Use Controlled Deploy for safe AI deploys, or Developer Full if pod exec is needed.'}
            </p>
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
                  <span>{zh ? '禁止挂载宿主机目录（hostPath）' : 'Block hostPath'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tplForm.blockStatefulDelete}
                    onChange={(e) => setTplForm({ ...tplForm, blockStatefulDelete: e.target.checked })}
                  />
                  <span>{zh ? '禁止删除数据盘或数据库（PVC / StatefulSet）' : 'Block Stateful Delete'}</span>
                </label>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowTplModal(false)} className="kb-btn-secondary">
                {t.common.cancel}
              </button>
              <button type="submit" disabled={saving || loading || !templateCluster} className="kb-btn-primary">
                {t.common.create}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
