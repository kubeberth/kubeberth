import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  ExternalLink,
  Files,
  Layers,
  Server,
  Users,
} from 'lucide-react';
import { Cluster, Space, SpaceTemplate, Team } from '../api';
import { isProduction } from './ProductionReview';
import { StageArt } from './StageArt';
import { guideURL } from './SetupGuide';

interface Props {
  zh: boolean;
  admin: boolean;
  clusters: Cluster[];
  teams: Team[];
  templates?: SpaceTemplate[] | null;
  onGuide: () => void;
}

export function FirstDeployment({ zh, admin, clusters, teams, templates, onGuide }: Props) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const dev = clusters.filter(
    (c) => c.status === 'connected' && ['dev', 'development'].includes(c.env?.toLowerCase())
  );
  const usable = (templates || []).filter(
    (t) =>
      dev.some((c) => c.id === t.clusterId) &&
      ['deploy', 'edit'].includes(t.defaultPreset) &&
      (!t.teamId || teams.some((team) => team.id === t.teamId))
  );
  const teamReady = teams.find(
    (t) => !!t.approverName && (!usable.length || usable.some((tpl) => !tpl.teamId || tpl.teamId === t.id))
  );
  const items = [
    {
      icon: Server,
      label: text('接入开发集群', 'Connect a dev cluster'),
      ready: dev.length > 0,
      info:
        dev[0]?.name ||
        (admin
          ? text('核对集群连接和环境标记', 'Check connection and environment')
          : text('请管理员接入开发集群', 'Contact an administrator')),
      href: admin ? '#/clusters' : '',
    },
    {
      icon: Users,
      label: text('确认团队与审批人', 'Check team and approver'),
      ready: !!teamReady,
      info: teamReady?.name || text('确认资源申请交给谁处理', 'Choose who reviews requests'),
      href: '#/teams/teams',
    },
    {
      icon: Files,
      label: text('设置开发环境模板', 'Set up a template'),
      ready: usable.length > 0,
      info:
        templates === null
          ? text('模板读取失败，打开列表核对', 'Could not load templates. Check the list.')
          : usable[0]?.name || text('选择开发集群和应用部署权限', 'Choose development and deploy access'),
      href: '#/teams/templates',
    },
    {
      icon: Layers,
      label: text('邀请成员领取环境', 'Invite a member'),
      ready: false,
      info: text('成员从邀请链接进入，领取空间和接入包', 'Claim a space and access pack from the invitation link'),
      href: '#/teams/invites',
    },
  ];
  const next = items.findIndex((i) => !i.ready);
  return (
    <section className="kb-sheet kb-new-user">
      <div className="kb-start-intro">
        <div>
          <span className="kb-line">
            <BookOpen size={16} />
            {text('首次部署', 'First deployment')}
          </span>
          <h2>{text('从第一个开发应用开始', 'Run your first app')}</h2>
          <p>
            {text(
              '用受限授权部署一个示例应用，验证本机访问，再查到对应的操作记录。',
              'Deploy a sample with scoped access, test it locally and find the audit records.'
            )}
          </p>
        </div>
        <StageArt stage="dev" />
      </div>
      <ol>
        {items.map(({ icon: Icon, label, info, ready, href }, index) => {
          const content = (
            <>
              <span className="kb-step-icon">{ready ? <Check size={16} /> : <Icon size={16} />}</span>
              <div>
                <strong>{label}</strong>
                <p>{info}</p>
              </div>
              {index === next && <span className="kb-step-next">{text('建议下一步', 'Suggested')}</span>}
              {href && <ChevronRight size={17} />}
            </>
          );
          return (
            <li key={index} data-ready={ready}>
              {href ? <a href={href}>{content}</a> : <div>{content}</div>}
            </li>
          );
        })}
      </ol>
      <div className="kb-start-footer">
        <button className="kb-btn-primary" onClick={onGuide}>
          {text('查看完整步骤', 'See all steps')}
          <ArrowRight size={15} />
        </button>
        <a
          className="kb-text-link"
          href={guideURL(zh, 'first-deployment#deploy')}
          target="_blank"
          rel="noopener noreferrer"
        >
          {text('示例应用与验证命令', 'Example and verification')}
          <ExternalLink size={14} />
        </a>
      </div>
    </section>
  );
}

export function SpacesWithoutTracks({
  zh,
  spaces,
  onGuide,
  admin,
}: {
  zh: boolean;
  spaces: Space[];
  onGuide: () => void;
  admin: boolean;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const hasProduction = spaces.some(isProduction);
  const title = !spaces.length
    ? text('当前集群还没有项目空间', 'No spaces in this cluster')
    : hasProduction
      ? text('从项目空间查看运行情况', 'Review your spaces')
      : text('验证开发应用，再准备发布', 'Verify your app before release');
  const list = [...spaces]
    .sort(
      (a, b) =>
        Number(isProduction(b)) - Number(isProduction(a)) || (b.createdAt || '').localeCompare(a.createdAt || '')
    )
    .slice(0, 4);
  return (
    <section className="kb-sheet kb-new-user">
      <div className="kb-start-intro">
        <div>
          <span className="kb-line">
            <Layers size={16} />
            {text('项目空间', 'Project spaces')}
          </span>
          <h2>{title}</h2>
          <p>
            {!spaces.length
              ? text('切换集群或在目标集群准备开发环境。', 'Switch clusters or prepare a development space here.')
              : text(
                  '当前范围没有关联发布通道。可直接进入空间检查工作负载、事件和访问入口。',
                  'No linked release tracks. Inspect live workloads, events and access from each space.'
                )}
          </p>
        </div>
        <StageArt stage={hasProduction ? 'prod' : 'dev'} />
      </div>
      {list.length > 0 && (
        <ol>
          {list.map((sp) => (
            <li key={sp.id}>
              <a href={(isProduction(sp) ? '#/production/' : '#/spaces/') + encodeURIComponent(sp.id)}>
                <span className="kb-step-icon">
                  <Layers size={16} />
                </span>
                <div>
                  <strong>{sp.name}</strong>
                  <p>{[sp.clusterName, sp.namespace].filter(Boolean).join(' · ')}</p>
                </div>
                <span>
                  {isProduction(sp)
                    ? text('生产保护', 'Protected')
                    : sp.sleeping
                      ? text('已暂停', 'Suspended')
                      : text('查看空间', 'Open space')}
                </span>
                <ChevronRight size={17} />
              </a>
            </li>
          ))}
        </ol>
      )}
      <div className="kb-start-footer">
        <a
          href={spaces.length ? '#/releases' : admin ? '#/spaces' : '#/teams/templates'}
          className="kb-btn-primary"
        >
          {spaces.length
            ? text('管理发布通道', 'Release tracks')
            : admin
              ? text('项目空间', 'Project spaces')
              : text('开发环境模板', 'Space templates')}
          <ArrowRight size={15} />
        </a>
        <button className="kb-text-link" onClick={onGuide}>
          {text('首次部署指南', 'First deployment')}
          <BookOpen size={15} />
        </button>
      </div>
    </section>
  );
}

export function MemberChecklist({ zh }: { zh: boolean }) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const steps = [
    {
      label: text('领取开发空间', 'Claim a development space'),
      desc: text(
        '用成员身份打开邀请链接，选模板、填写应用名称，下载接入包。',
        'Open the invitation as a member, select a template, enter the app name and download the access pack.'
      ),
      link: 'ai-workflow',
    },
    {
      label: text('核对 Agent 权限', 'Check agent permissions'),
      desc: text(
        '先调用 get_space_context，确认空间、命名空间和写入权限。',
        'Run get_space_context first and verify the space, namespace and write access.'
      ),
      link: 'first-deployment#verify',
    },
    {
      label: text('部署并打开示例应用', 'Deploy the example'),
      desc: text(
        '用授权的 kubectl 创建内部服务，在本机访问，确认收到 HTTP 200。',
        'Deploy via scoped kubectl, then check for HTTP 200 using local port forwarding.'
      ),
      link: 'first-deployment#deploy',
    },
  ];
  return (
    <aside className="kb-sheet kb-member-check">
      <div className="kb-sheet-head">
        <h2>{text('成员收到邀请后', 'After the invitation')}</h2>
        <BookOpen size={18} />
      </div>
      <ol>
        {steps.map((step, i) => (
          <li key={step.link}>
            <span>{i + 1}</span>
            <div>
              <a className="kb-text-link" href={guideURL(zh, step.link)} target="_blank" rel="noopener noreferrer">
                {step.label}
                <ExternalLink size={13} />
              </a>
              <p>{step.desc}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="kb-audit-tip">
        <strong>{text('最后回到控制台', 'Back in the console')}</strong>
        <p>
          {text(
            '按空间筛选操作审计，确认工作负载和服务都已创建。',
            'Check that both the workload and Service creation appear in the audit trail for this space.'
          )}
        </p>
        <a className="kb-text-link" href="#/audit">
          {text('打开操作审计', 'Open audit log')}
          <ArrowRight size={14} />
        </a>
      </div>
    </aside>
  );
}
