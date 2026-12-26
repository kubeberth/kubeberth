import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  ExternalLink,
  Files,
  Layers,
  Server,
  Sparkles,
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

export function FirstDeployment({ zh, admin, clusters, teams, onGuide }: Props) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const dev = clusters.filter(
    (c) => c.status === 'connected' && ['dev', 'development'].includes(c.env?.toLowerCase())
  );
  const teamReady = teams.find((t) => !!t.approverName);
  const items = [
    {
      icon: Server,
      label: text('第 1 步 · 连接一个开发集群', 'Step 1 · Connect a dev cluster'),
      ready: dev.length > 0,
      info:
        dev[0]?.name
          ? text(`已就绪：${dev[0].name}（开发集群）`, `Connected: ${dev[0].name} (dev)`)
          : (admin
              ? text('接入已有 Kubernetes 集群，或一键安装单节点体验集群', 'Connect an existing cluster or install a single-node dev cluster')
              : text('请平台管理员先接入开发集群', 'Ask an administrator to connect a dev cluster')),
      href: admin ? '#/clusters' : '',
    },
    {
      icon: Users,
      label: text('第 2 步 · 确认团队与审批联系人', 'Step 2 · Check team and approver'),
      ready: !!teamReady,
      info: teamReady?.name
        ? text(`已就绪：${teamReady.name === 'Default Team' ? '默认团队' : teamReady.name}`, `Ready: ${teamReady.name === '默认团队' ? 'Default Team' : teamReady.name}`)
        : text('指定高风险申请的审批联系人，并按需配置团队预算与 AI 能力包（Skill / MCP）', 'Set an approver contact, team budget, and optional team AI Kit (Skills & MCP)'),
      href: '#/teams/teams',
    },
    {
      icon: Files,
      label: text('第 3 步 · 创建团队首个项目空间（设定配额与安全护栏）', 'Step 3 · Create your first project space'),
      ready: false,
      info: text('1 个项目环境对应 1 个隔离的 K8s Namespace，团队成员在空间内各自负责不同组件', 'One project environment maps to one isolated namespace with enforced quota & guardrails'),
      href: '#/spaces',
    },
    {
      icon: Sparkles,
      label: text('第 4 步 · 发送团队邀请链接或签发实名 AI 接入包', 'Step 4 · Share team invite link or issue AI Access Pack'),
      ready: false,
      info: text('在「团队与权限」生成绑定项目空间的邀请链接，成员点开即自动领取含团队 Skill 与 MCP 的实名接入包', 'Generate an invite link bound to dev/test spaces so members get real-name AI packs with team Skills & MCPs'),
      href: '#/teams/members',
    },
  ];
  const next = items.findIndex((i) => !i.ready);
  const nextStep = next >= 0 ? items[next] : items[items.length - 1];
  return (
    <section className="kb-sheet kb-new-user">
      <div className="kb-start-intro">
        <div>
          <span className="kb-line">
            <Sparkles size={16} />
            {text('首次部署引导 · 配置受控 AI 开发环境', 'Quick start · First AI-governed deployment')}
          </span>
          <h2>{text('按顺序走完 4 步，拿到 AI 安全接入包', 'Follow 4 steps to get your AI Access Pack')}</h2>
          <p>
            {text(
              '无需把集群管理员密码交给 AI。由管理员创建受配额与护栏保护的项目空间，再通过邀请链接或授权把含团队 Skill 与 MCP 的实名接入包分发给成员即可安全开工。',
              'Never hand cluster-admin credentials to an agent. Create a governed project space, bind it to an invite link or grant, and connect Cursor or Claude Code safely.'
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
              {index === next && <span className="kb-step-next">{text('下一步点这里', 'Next step')}</span>}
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
        {nextStep?.href ? (
          <a href={nextStep.href} className="kb-btn-primary">
            {text(
              `继续：${nextStep.label.replace(/^第 \d+ 步 · /, '')}`,
              `Continue: ${nextStep.label.replace(/^Step \d+ · /, '')}`
            )}
            <ArrowRight size={15} />
          </a>
        ) : (
          <button className="kb-btn-primary" onClick={onGuide}>
            {text('查看新手指南', 'Open guide')}
            <ArrowRight size={15} />
          </button>
        )}
        <a href="#/teams/invites" className="kb-text-link">
          {text('或生成邀请链接发给同事', 'Or invite teammates')}
          <ArrowRight size={14} />
        </a>
        <button className="kb-text-link" onClick={onGuide}>
          {text('展开图文步骤', 'Step-by-step drawer')}
        </button>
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
      ? text('查看受保护的生产空间与开发空间', 'Review your spaces')
      : text('开发空间已就绪，让 AI 部署应用', 'Dev space ready — deploy your first app with AI');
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
              ? text('在「项目空间」新建开发或测试空间，再通过邀请链接或成员授权分发实名 AI 接入包。', 'Create a dev or test space in Spaces, then share a space-bound invite link or issue member grants.')
              : text(
                  '点进下方空间可查看运行状态、实时拓扑或为成员签发授权；应用验证通过后，去「版本发布」推进测试与生产上线。',
                  'Open a space below to inspect live workloads, view topology, or issue member grants. Once verified in dev, create a Release Track to promote to test and production.'
                )}
          </p>
        </div>
        <StageArt stage={hasProduction ? 'prod' : 'dev'} />
      </div>
      {list.length > 0 && (
        <ol>
          {list.map((sp) => (
            <li key={sp.id}>
              <a href={'#/spaces/' + encodeURIComponent(sp.id)}>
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
                      : text('进入空间', 'Open space')}
                </span>
                <ChevronRight size={17} />
              </a>
            </li>
          ))}
        </ol>
      )}
      <div className="kb-start-footer">
        {spaces.length === 0 ? (
          <a href="#/spaces" className="kb-btn-primary">
            {text('去「项目空间」新建空间', 'Create a space in Spaces')}
            <ArrowRight size={15} />
          </a>
        ) : (
          <>
            <a href="#/releases" className="kb-btn-secondary">
              {text('配置版本发布', 'Set up Releases')}
              <ArrowRight size={14} />
            </a>
            <a href="#/spaces" className="kb-text-link">
              {text('查看全部项目空间', 'View all spaces')}
              <ArrowRight size={14} />
            </a>
          </>
        )}
        <button className="kb-text-link" onClick={onGuide}>
          {text('新手指南', 'Guide')}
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
      label: text('1. 发放或获取项目空间 AI 接入包', '1. Issue or receive a space AI Access Pack'),
      desc: text(
        '建好项目空间并配妥团队 AI 能力包后，生成绑定空间的邀请链接或手动签发授权；成员可在「我的工作空间」获取含团队 Skill、MCP 配置与受限 kubeconfig 的接入包。',
        'After creating a space and configuring the team AI Kit, share a space-bound invite link or issue a grant; members open My Workspace to get their scoped kubeconfig, MCP config, and team Skills.'
      ),
      href: '#/teams/invites',
      internal: true,
    },
    {
      label: text('2. 把接入包私下配进 Cursor / Claude Code / Codex', '2. Connect Cursor, Claude Code or Codex'),
      desc: text(
        '在代码库外的本机私有目录安装接入包或本地 MCP 配置（切勿把凭据发到聊天里），先让 AI 自查目标空间与护栏限制。',
        'Install the pack or MCP config privately outside your repo (never paste credentials into chat), then ask the agent to check its granted space and guardrails first.'
      ),
      href: guideURL(zh, 'ai-workflow'),
      internal: false,
    },
    {
      label: text('3. 让 AI 部署应用，回到后台看护栏与审计', '3. Deploy with AI & verify guardrails'),
      desc: text(
        'AI 正常部署应用会直接放行；如果试图越权创建大磁盘或暴露公网，会被拦截并返回 403，引导 AI 通过 OpenAPI/MCP 提交申请后进入「审批中心」。',
        'Normal dev deployments proceed smoothly; risky storage or public exposure writes are blocked (403) and instructed to submit a request via OpenAPI/MCP before appearing in Approvals.'
      ),
      href: guideURL(zh, 'first-deployment#deploy'),
      internal: false,
    },
  ];
  return (
    <aside className="kb-sheet kb-member-check">
      <div className="kb-sheet-head">
        <h2>{text('AI 编程助手怎么连进来？', 'How do AI agents connect?')}</h2>
        <Sparkles size={18} className="text-indigo-500" />
      </div>
      <ol>
        {steps.map((step, i) => (
          <li key={step.label}>
            <span>{i + 1}</span>
            <div>
              {step.internal ? (
                <a className="kb-text-link" href={step.href}>
                  {step.label}
                  <ArrowRight size={13} />
                </a>
              ) : (
                <a className="kb-text-link" href={step.href} target="_blank" rel="noopener noreferrer">
                  {step.label}
                  <ExternalLink size={13} />
                </a>
              )}
              <p>{step.desc}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="kb-audit-tip">
        <strong>{text('想查看普通成员看到的门户视角？', 'Want to preview the member workspace?')}</strong>
        <p>
          {text(
            '管理员也可随时切换到「我的工作空间」，以成员视角查看已分配的项目空间、待验收预览版本与团队 Skill / MCP 能力包。',
            'Admins can switch to My Workspace anytime to preview assigned spaces, releases awaiting verification, and team Skills & MCPs from a member perspective.'
          )}
        </p>
        <a className="kb-text-link" href="#/portal">
          {text('进入我的工作空间', 'Open My Workspace')}
          <ArrowRight size={14} />
        </a>
      </div>
    </aside>
  );
}
