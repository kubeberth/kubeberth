import { useEffect, useRef } from 'react';
import { ArrowRight, BookOpen, ExternalLink, X } from 'lucide-react';
import { useI18n } from '../i18n';

export function guideURL(zh: boolean, path = 'first-deployment') {
  return 'https://kubeberth.github.io/' + (zh ? '' : 'en/') + 'guide/' + path;
}

interface Props {
  admin: boolean;
  onClose: () => void;
  onNavigate: (route: string) => void;
}

interface GuideAction {
  label: string;
  route?: string;
  doc?: string;
}

interface GuideStep {
  title: string;
  hint: string;
  actions?: GuideAction[];
}

export function SetupGuide({ admin, onClose, onNavigate }: Props) {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const steps: GuideStep[] = [
    {
      title: text('确认开发集群已连接', 'Check the development cluster'),
      hint: admin
        ? text(
            '在「集群管理」确认开发集群已连接。首次验证应用可直接用本地端口转发，无需先配置公网域名或网关。',
            'Confirm a development cluster is connected in Clusters. You can verify your first app via local port-forward before setting up a public gateway.'
          )
        : text(
            '请先由平台管理员连接开发集群，并为你的团队分配可用资源预算。',
            'Ask a platform administrator to connect a development cluster and configure your team budget.'
          ),
      actions: admin ? [{ label: text('去检查集群', 'Check clusters'), route: 'clusters' }] : undefined,
    },
    {
      title: text('配置团队下的 Skill 与 MCP', 'Configure team Skills & MCP'),
      hint: text(
        '在「团队与权限 → 团队管理」设置审批联系人与资源预算，点击团队行的「AI 能力包」绑定本团队 Skill 与不含密钥的 MCP 配置。',
        "In Teams & Access → Teams, set the approver contact and budget, then click the team's AI Kit badge to bind team Skills and secret-free MCP templates."
      ),
      actions: [{ label: text('去配置团队与 AI 能力包', 'Configure team & AI Kit'), route: 'teams' }],
    },
    {
      title: text('创建项目空间', 'Create a project space'),
      hint: text(
        '在「项目空间」点击「新建项目空间」创建开发或测试空间（1 个空间对应 1 个 K8s Namespace），设定配额上限并启用默认安全护栏。',
        'In Spaces, click New Space to create a dev or test space (one Kubernetes namespace per space) with resource quotas and safety guardrails.'
      ),
      actions: [{ label: text('去创建项目空间', 'Create a space'), route: 'spaces' }],
    },
    {
      title: text('发邀请或签发接入包，进入门户', 'Invite teammates & open My Workspace'),
      hint: text(
        '在「团队与权限 → 成员管理」生成绑定项目空间的邀请链接（或在「AI 接入授权」手动签发）；也可进入「我的工作空间」查看已分配空间与实名接入包。',
        'In Teams & Access → Members, create a space-bound invite link (or issue a grant under AI Access Grants); open My Workspace to view assigned spaces and access packs.'
      ),
      actions: [
        { label: text('生成邀请链接', 'Create invite link'), route: 'teams/invites' },
        { label: text('进入我的工作空间', 'Open My Workspace'), route: 'portal' },
      ],
    },
    {
      title: text('接入本地 AI 工具，先自查边界', 'Connect your AI tool & check scope'),
      hint: text(
        '将接入包私下安装到 Cursor、Claude Code 或 Codex 本地配置（切勿把凭据发到聊天或代码库），先让 AI 自查目标空间与护栏限制。',
        'Install the pack privately in Cursor, Claude Code, or Codex (never paste credentials into chat or Git), then ask the agent to verify its space scope and guardrails.'
      ),
      actions: [{ label: text('查看 AI 工具接入说明', 'AI client setup guide'), doc: 'ai-workflow' }],
    },
    {
      title: text('受控部署应用，查拓扑、发布与审计', 'Deploy, inspect topology & trace audit'),
      hint: admin
        ? text(
            '让 AI 在开发空间部署应用，到「项目空间」看实时拓扑，在「操作审计」核查写入与 403 拦截记录；验收通过后再走「版本发布」审批上线。',
            'Deploy in the dev space, inspect live topology in Spaces, trace writes and 403 blocks in Audit Log, then promote through Releases.'
          )
        : text(
            '让 AI 在开发空间部署应用，到「项目空间」看实时拓扑与空间操作记录，在「审批中心」处理申请；验收通过后再走「版本发布」申请上线。',
            'Deploy in the dev space, inspect live topology and space activity in Spaces, review requests in Approvals, then request promotion in Releases.'
          ),
      actions: [{ label: text('查看首次部署示例', 'Run the example'), doc: 'first-deployment#deploy' }],
    },
  ];
  return (
    <dialog
      className="kb-guide"
      aria-labelledby="kb-guide-title"
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kb-guide-body">
        <header>
          <div className="kb-line">
            <BookOpen size={19} />
            {text('首次使用指南', 'Getting started')}
          </div>
          <button type="button" className="kb-icon-action" aria-label={t.common.close} onClick={onClose}>
            <X size={20} />
          </button>
        </header>
        <div className="kb-guide-content">
          <h2 id="kb-guide-title">{text('跑通第一个开发应用', 'Get your first app running')}</h2>
          <p>
            {text(
              '按顺序完成团队 AI 能力包、项目空间与实名接入包分发。需要对外分享或上线时，再配置网关与发布通道。',
              'Set up your team AI Kit, create a project space, and issue a scoped access pack first. Configure gateways and release tracks when ready to share or ship.'
            )}
          </p>
          <ol>
            {steps.map((s, i) => (
              <li key={i}>
                <span aria-hidden="true">{i + 1}</span>
                <div>
                  <h3>{s.title}</h3>
                  <p>{s.hint}</p>
                  {s.actions && s.actions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 mt-1">
                      {s.actions.map((act) =>
                        act.route ? (
                          <button
                            key={act.route}
                            type="button"
                            className="kb-text-link inline-flex items-center gap-1"
                            onClick={() => {
                              onClose();
                              onNavigate(act.route!);
                            }}
                          >
                            {act.label}
                            <ArrowRight size={14} />
                          </button>
                        ) : (
                          <a
                            key={act.doc}
                            className="kb-text-link inline-flex items-center gap-1"
                            target="_blank"
                            rel="noopener noreferrer"
                            href={guideURL(zh, act.doc)}
                          >
                            {act.label}
                            <ExternalLink size={14} />
                          </a>
                        )
                      )}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
        <footer>
          <a href={guideURL(zh)} target="_blank" rel="noopener noreferrer" className="kb-btn-primary">
            {text('首次部署完整指南', 'Read the walkthrough')}
            <ExternalLink size={14} />
          </a>
          <a className="kb-text-link inline-flex items-center gap-1" href={guideURL(zh, 'production')} target="_blank" rel="noopener noreferrer">
            {text('管理生产应用', 'Production operations')}
            <ExternalLink size={14} />
          </a>
        </footer>
      </div>
    </dialog>
  );
}
