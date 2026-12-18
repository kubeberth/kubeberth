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
  return <section className="space-y-3 pt-4 border-t border-slate-200 dark:border-white/10 min-w-0">
    <h4 className="text-sm font-semibold text-slate-900 dark:text-white">{text('工作负载引用与出站网络', 'Workload references & egress')}</h4>
    <p className="text-xs text-slate-600 dark:text-zinc-400">{text('规则约束经 KubeBerth 代理提交的工作负载。外部控制器、准入注入和 ServiceAccount 继承引用仍由集群管理员管理。开启引用规则后，补丁（含 apply）和无法检查的自定义工作负载需改用完整原生清单执行 create / replace，或联系管理员。', 'Rules inspect workloads submitted through the KubeBerth proxy. External controllers, admission injection and inherited ServiceAccount references remain administrator-managed. With reference rules enabled, patches (including apply) and uninspectable custom workloads require a complete native manifest via create / replace or administrator review.')}</p>
    {toggle('restrictSecrets', text('仅允许引用指定 Secret', 'Allow only listed Secret references'))}
    {names('allowedSecrets', text('允许的 Secret 名称', 'Allowed Secret names'), !!value.restrictSecrets)}
    {toggle('restrictServiceAccounts', text('仅允许指定 ServiceAccount', 'Allow only listed ServiceAccounts'))}
    {names('allowedServiceAccounts', text('允许的 ServiceAccount 名称（省略时为 default）', 'Allowed ServiceAccount names (omitted means default)'), !!value.restrictServiceAccounts)}
    {toggle('disableServiceAccountAutomount', text('要求显式关闭自动挂载，禁止投射 ServiceAccount 令牌卷', 'Require explicit automount off; disallow projected ServiceAccount token volumes'))}
    {toggle('restrictEgress', text('限制出站网络，仅保留标准集群 DNS（可能中断服务）', 'Restrict egress to standard cluster DNS (may interrupt services)'))}
    <p className="text-xs text-amber-800 dark:text-amber-300">{text('启用会阻止数据库、外部 API 等出站连接；仅允许到 kube-system 的 TCP/UDP 53。NodeLocal DNS 等自定义 DNS 可能不可用。NetworkPolicy 需要 CNI 支持，其他策略按 Kubernetes 规则叠加允许；平台不能保证实际隔离。禁用仅删除本平台此空间的策略。', 'Enabling blocks database and external API connections; only TCP/UDP 53 to kube-system is allowed. Custom DNS such as NodeLocal DNS may stop working. CNI support is required; other NetworkPolicies add allowed traffic. Actual isolation is unverified. Disabling removes only this platform’s policy for this Space.')}</p>
    <div className="rounded-lg bg-slate-100 dark:bg-zinc-900 p-3 text-xs text-slate-700 dark:text-zinc-300 break-words space-y-1" aria-live="polite">
      <p className="font-semibold">{text('当前已保存规则', 'Currently saved rules')}</p>
      <p>{text('Secret 引用：', 'Secret references: ')}{saved.restrictSecrets ? (saved.allowedSecrets?.join(', ') || text('全部拒绝', 'none allowed')) : text('不限制', 'unrestricted')}</p>
      <p>{text('ServiceAccount：', 'ServiceAccounts: ')}{saved.restrictServiceAccounts ? (saved.allowedServiceAccounts?.join(', ') || text('全部拒绝', 'none allowed')) : text('不限制', 'unrestricted')}</p>
      <p>{text('禁止自动挂载：', 'Automount disabled: ')}{saved.disableServiceAccountAutomount ? text('是', 'yes') : text('否', 'no')}</p>
      <p>{text('网络配置：', 'Network configuration: ')}{saved.egressPolicyStatus === 'submission-failed' ? text('策略提交失败；请重新保存以重试。集群实际状态未知。', 'Policy submission failed; save again to retry. Actual cluster state is unknown.') : saved.restrictEgress ? (saved.egressPolicyStatus === 'submitted-enforcement-unverified' ? text('Kubernetes 已接受策略；CNI 执行未验证', 'Kubernetes accepted policy; CNI enforcement unverified') : text('已配置；策略提交状态未知', 'configured; policy submission unknown')) : text('未启用', 'disabled')}</p>
    </div>
  </section>;
}
