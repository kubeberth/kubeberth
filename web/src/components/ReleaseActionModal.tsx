import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  FileDiff,
  Loader2,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, AppRelease, ReleaseDiffItem, ReleaseQuotaCheck, ReleaseTrack } from '../api';
import { formatEnvLabel } from '../envLabel';
import { isQuotaCheckBlocked, QuotaCheckNotice, sanitizeDisplayReason } from './QuotaCheckNotice';

export type ReleaseActionMode =
  | 'test_deploy'
  | 'test_rollback'
  | 'prod_promote'
  | 'prod_rollback'
  | 'prod_approve';

export interface ComponentChangeSummary {
  resource: string;
  kind: string;
  name: string;
  action: 'create' | 'update' | 'retain' | 'unchanged';
  badge: string;
  detail: string;
  beforeImage?: string;
  afterImage?: string;
  beforeReplicas?: number;
  afterReplicas?: number;
}

function splitImageRef(img?: string): { repo: string; ref: string } {
  const s = (img || '').trim();
  if (!s) return { repo: '', ref: '' };
  const digestIdx = s.indexOf('@sha256:');
  if (digestIdx !== -1) {
    return { repo: s.slice(0, digestIdx), ref: '@' + s.slice(digestIdx + 8, digestIdx + 15) };
  }
  const lastSlash = s.lastIndexOf('/');
  const lastColon = s.lastIndexOf(':');
  if (lastColon > lastSlash) {
    return { repo: s.slice(0, lastColon), ref: s.slice(lastColon + 1) };
  }
  return { repo: s, ref: '' };
}

function formatImageDiff(beforeImg: string, afterImg: string): string {
  const b = splitImageRef(beforeImg);
  const a = splitImageRef(afterImg);
  if (b.repo && b.repo === a.repo && b.ref && a.ref) {
    return `${b.ref} → ${a.ref}`;
  }
  return `${shortImage(beforeImg)} → ${shortImage(afterImg)}`;
}

export function shortImage(img?: string): string {
  const s = (img || '').trim();
  if (!s) return '—';
  const noDigest = s.includes('@sha256:') ? s.split('@sha256:')[0] + '@' + s.split('@sha256:')[1].slice(0, 7) : s;
  const parts = noDigest.split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : parts[parts.length - 1];
}

function firstImageFromYaml(yaml?: string): string {
  if (!yaml) return '';
  const m = yaml.match(/^\s*image:\s*["']?([^"'\s#]+)["']?/m);
  return m ? m[1].trim() : '';
}

function replicasFromYaml(yaml?: string): number | undefined {
  if (!yaml) return undefined;
  const m = yaml.match(/^\s*replicas:\s*(\d+)/m);
  return m ? Number(m[1]) : undefined;
}

export function summarizeDiffItems(diffs: ReleaseDiffItem[], zh: boolean, isRollback: boolean): ComponentChangeSummary[] {
  return diffs.map((d) => {
    const beforeImg = firstImageFromYaml(d.beforeYaml);
    const afterImg = firstImageFromYaml(d.afterYaml);
    const beforeRep = replicasFromYaml(d.beforeYaml);
    const afterRep = replicasFromYaml(d.afterYaml);

    if (d.action === 'create') {
      return {
        resource: d.resource,
        kind: d.kind,
        name: d.name,
        action: 'create',
        badge: zh ? '新增' : 'New',
        detail: afterImg
          ? `${shortImage(afterImg)}${afterRep !== undefined ? ` · ${afterRep} 副本` : ''}`
          : zh ? '新创建资源' : 'New resource',
        afterImage: afterImg || undefined,
        afterReplicas: afterRep,
      };
    }

    if (d.action === 'update') {
      const details: string[] = [];
      const imgChanged = Boolean(beforeImg && afterImg && beforeImg !== afterImg);
      const repChanged = beforeRep !== undefined && afterRep !== undefined && beforeRep !== afterRep;
      if (imgChanged) details.push(formatImageDiff(beforeImg, afterImg));
      if (repChanged) details.push(`${zh ? '副本' : 'Rep'} ${beforeRep} → ${afterRep}`);
      if (details.length === 0) {
        const lineMatch = d.summary?.match(/^\+(\d+) \/ -(\d+)/);
        details.push(
          lineMatch
            ? (zh ? `配置 +${lineMatch[1]} / -${lineMatch[2]} 行` : `+${lineMatch[1]} / -${lineMatch[2]} lines`)
            : (zh ? '配置规格变更' : 'Spec updated')
        );
      }
      let badge = zh ? '配置变更' : 'Config';
      if (isRollback) badge = imgChanged ? (zh ? '镜像回滚' : 'Revert') : (zh ? '配置回滚' : 'Revert');
      else if (imgChanged) badge = zh ? '镜像升级' : 'Upgrade';
      else if (repChanged) badge = zh ? '扩缩副本' : 'Scale';

      return {
        resource: d.resource,
        kind: d.kind,
        name: d.name,
        action: 'update',
        badge,
        detail: details.join(' · '),
        beforeImage: beforeImg || undefined,
        afterImage: afterImg || undefined,
        beforeReplicas: beforeRep,
        afterReplicas: afterRep,
      };
    }

    return {
      resource: d.resource,
      kind: d.kind,
      name: d.name,
      action: d.action === 'retain' ? 'retain' : 'unchanged',
      badge: zh ? '不变' : 'Same',
      detail: zh ? '保持原样' : 'Unchanged',
    };
  });
}

interface Props {
  track: ReleaseTrack;
  release: AppRelease;
  currentVersion?: string;
  mode: ReleaseActionMode;
  canExecute: boolean;
  zh: boolean;
  onClose: () => void;
  onInspectRawDiff: (
    diffs: ReleaseDiffItem[],
    meta: { targetSpaceName: string; targetNamespace: string; clusterName: string; stage: 'test' | 'prod'; stageLabel: string }
  ) => void;
  onConfirm: (opts: {
    reason: string;
    executeNow: boolean;
    diffs: ReleaseDiffItem[];
    summaries: ComponentChangeSummary[];
  }) => Promise<void>;
}

export const ReleaseActionModal: React.FC<Props> = ({
  track,
  release,
  currentVersion,
  mode,
  canExecute,
  zh,
  onClose,
  onInspectRawDiff,
  onConfirm,
}) => {
  const stage: 'test' | 'prod' = mode === 'test_deploy' || mode === 'test_rollback' ? 'test' : 'prod';
  const isRollback = mode === 'test_rollback' || mode === 'prod_rollback';
  const isProd = stage === 'prod';
  const stageLabel = formatEnvLabel(isProd ? track.prodEnv || 'prod' : track.testEnv || 'test', zh);
  const deployingRelease =
    track.deployingProdRelease ||
    track.releaseSummary?.deployingProdRelease ||
    (track.releases || []).find((r) => r.prodStatus === 'deploying') ||
    (release.prodStatus === 'deploying' ? release : undefined);
  const blockedByDeploying = isProd && Boolean(deployingRelease);

  const [loadingDiff, setLoadingDiff] = useState(true);
  const [diffErr, setDiffErr] = useState('');
  const [diffs, setDiffs] = useState<ReleaseDiffItem[]>([]);
  const [quotaCheck, setQuotaCheck] = useState<ReleaseQuotaCheck | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [meta, setMeta] = useState({
    targetSpaceName: isProd ? track.prodSpaceName || '' : track.testSpaceName || '',
    targetNamespace: isProd ? track.prodNamespace || '' : track.testNamespace || '',
    clusterName: '',
  });
  const [reason, setReason] = useState(() => {
    if (mode === 'prod_rollback') {
      return zh
        ? `回滚生产至 ${release.version}${currentVersion ? `（原 ${currentVersion}）` : ''}`
        : `Roll back production to ${release.version}`;
    }
    if (mode === 'prod_approve') {
      return zh ? `审核通过，上线 ${release.version}` : `Approved ${release.version}`;
    }
    if (mode === 'prod_promote') {
      return zh ? `发布 ${track.name} ${release.version} 到生产` : `Release ${track.name} ${release.version} to prod`;
    }
    return '';
  });
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  useEffect(() => {
    let active = true;
    setLoadingDiff(true);
    setDiffErr('');
    setDiffs([]);
    setQuotaCheck(null);
    setSubmitErr('');
    setFilterQuery('');
    api
      .diffRelease(release.id, stage)
      .then((res) => {
        if (!active) return;
        setDiffs(res.diffs || []);
        setQuotaCheck(res.quotaCheck || null);
        setMeta({
          targetSpaceName: res.targetSpaceName || (isProd ? track.prodSpaceName || '' : track.testSpaceName || ''),
          targetNamespace: res.targetNamespace || (isProd ? track.prodNamespace || '' : track.testNamespace || ''),
          clusterName: res.clusterName || '',
        });
      })
      .catch((err: any) => {
        if (!active) return;
        setQuotaCheck(null);
        setDiffErr(err?.message || (zh ? '暂时无法获取资源差异，请检查目标集群连接。' : 'Could not load change preview.'));
      })
      .finally(() => {
        if (active) setLoadingDiff(false);
      });
    return () => {
      active = false;
    };
  }, [release.id, stage, isProd, track.prodSpaceName, track.testSpaceName, track.prodNamespace, track.testNamespace, zh]);

  const blockedByQuota = isQuotaCheckBlocked(quotaCheck);

  const summaries = useMemo(() => summarizeDiffItems(diffs, zh, isRollback), [diffs, zh, isRollback]);
  const changed = useMemo(() => summaries.filter((s) => s.action === 'create' || s.action === 'update'), [summaries]);
  const untouchedCount = summaries.length - changed.length;
  const visibleChanged = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return changed;
    return changed.filter((s) => s.name.toLowerCase().includes(q) || s.kind.toLowerCase().includes(q) || s.detail.toLowerCase().includes(q));
  }, [changed, filterQuery]);

  const title = (() => {
    switch (mode) {
      case 'test_deploy':
        return zh ? `升级测试环境至 ${release.version}` : `Upgrade Test to ${release.version}`;
      case 'test_rollback':
        return zh ? `回滚测试环境至 ${release.version}` : `Roll back Test to ${release.version}`;
      case 'prod_promote':
        return canExecute
          ? (zh ? `升级生产环境至 ${release.version}` : `Upgrade Production to ${release.version}`)
          : (zh ? `申请升级生产至 ${release.version}` : `Request Production Upgrade to ${release.version}`);
      case 'prod_rollback':
        return canExecute
          ? (zh ? `回滚生产环境至 ${release.version}` : `Roll back Production to ${release.version}`)
          : (zh ? `申请回滚生产至 ${release.version}` : `Request Production Rollback to ${release.version}`);
      case 'prod_approve':
        return zh ? `批准并上线 ${release.version}` : `Approve & Deploy ${release.version}`;
    }
  })();

  const handleRun = async (executeNow: boolean) => {
    if (blockedByDeploying) {
      setSubmitErr(
        zh
          ? `版本 ${deployingRelease?.version || ''} 正在部署中（尚未就绪），请等待当前滚动结束后再发起新的生产操作。`
          : `Release ${deployingRelease?.version || ''} is currently deploying (not ready). Wait until it settles before starting another production action.`
      );
      return;
    }
    if (blockedByQuota) {
      setSubmitErr(
        sanitizeDisplayReason(quotaCheck?.summary) ||
          (zh ? '目标空间配额不足，请扩容配额或调低资源规格后重试。' : 'Target space quota exceeded. Adjust quota or resource limits and retry.')
      );
      return;
    }
    if (isProd && !reason.trim()) {
      setSubmitErr(zh ? '请填写操作说明（将记录到操作审计）。' : 'Please provide a change reason.');
      return;
    }
    setSubmitting(true);
    setSubmitErr('');
    try {
      await onConfirm({ reason: reason.trim(), executeNow, diffs, summaries });
    } catch (err: any) {
      setSubmitErr(err?.message || (zh ? '操作未能完成，请稍后重试。' : 'Operation failed.'));
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 !m-0 z-50 bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={() => !submitting && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl max-h-[86vh] flex flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Clean Header */}
        <div className="px-5 py-4 border-b border-slate-200/80 dark:border-white/10 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              {isRollback && <RotateCcw className="w-4 h-4 text-amber-600 shrink-0" />}
              <span>{title}</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 flex items-center flex-wrap gap-1.5">
              <span>{meta.targetSpaceName || stageLabel}</span>
              {meta.targetNamespace && <span className="kb-mono text-slate-400">({meta.targetNamespace})</span>}
              {currentVersion && currentVersion !== release.version && (
                <>
                  <span>·</span>
                  <span className="kb-mono">{currentVersion}</span>
                  <ArrowRight className="w-3 h-3 text-slate-400" />
                  <span className="kb-mono font-semibold text-slate-900 dark:text-white">{release.version}</span>
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={zh ? '关闭' : 'Close'}
            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-sm">
          {blockedByDeploying && (
            <div role="alert" className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              {zh
                ? `当前已有版本 ${deployingRelease?.version || ''} 正在部署中（尚未就绪），已禁止重复下发生产变更。`
                : `Release ${deployingRelease?.version || ''} is currently deploying (not ready). Duplicate production changes are blocked.`}
            </div>
          )}

          {submitErr && (
            <div role="alert" className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/25 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {submitErr}
            </div>
          )}

          {isProd && release.prodStatus === 'failed' && release.prodStatusReason && (
            <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/25 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 space-y-1">
              <div className="font-medium">{zh ? '上次部署失败原因' : 'Previous deployment failure reason'}</div>
              <p className="break-words whitespace-pre-wrap">{sanitizeDisplayReason(release.prodStatusReason)}</p>
            </div>
          )}

          {!loadingDiff && <QuotaCheckNotice quotaCheck={quotaCheck} zh={zh} />}

          {/* Compact Change Summary */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="text-slate-600 dark:text-zinc-300 font-medium">
                {loadingDiff
                  ? (zh ? '正在对比目标环境…' : 'Comparing target…')
                  : zh
                    ? `变更影响：${changed.length} 项变更${untouchedCount > 0 ? ` · ${untouchedCount} 项无变化跳过` : ''}`
                    : `Impact: ${changed.length} changed${untouchedCount > 0 ? ` · ${untouchedCount} unchanged` : ''}`}
              </div>
              {!loadingDiff && diffs.length > 0 && (
                <button
                  type="button"
                  onClick={() => onInspectRawDiff(diffs, { ...meta, stage, stageLabel })}
                  className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  <FileDiff className="w-3.5 h-3.5" />
                  {zh ? 'YAML 差异' : 'YAML diff'}
                </button>
              )}
            </div>

            {!loadingDiff && changed.length > 6 && (
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder={zh ? `筛选 ${changed.length} 项变更组件…` : `Filter ${changed.length} changed components…`}
                  className="kb-input !pl-8 py-1.5 text-xs"
                />
              </div>
            )}

            {loadingDiff ? (
              <div className="rounded-xl border border-slate-200/80 dark:border-white/10 py-6 flex items-center justify-center gap-2 text-xs text-slate-500">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-500" />
                {zh ? '正在识别变更组件…' : 'Calculating diff…'}
              </div>
            ) : diffErr ? (
              <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
                {diffErr}
              </div>
            ) : changed.length === 0 ? (
              <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02] px-3.5 py-3 text-xs text-slate-600 dark:text-zinc-300 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                <span>
                  {zh
                    ? `目标环境配置已与 ${release.version} 一致（共 ${diffs.length} 项资源无差异），确认后仍会刷新发布记录。`
                    : `Target space already matches ${release.version} (${diffs.length} resources checked).`}
                </span>
              </div>
            ) : (
              <div className="rounded-xl border border-slate-200/80 dark:border-white/10 overflow-hidden max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-white/5">
                {visibleChanged.map((item) => (
                  <div key={item.resource} className="px-3.5 py-2 flex items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[11px] font-medium shrink-0 ${
                          item.action === 'create'
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : isRollback
                              ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
                              : 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                        }`}
                      >
                        {item.badge}
                      </span>
                      <span className="font-semibold text-slate-900 dark:text-white truncate">{item.name}</span>
                      <span className="text-[11px] text-slate-400 shrink-0">{item.kind}</span>
                    </div>
                    <span className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400 truncate max-w-[260px]" title={item.detail}>
                      {item.detail}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {isProd && (
            <div className="space-y-3">
              <div>
                <label className="kb-label">{zh ? '变更说明（写入审计） *' : 'Change reason (audited) *'}</label>
                <input
                  required
                  disabled={submitting}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className="kb-input"
                  placeholder={zh ? '简述本次上线或回滚目的' : 'Reason for this production change'}
                />
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                {zh
                  ? '执行前自动保存当前快照；批准或下发成功不代表已就绪，请通过实时滚动进度窗口确认全部副本就绪。'
                  : 'Auto-snapshots current config before applying. Approval or dispatch does not mean ready; monitor live rollout until all replicas are ready.'}
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/40 flex items-center justify-between gap-2">
          <div>
            {isProd && canExecute && mode !== 'prod_approve' && (
              <button
                type="button"
                disabled={submitting || loadingDiff || blockedByDeploying || blockedByQuota}
                onClick={() => handleRun(false)}
                className="text-xs text-slate-500 hover:text-indigo-600 dark:text-zinc-400 hover:underline cursor-pointer disabled:opacity-40"
              >
                {zh ? '仅提审批单' : 'Submit for approval only'}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" disabled={submitting} onClick={onClose} className="kb-btn-secondary">
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              disabled={submitting || loadingDiff || blockedByDeploying || blockedByQuota}
              onClick={() => handleRun(isProd ? canExecute : true)}
              className={isRollback ? 'kb-btn-primary !bg-amber-600 hover:!bg-amber-700' : 'kb-btn-primary'}
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {mode === 'test_deploy' && (zh ? '确认升级测试' : 'Upgrade Test')}
              {mode === 'test_rollback' && (zh ? '确认回滚测试' : 'Roll back Test')}
              {mode === 'prod_approve' && (zh ? '批准并立即上线' : 'Approve & Deploy')}
              {mode === 'prod_promote' &&
                (canExecute ? (zh ? '确认并立即上线' : 'Deploy Now') : (zh ? '提交上线审批' : 'Request Approval'))}
              {mode === 'prod_rollback' &&
                (canExecute ? (zh ? '确认并立即回滚' : 'Roll back Now') : (zh ? '提交回滚审批' : 'Request Rollback'))}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
