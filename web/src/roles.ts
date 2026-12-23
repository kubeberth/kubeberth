export type CanonicalRole = 'admin' | 'lead' | 'dev';

export function normalizeRole(role?: string): CanonicalRole {
  const key = (role || '').trim().toLowerCase();
  if (key === 'admin' || key === 'administrator' || key === 'ops' || key === 'operator') {
    return 'admin';
  }
  if (key === 'lead' || key === 'team_lead' || key === 'owner') {
    return 'lead';
  }
  return 'dev';
}

export function formatRoleLabel(role: string | undefined, zh: boolean): string {
  const canonical = normalizeRole(role);
  if (canonical === 'admin') return zh ? '平台管理员' : 'Platform Admin';
  if (canonical === 'lead') return zh ? '团队管理员' : 'Team Admin';
  return zh ? '团队成员' : 'Member';
}

export function roleDescription(role: string | undefined, zh: boolean): string {
  const canonical = normalizeRole(role);
  if (canonical === 'admin') {
    return zh
      ? '管理集群、安全底线、团队预算与生产变更审批，拥有全局管理视角。'
      : 'Manages clusters, guardrails, team budgets, and production approvals.';
  }
  if (canonical === 'lead') {
    return zh
      ? '在团队预算内创建项目空间、管理成员、分发 AI 授权并提交上线申请（不能越权批准生产发布）。'
      : 'Manages team spaces, members, AI grants, and release requests within team budget.';
  }
  return zh
    ? '进入「我的工作空间」查看分配的项目空间、运行状态、日志、申请进度及待验收版本，也可按需领取个人沙盒。'
    : 'Uses My Workspace to inspect assigned spaces, logs, requests, previews, and optional sandboxes.';
}

export const ROLE_OPTIONS: CanonicalRole[] = ['dev', 'lead', 'admin'];
