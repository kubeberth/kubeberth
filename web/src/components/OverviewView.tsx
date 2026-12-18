import React, { useEffect, useState } from 'react';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { api, AppRelease, AuditEvent, Cluster, ProductionWorkload, ResourceRequest, Space } from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';
import { isProduction, changeLabel } from './ProductionReview';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  spaces: Space[];
  pendingRequests: ResourceRequest[];
  onNavigate: (tab: string) => void;
  onRefreshGlobal: () => void;
}

interface RecentRelease {
  name: string;
  space: Space;
  release: AppRelease;
}

const link =
  'inline-flex items-center gap-1 text-sm font-medium text-indigo-700 dark:text-indigo-300 hover:underline';
const row =
  'flex items-center flex-wrap gap-3 justify-between py-3 border-t border-slate-200 dark:border-white/10 first:border-0';
const muted = 'text-sm text-slate-600 dark:text-zinc-300 break-words';

function operationSummary(ev: AuditEvent, zh: boolean) {
  if (!ev.denied) {
    if (ev.statusCode === 202) return zh ? '已受理' : 'Accepted';
    return ev.statusCode >= 400 ? (zh ? '执行失败' : 'Failed') : zh ? '请求已完成' : 'Request completed';
  }
  if (/Production Lock|frozen/i.test(ev.detail || ''))
    return zh ? '已拦截 · 生产空间限制写入' : 'Blocked · Production write restriction';
  if (ev.resource === 'persistentvolumeclaims' && ev.verb === 'create')
    return zh ? '已拦截 · 请先申请存储卷' : 'Blocked · Request storage first';
  return zh ? '已拦截 · 查看原因' : 'Blocked · Review details';
}

export const OverviewView: React.FC<Props> = ({
  selectedClusterId,
  clusters,
  spaces,
  pendingRequests,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [releases, setReleases] = useState<RecentRelease[]>([]);
  const [live, setLive] = useState<Record<string, ProductionWorkload[] | null>>({});
  const [gatewayChecks, setGatewayChecks] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [sample, setSample] = useState('');
  const scoped = spaces.filter((x) => !selectedClusterId || x.clusterId === selectedClusterId);
  const selected = clusters.filter((x) => !selectedClusterId || x.id === selectedClusterId);
  const pending = pendingRequests.filter((x) => !selectedClusterId || x.clusterId === selectedClusterId);
  const protectedSpaces = scoped.filter(isProduction);
  const queryKey = JSON.stringify([
    selectedClusterId,
    scoped.map((s) => [s.id, s.name, s.productionReasons]),
    selected.map((c) => [c.id, c.poolConfig?.gatewayPlugin]),
  ]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        setRefresh((n) => n + 1);
        onRefreshGlobal();
      }
    }, 60000);
    return () => clearInterval(timer);
  }, [onRefreshGlobal]);
  useEffect(() => {
    let active = true;
    setFailed(false);
    setSample('');
    setLive({});
    setGatewayChecks([]);
    setEvents([]);
    setReleases([]);
    const ids = new Map(protectedSpaces.map((s) => [s.id, s]));
    const audit = api.listAudit({ clusterId: selectedClusterId || undefined, limit: 10 }).then((r) => {
      if (active) setEvents(r.items || []);
    });
    const versions = api.listReleaseTracks().then((r) => {
      if (!active) return;
      const rows: RecentRelease[] = [];
      for (const tr of r.items || []) {
        const space = ids.get(tr.prodSpaceId || '');
        if (!space) continue;
        const latest = (tr.releases || [])
          .filter((rel) => rel.prodStatus !== 'pending' && rel.prodStatus !== 'approval_pending')
          .sort((a, b) => (b.prodDeployedAt || b.updatedAt).localeCompare(a.prodDeployedAt || a.updatedAt))[0];
        if (latest) rows.push({ space, release: latest, name: tr.name });
      }
      setReleases(
        rows.sort((a, b) =>
          (b.release.prodDeployedAt || b.release.updatedAt).localeCompare(
            a.release.prodDeployedAt || a.release.updatedAt
          )
        )
      );
    });
    // Bound home-page traffic. The production list is the complete inventory.
    const checks = protectedSpaces.slice(0, 6).map(async (sp) => {
      try {
        const data = await api.productionWorkloads(sp.id);
        if (active) setLive((prev) => ({ ...prev, [sp.id]: data.items || [] }));
      } catch {
        if (active) setLive((prev) => ({ ...prev, [sp.id]: null }));
      }
    });
    const gateways = selected
      .filter((c) => c.poolConfig?.gatewayPlugin && c.poolConfig.gatewayPlugin !== 'none')
      .slice(0, 4)
      .map(async (c) => {
        const data = await api.clusterGateways(c.id);
        if (active && (!data.gatewayClasses?.length || !data.gateways?.length))
          setGatewayChecks((prev) => [...prev, c.id]);
      });
    Promise.allSettled([audit, versions, ...checks, ...gateways]).then((results) => {
      if (!active) return;
      setFailed(results.some((r) => r.status === 'rejected'));
      setSample(new Date().toISOString());
    });
    return () => {
      active = false;
    };
  }, [queryKey, refresh]);
  const issues: { id: string; title: string; info: string; url: string }[] = [];
  for (const sp of protectedSpaces) {
    const list = live[sp.id];
    const unhealthy = list?.filter((i) => i.status !== 'ready');
    if (list === null || unhealthy?.length || sp.sleeping) {
      issues.push({
        id: sp.id,
        title:
          sp.name +
          ' · ' +
          (list === null
            ? zh
              ? '无法采集运行状态'
              : 'Status unavailable'
            : zh
              ? '生产工作负载待检查'
              : 'Check production workload'),
        info: unhealthy?.map((w) => w.name + ' ' + w.ready + '/' + w.desired).join(' · ') || sp.namespace,
        url: '#/production/' + sp.id,
      });
    }
  }
  for (const { space, release, name } of releases) {
    if (release.prodStatus === 'failed' || (release.prodStatus === 'deployed' && !release.prodPreSnapshotId)) {
      const failure = release.prodStatus === 'failed';
      issues.push({
        id: release.id,
        title: failure
          ? zh
            ? '生产发布失败'
            : 'Production delivery failed'
          : zh
            ? '缺少可恢复的发布前配置'
            : 'Pre-release configuration unavailable',
        info: name + ' · ' + release.version + ' · ' + space.name,
        url: '#/production/' + space.id + '?view=' + (failure ? 'diagnosis' : 'restore'),
      });
    }
  }
  for (const c of selected) {
    if (c.status === 'error' || gatewayChecks.includes(c.id))
      issues.push({
        id: c.id,
        title:
          c.status === 'error'
            ? zh
              ? '集群连接异常'
              : 'Cluster connection error'
            : zh
              ? '网关控制器或网关对象待确认'
              : 'Verify gateway controller or object',
        info: c.name,
        url: c.status === 'error' ? '#/clusters' : '#/plugins',
      });
  }
  const verbs: Record<string, string> = {
    create: '创建',
    update: '更新',
    patch: '修改',
    delete: '删除',
    scale: '调整副本',
    restart: '滚动重启',
    restore: '恢复配置',
    exec: '容器命令',
  };
  return (
    <div className="space-y-4 text-sm">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex gap-3 items-baseline flex-wrap">
          <h1 className="text-xl font-bold">{t.nav.overview}</h1>
          <span className={muted}>
            {selected.length} {zh ? '个集群' : 'clusters'} · {scoped.length} {zh ? '个空间' : 'spaces'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {!pending.length && (
            <a className={link} href="#/approvals/history">
              {zh ? '暂无待审批 · 查看记录' : 'No pending requests · History'}
            </a>
          )}
          <button
            className="kb-btn-secondary"
            onClick={() => {
              setRefresh((v) => v + 1);
              onRefreshGlobal();
            }}
          >
            <RefreshCw size={15} />
            {t.common.refresh}
          </button>
        </div>
      </div>
      {failed && (
        <p role="alert" className="text-amber-800 dark:text-amber-200">
          {zh ? '部分检查未完成，请到相应页面核实。' : 'Some checks failed. Verify the affected pages.'}
        </p>
      )}
      {(!clusters.length || !spaces.length) && (
        <section className="kb-card p-5 space-y-3">
          <h2 className="text-base font-semibold">
            {zh ? '从第一个开发环境开始' : 'Start with a development space'}
          </h2>
          <div className="flex gap-4 flex-wrap">
            <a href="#/clusters" className={link}>
              1. {zh ? '接入集群' : 'Connect a cluster'}
            </a>
            <a href="#/spaces" className={link}>
              2. {zh ? '创建开发空间' : 'Create a space'}
            </a>
            <a href="#/teams" className={link}>
              3. {zh ? '邀请成员并验证接入' : 'Invite a member and verify access'}
            </a>
          </div>
        </section>
      )}
      {pending.length > 0 && (
        <section className="kb-card p-5">
          <div className="flex justify-between flex-wrap gap-2 mb-2">
            <h2 className="font-semibold text-base">
              {zh ? '待处理申请' : 'Pending requests'} · {pending.length}
            </h2>
            <a className={link} href="#/approvals">
              {zh ? '查看全部' : 'Review all'}
            </a>
          </div>
          {[...pending]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .slice(0, 4)
            .map((r) => (
              <div className={row} key={r.id}>
                <span className="break-all">
                  {r.spaceName || r.namespace} ·{' '}
                  {r.change ? changeLabel(r.change.action,zh)+' · '+(r.change.action==='restore' ? r.spaceName : r.change.name) : r.trackName || r.volumeName || r.serviceName || r.resourceName || (zh ? '变更申请' : 'Change')} ·
                  @{r.username} · {formatTime(r.createdAt)}
                </span>
                <a className={link} href={'#/approvals?q=' + encodeURIComponent(r.id)}>
                  {zh ? '查看申请' : 'Review'}
                </a>
              </div>
            ))}
        </section>
      )}
      <section className="kb-card p-5">
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <h2 className="font-semibold text-base">
            {zh ? '需要确认' : 'Needs attention'}
            {issues.length > 0 && ' · ' + issues.length}
          </h2>
          <span className="text-xs text-slate-600 dark:text-zinc-300">
            {sample ? (zh ? '更新于 ' : 'Updated ') + formatTime(sample) : zh ? '正在检查…' : 'Checking…'}
          </span>
        </div>
        {issues.map((item) => (
          <div key={item.id} className={row}>
            <div className="min-w-0">
              <strong>{item.title}</strong>
              <p className={muted}>{item.info}</p>
            </div>
            <a className={link} href={item.url}>
              {zh ? '查看详情' : 'Details'}
              <ArrowRight size={14} />
            </a>
          </div>
        ))}
        {!issues.length && sample && !failed && (
          <p className={muted}>{zh ? '当前检查范围内暂无提醒。' : 'No alerts in the checked scope.'}</p>
        )}
        {(protectedSpaces.length > 6 || selected.length > 4) && (
          <p className={muted}>
            {zh
              ? '工作台最多检查 6 个生产空间与 4 个集群的网关，请到对应列表核对全部对象。'
              : 'Checks cover up to 6 production spaces and 4 gateways. Review full inventories separately.'}
          </p>
        )}
      </section>
      <section className="kb-card p-5">
        <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
          <h2 className="font-semibold text-base">{zh ? '最近生产发布' : 'Recent production releases'}</h2>
          <a href="#/production" className={link}>
            {zh ? '全部生产应用' : 'All production applications'}
          </a>
        </div>
        {releases.slice(0, 5).map(({ space, release, name }) => (
          <div key={release.id} className={row}>
            <div>
              <strong>
                {name} · {release.version}
              </strong>
              <p className={muted}>
                {space.name} · {formatTime(release.prodDeployedAt || release.updatedAt)}{' '}
                {release.prodDeployedBy && '@' + release.prodDeployedBy}
              </p>
            </div>
            <span>
              {release.prodStatus === 'failed'
                ? zh
                  ? '发布失败'
                  : 'Failed'
                : release.prodStatus === 'rolled_back'
                  ? zh
                    ? '已恢复配置，待验证'
                    : 'Restored · verify service'
                  : zh
                    ? '已下发，业务待验证'
                    : 'Applied · verify service'}
            </span>
            <a href={'#/production/' + space.id} className="kb-btn-primary">
              {zh ? '查看应用' : 'View application'} <ArrowRight size={14} />
            </a>
          </div>
        ))}
        {!releases.length && (
          <a className={link} href="#/releases">
            {zh ? '查看发布通道和验收进度' : 'View tracks and verification'}
          </a>
        )}
      </section>
      <section className="kb-card p-5">
        <div className="flex items-center justify-between gap-2 mb-2">
          <h2 className="font-semibold text-base">{zh ? '最近操作' : 'Recent activity'}</h2>
          <a href="#/audit" className={link}>
            {zh ? '操作审计' : 'Audit'}
          </a>
        </div>
        {events.slice(0, 6).map((ev) => (
          <a
            className={row + ' hover:text-indigo-600'}
            key={ev.id}
            href={'#/audit?space=' + encodeURIComponent(ev.spaceId || '') + (ev.denied ? '&denied=1' : '')}
          >
            <div className="min-w-0">
              <strong className="break-all">
                {ev.namespace} · {zh ? verbs[ev.verb] || ev.verb : ev.verb} {ev.name || ev.resource}
              </strong>
              <p className={muted}>
                {formatTime(ev.createdAt)} · @{ev.username || '—'}
              </p>
            </div>
            <span className={ev.denied ? 'text-amber-800 dark:text-amber-300' : muted}>
              {operationSummary(ev, zh)}
            </span>
          </a>
        ))}
        {!events.length && sample && <p className={muted}>{zh ? '暂无操作记录' : 'No operations yet'}</p>}
      </section>
    </div>
  );
};
