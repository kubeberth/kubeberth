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
  const steps = [
    {
      title: text('确认开发集群已连接', 'Check the development cluster'),
      hint: admin
        ? text(
            '在「集群管理」确认至少有一个标记为“开发”的集群已连接。首次体验只需要本地端口转发，不用先折腾公网域名或网关。',
            'Check that a development cluster is connected. You can test your first app locally without setting up a public gateway.'
          )
        : text(
            '请平台管理员先确认开发集群已连接，并为你的团队配好可用配额。',
            'Ask an administrator to confirm cluster access and team quota.'
          ),
      action: text('去检查集群', 'Check clusters'),
      route: admin ? 'clusters' : undefined,
    },
    {
      title: text('准备团队与开发环境模板', 'Set up a team and a template'),
      hint: text(
        '在「项目空间 → 自助空间模板」配置空间模板（定好 CPU/内存上限和安全护栏，防止 AI 误操作），在「团队与权限」设置团队与审批联系人。',
        'Set a team approver contact under Teams, then create a space template under Spaces → Templates with resource limits and safety guardrails.'
      ),
      action: text('去配置模板', 'Manage templates'),
      route: 'spaces/templates',
    },
    {
      title: text('领取开发空间并下载 AI 接入包', 'Claim a dev space & get the AI Access Pack'),
      hint: text(
        '你可以直接进入「我的工作空间」亲自查看分配项目或领个人沙盒，或生成邀请链接发给同事。领取后会立刻弹出专属接入包（含 MCP 配置、SKILL.md 和受限 kubeconfig）。',
        'Open My Workspace to claim a space yourself, or share a team invite link. Claiming generates an AI Access Pack (MCP config, SKILL.md and scoped kubeconfig).'
      ),
      action: text('进入我的工作空间', 'Open My Workspace'),
      route: 'portal',
    },
    {
      title: text('连上 Cursor / Claude Code / Codex，先自查边界', 'Connect your AI tool & check scope'),
      hint: text(
        '把复制的 MCP 配置粘贴到你常用的 AI 编程工具（Cursor、Claude Code、Codex 等）本地配置中。先让 AI 自查自己能操作哪个空间、哪些高风险操作会被拦住。注意不要把密钥文件发到对话里。',
        'Paste the MCP config into Cursor, Claude Code or Codex privately, then ask the agent to verify its space scope and guardrails before deploying.'
      ),
      action: text('查看 AI 工具接入说明', 'AI client setup guide'),
      doc: 'ai-workflow',
    },
    {
      title: text('部署首个应用，回到控制台看拓扑与审计', 'Deploy & verify in the console'),
      hint: text(
        '让 AI 在开发空间部署一个示例应用，随后到「项目空间」看自动生成的应用拓扑，去「操作审计」查每一步操作与拦截记录。验证没问题再走「版本发布」上生产。',
        'Deploy a sample app in the dev space, inspect live topology in Spaces, and trace operations or guardrail blocks in Audit Log.'
      ),
      action: text('查看完整示例文档', 'Run the example'),
      doc: 'first-deployment#deploy',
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
              '先验证授权、部署和访问。需要对外分享或上线时，再配置网关和发布通道。',
              'Check access, deployment and the response first. Configure gateways and release tracks when you need them.'
            )}
          </p>
          <ol>
            {steps.map((s, i) => (
              <li key={i}>
                <span aria-hidden="true">{i + 1}</span>
                <div>
                  <h3>{s.title}</h3>
                  <p>{s.hint}</p>
                  {s.route && (
                    <button
                      className="kb-text-link"
                      onClick={() => {
                        onClose();
                        onNavigate(s.route!);
                      }}
                    >
                      {s.action}
                      <ArrowRight size={14} />
                    </button>
                  )}
                  {s.doc && (
                    <a
                      className="kb-text-link"
                      target="_blank"
                      rel="noopener noreferrer"
                      href={guideURL(zh, s.doc)}
                    >
                      {s.action}
                      <ExternalLink size={14} />
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
        <footer>
          <a href={guideURL(zh)} target="_blank" rel="noopener noreferrer" className="kb-btn-primary">
            {text('从安装到访问应用', 'Read the walkthrough')}
            <ExternalLink size={14} />
          </a>
          <a className="kb-text-link" href={guideURL(zh, 'production')} target="_blank" rel="noopener noreferrer">
            {text('生产治理手册', 'Production governance guide')}
            <ExternalLink size={14} />
          </a>
        </footer>
      </div>
    </dialog>
  );
}
