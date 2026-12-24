import {ServiceChecks} from './ServiceChecks';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { lastProductionRun, shortTime, stageStatus } from './workbench';
import { Activity, ArrowRight, GitBranch, ShieldCheck, AlertTriangle, ArrowLeft, Box, HardDrive, History, KeyRound, Lock, RefreshCw, RotateCcw, Globe } from 'lucide-react';
import {
  api,
  ProductionChange,
  ProductionStatus,
  ProductionWorkload,
  ReleaseTrack,
  ResourceItem,
  Space,
  SpaceDiagnosis,
  SpaceSnapshot,
  SpaceTopology,
  VaultSecretMeta,
} from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';
import { isProduction, productionMessage, ProductionReview } from './ProductionReview';
import { formatMemberLabel } from '../memberDisplay';

function shortImage(img: string): string {
  const [namePart, digest] = img.split('@');
  const slash = namePart.lastIndexOf('/');
  const base = slash >= 0 ? namePart.slice(slash + 1) : namePart;
  if (digest && digest.startsWith('sha256:')) {
    return `${base} (${digest.slice(0, 14)}…)`;
  }
  return base;
}

interface Props {
  spaces: Space[];
  selectedClusterId: string;
  spaceId?: string;
  initialView?: string;
  canExecute: boolean;
  memberNames?: Record<string, string>;
  onRefreshGlobal: () => void;
}

export function ProductionView(props: Props) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const listed = props.spaces.filter(
    (sp) => isProduction(sp) && (!props.selectedClusterId || props.selectedClusterId === sp.clusterId)
  );
  const [tracks, setTracks] = useState<ReleaseTrack[]>([]);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    api
      .listReleaseTracks()
      .then((res) => {
        if (active) {
          setTracks(res.items || []);
          setError(false);
        }
      })
      .catch(() => {
        if (active) {
          setTracks([]);
          setError(true);
        }
      });
    return () => {
      active = false;
    };
  }, [refresh]);
  const update = () => {
    setRefresh((n) => n + 1);
    props.onRefreshGlobal();
  };
  const space = listed.find((sp) => sp.id === props.spaceId);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center flex-wrap gap-3">
          {props.spaceId && (
            <a className="kb-btn-secondary" href="#/production">
              <ArrowLeft size={15} />
              {zh ? '全部生产空间' : 'All production spaces'}
            </a>
          )}
          <h1 className="font-bold text-xl break-all">{space?.name || (zh ? '生产应用' : 'Production')}</h1>
          {space && (
            <span className="rounded-md bg-indigo-100 px-2 py-1 text-xs font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
              {zh ? '生产 · 工具写入受限' : 'Production · Tool writes restricted'}
            </span>
          )}
        </div>
        <button className="kb-btn-secondary" onClick={update}>
          <RefreshCw size={15} />
          {zh ? '刷新' : 'Refresh'}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-amber-700 dark:text-amber-300">
          {zh ? '发布记录暂不可用，请稍后刷新。' : 'Could not load releases. Refresh to retry.'}
        </p>
      )}
      {space ? (
        <ProductionSpace
          key={space.id}
          space={space}
          refresh={refresh}
          update={update}
          initialView={props.initialView}
          canExecute={props.canExecute}
          memberNames={props.memberNames}
          tracks={tracks.filter((t) => t.prodSpaceId === space.id)}
        />
      ) : props.spaceId ? (
        <p className="kb-card p-5">
          {zh
            ? '此生产空间不在当前查看范围内，请核对集群和权限。'
            : 'This production space is outside your current scope. Check the cluster and permissions.'}
        </p>
      ) : !listed.length ? (
        <div className="kb-card p-6 space-y-4">
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              {zh ? '当前暂无受保护的生产应用' : 'No protected production applications yet'}
            </h2>
            <p className="text-sm text-slate-600 dark:text-zinc-300">
              {zh
                ? '生产应用默认禁止 AI 工具直接修改，所有重启、扩缩容和配置恢复都在这里经过预览与审计后执行。满足以下任一条件的空间会自动纳入这里：'
                : 'Production applications block direct AI writes; restarts, scaling and rollbacks are previewed and audited here. Any space meeting one of these conditions appears automatically:'}
            </p>
          </div>
          <ul className="text-xs text-slate-600 dark:text-zinc-300 space-y-1.5 list-disc pl-5">
            <li>{zh ? '推荐：在「版本发布」中新建发布通道，并将目标空间设为“生产空间”' : 'Recommended: bind a space as the Production target in Releases'}</li>
            <li>{zh ? '手动标记：进入「项目空间 → 护栏与配额」，将空间用途改为“生产”' : 'Manual: set Space Environment to Production in Spaces → Guardrails & Quota'}</li>
            <li>{zh ? '集群级保护：接入或安装一个环境标记为“生产”的集群，其下所有空间自动受保护' : 'Cluster-level: any space inside a Production cluster is protected automatically'}</li>
          </ul>
          <div className="flex flex-wrap gap-2 pt-1">
            <a className="kb-btn-primary" href="#/releases">
              {zh ? '去「版本发布」配置生产通道' : 'Set up Release Track'}
            </a>
            <a className="kb-btn-secondary" href="#/spaces">
              {zh ? '查看项目空间' : 'View Spaces'}
            </a>
          </div>
        </div>
      ) : (
        <>
          <p className="text-sm text-slate-600 dark:text-zinc-300">
            {zh
              ? '按生产空间查看工作负载。实际运行情况以集群最新采集为准，业务访问需另行验证。'
              : 'Browse workloads by production space. Verify business availability separately.'}
          </p>
          <div className="kb-production-list">
            {listed.map((sp) => (
              <SpaceCard
                key={sp.id}
                space={sp}
                canExecute={props.canExecute}
                trackError={error}
                tracks={tracks.filter((t) => t.prodSpaceId === sp.id)}
                refresh={refresh}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function SpaceMeta({ space }: { space: Space }) {
  const zh = useI18n().lang === 'zh';
  const env = space.clusterEnv || '';
  const labels: Record<string, string> = zh
    ? {
        dev: '开发',
        test: '测试',
        staging: '预发布',
        prod: '生产',
        production: '生产',
        track: '发布目标',
        space: '手动指定',
        cluster: '生产集群',
        unknown: '环境待确认',
      }
    : { track: 'Release target', space: 'Explicit', cluster: 'Production cluster', unknown: 'Check environment' };
  return (
    <div className="space-y-1 text-sm text-slate-600 dark:text-zinc-300 break-words">
      <p>
        {space.teamName || space.teamId} · {space.clusterName || space.clusterId} ({labels[env] || env || '—'}) ·{' '}
        {space.namespace}
      </p>
      <p>
        {zh ? '生产依据' : 'Protected by'}　{(space.productionReasons || []).map((r) => labels[r] || r).join(' / ') || (space.environment==='prod'?labels.space : labels.cluster)}
        {' · '}{zh ? '空间负责人' : 'Space owner'}　{space.ownerUsername ? (space.ownerUsername === 'admin' && zh ? '平台管理员 (@admin)' : `@${space.ownerUsername}`) : (zh ? '未指定' : 'Not assigned')}
      </p>
      {env === 'dev' && (
        <p className="text-amber-800 dark:text-amber-300">
          {zh
            ? '开发集群中的生产目标仍受保护。'
            : 'This target is protected even on a development cluster.'}
        </p>
      )}
    </div>
  );
}

function Status({ item }: { item: ProductionWorkload }) {
  const zh = useI18n().lang === 'zh';
  const labels = {
    ready: zh ? '副本已就绪' : 'Ready',
    stopped: zh ? '已停止' : 'Stopped',
    updating: zh ? '更新中' : 'Updating',
    not_ready: zh ? '未就绪' : 'Not ready',
  };
  return (
    <span
      className={
        item.status === 'ready' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'
      }
    >
      {labels[item.status]} · {item.ready}/{item.desired}
    </span>
  );
}

function SpaceCard({ space, tracks, refresh, canExecute, trackError }: { space: Space; tracks: ReleaseTrack[]; refresh: number; canExecute:boolean; trackError:boolean }) {
  const zh = useI18n().lang === 'zh';
  const [list, setList] = useState<ProductionWorkload[]>();
  const [sampled,setSampled]=useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setList(undefined);
    setFailed(false);
    api
      .productionWorkloads(space.id)
      .then((data) => {
        if (active) { setSampled(data.sampledAt); setList(data.items || []); }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [space.id, refresh]);
  return (
    <article className="kb-card kb-production-summary">
      <header>
        <div className="kb-line">
          <span className="kb-protected-mark"><ShieldCheck size={22}/></span>
          <div>
            <h2>{space.name}</h2>
            <span>{zh ? '生产保护已启用' : 'Production protection enabled'}</span>
          </div>
        </div>
        <div className="kb-line">
          <a className="kb-btn-secondary" href={'#/audit?space='+encodeURIComponent(space.id)}>{zh?'操作审计':'Audit'}</a>
          <a href={'#/production/' + space.id} className="kb-btn-primary">
            {canExecute ? (zh?'管理应用':'Manage applications') : (zh?'查看与申请变更':'View and request changes')}<ArrowRight size={15}/>
          </a>
        </div>
      </header>
      <div className="kb-production-columns">
        <section>
          <h3><Activity size={16}/>{zh?'运行情况':'Runtime'}{list && sampled && <time dateTime={sampled}>{shortTime(sampled)}</time>}</h3>
          {!list ? <p>{failed ? (zh ? '采集失败，状态未知' : 'Status unavailable') : zh ? '采集中…' : 'Loading…'}</p> :
            !list.length ? <p>{zh ? '未发现 Deployment 或 StatefulSet' : 'No Deployments or StatefulSets found'}</p> :
            list.map(item=><div className="kb-production-workload" key={item.kind+item.name}>
              <div><strong>{item.name}</strong><span>{item.kind}</span></div>
              <div>
                <Status item={item}/>
                {item.desired>0 && <span aria-hidden="true" className="kb-replicas" data-ready={item.status==='ready'}>
                  <span style={{width: Math.min(100,100*item.ready/item.desired)+'%'}}/>
                </span>}
              </div>
            </div>)}
        </section>
        <section>
          <h3><GitBranch size={16}/>{zh?'最近生产记录':'Last production activity'}</h3>
          {trackError ? <p>{zh?'发布记录暂不可用。':'Release history unavailable.'}</p> :
            !tracks.length ? <p>{zh?'未关联发布通道':'No linked tracks'}</p> :
            tracks.map(t=>{
              const r=lastProductionRun(t);
              return <div key={t.id} className="kb-production-track">
                <a className="kb-text-link" href={'#/releases?track='+encodeURIComponent(t.id)}>{t.name}{r && ' · '+r.version}<ArrowRight size={14}/></a>
                <p>{r ? [stageStatus('prod',t,r,zh).label,shortTime(r.prodDeployedAt || r.updatedAt)].join(' · ') : zh?'暂无生产执行记录':'No production runs yet'}</p>
              </div>
            })}
        </section>
        <section>
          <h3><ShieldCheck size={16}/>{zh?'空间与保护范围':'Scope and protection'}</h3>
          <SpaceMeta space={space}/>
        </section>
      </div>
    </article>
  );
}

interface DetailProps {
  space: Space;
  tracks: ReleaseTrack[];
  initialView?: string;
  canExecute: boolean;
  memberNames?: Record<string, string>;
  refresh: number;
  update: () => void;
}
function ProductionSpace({ space, tracks, initialView, canExecute, memberNames, refresh, update }: DetailProps) {
  const zh = useI18n().lang === 'zh';
  const [items, setItems] = useState<ProductionWorkload[]>([]);
  const [report,setReport]=useState<ProductionStatus>();
  const [sample, setSample] = useState('');
  const [err, setErr] = useState('');
  const [tab, setTab] = useState(
    initialView === 'restore' ? 'restore' : initialView === 'diagnosis' ? 'diagnosis' : 'runtime'
  );
  const [snaps, setSnaps] = useState<SpaceSnapshot[]>();
  const [snapFailed, setSnapFailed] = useState(false);
  const [topology, setTopology] = useState<SpaceTopology>();
  const [resources, setResources] = useState<ResourceItem[]>([]);
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretMeta[]>([]);
  const [change, setChange] = useState<ProductionChange>();
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [noticeRequested, setNoticeRequested] = useState(false);
  const [watch, setWatch] = useState<ProductionChange>();
  const seq = useRef(0);
  const fetchWorkloads = useCallback(async () => {
    const n = ++seq.current;
    try {
      const res = await api.productionWorkloads(space.id);
      if (n !== seq.current) return;
      setItems(res.items || []);
      setReport(res);
      setSample(res.sampledAt);
      setErr('');
      return res.items;
    } catch (e) {
      if (n === seq.current) {
        setErr(productionMessage(e, zh));
        setItems([]);
        setReport(undefined);
        setSample('');
      }
    }
  }, [space.id, zh]);

  useEffect(() => {
    let active = true;
    fetchWorkloads();
    setSnapFailed(false);
    setSnaps(undefined);
    setTopology(undefined);
    api
      .listSpaceSnapshots(space.id)
      .then((data) => {
        if (active) setSnaps(data.items || []);
      })
      .catch(() => {
        if (active) setSnapFailed(true);
      });
    api
      .spaceTopology(space.id)
      .then((data) => {
        if (active) setTopology(data);
      })
      .catch(() => {});
    api
      .listClusterResources(space.clusterId, space.namespace)
      .then((data) => {
        if (active) setResources(data.items || []);
      })
      .catch(() => {});
    api
      .listSpaceSecrets(space.id)
      .then((data) => {
        if (active) setVaultSecrets(data.items || []);
      })
      .catch(() => {});
    return () => {
      active = false;
      seq.current++;
    };
  }, [space.id, refresh, fetchWorkloads]);

  useEffect(() => {
    if (!watch) return;
    let active = true,
      attempts = 0;
    let timer: number;
    const check = async () => {
      const result = await fetchWorkloads();
      if (!active) return;
      const target =
        watch.action === 'restore' ? result : result?.filter((i) => i.kind === watch.kind && i.name === watch.name);
      if (
        target?.length &&
        target.every((i) => (watch.action === 'restore' && i.desired === 0) || (i.status === 'ready' && (watch.action !== 'scale' || i.desired === watch.replicas)))
      ) {
        setNotice(zh ? '副本已就绪。请继续验证实际业务访问。' : 'Replicas ready. Verify business availability.');
        setWatch(undefined);
      } else if (++attempts >= 24) {
        setNotice(
          zh
            ? '两分钟内未确认就绪，请检查事件和日志。'
            : 'Readiness not confirmed in two minutes. Check events and logs.'
        );
        setWatch(undefined);
      } else timer = window.setTimeout(check, 5000);
    };
    timer = window.setTimeout(check, 5000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [watch, fetchWorkloads, zh]);
  const started = (requested: boolean, op: ProductionChange) => {
    setChange(undefined);
    setCounts({});
    setNoticeRequested(requested);
    setNotice(
      requested
        ? zh
          ? '已提交给平台管理员审批。'
          : 'Request sent to platform administrators.'
        : zh
          ? '配置已下发，正在检查副本就绪情况。'
          : 'Change submitted. Checking replicas.'
    );
    if (!requested) setWatch(op);
    update();
  };
  const entries = topology?.nodes?.filter((n) => n.layer === 'entry') || [];
  const pvcItems = resources.filter((r) => r.kind === 'PersistentVolumeClaim');
  const cmItems = resources.filter((r) => r.kind === 'ConfigMap');
  const svcItems = resources.filter((r) => r.kind === 'Service');
  const readyReplicas = items.reduce((sum, w) => sum + (w.available || 0), 0);
  const desiredReplicas = items.reduce((sum, w) => sum + (w.desired || 0), 0);
  const primaryTrack = tracks[0];
  const latestProdRel = primaryTrack ? lastProductionRun(primaryTrack) : undefined;
  const totalSvcs = report?.services?.length || 0;
  const passedSvcs = (report?.services || []).filter((s) => report?.verifications?.[s.name]?.result === 'passed').length;
  const tabs: [string, string][] = [
    ['runtime', zh ? '运行情况' : 'Runtime'],
    ['diagnosis', zh ? '诊断与日志' : 'Events & logs'],
    ['network', zh ? `入口与存储 (${entries.length + pvcItems.length})` : `Routes & storage (${entries.length + pvcItems.length})`],
    ['config', zh ? `密钥与配置 (${vaultSecrets.length + cmItems.length})` : `Secrets & config (${vaultSecrets.length + cmItems.length})`],
    ['restore', zh ? '配置恢复与版本' : 'Restore & versions'],
  ];
  return (
    <div className="space-y-4 text-sm">
      {/* Compact Production Header Card */}
      <div className="kb-card p-4 space-y-3">
        <div className="flex flex-wrap gap-3 items-start justify-between">
          <div className="space-y-1.5 min-w-0">
            <SpaceMeta space={space} />
            {!tracks.length && (
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {zh ? '未关联发布通道，以下展示集群实时运行状态。' : 'No linked release track. Showing live cluster state.'}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a className="kb-btn-secondary py-1.5 px-3 text-xs" href={'#/spaces/' + space.id}>
              {zh ? '空间详情' : 'Space'}
            </a>
            <a className="kb-btn-secondary py-1.5 px-3 text-xs" href={'#/audit?space=' + space.id}>
              {zh ? '操作审计' : 'Audit'}
            </a>
            <a className="kb-btn-primary py-1.5 px-3 text-xs" href={primaryTrack ? '#/releases?track=' + encodeURIComponent(primaryTrack.id) : '#/releases'}>
              <GitBranch size={13} />
              {zh ? '版本发布' : 'Releases'}
            </a>
          </div>
        </div>

        {/* 4 Live KPI Summary Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 pt-2 border-t border-slate-100 dark:border-white/10">
          <div className="rounded-xl bg-slate-50/90 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-white/10 px-3 py-2.5">
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">{zh ? '就绪副本' : 'Ready replicas'}</div>
            <div className={`text-lg font-bold kb-mono mt-0.5 ${desiredReplicas > 0 && readyReplicas === desiredReplicas ? 'text-emerald-600 dark:text-emerald-400' : desiredReplicas > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-zinc-200'}`}>
              {sample ? `${readyReplicas} / ${desiredReplicas}` : '—'}
            </div>
            <div className="text-[10px] text-slate-400">{items.length} {zh ? '个工作负载' : 'workloads'}</div>
          </div>

          <a
            href={primaryTrack ? '#/releases?track=' + encodeURIComponent(primaryTrack.id) : '#/releases'}
            className="rounded-xl bg-slate-50/90 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-white/10 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors px-3 py-2.5 block"
          >
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">{zh ? '最近生产版本' : 'Latest prod release'}</div>
            <div className="text-lg font-bold kb-mono text-slate-900 dark:text-white mt-0.5 truncate">
              {latestProdRel ? latestProdRel.version : (zh ? '手动管理' : 'Manual')}
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              {latestProdRel
                ? `${formatTime(latestProdRel.prodDeployedAt || latestProdRel.updatedAt)} · ${stageStatus('prod', primaryTrack!, latestProdRel, zh).label}`
                : (zh ? '未关联发布通道' : 'No release track')}
            </div>
          </a>

          <button
            type="button"
            onClick={() => setTab('runtime')}
            className="text-left rounded-xl bg-slate-50/90 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-white/10 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors px-3 py-2.5 cursor-pointer"
          >
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">{zh ? '业务验证' : 'Verification'}</div>
            <div className={`text-lg font-bold kb-mono mt-0.5 ${totalSvcs > 0 && passedSvcs === totalSvcs ? 'text-emerald-600 dark:text-emerald-400' : totalSvcs > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-zinc-200'}`}>
              {report ? `${passedSvcs} / ${totalSvcs}` : '—'}
            </div>
            <div className="text-[10px] text-slate-400">{zh ? '点击核对各服务状态' : 'Per-service checks'}</div>
          </button>

          <button
            type="button"
            onClick={() => setTab('network')}
            className="text-left rounded-xl bg-slate-50/90 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-white/10 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors px-3 py-2.5 cursor-pointer"
          >
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">{zh ? '入口 · 存储 · 密钥' : 'Routes · PVCs · Secrets'}</div>
            <div className="text-lg font-bold kb-mono text-slate-900 dark:text-white mt-0.5">
              {entries.length} · {pvcItems.length} · {vaultSecrets.length}
            </div>
            <div className="text-[10px] text-slate-400">{zh ? '查看前置依赖资源' : 'Inspect prerequisites'}</div>
          </button>
        </div>
      </div>

      {/* Section Tabs */}
      <div className="kb-section-tabs">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {notice && (
        <div
          role="status"
          className="p-3 rounded-xl bg-indigo-50 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-200"
        >
          {notice}{' '}
          <a className="underline" href={noticeRequested ? '#/approvals/history' : `#/audit?space=${encodeURIComponent(space.id)}`}>
            {noticeRequested ? (zh ? '查看申请记录' : 'Review history') : (zh ? '查看操作审计' : 'View audit log')}
          </a>
        </div>
      )}
      {err && (
        <p className="text-rose-600 dark:text-rose-300" role="alert">
          {err}
        </p>
      )}
      {!canExecute && (
        <p className="text-slate-600 dark:text-zinc-300">
          {zh
            ? '团队负责人可预览并提交变更申请，管理员或运维审批后执行。'
            : 'Team leads can request changes. Administrators or operators review and execute.'}
        </p>
      )}
      {tab === 'runtime' && (
        <>
          {report && <ServiceChecks report={report} space={space} tracks={tracks} canExecute={canExecute} update={update} diagnose={()=>setTab('diagnosis')} memberNames={memberNames}/> }
          <div className="flex justify-between gap-2 items-center flex-wrap">
            <h2 className="font-semibold">{zh ? '生产工作负载' : 'Production workloads'}</h2>
            <span className="text-xs text-slate-600 dark:text-zinc-300">
              {sample ? (zh ? '采集于 ' : 'As of ') + formatTime(sample) : !err && (zh ? '正在采集…' : 'Loading…')}
            </span>
          </div>
          {!items.length && sample && (
            <p>
              {zh ? '当前空间没有可管理的 Deployment 或 StatefulSet。' : 'No supported workloads in this space.'}
            </p>
          )}
          {items.map((w) => {
            const key = w.kind + '/' + w.name;
            const next = Number(counts[key] ?? w.desired);
            const disabled = Boolean(watch || w.managedBy);
            return (
              <article className="kb-card px-4 py-3.5 space-y-2.5" key={key}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <Box size={16} className="text-indigo-500 shrink-0" />
                    <strong className="break-all text-slate-900 dark:text-white">{w.name}</strong>
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] kb-mono text-slate-600 dark:text-zinc-300">{w.kind}</span>
                    {!!w.images?.length && (
                      <span className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 truncate max-w-md" title={w.images.join('\n')}>
                        {w.images.map(shortImage).join(', ')}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-slate-500 dark:text-zinc-400 kb-mono">
                      {zh ? `更新 ${w.updated} · 可用 ${w.available} · 期望 ${w.desired}` : `${w.updated}/${w.available}/${w.desired}`}
                    </span>
                    <Status item={w} />
                  </div>
                </div>
                {w.managedBy ? (
                  <p>
                    {zh
                      ? '此对象由外部控制器管理，请在来源系统修改。'
                      : 'Change this resource in its owning controller.'}{' '}
                    {w.managedBy}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-3 items-center border-t pt-3 border-slate-200 dark:border-white/10">
                    <button
                      className="kb-btn-secondary"
                      disabled={disabled || !!w.restartBlocked || w.desired < 1}
                      onClick={() => setChange({ action: 'restart', kind: w.kind, name: w.name })}
                    >
                      <RefreshCw size={15} />
                      {zh ? '预览滚动重启' : 'Preview restart'}
                    </button>
                    <label className="flex gap-2 items-center">
                      {zh ? '目标副本数' : 'Target replicas'}
                      <input
                        type="number"
                        className="kb-input !w-24"
                        min={1}
                        max={space.quota?.maxPods || undefined}
                        step={1}
                        value={counts[key] ?? w.desired}
                        onChange={(e) => setCounts({ ...counts, [key]: e.target.value })}
                      />
                    </label>
                    <button
                      className="kb-btn-secondary"
                      disabled={disabled || !Number.isInteger(next) || next === w.desired || next < 1}
                      onClick={() => setChange({ action: 'scale', kind: w.kind, name: w.name, replicas: next })}
                    >
                      {zh ? '预览调整' : 'Preview scaling'}
                    </button>
                    <button
                      className="text-indigo-700 dark:text-indigo-300 hover:underline"
                      onClick={() => setTab('diagnosis')}
                    >
                      {zh ? '查看诊断' : 'Diagnostics'}
                    </button>
                  </div>
                )}
                {!!w.restartBlocked && (
                  <p>
                    {zh
                      ? '当前更新策略或暂停状态不支持滚动重启。'
                      : 'Rolling restart unavailable with the current strategy or pause state.'}
                  </p>
                )}
              </article>
            );
          })}
        </>
      )}
      {tab === 'diagnosis' && <Diagnostics space={space} refresh={refresh} />}
      {tab === 'network' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="kb-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold flex items-center gap-2 text-slate-900 dark:text-white">
                <Globe size={16} className="text-cyan-500" />
                {zh ? `对外入口与服务 (${entries.length} / ${svcItems.length})` : `Routes & Services (${entries.length} / ${svcItems.length})`}
              </h2>
              <a href={'#/spaces/' + space.id} className="kb-text-link text-xs">{zh ? '申请入口 →' : 'Request route →'}</a>
            </div>
            {entries.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {zh ? '当前生产空间未配置对外 HTTPRoute / TCPRoute。如需外部访问，请通过审批申请或关联网关路由。' : 'No external routes configured yet.'}
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {entries.map((n) => (
                  <div key={n.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold kb-mono text-slate-900 dark:text-white truncate">{n.name}</div>
                      {n.accessUrl ? (
                        <a href={n.accessUrl} target="_blank" rel="noopener noreferrer" className="kb-text-link kb-mono break-all">{n.accessUrl}</a>
                      ) : (
                        <div className="text-slate-500 truncate">{n.detail}</div>
                      )}
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 shrink-0">{n.status}</span>
                  </div>
                ))}
              </div>
            )}
            {svcItems.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-white/10 space-y-1.5">
                <div className="text-[11px] font-medium text-slate-500">{zh ? '集群内 Service' : 'Internal Services'}</div>
                {svcItems.map((sv) => (
                  <div key={sv.name} className="text-xs flex items-center justify-between gap-2">
                    <span className="kb-mono font-medium">{sv.name}</span>
                    <span className="text-slate-500">{sv.status} {sv.ports?.length ? `· ${sv.ports.join(', ')}` : ''}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="kb-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold flex items-center gap-2 text-slate-900 dark:text-white">
                <HardDrive size={16} className="text-indigo-500" />
                {zh ? `持久化存储卷 PVC (${pvcItems.length})` : `Storage Volumes (${pvcItems.length})`}
              </h2>
              <a href={'#/spaces/' + space.id} className="kb-text-link text-xs">{zh ? '申请存储卷 →' : 'Request PVC →'}</a>
            </div>
            {pvcItems.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {zh ? '当前无挂载存储卷。有状态服务上线前建议先完成独立生产 PVC 准备与备份策略。' : 'No PersistentVolumeClaims in this production space.'}
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {pvcItems.map((pvc) => (
                  <div key={pvc.name} className="py-2 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold kb-mono text-slate-900 dark:text-white">{pvc.name}</div>
                      <div className="text-slate-500">{pvc.ready || pvc.status}</div>
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono">{pvc.status}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
      {tab === 'config' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="kb-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold flex items-center gap-2 text-slate-900 dark:text-white">
                <KeyRound size={16} className="text-amber-500" />
                {zh ? `密钥保险箱（盲引用 · ${vaultSecrets.length}）` : `Secret Vault (${vaultSecrets.length})`}
              </h2>
              <a href={'#/spaces/' + space.id} className="kb-text-link text-xs">{zh ? '管理密钥 →' : 'Manage Vault →'}</a>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400">
              {zh ? '此处仅展示密钥名称与字段 Key，绝不显示明文值。' : 'Only secret names and keys are shown here. Plaintext values remain hidden.'}
            </p>
            {vaultSecrets.length === 0 ? (
              <p className="text-xs text-slate-500">{zh ? '尚未录入生产密钥。' : 'No secrets stored in Vault.'}</p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {vaultSecrets.map((vs) => (
                  <div key={vs.name} className="py-2 space-y-1">
                    <div className="font-semibold kb-mono text-slate-900 dark:text-white flex items-center gap-1.5">
                      <Lock size={12} className="text-amber-500" /> {vs.name}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {(vs.keys || []).map((k) => (
                        <span key={k} className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 kb-mono text-[10px]">{k}</span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="kb-card p-4 space-y-3">
            <h2 className="font-semibold text-slate-900 dark:text-white">
              {zh ? `配置项 ConfigMap (${cmItems.length})` : `ConfigMaps (${cmItems.length})`}
            </h2>
            {cmItems.length === 0 ? (
              <p className="text-xs text-slate-500">{zh ? '当前无业务 ConfigMap。' : 'No ConfigMaps found.'}</p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {cmItems.map((cm) => (
                  <div key={cm.name} className="py-2 flex items-center justify-between gap-2">
                    <span className="font-semibold kb-mono text-slate-900 dark:text-white">{cm.name}</span>
                    <span className="text-slate-500">{cm.ready ? cm.ready.replace(/(\d+)\s*keys?/i, zh ? '$1 项' : '$1 keys') : cm.status}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
      {tab === 'restore' && (
        <div className="kb-card p-5 space-y-4">
          <h2 className="font-semibold flex gap-2 items-center">
            <History size={17} />
            {zh ? '空间配置快照' : 'Space configuration snapshots'}
          </h2>
          <p className="text-amber-800 dark:text-amber-200">
            {zh
              ? '此操作影响整个空间内快照列出的对象，不会恢复数据库、卷数据、密钥或路由。'
              : 'Snapshots affect the listed objects across this space. They do not restore databases, volumes, secrets or routes.'}
          </p>
          {snapFailed ? (
            <p role="alert">{zh ? '无法核对快照，请刷新重试。' : 'Unable to read snapshots.'}</p>
          ) : !snaps ? (
            <p>{zh ? '正在检查…' : 'Checking…'}</p>
          ) : !snaps.length ? (
            <p>
              {zh
                ? '没有可恢复的快照，请核对历史版本或准备重新发布。'
                : 'No snapshot available. Review previous releases.'}
            </p>
          ) : (
            snaps.map((snap) => {
              const rel = tracks
                .flatMap((t) => t.releases)
                .find((r) => r.prodPreSnapshotId === snap.id && r.prodStatus === 'deployed');
              return (
                <div
                  key={snap.id}
                  className="flex items-center justify-between gap-3 py-3 flex-wrap border-t border-slate-200 dark:border-white/10"
                >
                  <div>
                    <strong className="break-words">{snap.label}</strong>
                    <p>
                      {formatTime(snap.createdAt)} · {snap.resourceCount} {zh ? '项配置' : 'objects'}
                    </p>
                  </div>
                  {snap.resourceCount > 0 ? (
                    <button
                      className="kb-btn-secondary"
                      disabled={!!watch}
                      onClick={() => setChange({ action: 'restore', snapshotId: snap.id, releaseId: rel?.id })}
                    >
                      <RotateCcw size={15} />
                      {zh ? '预览恢复范围' : 'Review restore scope'}
                    </button>
                  ) : (
                    <span>{zh ? '空快照，无法恢复' : 'Empty snapshot. Restore unavailable.'}</span>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
      {change && (
        <ProductionReview
          space={space}
          canExecute={canExecute}
          change={change}
          onClose={() => setChange(undefined)}
          onDone={started}
        />
      )}
    </div>
  );
}

function Diagnostics({ space, refresh }: { space: Space; refresh: number }) {
  const zh = useI18n().lang === 'zh';
  const [report, setReport] = useState<SpaceDiagnosis>();
  const [pods, setPods] = useState<ResourceItem[]>([]);
  const [pod, setPod] = useState('');
  const [logs, setLogs] = useState('');
  const [error, setError] = useState(false);
  const [read, setRead] = useState(0);
  useEffect(() => {
    let active = true;
    setError(false);
    setReport(undefined);
    setPod('');
    setLogs('');
    setPods([]);
    Promise.all([api.spaceDiagnose(space.id), api.listClusterResources(space.clusterId, space.namespace)])
      .then(([r, resources]) => {
        if (active) {
          setReport(r);
          setPods((resources.items || []).filter((i) => i.kind === 'Pod' && i.namespace === space.namespace));
        }
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [space.id, space.clusterId, space.namespace, refresh]);
  useEffect(() => {
    if (!pod) return;
    let active = true;
    setLogs(zh ? '读取中…' : 'Loading…');
    api
      .getPodLogs(space.clusterId, space.namespace, pod, 150)
      .then((res) => {
        if (active) setLogs(res.logs || (zh ? '暂无日志' : 'No logs'));
      })
      .catch(() => {
        if (active)
          setLogs(
            zh ? '未能读取日志，请核对实例状态和权限。' : 'Logs unavailable. Check pod status and permissions.'
          );
      });
    return () => {
      active = false;
    };
  }, [space.clusterId, space.namespace, pod, read, zh]);
  if (error)
    return <p role="alert">{zh ? '无法完整采集当前空间的实例与事件。' : 'Could not load instances and events.'}</p>;
  if (!report) return <p>{zh ? '正在采集事件…' : 'Loading events…'}</p>;
  return (
    <section className="kb-card p-5 space-y-3">
      <h2 className="font-semibold">{zh ? '空间内实例与事件' : 'Space instances and events'}</h2>
      <p>
        {zh ? '就绪实例' : 'Ready pods'} {report.readyPods}/{report.totalPods} · {zh ? '告警事件' : 'Warnings'}{' '}
        {report.warningEvents?.length || 0} · {formatTime(report.diagnosedAt)}
      </p>
      {report.unhealthyPods?.map((p, i) => (
        <p className="break-all text-amber-800 dark:text-amber-300" key={i}>
          {p.podName} · {p.issue} · {p.restartCount} {zh ? '次重启' : 'restarts'}
        </p>
      ))}
      {report.warningEvents?.map((e, i) => (
        <div key={i} className="flex items-start gap-2 break-words">
          <AlertTriangle className="shrink-0" size={15} />
          <span>
            {e.object} · {e.reason} · {e.message}
          </span>
        </div>
      ))}
      {report.services?.map((s) => (
        <div key={s.serviceName}>
          {s.serviceName} · {s.readyCount} {zh ? '个就绪后端' : 'ready endpoints'}
        </div>
      ))}
      <div className="flex flex-wrap gap-2 items-center">
        <label className="grow min-w-0">
          {zh ? '实例日志' : 'Pod logs'}
          <select className="kb-input mt-1 w-full" value={pod} onChange={(e) => setPod(e.target.value)}>
            <option value="">{zh ? '选择当前空间的实例' : 'Select a pod in this space'}</option>
            {pods.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="kb-btn-secondary self-end"
          disabled={!pod}
          onClick={() => setRead((n) => n + 1)}
        >
          {zh ? '刷新日志' : 'Refresh logs'}
        </button>
      </div>
      {!!pod && (
        <pre className="max-h-80 overflow-auto text-xs rounded-xl p-4 bg-slate-950 text-slate-100">{logs}</pre>
      )}
    </section>
  );
}
