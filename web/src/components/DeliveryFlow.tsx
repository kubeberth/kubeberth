import { useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  CircleCheck,
  CircleAlert,
  Clock3,
  GitBranch,
  Layers3,
  ShieldCheck,
} from 'lucide-react';
import type { ReleaseTrack, Space } from '../api';
import { StageArt } from './StageArt';
import type { ProductionStatus } from '../api';
import { lastProductionRun, LiveStatus, scopeHealth, serviceSummary, shortTime, Stage, stageStatus } from './workbench';

interface Props {
  tracks: ReleaseTrack[];
  spaces: Space[];
  live: LiveStatus;
  serviceReports: Record<string,ProductionStatus|undefined>;
  zh: boolean;
}

export function DeliveryFlow({ tracks, spaces, live, serviceReports, zh }: Props) {
  const [trackId, setTrackId] = useState('');
  const [versionId, setVersionId] = useState('');
  const [picked, setPicked] = useState<Stage>();
  const tr = tracks.find((t) => t.id === trackId) || tracks[0];
  const rel = tr.releases.find((r) => r.id === versionId) || tr.releases[0];
  const prior = lastProductionRun(tr);
  const text = (cn: string, en: string) => (zh ? cn : en);
  const showProduction = Boolean(tr.prodSpaceId && rel && rel.prodStatus !== 'pending');
  const focus =
    picked || (showProduction ? 'prod' : rel && tr.testSpaceId && rel.testStatus !== 'pending' ? 'test' : 'dev');
  const stages: Stage[] = ['dev', 'test', 'prod'];
  const ids = { dev: tr.devSpaceId, test: tr.testSpaceId, prod: tr.prodSpaceId };
  const names = { dev: tr.devSpaceName, test: tr.testSpaceName, prod: tr.prodSpaceName };
  const spaceAt = (stage: Stage) => spaces.find((s) => s.id === ids[stage]);
  const title = { dev: text('开发', 'Development'), test: text('测试', 'Test'), prod: text('生产', 'Production') };
  const link = '#/releases?track=' + encodeURIComponent(tr.id);
  const productionLink = tr.prodSpaceId ? '#/spaces/' + encodeURIComponent(tr.prodSpaceId) : '#/spaces?env=__prod__';
  const details = () => {
    const space = spaceAt(focus);
    const fallback = { href: link, action: text('查看发布通道', 'Open release track') };
    if (!ids[focus])
      return {
        ...fallback,
        label: text('未关联' + title[focus] + '空间', 'No ' + title[focus].toLowerCase() + ' space linked'),
        hint: text('按实际发布流程选择目标空间。', 'Check the track settings for available targets.'),
      };
    if (!rel)
      return {
        ...fallback,
        label: text('还没有发布版本', 'No releases yet'),
        hint: text(
          '从开发空间创建版本后，可在这里查看交付进度。',
          'Create a version from the development space to see its progress.'
        ),
      };
    if (focus === 'dev')
      return {
        label: text('版本创建于 ', 'Version created ') + shortTime(rel.createdAt),
        hint: [rel.createdBy && '@' + rel.createdBy, space?.clusterName, space?.namespace]
          .filter(Boolean)
          .join(' · '),
        ...(space
          ? {
              href: '#/spaces/' + encodeURIComponent(space.id),
              action: text('查看开发空间', 'Open development space'),
            }
          : fallback),
      };
    if (focus === 'test') {
      const verified = rel.testStatus === 'verified';
      return {
        ...fallback,
        label:
          stageStatus('test', tr, rel, zh).label +
          (verified && rel.testVerifiedAt ? ' · ' + shortTime(rel.testVerifiedAt) : ''),
        hint: verified
          ? rel.testVerifiedBy
            ? text('验收人 ', 'Verified by ') + '@' + rel.testVerifiedBy
            : tr.testSpaceName
          : rel.testStatus === 'deployed'
            ? text(
                '请核对测试环境里的实际响应，再提交验收结果。',
                'Verify the test application before signing off.'
              )
            : rel.testStatus === 'failed'
              ? text('请检查目标空间和发布差异。', 'Check the target space and release diff.')
              : tr.requireTestPass
                ? text('该通道要求生产发布前完成测试验收。', 'Test sign-off is required before release.')
                : text('该通道未强制要求测试验收。', 'This track does not require a test sign-off.'),
        action: text('查看测试进度', 'Review test progress'),
      };
    }
    if (rel.prodStatus === 'approval_pending')
      return {
        label: text('生产发布等待审批', 'Waiting for production approval'),
        hint: text('请在审批中心核对版本和变更范围。', 'Check the version and scope in Approvals.'),
        action: text('查看申请', 'Review request'),
        href:
          '#/approvals?space=' +
          encodeURIComponent(tr.prodSpaceId || '') +
          '&q=' +
          encodeURIComponent(rel.prodApprovalRequestId || tr.name),
      };
    if (rel.prodStatus === 'failed')
      return {
        label: text('本次生产发布失败', 'Production release failed'),
        hint: text('检查集群内的实际状态和最近事件。', 'Check the live state and recent events.'),
        action: text('排查原因', 'Diagnose'),
        href: productionLink + '?view=diagnosis',
      };
    if (rel.prodStatus === 'pending')
      return {
        ...fallback,
        label: text('该版本尚未发布到生产', 'This version has not been released'),
        hint:
          tr.requireTestPass && rel.testStatus !== 'verified'
            ? text('先完成测试验收。', 'Complete test sign-off first.')
            : text(
                '请在版本发布中预览变更并提交审批。',
                'Review the change and submit it for approval in Releases.'
              ),
      };
    if (!['rolled_back', 'deployed'].includes(rel.prodStatus))
      return {
        ...fallback,
        label: text('生产状态待核对', 'Production status unknown'),
        hint: text('请检查发布记录。', 'Check release history.'),
      };
    return {
      label: scopeHealth(space ? live[space.id] : undefined, zh),
      hint: [
        rel.prodStatus === 'rolled_back'
          ? text('已恢复配置', 'Configuration restored')
          : rel.prodDeployedAt
            ? shortTime(rel.prodDeployedAt) + text(' 下发', ' applied')
            : null,
        serviceSummary(space?serviceReports[space.id]:undefined,zh),
      ]
        .filter(Boolean)
        .join(' · '),
      href: productionLink,
      action: text('查看生产空间', 'Open production space'),
    };
  };
  const detail = details();
  const isHistorical = Boolean(prior && rel && prior.id !== rel.id);
  return (
    <section className="kb-flow kb-sheet" aria-label={text('应用交付进度', 'Application delivery')}>
      <div className="kb-flow-meta">
        <span className="kb-line">
          <GitBranch size={16} />
          {text('交付进度', 'Delivery progress')}
        </span>
        <a className="kb-text-link" href={link}>
          {text('版本发布', 'Releases')}
          <ArrowRight size={14} />
        </a>
      </div>
      <div className="kb-flow-heading">
        <div className="kb-release-picker">
          <h2 title={tr.name}>{tr.name}</h2>
          {tracks.length > 1 && (
            <>
              <ChevronDown size={17} />
              <select
                aria-label={text('切换发布通道', 'Select release track')}
                value={tr.id}
                onChange={(e) => {
                  setTrackId(e.target.value);
                  setVersionId('');
                  setPicked(undefined);
                }}
              >
                {tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.teamName ? ' · ' + t.teamName : ''}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        {rel && (
          <div className="kb-release-picker kb-version-picker">
            <span title={rel.version}>{rel.version}</span>
            {tr.releases.length > 1 && (
              <>
                <ChevronDown size={14} />
                <select
                  aria-label={text('切换版本', 'Select version')}
                  value={rel.id}
                  onChange={(e) => {
                    setTrackId(tr.id);
                    setVersionId(e.target.value);
                    setPicked(undefined);
                  }}
                >
                  {tr.releases.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.version} · {shortTime(r.createdAt)}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
        )}
        {tr.teamName && (
          <span className="kb-flow-team" title={tr.teamName}>
            {tr.teamName}
          </span>
        )}
      </div>
      <div className="kb-track-diagram">
        {stages.map((stage) => {
          const status = stageStatus(stage, tr, rel, zh);
          const name =
            spaceAt(stage)?.name || names[stage] || (ids[stage] ? text('空间待确认', 'Check space') : '—');
          const StateIcon =
            status.tone === 'good'
              ? CircleCheck
              : status.tone === 'danger'
                ? CircleAlert
                : status.tone === 'info' && stage === 'prod'
                  ? ShieldCheck
                  : Clock3;
          return (
            <button
              type="button"
              className="kb-stage"
              key={stage}
              aria-pressed={focus === stage}
              onClick={() => setPicked(stage)}
              data-tone={status.tone}
            >
              <StageArt stage={stage} />
              <span className="kb-stage-body">
                <strong>{title[stage]}</strong>
                <span className="kb-space-name" title={name}>
                  {name}
                </span>
                <span className="kb-status">
                  <StateIcon size={14} />
                  {status.label}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <div className="kb-flow-detail">
        <div className="kb-line min-w-0">
          {focus === 'prod' ? <ShieldCheck size={20} /> : <Layers3 size={20} />}
          <div aria-live="polite">
            <strong>{detail.label}</strong>
            {!!detail.hint && <span>{detail.hint}</span>}
          </div>
        </div>
        <a className="kb-btn-primary" href={detail.href}>
          {detail.action}
          <ArrowRight size={15} />
        </a>
      </div>
      {isHistorical && (
        <div className="kb-other-release">
          <span>{text('最近一次生产记录', 'Last production record')}</span>
          <button
            className="kb-text-link"
            onClick={() => {
              setTrackId(tr.id);
              setVersionId(prior.id);
              setPicked('prod');
            }}
          >
            {prior.version} · {stageStatus('prod', tr, prior, zh).label}
            <ArrowRight size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
