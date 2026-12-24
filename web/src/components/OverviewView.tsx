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
  GitBranch,
  History,
  KeyRound,
  Layers,
  Lock,
  Plug,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Snowflake,
  XCircle,
} from 'lucide-react';
import { AuditEvent, Cluster, KubeconfigToken, ReleaseTrack, ResourceRequest, Space, Team } from '../api';
import { useI18n } from '../i18n';
import { isProduction, changeLabel } from './ProductionReview';
import { FirstDeployment, MemberChecklist } from './FirstDeployment';
import { resourceLabels, shortLabel, verbLabels } from './auditLabels';
import { auditOutcome, buildReminders, pendingForScope, Reminder, shortTime, stageStatus, tracksForScope } from './workbench';
import { useWorkbench } from './useWorkbench';
import { formatMemberLabel } from '../memberDisplay';
import { formatEnvLabel } from '../envLabel';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  spaces: Space[];
  teams: Team[];
  pendingRequests: ResourceRequest[];
  memberNames?: Record<string, string>;
  admin: boolean;
  loading?: boolean;
  dataError: boolean;
  onGuide: () => void;
  onRefreshGlobal: () => void;
}

function pendingRow(r: ResourceRequest, zh: boolean, memberNames?: Record<string, string>): Reminder {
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
    context: [r.spaceName || r.namespace, r.username && formatMemberLabel(r.username, memberNames)]
      .filter(Boolean)
      .join(' · '),
    timestamp: r.createdAt ? shortTime(r.createdAt) : undefined,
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
  memberNames,
}: {
  pending: ResourceRequest[];
  issues: Reminder[];
  bounded: boolean;
  dataError: boolean;
  busy: boolean;
  zh: boolean;
  memberNames?: Record<string, string>;
}) {
  const [expanded, setExpanded] = useState(false);
  const text = (cn: string, en: string) => (zh ? cn : en);
  const urgent = issues.filter((i) => i.tone === 'danger');
  const other = issues.filter((i) => i.tone !== 'danger');
  const entries = [...urgent, ...pending.map((r) => pendingRow(r, zh, memberNames)), ...other];
  const visible = expanded ? entries : entries.slice(0, 4);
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
              {item.timestamp && (
                <time className="block text-xs text-slate-400 dark:text-zinc-500 kb-mono whitespace-nowrap -mt-1 mb-1.5">
                  {item.timestamp}
                </time>
              )}
              <span>
                {item.action}
                <ArrowUpRight size={14} />
              </span>
            </div>
          </a>
        );
      })}
      {entries.length > 4 && (
        <button className="kb-text-link kb-expand" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded
            ? text('收起', 'Show less')
            : text('查看其余 ' + (entries.length - 4) + ' 项', 'Show ' + (entries.length - 4) + ' more')}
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
  memberNames,
  onGuide,
}: {
  events?: AuditEvent[] | null;
  spaces: Space[];
  zh: boolean;
  memberNames?: Record<string, string>;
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
            const verb = zh ? verbLabels[ev.verb] || shortLabel(ev.verb) : ev.verb === 'verify_service' ? 'Verify' : shortLabel(ev.verb);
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
                <span className="kb-event-actor" title={ev.username ? '@' + ev.username : ''}>
                  {ev.username ? formatMemberLabel(shortLabel(ev.username), memberNames, { compact: true }) : '—'}
                </span>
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

function isTokenActive(tk: KubeconfigToken, now: number): boolean {
  if (tk.revoked) return false;
  if (tk.expiresAt && Date.parse(tk.expiresAt) <= now) return false;
  return true;
}

function ReleaseTracksStrip({ tracks, zh }: { tracks: ReleaseTrack[]; zh: boolean }) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  if (!tracks.length) return null;
  return (
    <section className="kb-sheet mt-5">
      <div className="kb-sheet-head mb-3">
        <h2 className="flex items-center gap-2">
          <GitBranch size={16} className="text-indigo-500" />
          {text('近期发布通道', 'Release tracks')}
          <span>{tracks.length}</span>
        </h2>
        <a href="#/releases" className="kb-text-link">
          {text('版本发布', 'Releases')}
          <ArrowRight size={14} />
        </a>
      </div>
      <div className="space-y-2.5">
        {tracks.slice(0, 4).map((tr) => {
          const rel = tr.releases[0];
          const devSt = stageStatus('dev', tr, rel, zh);
          const testSt = stageStatus('test', tr, rel, zh);
          const prodSt = stageStatus('prod', tr, rel, zh);
          const pillTone = (tone: string) =>
            tone === 'good'
              ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200/70 dark:border-emerald-400/20'
              : tone === 'danger'
                ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-400/20'
                : tone === 'attention'
                  ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-200/70 dark:border-amber-400/20'
                  : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200/70 dark:border-white/10';
          return (
            <a
              key={tr.id}
              href={'#/releases?track=' + encodeURIComponent(tr.id)}
              className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 rounded-xl bg-slate-50/60 dark:bg-white/[0.02] border border-slate-200/70 dark:border-white/10 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{tr.name}</span>
                {rel && (
                  <span className="px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono text-xs font-medium">
                    {rel.version}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap text-xs">
                <span className={`px-2.5 py-1 rounded-lg border ${pillTone(devSt.tone)}`}>
                  {formatEnvLabel(tr.devEnv || 'dev', zh)} · {devSt.label}
                </span>
                {tr.testSpaceId && (
                  <>
                    <ChevronRight size={14} className="text-slate-400 shrink-0" />
                    <span className={`px-2.5 py-1 rounded-lg border ${pillTone(testSt.tone)}`}>
                      {formatEnvLabel(tr.testEnv || 'test', zh)} · {testSt.label}
                    </span>
                  </>
                )}
                <ChevronRight size={14} className="text-slate-400 shrink-0" />
                <span className={`px-2.5 py-1 rounded-lg border ${pillTone(prodSt.tone)}`}>
                  {formatEnvLabel(tr.prodEnv || 'prod', zh)} · {prodSt.label}
                </span>
                <ChevronRight size={15} className="text-slate-400 ml-1 shrink-0" />
              </div>
            </a>
          );
        })}
      </div>
      {tracks.length > 4 && (
        <div className="text-right mt-3">
          <a href="#/releases" className="kb-text-link text-xs">
            {text(`查看其余 ${tracks.length - 4} 条发布通道`, `View ${tracks.length - 4} more tracks`)} →
          </a>
        </div>
      )}
    </section>
  );
}

function SpaceDistributionCard({
  spaces,
  tracks,
  tokens,
  memberNames,
  zh,
}: {
  spaces: Space[];
  tracks: ReleaseTrack[];
  tokens?: KubeconfigToken[] | null;
  memberNames?: Record<string, string>;
  zh: boolean;
}) {
  const [filter, setFilter] = useState<'all' | 'dev' | 'prod'>('all');
  const text = (cn: string, en: string) => (zh ? cn : en);
  const now = Date.now();
  const activeBySpace = new Map<string, number>();
  for (const tk of tokens || []) {
    if (isTokenActive(tk, now) && tk.spaceId) {
      activeBySpace.set(tk.spaceId, (activeBySpace.get(tk.spaceId) || 0) + 1);
    }
  }
  const trackStageBySpace = new Map<string, string>();
  for (const tr of tracks) {
    if (tr.devSpaceId && !trackStageBySpace.has(tr.devSpaceId)) trackStageBySpace.set(tr.devSpaceId, 'dev');
    if (tr.testSpaceId) trackStageBySpace.set(tr.testSpaceId, 'test');
    if (tr.prodSpaceId) trackStageBySpace.set(tr.prodSpaceId, 'prod');
  }

  const filtered = spaces
    .filter((sp) => (filter === 'prod' ? isProduction(sp) : filter === 'dev' ? !isProduction(sp) : true))
    .sort((a, b) => {
      const aGrants = activeBySpace.get(a.id) || 0;
      const bGrants = activeBySpace.get(b.id) || 0;
      if (aGrants !== bGrants) return bGrants - aGrants;
      return Number(isProduction(a)) - Number(isProduction(b)) || (b.createdAt || '').localeCompare(a.createdAt || '');
    });
  const shown = filtered.slice(0, 6);

  const envBadge = (sp: Space) => {
    if (isProduction(sp)) {
      return {
        label: zh ? `生产保护` : 'Protected prod',
        cls: 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200/70 dark:border-rose-400/20',
      };
    }
    const resolvedEnv = (sp.environment || trackStageBySpace.get(sp.id) || sp.clusterEnv || '').trim();
    const label = formatEnvLabel(resolvedEnv, zh);
    const raw = resolvedEnv.toLowerCase();
    if (raw === 'test' || raw === 'staging' || raw === 'uat') {
      return {
        label,
        cls: 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/70 dark:border-cyan-400/20',
      };
    }
    return {
      label,
      cls: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20',
    };
  };

  return (
    <section className="kb-sheet">
      <div className="kb-sheet-head">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <h2 className="flex items-center gap-2">
            <Layers size={16} className="text-indigo-500" />
            {text('项目空间与 AI 分发', 'Spaces & AI Distribution')}
            <span>{spaces.length}</span>
          </h2>
          <div className="kb-toggle" role="group" aria-label={text('筛选项目空间', 'Filter spaces')}>
            <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              {text('全部', 'All')}
            </button>
            <button aria-pressed={filter === 'dev'} onClick={() => setFilter('dev')}>
              {text('开发与测试', 'Dev & Test')}
            </button>
            <button aria-pressed={filter === 'prod'} onClick={() => setFilter('prod')}>
              {text('生产保护', 'Prod')}
            </button>
          </div>
        </div>
        <a className="kb-text-link text-xs shrink-0" href="#/spaces">
          {text('全部空间', 'All spaces')}
          <ArrowRight size={13} />
        </a>
      </div>

      {shown.length === 0 ? (
        <div className="py-10 text-center text-sm text-slate-500 dark:text-zinc-400 space-y-2">
          <p>{text('当前筛选下没有项目空间。', 'No spaces match this filter.')}</p>
          <a href="#/spaces" className="kb-text-link text-xs">
            {text('前往项目管理新建或查看 →', 'Go to Spaces →')}
          </a>
        </div>
      ) : (
        <div className="space-y-2.5">
          {shown.map((sp) => {
            const prod = isProduction(sp);
            const grantCount = activeBySpace.get(sp.id) || 0;
            const badge = envBadge(sp);
            const href = (prod ? '#/production/' : '#/spaces/') + encodeURIComponent(sp.id);
            return (
              <div
                key={sp.id}
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 py-3.5 rounded-xl border border-slate-200/75 dark:border-white/10 bg-slate-50/50 dark:bg-white/[0.02] hover:border-indigo-300/80 dark:hover:border-indigo-500/40 transition-colors"
              >
                <div className="min-w-0 flex-1 flex items-center gap-3.5">
                  <span
                    className={`w-9 h-9 rounded-xl shrink-0 grid place-items-center ${
                      prod
                        ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300'
                        : sp.sleeping
                          ? 'bg-sky-50 dark:bg-sky-500/15 text-sky-600 dark:text-sky-300'
                          : 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                    }`}
                  >
                    {prod ? <ShieldCheck size={17} /> : sp.frozen ? <Lock size={17} /> : sp.sleeping ? <Snowflake size={17} /> : <Layers size={17} />}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <a href={href} className="font-semibold text-sm text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 truncate">
                        {sp.name}
                      </a>
                      <span className={`px-2 py-0.5 text-[11px] font-medium rounded-full border ${badge.cls}`}>
                        {badge.label}
                      </span>
                      {sp.frozen && !prod && (
                        <span className="px-2 py-0.5 text-[11px] font-medium rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">
                          {text('已冻结', 'Frozen')}
                        </span>
                      )}
                      {sp.sleeping && (
                        <span className="px-2 py-0.5 text-[11px] font-medium rounded-full bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300">
                          {text('已暂停', 'Sleeping')}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 kb-mono truncate mt-1">
                      {sp.clusterName || sp.clusterId} · ns/{sp.namespace}
                      {sp.ownerUsername ? ` · ${formatMemberLabel(sp.ownerUsername, memberNames)}` : ''}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2.5 shrink-0">
                  <span
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium ${
                      grantCount > 0
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-white dark:bg-zinc-800 border border-slate-200/70 dark:border-white/10 text-slate-500 dark:text-zinc-400'
                    }`}
                  >
                    <KeyRound size={12} />
                    {text(`${grantCount} 个 AI 授权`, `${grantCount} grant${grantCount === 1 ? '' : 's'}`)}
                  </span>
                  <a href={href} className="kb-btn-secondary py-1.5 px-3 text-xs">
                    {prod ? text('管理生产', 'Manage prod') : text('进入空间', 'Open')}
                    <ArrowRight size={13} />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {filtered.length > 6 && (
        <div className="text-right mt-3.5">
          <a href="#/spaces" className="kb-text-link text-xs">
            {text(`查看全部 ${filtered.length} 个项目空间`, `View all ${filtered.length} spaces`)}
            <ArrowRight size={13} />
          </a>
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
  memberNames,
  admin,
  loading = false,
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
  const devTestCount = scoped.length - production.length;
  const firstRun = !loading && !spaces.length && !dataError;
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
  const scopedSpaceIds = new Set(scoped.map((s) => s.id));
  const now = Date.now();
  const activeTokenCount =
    data.tokens === null || data.tokens === undefined
      ? null
      : data.tokens.filter((tk) => isTokenActive(tk, now) && (!selectedClusterId || scopedSpaceIds.has(tk.spaceId))).length;
  const blockedRecentCount = (data.audit || []).filter((e) => e.denied).length;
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

      {/* Top 4-card pulse strip (dev, AI grants, approvals, guardrails) */}
      {!loading && !firstRun && !dataError && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 mb-5">
          <a
            href="#/spaces"
            className="kb-card p-4 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors flex flex-col gap-1"
          >
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
              <span>{text('项目空间', 'Project spaces')}</span>
              <Layers size={15} className="text-indigo-500" />
            </div>
            <div className="text-2xl font-bold text-slate-900 dark:text-white kb-mono">{scoped.length}</div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              {text(`${devTestCount} 开发/测试 · ${production.length} 生产保护`, `${devTestCount} dev/test · ${production.length} prod`)}
            </div>
          </a>

          <a
            href="#/teams/access"
            className="kb-card p-4 hover:border-emerald-300 dark:hover:border-emerald-500/40 transition-colors flex flex-col gap-1"
          >
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
              <span>{text('活跃 AI 接入授权', 'Active AI grants')}</span>
              <KeyRound size={15} className="text-emerald-500" />
            </div>
            <div className="text-2xl font-bold text-slate-900 dark:text-white kb-mono">
              {activeTokenCount === null ? '—' : activeTokenCount}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              {text('已签发且未过期的 Agent 凭据', 'Non-revoked active agent grants')}
            </div>
          </a>

          <a
            href="#/approvals"
            className={`kb-card p-4 transition-colors flex flex-col gap-1 ${
              pending.length > 0
                ? 'border-amber-200 dark:border-amber-500/30 bg-amber-50/40 dark:bg-amber-500/[0.06] hover:border-amber-300'
                : 'hover:border-indigo-300 dark:hover:border-indigo-500/40'
            }`}
          >
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
              <span>{text('待审批申请', 'Pending approvals')}</span>
              <ClipboardCheck size={15} className={pending.length > 0 ? 'text-amber-500' : 'text-slate-400'} />
            </div>
            <div className={`text-2xl font-bold kb-mono ${pending.length > 0 ? 'text-amber-700 dark:text-amber-300' : 'text-slate-900 dark:text-white'}`}>
              {pending.length}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              {pending.length > 0
                ? text('大额存储 / 入口 / 生产变更待核准', 'Waiting for human review')
                : text('当前无积压审批单', 'All caught up')}
            </div>
          </a>

          <a
            href="#/audit?denied=1"
            className="kb-card p-4 hover:border-rose-300 dark:hover:border-rose-500/40 transition-colors flex flex-col gap-1"
          >
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
              <span>{text('近期护栏拦截', 'Recent blocks')}</span>
              <ShieldAlert size={15} className={blockedRecentCount > 0 ? 'text-rose-500' : 'text-slate-400'} />
            </div>
            <div className="text-2xl font-bold text-slate-900 dark:text-white kb-mono">{data.audit == null ? '—' : blockedRecentCount}</div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              {text('最近 10 条操作中被拦截次数', 'Blocked in latest 10 events')}
            </div>
          </a>
        </div>
      )}

      <div className="kb-operations">
        {loading && !spaces.length ? (
          <div className="kb-sheet kb-loading">
            {text('正在读取项目空间与集群状态…', 'Loading spaces and cluster status…')}
          </div>
        ) : dataError && !spaces.length ? (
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
        ) : (
          <SpaceDistributionCard spaces={scoped} tracks={tracks} tokens={data.tokens} memberNames={memberNames} zh={zh} />
        )}
        {loading && !spaces.length ? null : firstRun && !issues.length && !pending.length && data.tracks !== null ? (
          <MemberChecklist zh={zh} />
        ) : (
          <Inbox
            key={data.key}
            {...{ issues, pending, bounded, zh, memberNames }}
            dataError={dataError || data.tracks === null || data.audit === null || data.tokens === null}
            busy={data.busy}
          />
        )}
      </div>
      {!loading && !firstRun && <ReleaseTracksStrip tracks={tracks} zh={zh} />}
      {!loading && !firstRun && (
        <div className="mt-5">
          <Activity key={'activity' + data.key} events={data.audit} spaces={scoped} zh={zh} memberNames={memberNames} onGuide={onGuide} />
        </div>
      )}
    </div>
  );
}
