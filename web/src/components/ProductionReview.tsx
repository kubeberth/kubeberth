import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, FileDiff, X } from 'lucide-react';
import { api, ProductionChange, ProductionPlan, ResourceRequest, Space } from '../api';
import { useI18n } from '../i18n';
import { computeLineDiff, diffStats, foldContext } from './yamlDiff';

export const isProduction = (space: Space) =>
  Boolean(
    space.productionReasons?.length ||
    ['prod', 'production'].includes(space.clusterEnv?.toLowerCase() || '') ||
    space.environment === 'prod'
  );

export const changeLabel = (action: ProductionChange['action'], zh: boolean) =>
  ({
    restart: zh ? '滚动重启' : 'Rolling restart',
    scale: zh ? '调整副本' : 'Scale workload',
    restore: zh ? '恢复空间配置' : 'Restore space configuration',
    apply_yaml: zh ? 'YAML 变更' : 'Apply YAML',
    delete_yaml: zh ? '删除资源' : 'Delete resource',
  })[action];

export const productionMessage = (error: unknown, zh: boolean) => {
  const raw = error instanceof Error ? error.message : '';
  if (!zh) return raw || 'Unable to complete the operation.';
  const messages: [RegExp, string][] = [
    [/requested target has changed|does not match the reviewed/, '申请中的目标已变化，请驳回并重新发起申请。'],
    [
      /preview expired|target changed|another cluster operation/,
      '目标已变化或有其他操作进行中，请刷新后重新预览。',
    ],
    [/no YAML changes detected/i, '未检测到 YAML 实质变更，请修改后再提交。'],
    [/secrets must be managed/i, '密钥属于敏感资源，请通过「存储与配置 → 密钥保险箱」管理，禁止直接编辑 YAML。'],
    [/unsupported or restricted resource kind/i, '该资源类型不支持或被安全策略禁止通过 YAML 编辑。'],
    [/metadata\.namespace/i, 'YAML 中的 metadata.namespace 必须与当前空间命名空间一致（或留空）。'],
    [/kube-root-ca\.crt/i, '系统内置 ConfigMap（kube-root-ca.crt）受保护，禁止修改或删除。'],
    [/Pod spec is immutable/i, 'Pod 配置不可直接修改，请编辑其所属的 Deployment / StatefulSet，或直接删除 Pod 触发重建。'],
    [/one Kubernetes resource/i, '每次提交仅支持编辑或创建一个 Kubernetes 资源对象。'],
    [/autoscaler ownership/, '无法核对自动扩缩配置，已暂停执行。请检查集群访问权限。'],
    [/autoscaler/, '此应用由自动扩缩控制器管理，请修改扩缩策略。'],
    [/external/, '目标由外部控制器管理，请在对应系统中变更。'],
    [/snapshot|restorable/, '没有匹配且完整的可恢复配置，请重新检查快照和目标空间。'],
    [/quota/, '目标副本数超过空间配额。'],
    [/rolling update/, '此应用已暂停、无副本或更新策略不支持滚动重启。'],
    [/different positive/, '请填写至少为 1 且与当前值不同的目标副本数。'],
    [/forbidden|denied|role/, '你没有该生产操作的权限。'],
    [/incomplete|attempted/, '未能确认全部变更已完成。请先检查实际资源及审计记录，避免重复执行。'],
  ];
  return messages.find(([re]) => re.test(raw))?.[1] || raw || '暂时无法核实生产状态，请检查集群和授权后重试。';
};

interface Props {
  space: Space;
  change: ProductionChange;
  canExecute: boolean;
  request?: ResourceRequest;
  onClose: () => void;
  onDone: (requested: boolean, change: ProductionChange) => void;
}

export function ProductionReview({ space, change, canExecute, request, onDone, onClose }: Props) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const [reason, setReason] = useState('');
  const [plan, setPlan] = useState<ProductionPlan>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState(0);
  const [yamlMode, setYamlMode] = useState<'diff' | 'full'>('diff');
  const [expandedFolds, setExpandedFolds] = useState<Record<number, boolean>>({});
  const dialog = useRef<HTMLDialogElement>(null);
  const serialized = JSON.stringify(change);
  const running = useRef(false);
  const stale = request && plan && request.previewRevision !== plan.revision;
  const isYamlChange = change.action === 'apply_yaml' || change.action === 'delete_yaml';
  const diffLines = useMemo(
    () => (plan && isYamlChange ? computeLineDiff(plan.beforeYaml || '', plan.afterYaml || '') : []),
    [plan, isYamlChange]
  );
  const diffChunks = useMemo(() => foldContext(diffLines, 3), [diffLines]);
  const stats = useMemo(() => diffStats(diffLines), [diffLines]);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let active = true;
    setPlan(undefined);
    setError('');
    api
      .previewProduction(space.id, JSON.parse(serialized) as ProductionChange)
      .then((data) => {
        if (active) setPlan(data);
      })
      .catch((err) => {
        if (active) setError(productionMessage(err, zh));
      });
    return () => {
      active = false;
    };
  }, [space.id, serialized, check, zh]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!plan || stale || !reason.trim() || running.current || (request && !canExecute)) return;
    running.current = true;
    setBusy(true);
    setError('');
    const input = { change: plan.change, revision: plan.revision, reason: reason.trim() };
    try {
      if (request) await api.approveRequest(request.id, input);
      else if (canExecute) await api.executeProduction(space.id, input);
      else await api.requestProduction(space.id, input);
      onDone(!canExecute, plan.change);
    } catch (err) {
      setPlan(undefined);
      setError(productionMessage(err, zh));
    } finally {
      setBusy(false);
      running.current = false;
    }
  };
  return (
    <dialog
      ref={dialog}
      aria-labelledby="prod-review-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      className={`!m-auto max-h-[90vh] ${isYamlChange ? 'w-[min(94vw,840px)]' : 'w-[min(92vw,560px)]'} rounded-2xl bg-white p-0 text-slate-800 shadow-2xl backdrop:bg-slate-950/45 dark:bg-zinc-900 dark:text-zinc-100`}
    >
      <form onSubmit={submit} className="space-y-4 p-5 text-sm">
        <div className="flex items-center justify-between">
          <h2 id="prod-review-title" className="font-semibold text-lg">
            {zh ? '生产变更预览' : 'Production preview'} · {changeLabel(change.action, zh)}
          </h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="kb-btn-secondary"
            aria-label={zh ? '关闭' : 'Close'}
          >
            <X size={16} />
          </button>
        </div>
        <p className="break-all font-medium">
          {space.teamName || space.teamId} / {space.clusterName} / {space.name} ({space.namespace})
        </p>
        {request && (
          <div className="rounded-lg bg-slate-100 p-3 dark:bg-zinc-800 break-words">
            {zh ? '申请人' : 'Requested by'} @{request.username} · {request.reason}
          </div>
        )}
        {!plan && !error && <p role="status">{zh ? '正在核对目标和影响范围…' : 'Checking targets and impact…'}</p>}
        {error && (
          <div role="alert">
            <p className="text-rose-700 dark:text-rose-300 mb-2">{error}</p>
            <button type="button" className="kb-btn-secondary" onClick={() => setCheck((n) => n + 1)}>
              {zh ? '重新预览' : 'Preview again'}
            </button>
          </div>
        )}
        {plan && (
          <>
            <div className="space-y-2 rounded-xl bg-slate-50 p-3 dark:bg-zinc-800">
              <strong>
                {plan.snapshotLabel || (zh ? '变更对象' : 'Affected objects')} · {plan.objects.length}
              </strong>
              <ul className="max-h-36 overflow-auto font-mono text-xs break-all">
                {plan.objects.map((obj) => (
                  <li key={obj}>{obj}</li>
                ))}
              </ul>
              {plan.workload && (
                <p>
                  {zh ? '副本数' : 'Replicas'}　{plan.workload.desired} →{' '}
                  {change.action === 'scale' ? change.replicas : plan.workload.desired}　·　
                  {zh ? '当前就绪' : 'Ready'} {plan.workload.ready}/{plan.workload.desired}
                </p>
              )}
            </div>
            {isYamlChange && (
              <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
                <div className="px-3 py-2 bg-slate-100/80 dark:bg-zinc-800/80 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <FileDiff size={14} className="text-indigo-500" />
                    <span className="font-semibold">
                      {plan.operation === 'create'
                        ? (zh ? '新增资源 YAML' : 'New Resource YAML')
                        : plan.operation === 'delete'
                          ? (zh ? '待删除资源 YAML' : 'Resource YAML to Delete')
                          : (zh ? 'YAML 变更对比' : 'YAML Diff')}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 kb-mono">+{stats.added}</span>
                    <span className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 kb-mono">-{stats.removed}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setYamlMode('diff')}
                      className={`px-2 py-0.5 rounded-md cursor-pointer ${yamlMode === 'diff' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-white/10'}`}
                    >
                      Diff
                    </button>
                    <button
                      type="button"
                      onClick={() => setYamlMode('full')}
                      className={`px-2 py-0.5 rounded-md cursor-pointer ${yamlMode === 'full' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-white/10'}`}
                    >
                      {zh ? '完整 YAML' : 'Full YAML'}
                    </button>
                  </div>
                </div>
                {yamlMode === 'diff' ? (
                  <div className="max-h-72 overflow-auto bg-slate-950 text-zinc-200 text-[11px] kb-mono leading-5">
                    {diffChunks.map((ch, idx) =>
                      ch.kind === 'fold' && !expandedFolds[idx] ? (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setExpandedFolds((prev) => ({ ...prev, [idx]: true }))}
                          className="w-full text-left px-3 py-1 bg-slate-900/90 text-slate-400 hover:text-slate-200 border-y border-white/5 cursor-pointer"
                        >
                          ⋯ {zh ? `展开未变更的 ${ch.count} 行` : `Show ${ch.count} unchanged lines`}
                        </button>
                      ) : (
                        ch.lines.map((ln, li) => (
                          <div
                            key={`${idx}-${li}`}
                            className={`px-3 whitespace-pre-wrap break-all ${
                              ln.type === 'add'
                                ? 'bg-emerald-500/20 text-emerald-200'
                                : ln.type === 'del'
                                  ? 'bg-rose-500/20 text-rose-200'
                                  : 'text-zinc-400'
                            }`}
                          >
                            <span className="inline-block w-4 select-none opacity-70">{ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}</span>
                            {ln.text}
                          </div>
                        ))
                      )
                    )}
                  </div>
                ) : (
                  <pre className="max-h-72 overflow-auto p-3 bg-slate-950 text-zinc-100 text-[11px] kb-mono whitespace-pre-wrap break-all">
                    {plan.afterYaml || plan.beforeYaml || ''}
                  </pre>
                )}
              </div>
            )}
            {plan.managedBy && (
              <div className="flex gap-2 rounded-xl bg-rose-50 p-3 text-rose-800 dark:bg-rose-950/40 dark:text-rose-200 text-xs">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                <span>
                  {zh
                    ? `注意：此对象当前由外部控制器（${plan.managedBy}）管理，手动修改 YAML 可能被上游控制器自动覆盖。`
                    : `Warning: managed by ${plan.managedBy}. Manual YAML changes may be reverted by its controller.`}
                </span>
              </div>
            )}
            <div className="flex gap-2 rounded-xl bg-amber-50 p-3 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle size={17} className="mt-0.5 shrink-0" />
              <div>
                {change.action === 'restore'
                  ? zh
                    ? '会重新应用上列配置，可能影响空间内其他应用。不会恢复数据库、卷数据、密钥或网关路由，也不会删除新增对象。执行后请核对业务。'
                    : 'This re-applies the listed objects across the space. It does not restore databases, volumes, secrets or routes, or delete new resources. Verify the service afterwards.'
                  : isYamlChange
                    ? zh
                      ? '执行前系统将自动创建一份空间配置快照（可在「安全与治理 → 配置快照」一键回滚），全部改动记入操作审计。执行后请核对副本与业务访问。'
                      : 'A safety configuration snapshot will be taken automatically before applying this change, and the operation is fully audited. Verify workloads and access afterwards.'
                    : zh
                      ? '仅修改所选工作负载。单副本重启或缩容可能中断请求。请先核对可用容量和就绪探针，执行后检查新副本和业务访问。'
                      : 'Only the selected workload will change. Review capacity and readiness probes. Single-replica restarts or scale-downs can affect traffic. Verify the rollout and service.'}
              </div>
            </div>
            {stale && (
              <p role="alert" className="text-rose-700 dark:text-rose-300">
                {zh
                  ? '目标已发生变化。本申请无法执行，请驳回后重新申请。'
                  : 'Target changed. Reject this request and submit a new one.'}
              </p>
            )}
            {!stale && (
              <label className="block font-medium">
                {zh ? '变更原因（记录到审计）' : 'Reason for change (audited)'}
                <textarea
                  className="kb-input mt-2 w-full"
                  rows={3}
                  required
                  disabled={busy}
                  maxLength={500}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder={
                    zh
                      ? '写明目的和关联工单，不要填写敏感信息'
                      : 'Purpose or ticket reference. No sensitive information.'
                  }
                />
              </label>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={busy} className="kb-btn-secondary" onClick={onClose}>
            {zh ? '取消' : 'Cancel'}
          </button>
          <button type="submit" disabled={!plan || !!stale || busy || !reason.trim()} className="kb-btn-primary">
            {busy
              ? zh
                ? '处理中…'
                : 'Submitting…'
              : request
                ? zh
                  ? '批准并执行'
                  : 'Approve and execute'
                : canExecute
                  ? zh
                    ? '确认执行'
                    : 'Confirm execution'
                  : zh
                    ? '提交申请'
                    : 'Request change'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
