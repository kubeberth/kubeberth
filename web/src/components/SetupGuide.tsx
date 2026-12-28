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
      title: text('连接集群', 'Connect a cluster'),
      hint: admin
        ? text(
            '在「集群管理」确认开发集群已连接。首次验证应用可直接用本地端口转发，无需先配置公网网关。',
            'Confirm a development cluster is connected in Clusters. You can verify your first app via local port-forward first.'
          )
        : text(
            '请先由平台管理员连接开发集群，并为你的团队分配可用资源预算。',
            'Ask a platform administrator to connect a development cluster and configure your team budget.'
          ),
      actions: admin ? [{ label: text('去检查集群', 'Check clusters'), route: 'clusters' }] : undefined,
    },
    {
      title: text('准备研发环境', 'Prepare dev environment'),
      hint: admin
        ? text(
            '需要对外域名、私有镜像或源码构建时再补配；这三项均可跳过，可先使用已有镜像。',
            'Configure later when you need external domains, private images, or source builds. All three items can be skipped.'
          )
        : text(
            '需要对外域名或私有镜像时请联系管理员；源码构建可在空间绑定已有 HTTPS Git。',
            'Ask an admin for external domains or private images. Bind existing HTTPS Git in your space for source builds.'
          ),
      actions: admin
        ? [
            { label: text('网关与组件', 'Gateways & components'), route: 'clusters/components' },
            { label: text('镜像仓库', 'Registries'), route: 'pools/registries' },
          ]
        : undefined,
    },
    {
      title: text('团队和项目空间', 'Team & project space'),
      hint: text(
        '在「团队与权限」确认审批联系人与预算，在「项目空间」创建隔离开发空间并按需绑定已有 HTTPS Git。',
        'Confirm your team approver and budget in Teams & Access, then create an isolated space in Spaces and optionally bind existing HTTPS Git.'
      ),
      actions: [
        { label: text('团队与 AI 能力包', 'Team & AI Kit'), route: 'teams' },
        { label: text('去创建项目空间', 'Create a space'), route: 'spaces' },
      ],
    },
    {
      title: text('邀请成员领包', 'Invite members & access packs'),
      hint: text(
        '生成绑定项目空间的邀请链接（或手动签发授权）；成员在「我的工作空间」领取含团队 Skill、MCP 与受限 kubeconfig 的实名接入包。',
        'Create a space-bound invite link (or issue a grant); members collect their scoped kubeconfig, MCP config, and team Skills in My Workspace.'
      ),
      actions: [
        { label: text('生成邀请链接', 'Create invite link'), route: 'teams/invites' },
        { label: text('进入我的工作空间', 'Open My Workspace'), route: 'portal' },
      ],
    },
    {
      title: text('首次部署并验证访问', 'First deploy & verify access'),
      hint: admin
        ? text(
            '通过 AI 工具或已有镜像部署首个应用，在「项目空间」核对拓扑与运行状态并验证实际访问（未验证不算完成）。',
            'Deploy your first app with an AI tool or existing image, then inspect topology and verify actual access in Spaces before treating it as complete.'
          )
        : text(
            '通过 AI 工具部署应用，在「项目空间」核对状态与操作记录并验证访问结果。',
            'Deploy in your dev space, inspect status and activity in Spaces, and verify actual access.'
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
