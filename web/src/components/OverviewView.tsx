import { useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  ClipboardCheck,
  Clock3,
  Database,
  History,
  Plug,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { AuditEvent, Cluster, ResourceRequest, Space, Team } from '../api';
import { useI18n } from '../i18n';
import { isProduction, changeLabel } from './ProductionReview';
import { DeliveryFlow } from './DeliveryFlow';
import { FirstDeployment, SpacesWithoutTracks, MemberChecklist } from './FirstDeployment';
import { resourceLabels, shortLabel, verbLabels } from './auditLabels';
import { auditOutcome, buildReminders, pendingForScope, Reminder, shortTime, tracksForScope } from './workbench';
import { useWorkbench } from './useWorkbench';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  spaces: Space[];
  teams: Team[];
  pendingRequests: ResourceRequest[];
  admin: boolean;
  dataError: boolean;
  onGuide: () => void;
  onRefreshGlobal: () => void;
}

function pendingRow(r: ResourceRequest, zh: boolean): Reminder {
  const labels = zh
    ? {
        storage: '申请存储卷',
        route: '申请访问入口',
        nodeport: '申请外部端口',
        quota: '调整资源配额',
        release_prod: '生产发布',
        production_change: '生产变更',
      }
    : {
        storage: 'Storage request',
        route: 'Route request',
        nodeport: 'External port',
        quota: 'Quota change',
        release_prod: 'Production release',
        production_change: 'Production change',
      };
  const action = r.change
    ? changeLabel(r.change.action, zh)
    : labels[r.type] || (zh ? '变更申请' : 'Change request');
  const name = r.change
    ? r.change.action === 'restore'
      ? r.spaceName
      : r.change.name
    : r.trackName || r.volumeName || r.serviceName || r.resourceName;
  const detail =
    r.change?.action === 'scale' ? r.change.replicas + (zh ? ' 个副本' : ' replicas') : r.size || r.releaseVersion;
  return {
    key: 'request-' + r.id,
    heading: [action, name, detail].filter(Boolean).join(' · '),
    context: [r.spaceName || r.namespace, r.username && '@' + r.username, shortTime(r.createdAt)]
      .filter(Boolean)
      .join(' · '),
    action: zh ? '查看申请' : 'Review request',
    tone: 'info',
    href: '#/approvals?q=' + encodeURIComponent(r.id),
  };
}

function Inbox({
  pending,
  issues,
  bounded,
  dataError,
  busy,
  zh,
}: {
  pending: ResourceRequest[];
  issues: Reminder[];
  bounded: boolean;
  dataError: boolean;
  busy: boolean;
  zh: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const text = (cn: string, en: string) => (zh ? cn : en);
  const urgent = issues.filter((i) => i.tone === 'danger');
  const other = issues.filter((i) => i.tone !== 'danger');
  const entries = [...urgent, ...pending.map((r) => pendingRow(r, zh)), ...other];
  const visible = expanded ? entries : entries.slice(0, 3);
  return (
    <section className="kb-sheet kb-inbox">
      <div className="kb-sheet-head">
        <h2>
          {text('待办与提醒', 'Needs attention')}
          {entries.length > 0 && <span>{entries.length}</span>}
        </h2>
        <a className="kb-text-link" href="#/approvals">
          {text('审批中心', 'Approvals')}
          <ArrowRight size={14} />
        </a>
      </div>
      {!dataError && !pending.length && (
        <a className="kb-pending-zero" href="#/approvals/history">
          <CircleCheck size={17} />
          {text('暂无待审批申请', 'No pending requests')}
          <span>
            {text('申请记录', 'History')}
            <ChevronRight size={14} />
          </span>
        </a>
      )}
      {dataError && (
        <p role="status" className="kb-soft-message">
          {text('部分检查未完成，请刷新核对。', 'Some checks are incomplete. Refresh to confirm.')}
        </p>
      )}
      {visible.map((item) => {
        const Icon =
          item.tone === 'info'
            ? ClipboardCheck
            : item.tone === 'danger'
              ? CircleAlert
              : item.key.startsWith('cluster-')
                ? Plug
                : Database;
        return (
          <a key={item.key} className="kb-task" data-tone={item.tone} href={item.href}>
            <span className="kb-task-icon">
              <Icon size={17} />
            </span>
            <div>
              <strong>{item.heading}</strong>
              <p>{item.context}</p>
              <span>
                {item.action}
                <ArrowUpRight size={14} />
              </span>
            </div>
          </a>
        );
      })}
      {entries.length > 3 && (
        <button className="kb-text-link kb-expand" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded
            ? text('收起', 'Show less')
            : text('查看其余 ' + (entries.length - 3) + ' 项', 'Show ' + (entries.length - 3) + ' more')}
        </button>
      )}
      {!entries.length && !dataError && (
        <div className="kb-no-alerts">
          {busy ? <RefreshCw size={21} /> : <ShieldCheck size={26} />}
          <p>
            {busy
              ? text('正在检查…', 'Checking…')
              : text('当前检查范围内暂无其他提醒', 'No other alerts in the checked scope')}
          </p>
        </div>
      )}
      {bounded && (
        <p className="kb-soft-message">
          {text(
            '仅检查前 6 个生产空间和前 4 个已启用网关的集群，请到对应页面核对全部对象。',
            'Checks cover up to 6 production spaces and 4 gateway-enabled clusters. Open the full lists for other targets.'
          )}
        </p>
      )}
    </section>
  );
}

function Activity({
  events,
  spaces,
  zh,
  onGuide,
}: {
  events?: AuditEvent[] | null;
  spaces: Space[];
  zh: boolean;
  onGuide: () => void;
}) {
  const [onlyBlocked, setOnlyBlocked] = useState(false);
  const text = (cn: string, en: string) => (zh ? cn : en);
  const entries = (events || []).slice(0, 10);
  const blocked = entries.filter((e) => e.denied);
  const spacesById = new Map(spaces.map((s) => [s.id, s.name]));
  return (
    <section className="kb-sheet kb-activity">
      <div className="kb-sheet-head">
        <div className="kb-line">
          <h2>{text('最近操作', 'Recent activity')}</h2>
          {entries.length > 0 && (
            <div className="kb-toggle" role="group" aria-label={text('筛选最近操作', 'Filter recent activity')}>
              <button aria-pressed={!onlyBlocked} onClick={() => setOnlyBlocked(false)}>
                {text('全部', 'All')} {entries.length}
              </button>
              <button aria-pressed={onlyBlocked} onClick={() => setOnlyBlocked(true)}>
                {text('已拦截', 'Blocked')} {blocked.length}
              </button>
            </div>
          )}
        </div>
        <a className="kb-text-link" href={'#/audit' + (onlyBlocked ? '?denied=1' : '')}>
          {text('操作审计', 'Audit log')}
          <ArrowRight size={14} />
        </a>
      </div>
      {!!entries.length && (
        <div className="kb-event-list">
          {(onlyBlocked ? blocked : entries).map((ev) => {
            const outcome = auditOutcome(ev, zh);
            const verb = zh ? verbLabels[ev.verb] || shortLabel(ev.verb) : ev.verb==='verify_service'?'Verify':shortLabel(ev.verb);
            const resource = zh ? resourceLabels[ev.resource?.toLowerCase()] || shortLabel(ev.resource) : shortLabel(ev.resource);
            const target = ev.name ? shortLabel(ev.name) : '';
            const params = new URLSearchParams();
            if (ev.spaceId) params.set('space', ev.spaceId);
            if (ev.denied) params.set('denied', '1');
            if (ev.id) params.set('event', String(ev.id));
            const Icon = ev.denied
              ? ShieldAlert
              : outcome.tone === 'danger'
                ? XCircle
                : outcome.tone === 'good'
                  ? Check
                  : Clock3;
            return (
              <a className="kb-event" data-tone={outcome.tone} key={ev.id} href={'#/audit?' + params}>
                <span className="kb-event-icon">
                  <Icon size={15} />
                </span>
                <div className="kb-event-name">
                  <strong>
                    {verb}
                    {zh ? '' : ' '}
                    {resource}
                  </strong>
                  {target && <span>{target}</span>}
                </div>
                <span className="kb-event-space">{shortLabel(spacesById.get(ev.spaceId) || ev.namespace)}</span>
                <span className="kb-event-actor">{ev.username ? '@' + shortLabel(ev.username) : '—'}</span>
                <span className="kb-status">{outcome.label}</span>
                <time dateTime={ev.createdAt}>{shortTime(ev.createdAt)}</time>
                <ChevronRight size={15} />
              </a>
            );
          })}
          {onlyBlocked && !blocked.length && (
            <p className="kb-soft-message">
              {text('最近的操作中没有拦截记录。', 'No blocked operations in this sample.')}
            </p>
          )}
        </div>
      )}
      {!entries.length && (
        <div className="kb-first-event">
          <History size={18} />
          {events === null
            ? text('未能读取操作记录，请到操作审计核对权限。', 'Audit unavailable. Check access in Audit log.')
            : events === undefined
              ? text('读取操作记录…', 'Loading activity…')
              : text(
                  '当前范围内暂无记录。通过接入包部署示例应用后，可在这里核对操作结果。',
                  'No events here yet. Use the access pack to deploy a sample, then check back.'
                )}
          {events && (
            <button onClick={onGuide} className="kb-text-link">
              {text('查看部署步骤', 'View steps')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export function OverviewView({
  selectedClusterId,
  clusters,
  spaces,
  teams,
  pendingRequests,
  admin,
  onGuide,
  dataError,
  onRefreshGlobal,
}: Props) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);
  const scoped = spaces.filter((s) => !selectedClusterId || s.clusterId === selectedClusterId);
  const selected = clusters.filter((c) => !selectedClusterId || c.id === selectedClusterId);
  const production = scoped.filter(isProduction);
  const firstRun = !spaces.length && !dataError;
  const { data, reload, bounded } = useWorkbench(
    selectedClusterId,
    production,
    selected,
    admin,
    firstRun,
    onRefreshGlobal
  );
  const tracks = tracksForScope(data.tracks || [], scoped, Boolean(selectedClusterId));
  const pending = pendingForScope(pendingRequests, selectedClusterId);
  const issues = buildReminders(production, tracks, data.live, selected, data.gateways, zh, admin, data.serviceReports);
  const summary = (n: number, cn: string, en: string) =>
    zh ? n + ' 个' + cn : n + ' ' + en + (n === 1 ? '' : 's');
  return (
    <div className="kb-workbench">
      <div className="kb-page-heading">
        <div className="kb-heading-main">
          <h1>{t.nav.overview}</h1>
          {!dataError && !firstRun && (
            <div className="kb-inventory">
              {admin && <a href="#/clusters">{summary(selected.length, '集群', 'cluster')}</a>}
              <a href="#/spaces">{summary(scoped.length, '项目空间', 'space')}</a>
              <a href="#/production">{summary(production.length, '受保护生产空间', 'production space')}</a>
            </div>
          )}
        </div>
        <div className="kb-update">
          {data.updated && (
            <time dateTime={data.updated}>
              {text('更新于 ', 'Updated ')}
              {shortTime(data.updated, false)}
            </time>
          )}
          <button className="kb-btn-secondary" disabled={data.busy} onClick={reload}>
            <RefreshCw size={15} className={data.busy ? 'animate-spin' : ''} />
            {t.common.refresh}
          </button>
        </div>
      </div>
      <div className="kb-operations">
        {dataError && !spaces.length ? (
          <div className="kb-sheet kb-loading">
            {text('未能确认当前环境，请刷新重试。', 'Could not load your environment. Try refreshing.')}
          </div>
        ) : firstRun ? (
          <FirstDeployment
            clusters={clusters}
            zh={zh}
            admin={admin}
            teams={teams}
            onGuide={onGuide}
            templates={data.templates}
          />
        ) : data.tracks === undefined ? (
          <div role="status" className="kb-sheet kb-loading">
            {text('正在读取交付进度…', 'Loading delivery progress…')}
          </div>
        ) : data.tracks === null ? (
          <div className="kb-sheet kb-loading" role="alert">
            {text('未能读取交付进度。', 'Could not load release tracks.')}
            <a href="#/releases" className="kb-text-link">
              {text('查看版本发布', 'Open Releases')}
              <ArrowRight size={15} />
            </a>
          </div>
        ) : tracks.length ? (
          <DeliveryFlow key={data.key} tracks={tracks} spaces={spaces} live={data.live} serviceReports={data.serviceReports} zh={zh} />
        ) : (
          <SpacesWithoutTracks zh={zh} spaces={scoped} onGuide={onGuide} admin={admin} />
        )}
        {firstRun && !issues.length && !pending.length && data.tracks !== null ? (
          <MemberChecklist zh={zh} />
        ) : (
          <Inbox
            key={data.key}
            {...{ issues, pending, bounded, zh }}
            dataError={dataError || data.tracks === null}
            busy={data.busy}
          />
        )}
      </div>
      {!firstRun && (
        <Activity key={'activity' + data.key} events={data.audit} spaces={scoped} zh={zh} onGuide={onGuide} />
      )}
    </div>
  );
}
