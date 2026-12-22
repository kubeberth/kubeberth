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
        : text('指定大额存储、公网入口或生产上线由谁联系审批', 'Set who gets contacted when a request needs review'),
      href: '#/teams/teams',
    },
    {
      icon: Files,
      label: text('第 3 步 · 创建开发环境模板（给 AI 画安全边界）', 'Step 3 · Create a dev template'),
      ready: usable.length > 0,
      info:
        templates === null
          ? text('模板读取失败，点击前往核对', 'Could not load templates. Check the list.')
          : usable[0]?.name
            ? text(`已就绪：${usable[0].name}（已设好资源配额与 4 项安全护栏）`, `Ready: ${usable[0].name}`)
            : text('设定 CPU / 内存上限和安全护栏，成员就能按模板自助领空间', 'Define quota and safety guardrails for self-service dev spaces'),
      href: '#/teams/templates',
    },
    {
      icon: Sparkles,
      label: text('第 4 步 · 领取开发空间，拿到 AI 接入包', 'Step 4 · Claim a space & get AI Access Pack'),
      ready: false,
      info: text('去「我的开发环境」选模板一键领取，拿到可直接给 Cursor / Claude Code 用的 MCP 与 SKILL.md', 'Open My Dev Spaces to claim a space and copy your MCP / SKILL.md pack'),
      href: '#/portal',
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
            {text('3 分钟上手 · 让 AI 安全部署第一个应用', 'Quick start · First AI-governed deployment')}
          </span>
          <h2>{text('按顺序走完 4 步，拿到 AI 安全接入包', 'Follow 4 steps to get your AI Access Pack')}</h2>
          <p>
            {text(
              '无需把集群管理员密码交给 AI。先定好配额与护栏，再去「我的开发环境」领一个独立空间，把生成的接入包配进 Cursor / Claude Code 就能安全开干。',
              'Never hand cluster-admin credentials to an agent. Set quota & guardrails, claim a scoped dev space, and connect Cursor or Claude Code safely.'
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
            {next === 3
              ? text('去「我的开发环境」领取空间', 'Open My Dev Spaces')
              : text(`继续：${nextStep.label.replace(/^第 \d+ 步 · /, '')}`, `Continue: ${nextStep.label}`)}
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
      : text('开发空间已建好，下一步让 AI 把应用跑起来', 'Dev space ready — deploy your first app with AI');
  const list = [...spaces]
    .sort(
      (a, b) =>
        Number(isProduction(b)) - Number(isProduction(a)) || (b.createdAt || '').localeCompare(a.createdAt || '')
    )
    .slice(0, 4);
  const firstDevSpace = list.find((s) => !isProduction(s));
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
              ? text('去「我的开发环境」一键领取，或在「项目空间」手动新建一个空间。', 'Claim one in My Dev Spaces or create one in Spaces.')
              : text(
                  '点进下方空间即可获取 AI 接入包、查看运行状态与实时拓扑；等应用在开发环境验证通过后，再去「版本发布」推进测试和生产上线。',
                  'Open a space below to get an AI Access Pack and inspect live workloads. Once verified in dev, create a Release Track to promote to test and production.'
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
                      : text('进入空间', 'Open space')}
                </span>
                <ChevronRight size={17} />
              </a>
            </li>
          ))}
        </ol>
      )}
      <div className="kb-start-footer">
        <a
          href={firstDevSpace ? '#/spaces/' + encodeURIComponent(firstDevSpace.id) : '#/portal'}
          className="kb-btn-primary"
        >
          {firstDevSpace
            ? text(`进入空间「${firstDevSpace.name}」`, `Open ${firstDevSpace.name}`)
            : text('去「我的开发环境」领取空间', 'Claim a dev space')}
          <ArrowRight size={15} />
        </a>
        <a href="#/portal" className="kb-btn-secondary">
          <Sparkles size={15} className="text-cyan-500" />
          {text('我的开发环境（拿 AI 接入包）', 'My Dev Spaces (AI Pack)')}
        </a>
        {spaces.length > 0 && (
          <a href="#/releases" className="kb-text-link">
            {text('应用已跑通？去配置版本发布', 'App running? Set up Releases')}
            <ArrowRight size={14} />
          </a>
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
      label: text('1. 在「我的开发环境」一键领空间', '1. Claim a dev space in the portal'),
      desc: text(
        '选好模板、填个应用名，立刻拿到包含 MCP 配置、SKILL.md 和受限 kubeconfig 的安全接入包。',
        'Pick a template, name your app, and get an access pack with MCP config, SKILL.md and scoped kubeconfig.'
      ),
      href: '#/portal',
      internal: true,
    },
    {
      label: text('2. 把接入包配进 Cursor / Claude Code / Codex', '2. Connect Cursor, Claude Code or Codex'),
      desc: text(
        '把复制的 MCP 配置粘贴到本地 AI 工具里，让 AI 先自查自己能改哪个空间、有哪些禁止项。',
        'Paste the MCP config into your local AI client and ask it to check its granted space and guardrails first.'
      ),
      href: guideURL(zh, 'ai-workflow'),
      internal: false,
    },
    {
      label: text('3. 让 AI 部署应用，回到后台看护栏与审计', '3. Deploy with AI & verify guardrails'),
      desc: text(
        'AI 正常部署应用会直接放行；如果试图越权创建大磁盘或暴露公网，会被自动拦截并转到「审批中心」。',
        'Normal dev deployments proceed smoothly; risky storage or public exposure requests are intercepted and routed to Approvals.'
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
        <strong>{text('想马上自己试一遍？', 'Want to try it yourself right now?')}</strong>
        <p>
          {text(
            '管理员也可以直接进入「我的开发环境」，像普通开发者一样亲自体验领空间和导出 AI 接入包。',
            'Admins can also open My Dev Spaces directly to experience claiming a space and generating an AI Access Pack.'
          )}
        </p>
        <a className="kb-text-link" href="#/portal">
          {text('立即进入我的开发环境', 'Open My Dev Spaces')}
          <ArrowRight size={14} />
        </a>
      </div>
    </aside>
  );
}
