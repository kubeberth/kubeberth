import { ArrowRight, CheckCircle2, Clock, Download, FileDiff, RotateCcw } from 'lucide-react';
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
  const allStages: { stage: Stage; title: string; id?: string; name?: string; ns?: string }[] = [
    {
      stage: 'dev',
      title: formatEnvLabel(tr.devEnv || 'dev', zh),
      id: tr.devSpaceId,
      name: tr.devSpaceName,
      ns: tr.devNamespace,
    },
    ...(tr.testSpaceId ? [{
      stage: 'test' as Stage,
      title: formatEnvLabel(tr.testEnv || 'test', zh),
      id: tr.testSpaceId,
      name: tr.testSpaceName,
      ns: tr.testNamespace,
    }] : []),
    {
      stage: 'prod',
      title: formatEnvLabel(tr.prodEnv || 'prod', zh),
      id: tr.prodSpaceId,
      name: tr.prodSpaceName,
      ns: tr.prodNamespace,
    },
  ];
  const stages = allStages;
  const runs = tr.releases || [];
  const renderVersion = (rel: AppRelease) => {
    const test = stageStatus('test', tr, rel, zh);
    const prod = stageStatus('prod', tr, rel, zh);
    const activeReview = rel.prodStatus === 'approval_pending';
    const testRun = !!tr.testSpaceId && rel.testStatus !== 'pending';
    const allowedToSubmit =
      tr.prodSpaceId &&
      (!tr.requireTestPass || !tr.testSpaceId || rel.testStatus === 'verified') &&
      ['pending', 'failed'].includes(rel.prodStatus);
    const hasRun = ['deployed', 'rolled_back', 'failed'].includes(rel.prodStatus);
    return (
      <article className="kb-version-row" key={rel.id}>
        <div className="kb-version-source">
          <div className="kb-line">
            <h3>{rel.version}</h3>
            {rel.hasMigration && (
              <span className="kb-release-state" data-tone="attention">
                {t.releases.migrationBadge}
              </span>
            )}
          </div>
          <p>{[rel.createdBy && '@' + rel.createdBy, shortTime(rel.createdAt)].filter(Boolean).join(' · ')}</p>
          {rel.notes && <p>{rel.notes}</p>}
          {!!rel.images?.length && (
            <p>
              {rel.images.slice(0, 2).join(' · ')}
              {rel.images.length > 2 && ' +' + (rel.images.length - 2)}
            </p>
          )}
          {rel.images?.some(image=>!/@sha256:[a-f0-9]{64}$/.test(image)) && <p className="kb-version-warning">{text('镜像未全部固定摘要。请核实目标节点的镜像，或在开发清单中指定仓库摘要。','Some images use tags. Verify the target image or pin a registry digest in development.')}</p>}
          <button
            disabled={busy}
            className="kb-text-link"
            title={text('导出生产环境的 Helm v3 包（.tgz）', 'Export the production Helm v3 package (.tgz)')}
            onClick={() => onExport(rel)}
          >
            <Download size={14} />
            {t.releases.exportHelm}
          </button>
        </div>
        <div data-stage={text('测试', 'Test')}>
          <span className="kb-release-state" data-tone={test.tone}>
            {test.label}
          </span>
          {tr.testSpaceId && (
            <>
              {rel.testStatus === 'verified' && (
                <p>
                  {[
                    rel.testVerifiedBy && '@' + rel.testVerifiedBy,
                    rel.testVerifiedAt && shortTime(rel.testVerifiedAt),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              {rel.testStatus === 'deployed' && (
                <p>{text('先验证业务。确认时平台将复核版本、副本与服务后端。', 'Test the application first. Sign-off also checks workload identity, replicas and backends.')}</p>
              )}
              <div className="kb-version-actions">
                <button className="kb-text-link" disabled={busy} onClick={() => onDiff(rel, 'test')}>
                  <FileDiff size={14} />
                  {t.releases.diffPreview}
                </button>
                {rel.testStatus === 'deployed' && (
                  <button className="kb-btn-primary" onClick={() => onVerify(rel)} disabled={busy}>
                    <CheckCircle2 size={14} />
                    {t.releases.verifyTest}
                  </button>
                )}
                <button
                  className={testRun ? 'kb-btn-secondary' : 'kb-btn-primary'}
                  disabled={busy||activeReview}
                  title={activeReview?text('生产审批进行中，请先处理当前申请。','Resolve the pending production review first.'):undefined}
                  onClick={() => onDeploy(rel)}
                >
                  {testRun ? text('重新部署到测试', 'Redeploy to test') : t.releases.promoteTest}
                </button>
              </div>
            </>
          )}
        </div>
        <div data-stage={text('生产', 'Production')}>
          <span className="kb-release-state" data-tone={prod.tone}>
            {tr.prodSpaceId && rel.prodStatus === 'deployed' ? t.releases.prodLive : prod.label}
          </span>
          {tr.prodSpaceId && (
            <>
              {rel.prodDeployedBy && (
                <p>
                  {text('审批人 ', 'Approved by ')}@{rel.prodDeployedBy} · {shortTime(rel.prodDeployedAt)}
                </p>
              )}
              {rel.prodStatus === 'deployed' && !rel.prodPreSnapshotId && (
                rel.prodPreSnapshotState === 'first_deploy' ? (
                  <p className="text-xs text-slate-500 dark:text-zinc-400">{text('首次发布（无历史配置快照）', 'Initial release (no prior snapshot)')}</p>
                ) : (
                  <p className="kb-version-warning">{text('缺少发布前配置快照', 'No pre-release snapshot')}</p>
                )
              )}
              {rel.prodStatus === 'pending' && !allowedToSubmit && (
                <p>
                  {tr.requireTestPass
                    ? text('需先完成测试验收。', 'Test sign-off required.')
                    : text('当前状态不可提交。', 'Cannot submit in current state.')}
                </p>
              )}
              {rel.prodStatus === 'rolled_back' && (
                <p>{text('请确认服务能正常访问。', 'Verify service availability.')}</p>
              )}
              <div className="kb-version-actions">
                {(!tr.requireTestPass || testRun || !tr.testSpaceId) && (
                  <button className="kb-text-link" disabled={busy} onClick={() => onDiff(rel, 'prod')}>
                    <FileDiff size={14} />
                    {text('查看生产变更', 'Production diff')}
                  </button>
                )}
                {allowedToSubmit && (
                  <button className="kb-btn-primary" disabled={busy} onClick={() => onRequest(rel)}>
                    {t.releases.promoteProd}
                  </button>
                )}
                {activeReview && (
                  <a
                    className="kb-btn-secondary"
                    href={
                      '#/approvals?space=' +
                      encodeURIComponent(tr.prodSpaceId) +
                      '&q=' +
                      encodeURIComponent(rel.prodApprovalRequestId || tr.name)
                    }
                  >
                    <Clock size={14} />
                    {text('审批进度', 'View approval')}
                  </a>
                )}
                {(hasRun || activeReview) && (
                  <a className="kb-text-link" href={'#/production/' + tr.prodSpaceId}>
                    {text('查看线上应用', 'View application')}
                    <ArrowRight size={14} />
                  </a>
                )}
                {rel.prodStatus === 'deployed' && rel.prodPreSnapshotId && (
                  <button
                    className="kb-btn-secondary"
                    disabled={!production || busy}
                    title={!production ? text('请先在生产应用页面加载运行状态后再恢复配置', 'Production state unavailable; open Production view to restore.') : undefined}
                    onClick={() => production && onRestore(production, rel)}
                  >
                    <RotateCcw size={14} />
                    {canExecute ? t.releases.rollbackProd : text('申请恢复配置', 'Request restore')}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </article>
    );
  };
  return (
    <div className="kb-release-history">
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
      {!runs.length ? (
        <p className="kb-soft-message">
          {text(
            '从开发空间创建发布版本后，在这里查看测试验收和生产审批进度。',
            'Create a version from development to review tests and production approvals here.'
          )}
        </p>
      ) : (
        <>
          {runs.slice(0, 5).map(renderVersion)}
          {runs.length > 5 && (
            <details>
              <summary>
                {text('更早的版本', 'Older releases')} · {runs.length - 5}
              </summary>
              {runs.slice(5).map(renderVersion)}
            </details>
          )}
        </>
      )}
      <details className="kb-target-config">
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
              <strong>
                {title} · {name || id}
              </strong>
              {ns && (
                <span>
                  {text('命名空间 ', 'Namespace ')}
                  {ns}
                </span>
              )}
              {!!changes && (
                <span>
                  {text('副本数 ', 'Replicas ')}
                  {changes.replicas ?? text('沿用版本配置', 'Inherit')}
                </span>
              )}
              {changes?.cpuLimit && <span>CPU ≤ {changes.cpuLimit}</span>}
              {changes?.memoryLimit && (
                <span>
                  {text('内存', 'Memory')} ≤ {changes.memoryLimit}
                </span>
              )}
              {changes?.gatewayHost && (
                <span>
                  {text('访问域名 ', 'Host ')}
                  {changes.gatewayHost}
                </span>
              )}
              {refs.length > 0 && (
                <span>
                  {text('密钥引用 ', 'Secret references ')}
                  {refs.map(([k, v]) => k + ' → ' + v).join(', ')}
                </span>
              )}
            </div>
          );
        })}
      </details>
    </div>
  );
}
