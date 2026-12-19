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
      title: text('确认开发集群', 'Check the development cluster'),
      hint: admin
        ? text(
            '在集群管理中确认目标集群已连接，环境为开发。首个应用可以只在本机访问。',
            'Check that the development cluster is connected. You can test your first app locally.'
          )
        : text(
            '请平台管理员确认目标开发集群已连接，并为你的团队分配可用配额。',
            'Ask an administrator to confirm cluster access and team quota.'
          ),
      action: text('检查集群', 'Check clusters'),
      route: admin ? 'clusters' : undefined,
    },
    {
      title: text('准备团队和开发环境模板', 'Set up a team and a template'),
      hint: text(
        '在团队与权限中核对团队和审批人。模板选开发集群和“应用部署”权限，核对配额和可见范围。',
        'Confirm your team and approver. Choose a development cluster and the deploy preset. Review quota and template visibility.'
      ),
      action: text('配置模板', 'Manage templates'),
      route: 'teams/templates',
    },
    {
      title: text('邀请成员领取环境', 'Invite a member to claim a space'),
      hint: text(
        '核对团队和角色后，私下发送邀请链接。成员进入“我的开发环境”，选模板申请空间，下载接入包。',
        'Check team and role, then share a private invitation. The member selects a template in the portal and downloads their access pack.'
      ),
      action: text('团队邀请', 'Team invitations'),
      route: 'teams/invites',
    },
    {
      title: text('让 Agent 先确认操作范围', 'Check the agent’s access'),
      hint: text(
        '在可信客户端配置 MCP。先调用 get_space_context，核对空间、命名空间和写入权限。请勿将接入文件发给 Agent。',
        'Configure MCP privately. Use get_space_context to verify the space, namespace and write access. Keep credentials out of chat.'
      ),
      action: text('配置接入工具', 'Configure tools'),
      doc: 'ai-workflow',
    },
    {
      title: text('部署应用，验证访问', 'Deploy and verify the application'),
      hint: text(
        '在开发空间用已授权的 kubectl 创建工作负载和内部服务。确认副本就绪，通过本机端口转发访问应用，再到操作审计核对结果。',
        'Use scoped kubectl to create a workload and ClusterIP Service. Check ready replicas, test the app via local port forwarding, and verify the audit trail.'
      ),
      action: text('查看示例命令', 'Run the example'),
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
            {text('首次部署指南', 'First deployment')}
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
            {text('生产应用手册', 'Production guide')}
            <ExternalLink size={14} />
          </a>
        </footer>
      </div>
    </dialog>
  );
}
