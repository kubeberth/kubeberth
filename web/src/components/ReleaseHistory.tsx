import { useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  FileDiff,
  Lock,
  RotateCcw,
  Search,
} from 'lucide-react';
import type { AppRelease, ReleaseTrack, Space } from '../api';
import { useI18n } from '../i18n';
import { stageStatus, shortTime, Stage } from './workbench';
import { formatEnvLabel } from '../envLabel';

interface Props {
  track: ReleaseTrack;
  canExecute: boolean;
  production?: Space;
  busy: boolean;
  onDiff: (rel: AppRelease, stage: 'test' | 'prod') => void;
  onDeploy: (rel: AppRelease) => void;
  onVerify: (rel: AppRelease) => void;
  onRequest: (rel: AppRelease) => void;
  onRestore: (space: Space, rel: AppRelease) => void;
  onExport: (rel: AppRelease) => void;
}

type VersionFilter = 'all' | 'review' | 'live' | 'issue';
const PAGE_SIZE = 10;

export function ReleaseHistory({
  track: tr,
  production,
  canExecute,
  busy,
  onDiff,
  onDeploy,
  onVerify,
  onRequest,
  onRestore,
  onExport,
}: Props) {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<VersionFilter>('all');
  const [page, setPage] = useState(1);

  const stages: { stage: Stage; title: string; id?: string; name?: string; ns?: string }[] = [
    {
      stage: 'dev',
      title: formatEnvLabel(tr.devEnv || 'dev', zh),
      id: tr.devSpaceId,
      name: tr.devSpaceName,
      ns: tr.devNamespace,
    },
    ...(tr.testSpaceId
      ? [{
          stage: 'test' as Stage,
          title: formatEnvLabel(tr.testEnv || 'test', zh),
          id: tr.testSpaceId,
          name: tr.testSpaceName,
          ns: tr.testNamespace,
        }]
      : []),
    {
      stage: 'prod',
      title: formatEnvLabel(tr.prodEnv || 'prod', zh),
      id: tr.prodSpaceId,
      name: tr.prodSpaceName,
      ns: tr.prodNamespace,
    },
  ];

  const runs = tr.releases || [];
  const liveRelease = runs.find((r) => r.prodStatus === 'deployed') || null;
  const activeRelease =
    runs.find(
      (r) =>
        r.id !== liveRelease?.id &&
        (r.prodStatus === 'approval_pending' ||
          r.prodStatus === 'failed' ||
          r.testStatus === 'failed' ||
          (tr.testSpaceId && r.testStatus === 'deployed' && !r.testVerifiedAt) ||
          r.prodStatus === 'pending')
    ) || null;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return runs.filter((rel) => {
      if (q) {
        const hit =
          rel.version.toLowerCase().includes(q) ||
          (rel.notes || '').toLowerCase().includes(q) ||
          (rel.createdBy || '').toLowerCase().includes(q) ||
          (rel.images || []).some((img) => img.toLowerCase().includes(q));
        if (!hit) return false;
      }
      if (statusFilter === 'live') return rel.prodStatus === 'deployed';
      if (statusFilter === 'issue')
        return rel.prodStatus === 'failed' || rel.prodStatus === 'rolled_back' || rel.testStatus === 'failed';
      if (statusFilter === 'review')
        return (
          rel.prodStatus === 'approval_pending' ||
          (!!tr.testSpaceId && rel.testStatus === 'deployed' && !rel.testVerifiedAt)
        );
      return true;
    });
  }, [runs, query, statusFilter, tr.testSpaceId]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const renderActions = (rel: AppRelease) => {
    const activeReview = rel.prodStatus === 'approval_pending';
    const testRun = !!tr.testSpaceId && rel.testStatus !== 'pending';
    const allowedToSubmit =
      tr.prodSpaceId &&
      (!tr.requireTestPass || !tr.testSpaceId || rel.testStatus === 'verified') &&
      ['pending', 'failed'].includes(rel.prodStatus);
    const hasRun = ['deployed', 'rolled_back', 'failed'].includes(rel.prodStatus);

    return (
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {tr.testSpaceId && (
          <>
            <button
              className="kb-btn-secondary py-1 px-2 text-xs"
              disabled={busy}
              onClick={() => onDiff(rel, 'test')}
              title={text('对比测试环境变更', 'Compare with test')}
            >
              <FileDiff size={13} />
              {text('测试差异', 'Test diff')}
            </button>
            {rel.testStatus === 'deployed' && (
              <button
                className="kb-btn-secondary py-1 px-2 text-xs text-emerald-700 dark:text-emerald-300"
                disabled={busy}
                onClick={() => onVerify(rel)}
              >
                <CheckCircle2 size={13} />
                {t.releases.verifyTest}
              </button>
            )}
            <button
              className={testRun ? 'kb-btn-secondary py-1 px-2 text-xs' : 'kb-btn-primary py-1 px-2 text-xs'}
              disabled={busy || activeReview}
              title={activeReview ? text('生产审批进行中，请先处理当前申请。', 'Resolve pending production review first.') : undefined}
              onClick={() => onDeploy(rel)}
            >
              {testRun ? text('重部署测试', 'Redeploy') : t.releases.promoteTest}
            </button>
          </>
        )}
        {tr.prodSpaceId && (!tr.requireTestPass || testRun || !tr.testSpaceId) && (
          <button
            className="kb-btn-secondary py-1 px-2 text-xs"
            disabled={busy}
            onClick={() => onDiff(rel, 'prod')}
            title={text('对比生产环境变更', 'Compare with production')}
          >
            <FileDiff size={13} />
            {text('生产差异', 'Prod diff')}
          </button>
        )}
        {allowedToSubmit && (
          <button className="kb-btn-primary py-1 px-2 text-xs" disabled={busy} onClick={() => onRequest(rel)}>
            {t.releases.promoteProd}
          </button>
        )}
        {activeReview && tr.prodSpaceId && (
          <a
            className="kb-btn-secondary py-1 px-2 text-xs"
            href={
              '#/approvals?space=' +
              encodeURIComponent(tr.prodSpaceId) +
              '&q=' +
              encodeURIComponent(rel.prodApprovalRequestId || tr.name)
            }
          >
            <Clock size={13} />
            {text('审批进度', 'Approval')}
          </a>
        )}
        {rel.prodStatus === 'deployed' && rel.prodPreSnapshotId && (
          <button
            className="kb-btn-secondary py-1 px-2 text-xs"
            disabled={!production || busy}
            title={!production ? text('请先在生产应用页面加载运行状态后再恢复配置', 'Open Production view to restore.') : undefined}
            onClick={() => production && onRestore(production, rel)}
          >
            <RotateCcw size={13} />
            {canExecute ? text('恢复', 'Restore') : text('申请恢复', 'Req. restore')}
          </button>
        )}
        {(hasRun || activeReview) && tr.prodSpaceId && (
          <a className="kb-text-link text-xs px-1" href={'#/production/' + tr.prodSpaceId}>
            {text('线上', 'Live')}
            <ArrowRight size={12} />
          </a>
        )}
        <button
          type="button"
          disabled={busy}
          className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer"
          title={text('导出 Helm v3 包 (.tgz)', 'Export Helm v3 package (.tgz)')}
          aria-label={t.releases.exportHelm}
          onClick={() => onExport(rel)}
        >
          <Download size={14} />
        </button>
      </div>
    );
  };

  return (
    <div className="kb-release-history space-y-4">
      {/* Stage Pipeline Header */}
      <ol className="kb-route-head">
        {stages.map(({ stage, title, id, name, ns }, i) => (
          <li key={stage}>
            <span aria-hidden="true">{i + 1}</span>
            <div>
              <strong>{title}</strong>
              {id ? (
                <a href={(stage === 'prod' ? '#/production/' : '#/spaces/') + id} title={ns || name}>
                  {name || id}
                </a>
              ) : (
                <small>{text('未关联', 'Not linked')}</small>
              )}
            </div>
            {i < stages.length - 1 && <ArrowRight size={17} />}
          </li>
        ))}
      </ol>

      {/* Current Live + Active Focus Cards */}
      {runs.length > 0 && (liveRelease || activeRelease) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 px-4">
          <div className="rounded-xl border border-emerald-200/80 dark:border-emerald-500/25 bg-emerald-50/40 dark:bg-emerald-500/5 p-3.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                {text('当前线上版本', 'Currently live')}
              </div>
              {liveRelease ? (
                <>
                  <div className="flex items-center gap-2 mt-0.5">
                    <span className="text-base font-bold kb-mono text-slate-900 dark:text-white">{liveRelease.version}</span>
                    {liveRelease.prodDeployedAt && (
                      <span className="text-[11px] text-slate-500 dark:text-zinc-400">{shortTime(liveRelease.prodDeployedAt)}</span>
                    )}
                  </div>
                  {liveRelease.notes && <p className="text-xs text-slate-600 dark:text-zinc-300 truncate mt-0.5">{liveRelease.notes}</p>}
                </>
              ) : (
                <div className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                  {text('尚无版本上线生产', 'No version deployed to production yet')}
                </div>
              )}
            </div>
            {liveRelease && tr.prodSpaceId && (
              <a href={'#/production/' + tr.prodSpaceId} className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0">
                {text('查看线上', 'View live')}
              </a>
            )}
          </div>

          <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-500/25 bg-indigo-50/40 dark:bg-indigo-500/5 p-3.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-indigo-700 dark:text-indigo-300">
                {text('进行中 / 最新待处理', 'In progress')}
              </div>
              {activeRelease ? (
                <>
                  <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                    <span className="text-base font-bold kb-mono text-slate-900 dark:text-white">{activeRelease.version}</span>
                    <span className="kb-release-state" data-tone={stageStatus(tr.testSpaceId ? 'test' : 'prod', tr, activeRelease, zh).tone}>
                      {activeRelease.prodStatus === 'approval_pending'
                        ? text('待生产审批', 'Pending approval')
                        : activeRelease.prodStatus === 'failed'
                          ? text('生产发布失败', 'Prod failed')
                          : tr.testSpaceId && activeRelease.testStatus === 'deployed' && !activeRelease.testVerifiedAt
                            ? text('待测试验收', 'Awaiting sign-off')
                            : stageStatus(tr.testSpaceId ? 'test' : 'prod', tr, activeRelease, zh).label}
                    </span>
                  </div>
                  {activeRelease.notes && <p className="text-xs text-slate-600 dark:text-zinc-300 truncate mt-0.5">{activeRelease.notes}</p>}
                </>
              ) : (
                <div className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                  {text('当前无待处理版本', 'No pending release')}
                </div>
              )}
            </div>
            {activeRelease && tr.prodSpaceId && activeRelease.prodStatus === 'approval_pending' && (
              <a href={'#/approvals?space=' + encodeURIComponent(tr.prodSpaceId)} className="kb-btn-primary py-1 px-2.5 text-xs shrink-0">
                {text('去审批', 'Review')}
              </a>
            )}
          </div>
        </div>
      )}

      {/* Immutability Note + Filter Bar */}
      {!runs.length ? (
        <p className="kb-soft-message mx-4 mb-4">
          {text(
            '从开发空间创建发布版本后，在这里查看测试验收、对比差异和生产审批进度。',
            'Create a version from development to compare diffs, sign off tests, and approve production releases.'
          )}
        </p>
      ) : (
        <div className="px-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                ['all', text('全部', 'All')],
                ['review', text('待验收 / 审批中', 'Pending')],
                ['live', text('已上线', 'Live')],
                ['issue', text('失败 / 已回滚', 'Issues')],
              ] as [VersionFilter, string][]).map(([key, label]) => (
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
            <div className="relative w-full sm:w-60">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => { setQuery(e.target.value); setPage(1); }}
                placeholder={text('搜版本号、说明或镜像…', 'Search version, notes, image…')}
                className="kb-input pl-8 py-1.5 text-xs"
              />
            </div>
          </div>

          <p className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1.5">
            <Lock className="w-3 h-3 shrink-0" />
            {text(
              '已创建的版本为不可变快照，如需修改配置或代码，请在开发空间调整后新建更高版本号；调整域名/副本数/密钥映射请点上方「编辑通道」。',
              'Versions are immutable snapshots. To change code or config, update dev and cut a new version. Edit overlays via "Edit track".'
            )}
          </p>

          <div className="overflow-x-auto rounded-xl border border-slate-200/80 dark:border-white/10">
            <table className="w-full text-xs">
              <thead className="bg-slate-50/90 dark:bg-zinc-900/70 text-slate-500 dark:text-zinc-400 text-left border-b border-slate-200/80 dark:border-white/10">
                <tr>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">{text('版本 / 说明', 'Version / Notes')}</th>
                  {tr.testSpaceId && <th className="py-2.5 px-3 font-medium whitespace-nowrap">{formatEnvLabel(tr.testEnv || 'test', zh)}</th>}
                  {tr.prodSpaceId && <th className="py-2.5 px-3 font-medium whitespace-nowrap">{formatEnvLabel(tr.prodEnv || 'prod', zh)}</th>}
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">{text('创建', 'Created')}</th>
                  <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">{text('操作', 'Actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {pageItems.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-slate-500 dark:text-zinc-400">
                      {text('没有匹配筛选条件的版本。', 'No releases match this filter.')}
                    </td>
                  </tr>
                ) : (
                  pageItems.map((rel) => {
                    const test = stageStatus('test', tr, rel, zh);
                    const prod = stageStatus('prod', tr, rel, zh);
                    const unpinned = rel.images?.some((img) => !/@sha256:[a-f0-9]{64}$/.test(img));
                    return (
                      <tr key={rel.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02] align-top">
                        <td className="py-3 px-3 min-w-[180px] max-w-[300px]">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-bold kb-mono text-sm text-slate-900 dark:text-white">{rel.version}</span>
                            {rel.hasMigration && (
                              <span className="kb-release-state" data-tone="attention">{t.releases.migrationBadge}</span>
                            )}
                            {unpinned && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300" title={text('存在未固定 SHA-256 摘要的镜像', 'Image uses mutable tag')}>
                                {text('Tag 镜像', 'Tag')}
                              </span>
                            )}
                          </div>
                          {rel.notes && <p className="text-slate-600 dark:text-zinc-300 mt-0.5 line-clamp-2">{rel.notes}</p>}
                          {!!rel.images?.length && (
                            <p className="kb-mono text-[10px] text-slate-400 dark:text-zinc-500 truncate mt-0.5" title={rel.images.join('\n')}>
                              {rel.images[0]}{rel.images.length > 1 ? ` +${rel.images.length - 1}` : ''}
                            </p>
                          )}
                        </td>
                        {tr.testSpaceId && (
                          <td className="py-3 px-3 whitespace-nowrap">
                            <span className="kb-release-state" data-tone={test.tone}>{test.label}</span>
                            {rel.testVerifiedBy && (
                              <div className="text-[10px] text-slate-400 mt-1">@{rel.testVerifiedBy}</div>
                            )}
                          </td>
                        )}
                        {tr.prodSpaceId && (
                          <td className="py-3 px-3 whitespace-nowrap">
                            <span className="kb-release-state" data-tone={prod.tone}>
                              {rel.prodStatus === 'deployed' ? t.releases.prodLive : prod.label}
                            </span>
                            {rel.prodDeployedBy && (
                              <div className="text-[10px] text-slate-400 mt-1">@{rel.prodDeployedBy}</div>
                            )}
                            {rel.prodStatus === 'deployed' && !rel.prodPreSnapshotId && (
                              <div className="text-[10px] mt-0.5 text-slate-500 dark:text-zinc-400">
                                {rel.prodPreSnapshotState === 'first_deploy'
                                  ? text('首次发布', 'Initial')
                                  : text('缺历史快照', 'No snapshot')}
                              </div>
                            )}
                          </td>
                        )}
                        <td className="py-3 px-3 whitespace-nowrap text-slate-500 dark:text-zinc-400">
                          <div>{shortTime(rel.createdAt)}</div>
                          {rel.createdBy && <div className="text-[10px]">@{rel.createdBy}</div>}
                        </td>
                        <td className="py-3 px-3">{renderActions(rel)}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400 pt-1">
              <span>{text(`共 ${filtered.length} 个版本 · 第 ${safePage} / ${totalPages} 页`, `${filtered.length} releases · Page ${safePage}/${totalPages}`)}</span>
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
        </div>
      )}

      {/* Collapsible Overlay Settings */}
      <details className="kb-target-config mx-4 mb-4">
        <summary>{text('环境配置与发布规则', 'Environment settings and rules')}</summary>
        <p>
          {tr.requireTestPass
            ? text('生产发布前须通过测试验收。', 'Test sign-off is required before a production release.')
            : text('此通道未强制要求测试验收。', 'This track does not require test sign-off.')}
        </p>
        {stages.map(({ stage, id, name, title, ns }) => {
          if (!id) return null;
          const changes = stage === 'prod' ? tr.prodOverlay : stage === 'test' ? tr.testOverlay : null;
          const refs = Object.entries(changes?.vaultSecretMap || {});
          return (
            <div key={stage}>
              <strong>{title} · {name || id}</strong>
              {ns && <span>{text('命名空间 ', 'Namespace ')}{ns}</span>}
              {!!changes && <span>{text('副本数 ', 'Replicas ')}{changes.replicas ?? text('沿用版本配置', 'Inherit')}</span>}
              {changes?.cpuLimit && <span>CPU ≤ {changes.cpuLimit}</span>}
              {changes?.memoryLimit && <span>{text('内存', 'Memory')} ≤ {changes.memoryLimit}</span>}
              {changes?.gatewayHost && <span>{text('访问域名 ', 'Host ')}{changes.gatewayHost}</span>}
              {refs.length > 0 && <span>{text('密钥引用 ', 'Secret references ')}{refs.map(([k, v]) => k + ' → ' + v).join(', ')}</span>}
            </div>
          );
        })}
      </details>
    </div>
  );
}
