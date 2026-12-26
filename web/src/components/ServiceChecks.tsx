import { useEffect, useState } from 'react';
import {Activity, AlertTriangle, ArrowRight, CheckCircle2, History, Hourglass} from 'lucide-react';
import {api, AuditEvent, ProductionService, ProductionStatus, ReleaseTrack, Space} from '../api';
import {auditOutcome,shortTime} from './workbench';
import {shortLabel,verbLabels} from './auditLabels';
import {formatMemberLabel} from '../memberDisplay';
import {useI18n} from '../i18n';

interface Props {
  report:ProductionStatus;
  space:Space;
  tracks:ReleaseTrack[];
  canExecute:boolean;
  update:()=>void;
  diagnose:()=>void;
  memberNames?:Record<string,string>;
}

export function ServiceChecks({report,space,tracks,canExecute,update,diagnose,memberNames}:Props) {
  const zh=useI18n().lang==='zh';
  const t=(cn:string,en:string)=>zh?cn:en;
  const [chosen,choose]=useState<ProductionService>();
  const [submitting,save]=useState(false);
  const [error,setError]=useState('');
  const [activity,show]=useState<AuditEvent[]>();
  const [unavailable,setUnavailable]=useState(false);
  useEffect(()=>{
    let current=true;
    setUnavailable(false);
    api.listAudit({spaceId:space.id,source:'console',limit:100})
      .then(r=>{if(current)show((r.items||[]).filter(e=>e.source==='console'))})
      .catch(()=>{if(current){setUnavailable(true);show([])}});
    return ()=>{current=false};
  },[space.id,report.sampledAt]);
  const record=async(result:'passed'|'failed')=>{
    if(!canExecute||submitting||!chosen?.revision)return;
    save(true);setError('');
    try{
      await api.recordServiceCheck(space.id,{service:chosen.name,revision:chosen.revision,result});
      choose(undefined);update();
    }catch(e){
      const status=(e as {status?:number})?.status;
      setError(status===409?t('服务状态已变化或缺少就绪后端，请刷新后重新验证。','Service changed or has no ready backends. Refresh and verify again.'):
        t('未保存验证结果，请检查权限和审计服务。','Not recorded. Check permissions and the audit service.'));
    }finally{save(false)}
  };
  const timeline=(activity||[]).filter(e=>e.spaceId===space.id&&e.statusCode!==202).map(e=>({
    key:'a'+e.id,when:e.createdAt,who:e.username,
    label:e.verb==='verify_service'?
      auditOutcome(e,zh).label:
      (zh?verbLabels[e.verb]||shortLabel(e.verb):shortLabel(e.verb)),
    target:e.verb==='restore'?t('空间配置','Configuration'):shortLabel(e.name),
    failed:e.verb==='verify_service'?auditOutcome(e,zh).tone==='danger':e.denied===true||e.statusCode>=400,
    href:canExecute?'#/audit?space='+encodeURIComponent(space.id)+'&event='+e.id:'#/spaces/'+encodeURIComponent(space.id)
  }));
  for(const track of tracks){
    for(const rel of track.releases||[]){
      if(!rel.prodDeployedAt)continue;
      timeline.push({key:'r'+rel.id,when:rel.prodDeployedAt,who:rel.prodDeployedBy||'',
        label:rel.prodStatus==='failed'?t('发布失败','Failed release'):t('生产下发','Applied'),
        target:rel.version,failed:rel.prodStatus==='failed',href:'#/releases?track='+encodeURIComponent(track.id)})
    }
  }
  timeline.sort((a,b)=>Date.parse(b.when)-Date.parse(a.when));
  const current=report.services||[];
  const stale=chosen && !current.some(s=>s.name===chosen.name&&s.revision===chosen.revision);
  const activityLimit=Math.max(3,Math.min(5,current.length+2));
  const verifiedCount=report.verificationStatus==='observed'
    ? current.filter(s=>report.verifications?.[s.name]?.result==='passed').length
    : 0;
  const readyBackends=current.reduce((sum,s)=>sum+(s.ready||0),0);
  return <div className="kb-observations">
    <section className="kb-card kb-service-check">
      <div className="kb-check-head"><h2><Activity size={17}/>{t('服务与业务验证','Service checks')}</h2>
      <button className="kb-text-link" onClick={diagnose}>{t('查看诊断','Diagnostics')}<ArrowRight size={14}/></button></div>
      <p>{t('后端数来自 Kubernetes。请实际访问应用，再登记结果。服务或后端变化后需重新验证。','Backend counts come from Kubernetes. Test the application before recording a result. Check again after service or endpoint changes.')}</p>
      <div className="kb-service-list">
        {report.serviceStatus!=='observed'?<p className="kb-check-warn" role="status">{t('暂时无法读取服务后端。','Service data unavailable.')}</p>:
         !current.length?<p>{t('此空间没有 Service。','No Services in this space.')}</p>:
         current.map(s=>{
           const review=report.verifications?.[s.name];
           const unavailable=report.verificationStatus!=='observed';
           const pending=!review || unavailable;
           const alert=s.status==='no_backends'||review?.result==='failed';
           return <div className="kb-service-row" key={s.name}>
             <div className="kb-service-info">
               <strong>{s.name}</strong>
               <div className={s.status==='ready'?'kb-check-ok':s.status==='no_backends'?'kb-check-warn':''}>
                {s.status==='ready'? t(s.ready+' 个就绪后端',s.ready+' ready backend'+(s.ready===1?'':'s')) :
                s.status==='no_backends'? t('无就绪后端','No ready backends'):t('后端状态未知','Backend status unknown')}
               </div>
             </div>
             <div>
              <span className={'kb-check-badge '+(alert?'kb-check-warn':pending?'':'kb-check-ok')}>
               {alert?<AlertTriangle size={15}/>:pending?<Hourglass size={15}/>:<CheckCircle2 size={15}/>}
               {unavailable?t('验证记录不可用','History unavailable'):!review?t('等待人工验证','Awaiting verification'):review.result==='passed'?t('人工验证通过','Operator verified'):t('人工验证异常','Reported issue')}
              </span>
              {!!review && !unavailable && <p>{formatMemberLabel(review.by, memberNames) || shortLabel(review.by)} · {shortTime(review.checkedAt)}</p>}
             </div>
             {canExecute && s.revision && <button className="kb-btn-secondary" disabled={submitting} onClick={()=>{choose(s);setError('')}}>{t('记录结果','Record result')}</button>}
           </div>
         })}
        {chosen && <div className="kb-report-confirm" role="group" aria-label={t('登记实际验证结果','Record an observation')}>
          <strong>{chosen.name} · {t('实际访问的结果如何？','What did you observe?')}</strong>
          <p>{t('系统将记录你的账号、服务和时间。这里只更新审计记录，不会修改应用。','An audit record will include your account, selected service and time. This does not change the application.')}</p>
          {stale && <p role="alert">{t('服务状态已变化，请重新选择。','The service changed. Select it again.')}</p>}
          {error && <p role="alert" className="kb-check-warn">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button className="kb-btn-primary" disabled={!!stale||chosen.status!=='ready'||submitting} onClick={()=>record('passed')}>{t('已访问，验证通过','Tested and passed')}</button>
            <button className="kb-btn-secondary" disabled={!!stale||submitting} onClick={()=>record('failed')}>{t('发现业务异常','Report an issue')}</button>
            <button className="kb-btn-secondary" disabled={submitting} onClick={()=>choose(undefined)}>{t('取消','Cancel')}</button>
          </div>
        </div>}
      </div>
      <div className="kb-check-foot">
        <span>
          {current.length > 0
            ? t(`已验证 ${verifiedCount}/${current.length} 个服务 · 就绪后端 ${readyBackends}`, `Verified ${verifiedCount}/${current.length} services · ${readyBackends} ready backends`)
            : t('部署 Service 后自动采集后端健康状态', 'Service backends appear automatically after deployment')}
        </span>
        {report.sampledAt && (
          <span>{t(`采集于 ${shortTime(report.sampledAt)}`, `Sampled ${shortTime(report.sampledAt)}`)}</span>
        )}
      </div>
    </section>
    <section className="kb-card kb-prod-activity">
      <div className="kb-check-head">
        <h2><History size={17}/>{t('发布与操作记录','Production activity')}</h2>
        {canExecute && timeline.length > 0 && (
          <a className="kb-text-link" href={'#/audit?space='+encodeURIComponent(space.id)}>
            {t('全部记录','All activity')}<ArrowRight size={14}/>
          </a>
        )}
      </div>
      <div className="kb-activity-list">
        {unavailable && <p role="status">{t('操作记录暂时不可用。','Audit history unavailable.')}</p>}
        {activity && timeline.length===0&&!unavailable&&<p>{t('暂无记录。','No records yet.')}</p>}
        {timeline.slice(0,activityLimit).map(row=><a key={row.key} className="kb-check-entry" href={row.href}>
         <div><span className={row.failed?'kb-check-warn':''}>{row.label}</span> · {row.target}</div>
         <time dateTime={row.when}>{shortTime(row.when)} {row.who && ' · ' + (formatMemberLabel(row.who, memberNames) || shortLabel(row.who))}</time>
        </a>)}
      </div>
    </section>
  </div>
}
