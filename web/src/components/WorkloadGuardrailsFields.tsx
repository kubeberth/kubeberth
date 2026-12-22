import React from 'react';
import type { SpaceGuardrails } from '../api';

export function WorkloadGuardrailsFields({ value, saved, onChange, lang }: {
  value: SpaceGuardrails; saved: SpaceGuardrails; onChange: (value: SpaceGuardrails) => void; lang: string;
}) {
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => zh ? cn : en;
  const toggle = (key: 'restrictSecrets' | 'restrictServiceAccounts' | 'disableServiceAccountAutomount' | 'restrictEgress', label: string) => (
    <label className="flex items-start gap-2.5 cursor-pointer text-sm text-slate-700 dark:text-zinc-300">
      <input className="mt-1 shrink-0" type="checkbox" checked={!!value[key]} onChange={e => onChange({ ...value, [key]: e.target.checked })} />{label}
    </label>
  );
  const names = (key: 'allowedSecrets' | 'allowedServiceAccounts', label: string, enabled: boolean) => (
    <label className="block text-sm text-slate-700 dark:text-zinc-300">
      <span className="block mb-1">{label}</span>
      <input className="kb-input w-full" disabled={!enabled} value={(value[key] ?? []).join(', ')} onChange={e => onChange({ ...value, [key]: e.target.value.split(',').map(n => n.trim()) })} />
      <span className="block mt-1 text-xs text-slate-600 dark:text-zinc-400">{text('用逗号分隔名称；空列表表示不允许任何引用。', 'Comma-separated names; an empty list allows no references.')}</span>
    </label>
  );
  const anyEnabled = !!(saved.restrictSecrets || saved.restrictServiceAccounts || saved.disableServiceAccountAutomount || saved.restrictEgress);
  return <details open={anyEnabled} className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/60 dark:bg-zinc-950/40 p-3.5 min-w-0">
    <summary className="cursor-pointer text-sm font-semibold text-slate-900 dark:text-white">
      {text('高级安全限制（面向集群管理员 · 默认无需修改）', 'Advanced security rules (for cluster admins · optional)')}
    </summary>
    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1.5">
      {text('普通开发空间保持默认关闭即可。如需限制允许引用的 Secret / ServiceAccount 白名单，或禁止应用向外网发起连接，可展开按需开启。', 'Default off for standard dev spaces. Expand only if you need Secret/ServiceAccount allowlists or egress network restrictions.')}
    </p>
    <div className="space-y-3 pt-3 mt-3 border-t border-slate-200 dark:border-white/10">
      <p className="text-xs text-slate-600 dark:text-zinc-400">{text('说明：以下规则作用于经 KubeBerth 代理提交的工作负载。开启引用白名单后，需使用完整清单执行 create / replace。', 'Rules inspect workloads submitted through the KubeBerth proxy. When reference allowlists are enabled, submit complete native manifests via create / replace.')}</p>
      {toggle('restrictSecrets', text('仅允许引用指定密钥组（Secret 白名单）', 'Allow only listed Secret references'))}
      {names('allowedSecrets', text('允许的 Secret 名称', 'Allowed Secret names'), !!value.restrictSecrets)}
      {toggle('restrictServiceAccounts', text('仅允许使用指定运行账号（ServiceAccount 白名单）', 'Allow only listed ServiceAccounts'))}
      {names('allowedServiceAccounts', text('允许的 ServiceAccount 名称（留空默认为 default）', 'Allowed ServiceAccount names (omitted means default)'), !!value.restrictServiceAccounts)}
      {toggle('disableServiceAccountAutomount', text('禁止容器自动挂载集群账号令牌（防越权调用集群 API）', 'Require explicit automount off; disallow projected ServiceAccount token volumes'))}
      {toggle('restrictEgress', text('阻断出站网络，仅放行集群内 DNS（开启后无法访问外部 API / 数据库）', 'Restrict egress to standard cluster DNS (may interrupt services)'))}
      {value.restrictEgress && (
        <p className="text-xs text-amber-800 dark:text-amber-300">{text('注意：开启后将阻止数据库、外部 API 等出站连接，仅放行 kube-system 的 DNS（53 端口）；需要集群 CNI 网络插件支持 NetworkPolicy。', 'Enabling blocks database and external API connections; only TCP/UDP 53 to kube-system is allowed and requires CNI NetworkPolicy support.')}</p>
      )}
      <div className="rounded-lg bg-slate-100 dark:bg-zinc-900 p-3 text-xs text-slate-700 dark:text-zinc-300 break-words space-y-1" aria-live="polite">
        <p className="font-semibold">{text('当前已保存的高级规则', 'Currently saved rules')}</p>
        <p>{text('Secret 白名单：', 'Secret references: ')}{saved.restrictSecrets ? (saved.allowedSecrets?.join(', ') || text('全部拒绝', 'none allowed')) : text('不限制', 'unrestricted')}</p>
        <p>{text('ServiceAccount 白名单：', 'ServiceAccounts: ')}{saved.restrictServiceAccounts ? (saved.allowedServiceAccounts?.join(', ') || text('全部拒绝', 'none allowed')) : text('不限制', 'unrestricted')}</p>
        <p>{text('禁止自动挂载令牌：', 'Automount disabled: ')}{saved.disableServiceAccountAutomount ? text('是', 'yes') : text('否', 'no')}</p>
        <p>{text('出站网络策略：', 'Network configuration: ')}{saved.egressPolicyStatus === 'submission-failed' ? text('策略提交失败，请重新保存重试', 'Policy submission failed; save again to retry.') : saved.restrictEgress ? (saved.egressPolicyStatus === 'submitted-enforcement-unverified' ? text('已下发到集群（需确认 CNI 支持）', 'Kubernetes accepted policy; CNI enforcement unverified') : text('已配置', 'configured')) : text('未启用', 'disabled')}</p>
      </div>
    </div>
  </details>;
}
