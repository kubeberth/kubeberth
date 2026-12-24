import React, { useEffect, useState } from 'react';
import {
  Ban,
  Clock,
  Copy,
  KeyRound,
  Layers,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  api,
  IssueTokenResponse,
  KubeconfigToken,
  Member,
  Permissions,
  RegistryConfig,
  SSOConfig,
  Space,
  Team,
  TeamInvite,
} from '../api';
import { useI18n } from '../i18n';
import { formatRoleLabel, normalizeRole, ROLE_OPTIONS, roleDescription } from '../roles';
import { isProduction } from './ProductionReview';
import { copyToClipboard, formatTime } from '../utils';
import { HolographicAccessCard, SpotlightCard } from './ui/Primitives';

interface Props {
  isGlobalAdmin?: boolean;
  currentTeamId?: string;
  registries?: RegistryConfig[];
  initialTab?: 'teams' | 'invites' | 'members' | 'access' | 'settings';
  preselectedSpaceId?: string;
  onClearPreselect?: () => void;
  onRefreshGlobal: () => void;
}

const PRESETS: Record<string, Permissions> = {
  deploy: { preset: 'deploy', allowWrite: true, allowDelete: true, allowExec: false, allowPortForward: true, allowSecrets: false },
  edit: { preset: 'edit', allowWrite: true, allowDelete: true, allowExec: true, allowPortForward: true, allowSecrets: false },
  readonly: { preset: 'readonly', allowWrite: false, allowDelete: false, allowExec: false, allowPortForward: false, allowSecrets: false },
};

function parseCpuCores(raw?: string): number {
  const s = (raw || '').trim();
  if (!s) return 0;
  if (s.endsWith('m')) return Number(s.slice(0, -1)) / 1000 || 0;
  return Number(s) || 0;
}

function parseBytesGi(raw?: string): number {
  const s = (raw || '').trim();
  if (!s) return 0;
  const m = s.match(/^([0-9]*\.?[0-9]+)\s*(Ki|Mi|Gi|Ti|K|M|G|T)?$/i);
  if (!m) return 0;
  const val = Number(m[1]) || 0;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'ti' || unit === 't') return val * 1024;
  if (unit === 'gi' || unit === 'g' || unit === '') return val;
  if (unit === 'mi' || unit === 'm') return val / 1024;
  if (unit === 'ki' || unit === 'k') return val / (1024 * 1024);
  return val;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

const BudgetBar: React.FC<{ label: string; used: number; limit: number; unit: string }> = ({ label, used, limit, unit }) => {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const barColor = pct >= 95 ? 'bg-rose-500' : pct >= 80 ? 'bg-amber-500' : 'bg-indigo-500';
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px] kb-mono text-slate-600 dark:text-zinc-300">
        <span>{label}</span>
        <span>
          {fmtNum(used)} / {fmtNum(limit)}{unit}
          <span className="text-slate-400 dark:text-zinc-500 ml-1">({pct}%)</span>
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-slate-200/80 dark:bg-zinc-800 overflow-hidden">
        <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};

export const TeamsAccessView: React.FC<Props> = ({
  isGlobalAdmin = true,
  currentTeamId,
  initialTab,
  preselectedSpaceId,
  onClearPreselect,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const environments: Record<string, string> = { dev: '开发', test: '测试', staging: '预发布', prod: '生产' };
  const envLabel = (env?: string) => (env ? (zh ? environments[env] || env : env) : zh ? '未指定' : 'Unspecified');
  const roleLabel = (role: string) => formatRoleLabel(role, zh);
  const teamDisplayName = (name?: string, id?: string) => {
    if (zh && (name === 'Default Team' || (!name && id === 'default'))) return '默认团队';
    if (!zh && (name === '默认团队' || (!name && id === 'default'))) return 'Default Team';
    return name || id || '—';
  };
  const teamDisplayDesc = (desc?: string) => {
    if (zh && desc && /^Built-in default team/i.test(desc)) {
      return '系统内置默认团队，用于成员分组、资源预算与审批提醒。';
    }
    if (!zh && desc && /^系统内置默认团队/.test(desc)) {
      return 'Built-in default team for member grouping, resource budgets and approvals.';
    }
    return desc;
  };
  const approverNameDisplay = (name?: string) => {
    if (zh && name === 'Platform Admin') return '平台管理员';
    if (!zh && name === '平台管理员') return 'Platform Admin';
    return name || '';
  };
  const approverContactDisplay = (contact?: string) => {
    if (zh && contact && /^Contact platform administrator/i.test(contact)) {
      return '请在控制台联系平台管理员';
    }
    if (!zh && contact && /^请在控制台联系平台管理员/.test(contact)) {
      return 'Contact platform administrator in KubeBerth Console';
    }
    return contact || '';
  };
  const approverDisplay = (name?: string, contact?: string) => {
    const cleanName = approverNameDisplay(name) || (zh ? '平台管理员' : 'Cluster admin');
    const cleanContact = approverContactDisplay(contact);
    return [cleanName, cleanContact].filter(Boolean).join(' · ');
  };

  const resolveTab = (it?: Props['initialTab']): 'teams' | 'members' | 'access' => {
    if (preselectedSpaceId || it === 'access') return 'access';
    if (it === 'members' || it === 'invites') return 'members';
    return 'teams';
  };

  const [tab, setTab] = useState<'teams' | 'members' | 'access'>(resolveTab(initialTab));
  const [teams, setTeams] = useState<Team[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [ssoCfg, setSsoCfg] = useState<SSOConfig>({ provider: 'disabled', enabled: false, defaultTeamId: 'default', autoCreate: true });
  const [ssoSecretInput, setSsoSecretInput] = useState('');
  const [ssoClearSecret, setSsoClearSecret] = useState(false);
  const [ssoErrMsg, setSsoErrMsg] = useState('');
  const [loading, setLoading] = useState(true);

  // Secondary modals (formerly cluttered top-level tabs)
  const [showInvitesModal, setShowInvitesModal] = useState(initialTab === 'invites');
  const [showSSOModal, setShowSSOModal] = useState(initialTab === 'settings' && isGlobalAdmin);
  const [invForm, setInvForm] = useState({ teamId: 'default', role: 'dev', maxUses: 50, expiresInDays: 14 });
  const [copiedInvId, setCopiedInvId] = useState('');

  // CSV Import Modal
  const [showCsvModal, setShowCsvModal] = useState(false);
  const [csvText, setCsvText] = useState('username,displayName,team,role\nalice,张敏,default,dev\nbob,李涛,default,dev');
  const [csvTeamId, setCsvTeamId] = useState('default');
  const [csvResult, setCsvResult] = useState('');
  const [csvIsError, setCsvIsError] = useState(false);

  // Team modal
  const [showTeamModal, setShowTeamModal] = useState(false);
  const [editTeamId, setEditTeamId] = useState<string | null>(null);
  const [approverMode, setApproverMode] = useState<'member' | 'custom'>('member');
  const [approverMemberId, setApproverMemberId] = useState('');
  const [teamForm, setTeamForm] = useState({
    name: '',
    description: '',
    approverName: '',
    approverContact: '',
    cpuLimit: '16',
    memoryLimit: '32Gi',
    storageLimit: '200Gi',
    maxPods: 80,
    maxSpaces: 0,
  });

  // Member modal (create & edit)
  const [showMemberModal, setShowMemberModal] = useState(false);
  const [editMemberId, setEditMemberId] = useState<string | null>(null);
  const [memForm, setMemForm] = useState({
    username: '',
    displayName: '',
    teamId: 'default',
    role: 'dev',
    canLogin: false,
    password: '',
  });
  const [showRevokedTokens, setShowRevokedTokens] = useState(false);

  // Issue AI Access Pack modal
  const [showIssueModal, setShowIssueModal] = useState(false);
  const [issueForm, setIssueForm] = useState({
    name: '',
    memberId: '',
    spaceId: '',
    expiresInDays: 30,
    permissions: { ...PRESETS.deploy },
  });
  const [issuedPack, setIssuedPack] = useState<IssueTokenResponse | null>(null);

  // Live edit permissions modal
  const [editingToken, setEditingToken] = useState<KubeconfigToken | null>(null);
  const [editPerms, setEditPerms] = useState<Permissions>({ ...PRESETS.edit });

  const [saving, setSaving] = useState(false);
  const [rotatingId, setRotatingId] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const activeMembers = members.filter((m) => !m.disabled && m.teamId);
  const approverCandidates = [...activeMembers].sort((a, b) => {
    const rank = (r: string) => (r === 'admin' ? 0 : r === 'ops' ? 1 : r === 'lead' ? 2 : 3);
    return rank(a.role) - rank(b.role) || (a.displayName || a.username).localeCompare(b.displayName || b.username);
  });
  const issueMember = activeMembers.find((m) => m.id === issueForm.memberId);
  const teamSpaces = issueMember ? spaces.filter((sp) => sp.teamId === issueMember.teamId) : [];
  const issueSpace = teamSpaces.find((sp) => sp.id === issueForm.spaceId);
  const productionIssue = !!issueSpace && isProduction(issueSpace);
  const issuePermissions = productionIssue ? PRESETS.readonly : issueForm.permissions;
  const spacesById = new Map(spaces.map((sp) => [sp.id, sp]));
  const editingSpace = editingToken && spacesById.get(editingToken.spaceId);
  const productionEdit = !!editingSpace && isProduction(editingSpace);
  const productionNotice = zh
    ? '生产目标的开发工具接入仅限只读，由平台管理员授权。请前往对应生产空间提交变更。'
    : 'Only platform administrators can grant read-only tool access to production. Submit changes in the production space.';
  const restrictLabel = zh ? '收窄为只读' : 'Restrict to read-only';

  const now = Date.now();
  const isExpired = (tk: KubeconfigToken) => !!tk.expiresAt && Date.parse(tk.expiresAt) <= now;
  const activeTokens = tokens.filter((tk) => !tk.revoked && !isExpired(tk));
  const activeByMember = new Map<string, number>();
  for (const tk of activeTokens) {
    if (tk.memberId) activeByMember.set(tk.memberId, (activeByMember.get(tk.memberId) || 0) + 1);
  }

  const load = async () => {
    setLoading(true);
    try {
      const [tm, mb, sp, tk, invs] = await Promise.all([
        api.listTeams(),
        api.listMembers(),
        api.listSpaces(),
        api.listTokens(),
        api.listTeamInvites().catch(() => ({ items: [] })),
      ]);
      setTeams(!isGlobalAdmin && currentTeamId ? (tm.items || []).filter((x) => x.id === currentTeamId) : (tm.items || []));
      setMembers(mb.items || []);
      setSpaces(sp.items || []);
      setTokens(tk.items || []);
      setInvites(invs.items || []);
      if (isGlobalAdmin) {
        api.getSSOConfig().then((cfg) => setSsoCfg(cfg)).catch(() => {});
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (teams.length > 0 && !teams.some((tm) => tm.id === invForm.teamId)) {
      setInvForm((prev) => ({ ...prev, teamId: teams[0].id }));
    }
  }, [teams, invForm.teamId]);

  useEffect(() => {
    setTab(resolveTab(initialTab));
    if (initialTab === 'invites') setShowInvitesModal(true);
    if (initialTab === 'settings') setShowSSOModal(true);
  }, [initialTab]);

  useEffect(() => {
    if (!preselectedSpaceId || loading) return;
    setTab('access');
    openIssueModal(preselectedSpaceId);
    onClearPreselect?.();
  }, [preselectedSpaceId, loading]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editingToken) setEditingToken(null);
      else if (showIssueModal) setShowIssueModal(false);
      else if (showMemberModal) setShowMemberModal(false);
      else if (showTeamModal) setShowTeamModal(false);
      else if (showInvitesModal) setShowInvitesModal(false);
      else if (showSSOModal) setShowSSOModal(false);
      else if (showCsvModal) setShowCsvModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingToken, showIssueModal, showMemberModal, showTeamModal, showInvitesModal, showSSOModal, showCsvModal]);

  const openCreateTeam = () => {
    const defaultApprover = approverCandidates[0];
    setEditTeamId(null);
    setApproverMode(defaultApprover ? 'member' : 'custom');
    setApproverMemberId(defaultApprover?.id || '');
    setTeamForm({
      name: '',
      description: '',
      approverName: defaultApprover ? (defaultApprover.displayName || defaultApprover.username) : '',
      approverContact: '',
      cpuLimit: '16',
      memoryLimit: '32Gi',
      storageLimit: '200Gi',
      maxPods: 80,
      maxSpaces: 0,
    });
    setErrMsg('');
    setShowTeamModal(true);
  };

  const openEditTeam = (tm: Team) => {
    const normalized = approverNameDisplay(tm.approverName);
    const matched = approverCandidates.find(
      (m) => (m.displayName || m.username) === normalized || m.username === normalized
    );
    setEditTeamId(tm.id);
    if (matched) {
      setApproverMode('member');
      setApproverMemberId(matched.id);
    } else if (!normalized && approverCandidates.length > 0) {
      setApproverMode('member');
      setApproverMemberId(approverCandidates[0].id);
    } else {
      setApproverMode('custom');
      setApproverMemberId('');
    }
    setTeamForm({
      name: teamDisplayName(tm.name, tm.id),
      description: teamDisplayDesc(tm.description) || '',
      approverName: matched ? (matched.displayName || matched.username) : normalized,
      approverContact: approverContactDisplay(tm.approverContact),
      cpuLimit: tm.quota?.cpuLimit || '',
      memoryLimit: tm.quota?.memoryLimit || '',
      storageLimit: tm.quota?.storageLimit || '',
      maxPods: tm.quota?.maxPods || 0,
      maxSpaces: tm.quota?.maxSpaces || 0,
    });
    setErrMsg('');
    setShowTeamModal(true);
  };

  const handleSaveTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      const selectedApprover = approverMode === 'member' ? approverCandidates.find((m) => m.id === approverMemberId) : undefined;
      const finalApproverName = selectedApprover ? (selectedApprover.displayName || selectedApprover.username) : teamForm.approverName;
      const payload = {
        name: teamForm.name,
        description: teamForm.description,
        approverName: finalApproverName,
        approverContact: teamForm.approverContact,
        quota: {
          cpuLimit: teamForm.cpuLimit,
          memoryLimit: teamForm.memoryLimit,
          storageLimit: teamForm.storageLimit,
          maxPods: Number(teamForm.maxPods) || 0,
          maxSpaces: Number(teamForm.maxSpaces) || 0,
        },
      };
      if (editTeamId) {
        await api.updateTeam(editTeamId, payload);
      } else {
        await api.createTeam(payload);
      }
      setShowTeamModal(false);
      await load();
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      if (editMemberId) {
        await api.updateMember(editMemberId, {
          displayName: memForm.displayName || memForm.username,
          teamId: memForm.teamId || 'default',
          role: memForm.role,
          canLogin: memForm.canLogin,
          password: memForm.canLogin && memForm.password ? memForm.password : undefined,
        });
      } else {
        await api.createMember({
          username: memForm.username,
          displayName: memForm.displayName || memForm.username,
          teamId: memForm.teamId || 'default',
          role: memForm.role,
          canLogin: memForm.canLogin,
          password: memForm.canLogin ? memForm.password : undefined,
        });
      }
      setShowMemberModal(false);
      setEditMemberId(null);
      setMemForm({ username: '', displayName: '', teamId: 'default', role: 'dev', canLogin: false, password: '' });
      await load();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const openIssueModal = (requestedSpaceId?: string, requestedMemberId?: string) => {
    const requested = requestedSpaceId ? spacesById.get(requestedSpaceId) : undefined;
    const candidates = activeMembers.filter((m) =>
      requestedSpaceId ? m.teamId === requested?.teamId : spaces.some((sp) => sp.teamId === m.teamId)
    );
    const member = requestedMemberId
      ? activeMembers.find((m) => m.id === requestedMemberId)
      : candidates.find((m) => m.username !== 'admin') || candidates[0];
    const target = requestedSpaceId
      ? requested
      : spaces.find((sp) => sp.teamId === member?.teamId && !isProduction(sp)) || spaces.find((sp) => sp.teamId === member?.teamId);
    setErrMsg(
      requestedSpaceId && !requested
        ? zh ? '指定空间不可用，请重新选择成员和空间。' : 'This space is unavailable. Select a member and space.'
        : requestedSpaceId && !member
          ? zh ? '该空间所属团队暂无可授权成员。' : 'No eligible members in the team that owns this space.'
          : ''
    );
    setIssueForm({
      name: '',
      memberId: member?.id || '',
      spaceId: member && target ? target.id : '',
      expiresInDays: 30,
      permissions: { ...(target && isProduction(target) ? PRESETS.readonly : PRESETS.deploy) },
    });
    setShowIssueModal(true);
  };

  const handleIssueToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issueSpace || !issueMember || loading) return;
    setSaving(true);
    setErrMsg('');
    try {
      const res = await api.issueToken({ ...issueForm, permissions: issuePermissions });
      setShowIssueModal(false);
      setIssuedPack(res);
      await load();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleRotate = async (id: string) => {
    if (!confirm(zh ? '轮换后旧接入包将失效。请保存新接入包并更新客户端配置。确认轮换？' : 'Rotate access? This invalidates the previous pack. Save the new pack and update your client.')) return;
    setRotatingId(id);
    try {
      const res = await api.rotateToken(id, 30);
      setIssuedPack(res);
      await load();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setRotatingId('');
    }
  };

  const handleSavePerms = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingToken || !editingSpace || loading) return;
    setSaving(true);
    try {
      await api.updateTokenPermissions(editingToken.id, productionEdit ? PRESETS.readonly : editPerms);
      setEditingToken(null);
      await load();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (id: string) => {
    if (!confirm(zh ? '确认撤销这项接入授权？该成员的账号和其他授权不受影响。' : 'Revoke this access grant? The account and other grants will be unaffected.')) return;
    try {
      const result = await api.revokeToken(id);
      if (result.rbacCleanupPending) alert(zh
        ? '平台授权已撤销。集群权限清理未完成，请管理员核对该空间的角色和角色绑定。'
        : 'Access revoked. An administrator should check remaining Roles and RoleBindings in the namespace.');
    } catch {
      alert(zh ? '未能确认撤销结果，请刷新并核对授权状态。' : 'Revocation was not confirmed. Refresh and check the grant.');
    } finally {
      await load();
    }
  };

  const handleOffboard = async (m: Member) => {
    const question = m.disabled ? (zh ? '重新清理该账号遗留的会话和授权？' : 'Retry cleanup of remaining sessions and grants?') : t.scale.offboardConfirm;
    if (!confirm(`@${m.username} · ${question}`)) return;
    try {
      const res = await api.offboardMember(m.id);
      if (res.cleanupPending) alert(zh
        ? '账号已停用。部分会话、授权或集群权限尚未完成清理，请管理员复查后重试清理。'
        : 'Account disabled. Check remaining sessions, access grants and cluster roles, then retry cleanup.');
      else alert(zh
        ? `已停用 @${res.username} 的账号，撤销了 ${res.revokedTokens} 项接入授权。`
        : `Disabled @${res.username} and revoked ${res.revokedTokens} access grant(s).`);
      await load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleImportCSV = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setCsvResult('');
    setCsvIsError(false);
    try {
      const res = await api.importMembersCSV({ csvText, defaultTeamId: csvTeamId });
      const rowErrs = (res as any).errors as string[] | undefined;
      if (rowErrs && rowErrs.length > 0) {
        setCsvIsError(true);
        setCsvResult(
          (zh
            ? `已导入 ${res.created} 名成员，跳过 ${res.skipped} 条重复记录，${rowErrs.length} 条失败：`
            : `Imported ${res.created}, skipped ${res.skipped}, ${rowErrs.length} failed: `) + rowErrs.join('；')
        );
      } else {
        setCsvResult(zh
          ? `已导入 ${res.created} 名成员，跳过 ${res.skipped} 条重复记录。`
          : `Imported ${res.created} member(s), skipped ${res.skipped} duplicate(s).`);
      }
      await load();
    } catch (err: any) {
      setCsvIsError(true);
      setCsvResult((zh ? '导入失败：' : 'Import failed: ') + err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      await api.createTeamInvite(invForm);
      await load();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSSO = async (e: React.FormEvent) => {
    e.preventDefault();
    setSsoErrMsg('');
    if (ssoCfg.enabled && ssoCfg.provider !== 'disabled') {
      if (!(ssoCfg.clientId || '').trim()) {
        setSsoErrMsg(zh ? '启用 SSO 时必须填写应用 ID (Client ID / App ID)。' : 'Client ID / App ID is required when SSO is enabled.');
        return;
      }
      if (ssoCfg.provider === 'oidc' && !(ssoCfg.issuerUrl || '').trim().match(/^https?:\/\/.+/i)) {
        setSsoErrMsg(zh ? '通用 OIDC 必须填写有效的 http(s) Issuer 地址。' : 'A valid http(s) Issuer URL is required for generic OIDC.');
        return;
      }
    }
    setSaving(true);
    try {
      const saved = await api.saveSSOConfig({
        ...ssoCfg,
        clientSecret: ssoSecretInput || undefined,
        clearSecret: ssoClearSecret || undefined,
      });
      setSsoCfg(saved);
      setSsoSecretInput('');
      setSsoClearSecret(false);
      setShowSSOModal(false);
    } catch (err: any) {
      setSsoErrMsg(err?.message || (zh ? '保存失败' : 'Save failed'));
    } finally {
      setSaving(false);
    }
  };

  const PermCheckboxes = ({ value, onChange }: { value: Permissions; onChange: (p: Permissions) => void }) => (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 gap-2 text-xs text-slate-700 dark:text-zinc-300 bg-slate-50/80 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-white/10 rounded-xl p-3">
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={value.allowWrite} onChange={(e) => onChange({ ...value, preset: 'custom', allowWrite: e.target.checked })} />
          {t.teams.permWrite}
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={value.allowDelete} onChange={(e) => onChange({ ...value, preset: 'custom', allowDelete: e.target.checked })} />
          {t.teams.permDelete}
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={value.allowPortForward} onChange={(e) => onChange({ ...value, preset: 'custom', allowPortForward: e.target.checked })} />
          {t.teams.permPortForward}
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={value.allowExec} onChange={(e) => onChange({ ...value, preset: 'custom', allowExec: e.target.checked })} />
          {t.teams.permExec}
        </label>
        <label className="flex items-center gap-2 cursor-pointer col-span-2 pt-1 border-t border-slate-200/70 dark:border-white/10">
          <input type="checkbox" checked={value.allowSecrets} onChange={(e) => onChange({ ...value, preset: 'custom', allowSecrets: e.target.checked })} />
          <span className={value.allowSecrets ? 'text-amber-700 dark:text-amber-300 font-medium' : ''}>{t.teams.permSecrets}</span>
        </label>
      </div>
      <div className="flex items-start gap-2 text-[11px] text-indigo-700 dark:text-indigo-300 bg-indigo-50/70 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 rounded-xl p-2.5">
        <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        <span>{t.teams.secretVaultTip}</span>
      </div>
    </div>
  );

  const revokedCount = tokens.filter((tk) => tk.revoked).length;
  const shownTokens = showRevokedTokens ? tokens : tokens.filter((tk) => !tk.revoked);
  const activeCount = activeTokens.length;
  const expiredCount = tokens.length - revokedCount - activeCount;

  const tabs = [
    { id: 'teams', label: `${t.teams.tabTeams} (${teams.length})` },
    { id: 'members', label: `${t.teams.tabMembers} (${members.length})` },
    { id: 'access', label: `${t.teams.tabAccess} (${activeCount})` },
  ] as const;

  const ssoActive = ssoCfg.enabled && ssoCfg.provider !== 'disabled';

  return (
    <div className="space-y-5 min-w-0 max-w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.teams.title}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.teams.subtitle}</p>
        </div>
        <div className="flex items-center shrink-0 gap-2">
          {isGlobalAdmin && (
            <button onClick={() => { setSsoErrMsg(''); setShowSSOModal(true); }} className="kb-btn-secondary">
              <Shield className={`w-4 h-4 ${ssoActive ? 'text-emerald-500' : 'text-slate-400'}`} />
              {zh ? '企业登录 (SSO)' : 'Enterprise SSO'}
              {ssoActive && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
            </button>
          )}
          <button onClick={load} className="kb-btn-secondary">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
        </div>
      </div>

      {/* Clean 3-tab peer hierarchy */}
      <div className="kb-section-tabs">
        {tabs.map((tb) => {
          const active = tab === tb.id;
          return (
            <button
              key={tb.id}
              aria-pressed={active}
              onClick={() => {
                setTab(tb.id);
                window.location.hash = tb.id === 'teams' ? '#/teams' : '#/teams/' + tb.id;
              }}
            >
              {tb.label}
            </button>
          );
        })}
      </div>

      {/* ================= TAB 1: TEAMS (with real resource budget bars) ================= */}
      {tab === 'teams' && (
        <div className="space-y-4">
          <div className="kb-card p-3.5 text-xs text-slate-600 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-3">
            <span className="max-w-2xl leading-relaxed">
              {zh
                ? '团队用于归集成员、共享项目空间，并限制该团队下所有空间配额的累计总和（已真实校验）。如需配置成员自助领空间模板，请前往「项目空间 → 自助空间模板」。'
                : 'Teams group members and enforce aggregate resource budgets across all spaces in the team. Configure self-service space templates under Spaces → Self-service Templates.'}
            </span>
            <div className="flex items-center gap-3 shrink-0">
              <a href="#/spaces/templates" className="kb-text-link">
                {zh ? '管理空间模板 →' : 'Manage templates →'}
              </a>
              {isGlobalAdmin && (
                <button onClick={openCreateTeam} className="kb-btn-primary text-xs">
                  <Plus className="w-4 h-4" />
                  {t.teams.createTeam}
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {teams.length === 0 && (
              <p className="kb-card p-6 col-span-full text-center text-sm text-slate-500 dark:text-zinc-400">
                {loading ? t.common.loading : zh ? '还没有团队。请先创建团队并选择审批联系人。' : 'Create a team and pick an approver contact to get started.'}
              </p>
            )}
            {teams.map((tm) => {
              const tmSpaces = spaces.filter((sp) => sp.teamId === tm.id);
              const tmMembers = members.filter((m) => m.teamId === tm.id && !m.disabled);
              const usedCPU = tmSpaces.reduce((sum, sp) => sum + parseCpuCores(sp.quota?.cpuLimit), 0);
              const usedMem = tmSpaces.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.memoryLimit), 0);
              const usedStorage = tmSpaces.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.storageLimit), 0);
              const usedPods = tmSpaces.reduce((sum, sp) => sum + (sp.quota?.maxPods || 0), 0);

              const limCPU = parseCpuCores(tm.quota?.cpuLimit);
              const limMem = parseBytesGi(tm.quota?.memoryLimit);
              const limStorage = parseBytesGi(tm.quota?.storageLimit);
              const limPods = tm.quota?.maxPods || 0;
              const limSpaces = tm.quota?.maxSpaces || 0;
              const hasAnyBudget = limCPU > 0 || limMem > 0 || limStorage > 0 || limPods > 0 || limSpaces > 0;

              return (
                <SpotlightCard key={tm.id} className="p-4">
                  <div className="space-y-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-semibold text-base text-slate-900 dark:text-white flex items-center gap-2">
                          <Users className="w-4 h-4 text-indigo-500" />
                          {teamDisplayName(tm.name, tm.id)}
                        </h3>
                        {tm.description && <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{teamDisplayDesc(tm.description)}</p>}
                      </div>
                      {isGlobalAdmin && (
                        <div className="flex items-center gap-1">
                          <button aria-label={t.common.edit} onClick={() => openEditTeam(tm)} className="p-1.5 text-slate-400 hover:text-indigo-500 cursor-pointer">
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          {tm.id !== 'default' && (
                            <button
                              aria-label={t.common.delete}
                              onClick={async () => {
                                if (confirm(t.common.confirmDelete)) {
                                  try {
                                    await api.deleteTeam(tm.id);
                                    load();
                                  } catch (err: any) {
                                    alert(err?.message || (zh ? '删除团队失败' : 'Delete team failed'));
                                  }
                                }
                              }}
                              className="p-1.5 text-slate-400 hover:text-rose-500 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                        <Users className="w-3 h-3" />
                        {zh ? `${tmMembers.length} 名成员` : `${tmMembers.length} members`}
                      </span>
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                        <Layers className="w-3 h-3" />
                        {limSpaces > 0
                          ? (zh ? `${tmSpaces.length} / ${limSpaces} 个空间` : `${tmSpaces.length} / ${limSpaces} spaces`)
                          : (zh ? `${tmSpaces.length} 个空间` : `${tmSpaces.length} spaces`)}
                      </span>
                    </div>

                    {(() => {
                      const tmLeads = tmMembers.filter((m) => m.role === 'lead' && !m.disabled);
                      return (
                        <div className="bg-slate-50 dark:bg-white/[0.03] border border-slate-200/75 dark:border-white/10 rounded-xl p-2.5 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-500 dark:text-zinc-400 font-medium">
                              {zh ? '团队管理员' : 'Team admin'}
                            </span>
                            {tmLeads.length === 0 && (
                              <button
                                type="button"
                                onClick={() => setTab('members')}
                                className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                              >
                                {zh ? '去成员管理指定 →' : 'Assign in Members →'}
                              </button>
                            )}
                          </div>
                          {tmLeads.length > 0 ? (
                            <>
                              <div className="flex flex-wrap gap-1.5 pt-0.5">
                                {tmLeads.map((ld) => (
                                  <span
                                    key={ld.id}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-medium text-[11px]"
                                  >
                                    {ld.displayName && ld.displayName !== ld.username ? `${ld.displayName} (@${ld.username})` : `@${ld.username}`}
                                  </span>
                                ))}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                {zh ? '可在团队预算内创建空间、管理成员与分发 AI 授权' : 'Can manage spaces, members, and AI grants within team budget'}
                              </div>
                            </>
                          ) : (
                            <div className="text-slate-700 dark:text-zinc-200 font-medium">
                              {zh ? '暂由平台管理员代管' : 'Managed by platform admin'}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    <div className="bg-indigo-50/60 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 rounded-xl p-2.5 text-xs">
                      <div className="text-slate-500 dark:text-zinc-400">{zh ? '审批提醒联系人（展示用）：' : 'Approver contact (display):'}</div>
                      <div className="font-medium text-slate-800 dark:text-zinc-100 mt-0.5">
                        {approverDisplay(tm.approverName, tm.approverContact)}
                      </div>
                    </div>

                    {hasAnyBudget ? (
                      <div className="space-y-2 pt-1 border-t border-slate-100 dark:border-white/10">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                          {zh ? '团队资源预算（累计已分配空间 / 上限）' : 'Team budget (allocated spaces / limit)'}
                        </div>
                        {limSpaces > 0 && <BudgetBar label={zh ? '空间数' : 'Spaces'} used={tmSpaces.length} limit={limSpaces} unit={zh ? ' 个' : ''} />}
                        {limCPU > 0 && <BudgetBar label="CPU" used={usedCPU} limit={limCPU} unit={zh ? ' 核' : 'c'} />}
                        {limMem > 0 && <BudgetBar label={zh ? '内存' : 'Memory'} used={usedMem} limit={limMem} unit="Gi" />}
                        {limStorage > 0 && <BudgetBar label={zh ? '存储' : 'Storage'} used={usedStorage} limit={limStorage} unit="Gi" />}
                        {limPods > 0 && <BudgetBar label="Pod" used={usedPods} limit={limPods} unit="" />}
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-400 dark:text-zinc-500 pt-1 border-t border-slate-100 dark:border-white/10">
                        {zh ? '未设置团队总预算（不限制空间累计配额）' : 'No aggregate team budget limit'}
                      </div>
                    )}
                  </div>
                </SpotlightCard>
              );
            })}
          </div>
        </div>
      )}

      {/* ================= TAB 2: MEMBERS (invites folded into modal) ================= */}
      {tab === 'members' && (
        <div className="kb-card p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-white/10">
            <span className="text-xs font-medium text-slate-600 dark:text-zinc-300">
              {zh ? `共 ${members.length} 名成员` : `${members.length} members`}
            </span>
            <div className="flex items-center flex-wrap gap-2">
              <button
                onClick={() => {
                  setErrMsg('');
                  setInvForm({ teamId: teams[0]?.id || 'default', role: 'dev', maxUses: 50, expiresInDays: 14 });
                  setShowInvitesModal(true);
                }}
                className="kb-btn-secondary text-xs"
              >
                <Link2 className="w-3.5 h-3.5 text-indigo-500" />
                {zh ? `邀请链接 (${invites.length})` : `Invite links (${invites.length})`}
              </button>
              <button
                onClick={() => {
                  setCsvResult('');
                  setCsvTeamId(teams[0]?.id || 'default');
                  setShowCsvModal(true);
                }}
                className="kb-btn-secondary text-xs"
              >
                <Upload className="w-3.5 h-3.5 text-indigo-500" />
                {t.scale.importCsv}
              </button>
              <button
                onClick={() => {
                  setErrMsg('');
                  setEditMemberId(null);
                  setMemForm({ username: '', displayName: '', teamId: teams[0]?.id || 'default', role: 'dev', canLogin: false, password: '' });
                  setShowMemberModal(true);
                }}
                className="kb-btn-primary text-xs"
              >
                <UserPlus className="w-3.5 h-3.5" />
                {t.teams.createMember}
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="kb-responsive-table w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                  <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.member}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.team}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '角色' : 'Role'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '登录方式' : 'Login'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? 'AI 授权' : 'AI Grants'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {members.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-slate-500 dark:text-zinc-400">
                      {loading ? t.common.loading : zh ? '还没有成员。可以添加成员，或点击上方「邀请链接」让成员自助加入。' : 'Add a member or use Invite links to onboard your team.'}
                    </td>
                  </tr>
                )}
                {members.map((m) => {
                  const grantCnt = activeByMember.get(m.id) || 0;
                  return (
                    <tr key={m.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                      <td data-label={t.common.member} className="py-3 whitespace-nowrap">
                        <span className="font-semibold text-slate-800 dark:text-zinc-100">{m.displayName}</span>
                        <span className="text-slate-400 dark:text-zinc-500 ml-1.5 kb-mono">@{m.username}</span>
                      </td>
                      <td data-label={t.common.team} className="py-3 text-slate-600 dark:text-zinc-300 whitespace-nowrap">{teamDisplayName(m.teamName, m.teamId)}</td>
                      <td data-label={zh ? '角色' : 'Role'} className="py-3 uppercase kb-mono text-slate-600 dark:text-zinc-300">{roleLabel(m.role)}</td>
                      <td data-label={zh ? '登录方式' : 'Login'} className="py-3 whitespace-nowrap">
                        {m.disabled ? (
                          <span className="px-2 py-0.5 rounded-full font-medium text-[11px] bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/70 dark:border-rose-400/20">
                            {zh ? '已禁用' : 'Disabled'}
                          </span>
                        ) : m.canLogin ? (
                          m.role === 'admin' || m.role === 'ops' || m.role === 'lead' ? (
                            <span className="px-2 py-0.5 rounded-full font-medium text-[11px] bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                              {t.teams.adminLoginBadge}
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full font-medium text-[11px] bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                              {t.nav.portal}
                            </span>
                          )
                        ) : (
                          <span className="px-2 py-0.5 rounded-full font-medium text-[11px] bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400">
                            {t.teams.noLoginBadge}
                          </span>
                        )}
                      </td>
                      <td data-label={zh ? 'AI 授权' : 'AI Grants'} className="py-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                            grantCnt > 0
                              ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                          }`}
                        >
                          <KeyRound className="w-3 h-3" />
                          {zh ? `${grantCnt} 个生效` : `${grantCnt} active`}
                        </span>
                      </td>
                      <td data-label={t.common.actions} className="py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {!m.disabled && spaces.some((sp) => sp.teamId === m.teamId) && (
                            <button
                              onClick={() => openIssueModal(undefined, m.id)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-lg text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 cursor-pointer"
                            >
                              <KeyRound className="w-3.5 h-3.5" />
                              {zh ? '签发授权' : 'Issue grant'}
                            </button>
                          )}
                          {m.username !== 'admin' && (
                            <>
                              {m.disabled ? (
                                <button className="kb-btn-secondary text-xs" onClick={() => handleOffboard(m)}>{zh ? '重试清理' : 'Retry cleanup'}</button>
                              ) : (
                                <button
                                  onClick={() => handleOffboard(m)}
                                  title={t.scale.offboard}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-lg text-slate-600 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                                >
                                  <UserMinus className="w-3.5 h-3.5" />
                                  {t.scale.offboard}
                                </button>
                              )}
                              <button
                                aria-label={t.common.edit}
                                onClick={() => {
                                  setErrMsg('');
                                  setEditMemberId(m.id);
                                  setMemForm({
                                    username: m.username,
                                    displayName: m.displayName || m.username,
                                    teamId: m.teamId || 'default',
                                    role: m.role || 'dev',
                                    canLogin: m.canLogin,
                                    password: '',
                                  });
                                  setShowMemberModal(true);
                                }}
                                className="p-1 text-slate-400 hover:text-indigo-500 cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                aria-label={t.common.delete}
                                onClick={async () => {
                                  if (confirm(t.common.confirmDelete)) {
                                    try {
                                      await api.deleteMember(m.id);
                                      load();
                                    } catch (err: any) {
                                      alert(err?.message || (zh ? '删除成员失败' : 'Delete member failed'));
                                    }
                                  }
                                }}
                                className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================= TAB 3: AI ACCESS GRANTS ================= */}
      {tab === 'access' && (
        <div className="space-y-3">
          <div className="kb-card p-3.5 text-xs text-slate-600 dark:text-zinc-300">
            {zh
              ? '团队成员在「我的工作空间」领取沙盒时会自动签发对应的 AI 授权；此处用于集中审计、降权、轮换或手动签发。'
              : 'AI grants are auto-issued when developers claim a dev space in My Workspace. Use this view to audit, tighten, rotate, revoke, or manually issue grants.'}
          </div>
          <div className="kb-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs pb-2 border-b border-slate-100 dark:border-white/10">
              <div className="flex items-center flex-wrap gap-3">
                <span className="text-slate-500 dark:text-zinc-400">
                  {t.teams.active} {activeCount} · {t.teams.revoked} {revokedCount}
                  {expiredCount > 0 && ` · ${zh ? '已过期' : 'Expired'} ${expiredCount}`}
                </span>
                {revokedCount > 0 && shownTokens.length > 0 && (
                  <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-zinc-300 cursor-pointer">
                    <input type="checkbox" checked={showRevokedTokens} onChange={(e) => setShowRevokedTokens(e.target.checked)} />
                    {zh ? '显示已撤销的授权' : 'Show revoked grants'}
                  </label>
                )}
              </div>
              <button
                onClick={() => openIssueModal()}
                disabled={loading || spaces.length === 0 || activeMembers.length === 0}
                title={
                  spaces.length === 0
                    ? zh ? '请先在「我的工作空间」领取或到「项目空间」创建一个空间，再签发接入授权' : 'Create or claim a space before issuing an access grant'
                    : activeMembers.length === 0
                      ? zh ? '请先添加可授权成员' : 'Add an active member first'
                      : ''
                }
                className="kb-btn-primary text-xs"
              >
                <KeyRound className="w-3.5 h-3.5" />
                {t.teams.issueToken}
              </button>
            </div>
            {shownTokens.length === 0 ? (
              <div className="text-sm text-slate-600 dark:text-zinc-300 py-8 px-4 text-center space-y-3">
                <p className="font-medium">
                  {loading
                    ? t.common.loading
                    : spaces.length === 0
                      ? zh ? '还没有项目空间，因此暂时无法手动签发 AI 接入授权。' : 'No spaces yet, so manual AI access grants are disabled.'
                      : zh ? '暂无生效中的 AI 工具接入授权。' : 'No active access grants yet.'}
                </p>
                {!loading && spaces.length === 0 && (
                  <>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-lg mx-auto">
                      {zh
                        ? '最简单的方式：去「我的工作空间」按模板一键领取开发沙盒，系统会自动签发接入包并同步显示在这里；也可以先到「项目空间」手动新建一个空间再回来授权。'
                        : 'Fastest path: claim a dev space in My Workspace to auto-issue an AI Access Pack, or create a space manually first.'}
                    </p>
                    <div className="flex flex-wrap justify-center gap-2 pt-1">
                      <a href="#/portal" className="kb-btn-primary text-xs">
                        <Sparkles className="w-3.5 h-3.5" />
                        {zh ? '去「我的工作空间」一键领取' : 'Claim in My Workspace'}
                      </a>
                      <a href="#/spaces" className="kb-btn-secondary text-xs">
                        <Layers className="w-3.5 h-3.5" />
                        {zh ? '去「项目空间」手动新建' : 'Create a Space'}
                      </a>
                    </div>
                  </>
                )}
                {!loading && revokedCount > 0 && (
                  <button onClick={() => setShowRevokedTokens(true)} className="kb-btn-secondary">
                    {zh ? `查看已撤销的授权（${revokedCount}）` : `Show revoked grants (${revokedCount})`}
                  </button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="kb-responsive-table w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '名称' : 'Name'}</th>
                      <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.member}</th>
                      <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.space}</th>
                      <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '权限' : 'Permissions'}</th>
                      <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '到期时间' : 'Expires'}</th>
                      <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.status}</th>
                      <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                    {shownTokens.map((tk) => {
                      const target = spacesById.get(tk.spaceId);
                      const production = !!target && isProduction(target);
                      const expired = isExpired(tk);
                      return (
                        <tr key={tk.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                          <td data-label={zh ? '名称' : 'Name'} className="py-3 font-medium text-slate-900 dark:text-white whitespace-nowrap">{tk.name}</td>
                          <td data-label={t.common.member} className="py-3 whitespace-nowrap">
                            <span className="font-medium text-slate-800 dark:text-zinc-200">{tk.displayName || tk.username}</span>
                            <span className="text-slate-400 ml-1 kb-mono">@{tk.username}</span>
                          </td>
                          <td data-label={t.common.space} className="py-3 whitespace-nowrap">
                            <div className="font-medium text-slate-700 dark:text-zinc-300">{target?.name || tk.spaceName}</div>
                            <div className="kb-mono text-[11px] text-slate-400">{target?.clusterName || target?.clusterId || tk.clusterId} · ns/{target?.namespace || tk.namespace}</div>
                          </td>
                          <td data-label={zh ? '权限' : 'Permissions'} className="py-3 whitespace-nowrap">
                            <div className="flex flex-wrap gap-1">
                              {production && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 font-medium text-[10px]">
                                  {zh ? '生产' : 'Prod'}
                                </span>
                              )}
                              {tk.permissions.allowWrite && <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px]">{zh ? '写' : 'Write'}</span>}
                              {tk.permissions.allowDelete && <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]">{zh ? '删' : 'Delete'}</span>}
                              {tk.permissions.allowExec && <span className="px-1.5 py-0.5 rounded bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 text-[10px]">exec</span>}
                              {tk.permissions.allowPortForward && <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px]">port-forward</span>}
                              {tk.permissions.allowSecrets && <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 text-[10px]">secrets</span>}
                              {!tk.permissions.allowWrite && !tk.permissions.allowDelete && !tk.permissions.allowExec && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[10px]">{zh ? '只读' : 'Read-only'}</span>
                              )}
                            </div>
                          </td>
                          <td data-label={zh ? '到期时间' : 'Expires'} className="py-3 whitespace-nowrap kb-mono text-slate-500">
                            {tk.expiresAt ? (
                              <span className="inline-flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                {formatTime(tk.expiresAt)}
                              </span>
                            ) : (
                              zh ? '长期' : 'Never'
                            )}
                          </td>
                          <td data-label={t.common.status} className="py-3 whitespace-nowrap">
                            {tk.revoked ? (
                              <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-100 dark:bg-zinc-800 text-slate-500">{t.teams.revoked}</span>
                            ) : expired ? (
                              <span className="px-2 py-0.5 rounded-full text-[11px] bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">{zh ? '已过期' : 'Expired'}</span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[11px] bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">{t.teams.active}</span>
                            )}
                          </td>
                          <td data-label={t.common.actions} className="py-3 text-right whitespace-nowrap">
                            {!tk.revoked && (
                              <div className="inline-flex items-center gap-1.5">
                                {target && (
                                  <button
                                    onClick={() => {
                                      setEditingToken(tk);
                                      setEditPerms(production ? { ...PRESETS.readonly } : { ...tk.permissions });
                                    }}
                                    className="kb-btn-secondary py-1 px-2 text-[11px]"
                                  >
                                    {production ? restrictLabel : t.teams.editPerms}
                                  </button>
                                )}
                                {target && !production && (
                                  <button
                                    disabled={rotatingId === tk.id}
                                    onClick={() => handleRotate(tk.id)}
                                    className="kb-btn-secondary py-1 px-2 text-[11px]"
                                  >
                                    <RotateCw className={`w-3 h-3 text-cyan-500 ${rotatingId === tk.id ? 'animate-spin' : ''}`} />
                                    {t.teams.rotate}
                                  </button>
                                )}
                                <button onClick={() => handleRevoke(tk.id)} className="kb-btn-danger py-1 px-2 text-[11px]">
                                  <Ban className="w-3 h-3" />
                                  {t.teams.revoke}
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= INVITE LINKS MODAL (moved out of main tabs) ================= */}
      {showInvitesModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-3xl max-h-[90vh] overflow-y-auto p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Link2 className="w-4 h-4 text-indigo-500" />
                {zh ? '团队自助邀请链接' : 'Team Self-Service Invite Links'}
              </h3>
              <button type="button" onClick={() => setShowInvitesModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh
                ? '将邀请链接私下发给新成员，打开后填写用户名即可加入团队并自助领取开发空间。自己测试时请使用浏览器无痕窗口。'
                : 'Share an invite link privately so new members can join and claim a dev space. Use an incognito window when testing as an admin.'}
            </p>
            <form onSubmit={handleCreateInvite} className="p-3.5 rounded-xl bg-slate-50/80 dark:bg-zinc-800/50 border border-slate-200/70 dark:border-white/10 space-y-3">
              {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2 rounded-lg">{errMsg}</div>}
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end">
                <div>
                  <label className="kb-label">{t.common.team}</label>
                  <select value={invForm.teamId} onChange={(e) => setInvForm({ ...invForm, teamId: e.target.value })} className="kb-input">
                    {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
                  </select>
                </div>
                <div>
                  <label className="kb-label">{zh ? '加入后角色' : 'Role'}</label>
                  <select value="dev" disabled className="kb-input opacity-80">
                    <option value="dev">{roleLabel('dev')}</option>
                  </select>
                </div>
                <div>
                  <label className="kb-label">{zh ? '次数 / 天数' : 'Uses / Days'}</label>
                  <div className="grid grid-cols-2 gap-1.5">
                    <input type="number" min={1} value={invForm.maxUses} onChange={(e) => setInvForm({ ...invForm, maxUses: Number(e.target.value) })} className="kb-input kb-mono text-xs" />
                    <input type="number" min={1} value={invForm.expiresInDays} onChange={(e) => setInvForm({ ...invForm, expiresInDays: Number(e.target.value) })} className="kb-input kb-mono text-xs" />
                  </div>
                </div>
                <button type="submit" disabled={saving} className="kb-btn-primary w-full justify-center">
                  <Plus className="w-4 h-4" />
                  {zh ? '生成链接' : 'Generate'}
                </button>
              </div>
            </form>
            {invites.length === 0 ? (
              <div className="text-xs text-slate-400 py-5 text-center">{zh ? '暂无已生成的邀请链接。' : 'No invite links yet.'}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-slate-500 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2">{zh ? '邀请码 / 链接' : 'Code / URL'}</th>
                      <th className="pb-2">{t.common.team}</th>
                      <th className="pb-2">{zh ? '角色' : 'Role'}</th>
                      <th className="pb-2">{zh ? '使用' : 'Uses'}</th>
                      <th className="pb-2">{zh ? '过期' : 'Expires'}</th>
                      <th className="pb-2 text-right">{t.common.actions}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {invites.map((inv) => {
                      const url = inv.portalUrl || `${window.location.origin}/#/portal?invite=${inv.code}`;
                      return (
                        <tr key={inv.id}>
                          <td className="py-2.5 pr-2">
                            <div className="kb-mono font-semibold text-indigo-700 dark:text-indigo-300">{inv.code}</div>
                            <div className="kb-mono text-[11px] text-slate-400 truncate max-w-[230px]" title={url}>{url}</div>
                          </td>
                          <td className="py-2.5 pr-2">{teamDisplayName(inv.teamName, inv.teamId)}</td>
                          <td className="py-2.5 pr-2 uppercase kb-mono">{roleLabel(inv.role)}</td>
                          <td className="py-2.5 pr-2 kb-mono">{inv.usedCount} / {inv.maxUses || '∞'}</td>
                          <td className="py-2.5 pr-2 kb-mono text-slate-500">{inv.expiresAt ? formatTime(inv.expiresAt) : zh ? '长期' : 'Never'}</td>
                          <td className="py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                onClick={async () => {
                                  await copyToClipboard(url);
                                  setCopiedInvId(inv.id);
                                  setTimeout(() => setCopiedInvId(''), 1800);
                                }}
                                className="kb-btn-secondary py-1 px-2 text-[11px]"
                              >
                                <Copy className="w-3 h-3" />
                                {copiedInvId === inv.id ? t.common.copied : t.scale.copyPortalLink}
                              </button>
                              <button
                                onClick={async () => {
                                  try {
                                    await api.deleteTeamInvite(inv.id);
                                    load();
                                  } catch (err: any) {
                                    setErrMsg(err?.message || (zh ? '删除邀请链接失败' : 'Delete invite failed'));
                                  }
                                }}
                                className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= ENTERPRISE SSO MODAL (moved out of main tabs) ================= */}
      {showSSOModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveSSO} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.scale.ssoTitle}</h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {zh ? '可选配置。接入后成员可在登录页使用企业账号一键登录。' : 'Optional. Let members sign in with corporate identity providers.'}
                </p>
              </div>
              <button type="button" onClick={() => setShowSSOModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {ssoErrMsg && (
              <div role="alert" className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 rounded-xl p-2.5">
                {ssoErrMsg}
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '登录方式' : 'Identity Provider'}</label>
                <select
                  value={ssoCfg.enabled ? ssoCfg.provider : 'disabled'}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSsoCfg({ ...ssoCfg, provider: next, enabled: next !== 'disabled', hasSecret: next === ssoCfg.provider ? ssoCfg.hasSecret : false });
                    setSsoSecretInput('');
                    setSsoClearSecret(false);
                  }}
                  className="kb-input"
                >
                  <option value="disabled">{zh ? '不启用企业单点登录' : 'Disabled'}</option>
                  <option value="feishu">{zh ? '飞书' : 'Feishu / Lark'}</option>
                  <option value="oidc">{zh ? '通用 OIDC（Keycloak / Okta / GitLab）' : 'Generic OIDC (Keycloak / Okta / GitLab)'}</option>
                </select>
              </div>
              {ssoCfg.enabled && ssoCfg.provider !== 'disabled' && (
                <>
                  <div>
                    <label className="kb-label">{zh ? '新成员默认归属团队' : 'Default Team'}</label>
                    <select value={ssoCfg.defaultTeamId || 'default'} onChange={(e) => setSsoCfg({ ...ssoCfg, defaultTeamId: e.target.value })} className="kb-input">
                      {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="kb-label">{zh ? '认证地址 (Issuer / Auth URL)' : 'Issuer / Auth URL'}</label>
                    <input value={ssoCfg.issuerUrl || ''} onChange={(e) => setSsoCfg({ ...ssoCfg, issuerUrl: e.target.value })} placeholder="https://open.feishu.cn/open-apis/authen/v1" className="kb-input kb-mono text-xs" />
                  </div>
                  <div className="sm:col-span-2 text-[11px] text-slate-500 dark:text-zinc-400 bg-slate-50 dark:bg-zinc-950/60 border border-slate-200 dark:border-white/10 rounded-xl px-3 py-2">
                    {zh ? '回调地址（请填入身份提供商）：' : 'Callback URL (register in IdP): '}
                    <span className="kb-mono select-all text-slate-700 dark:text-zinc-200">{window.location.origin}/api/v1/auth/sso/callback</span>
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '应用 ID (Client ID / App ID)' : 'Client ID / App ID'}</label>
                    <input value={ssoCfg.clientId || ''} onChange={(e) => setSsoCfg({ ...ssoCfg, clientId: e.target.value })} className="kb-input kb-mono text-xs" />
                  </div>
                  <div>
                    <label className="kb-label">
                      {zh ? '应用密钥 (Client Secret)' : 'Client Secret'} {ssoCfg.hasSecret && !ssoClearSecret ? (zh ? '(已保存)' : '(Saved)') : ''}
                    </label>
                    <input type="password" value={ssoSecretInput} onChange={(e) => { setSsoSecretInput(e.target.value); setSsoClearSecret(false); }} placeholder={zh ? '留空保持不变' : 'Leave blank to keep'} className="kb-input" />
                    {ssoCfg.hasSecret && (
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-500 mt-1 cursor-pointer">
                        <input type="checkbox" checked={ssoClearSecret} onChange={(e) => setSsoClearSecret(e.target.checked)} />
                        {zh ? '保存时清除已存储的密钥' : 'Clear saved secret on save'}
                      </label>
                    )}
                  </div>
                  <label className="sm:col-span-2 flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer">
                    <input type="checkbox" checked={!!ssoCfg.autoCreate} onChange={(e) => setSsoCfg({ ...ssoCfg, autoCreate: e.target.checked })} />
                    {zh ? '首次登录时自动创建团队成员账号（角色默认为团队成员）' : 'Auto-provision team member account on first SSO login'}
                  </label>
                </>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowSSOModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{zh ? '保存设置' : 'Save SSO settings'}</button>
            </div>
          </form>
        </div>
      )}

      {/* CSV Batch Member Import Modal */}
      {showCsvModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleImportCSV} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.scale.importCsv}</h3>
              <button type="button" onClick={() => setShowCsvModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="kb-label">{zh ? '默认团队（第 3 列留空时使用）' : 'Default Team (when column 3 is blank)'}</label>
              <select value={csvTeamId} onChange={(e) => setCsvTeamId(e.target.value)} className="kb-input">
                {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
              </select>
            </div>
            <div>
              <label className="kb-label">{zh ? 'CSV 内容（用户名、显示名称、团队、角色）' : 'CSV Lines (username,displayName,team,role)'}</label>
              <textarea rows={7} required value={csvText} onChange={(e) => setCsvText(e.target.value)} className="kb-input kb-mono text-xs" />
            </div>
            {csvResult && (
              <div role={csvIsError ? 'alert' : 'status'} className={`text-xs p-2.5 rounded-xl border ${csvIsError ? 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-500/25' : 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/25'}`}>
                {csvResult}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowCsvModal(false)} className="kb-btn-secondary">{t.common.close}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.scale.importCsv}</button>
            </div>
          </form>
        </div>
      )}

      {/* Team Modal (member dropdown for approver + real team budget explanation) */}
      {showTeamModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveTeam} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {editTeamId ? (zh ? '编辑团队配置' : 'Edit Team') : t.teams.createTeam}
              </h3>
              <button type="button" aria-label={t.common.close} onClick={() => setShowTeamModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}
            <div>
              <label className="kb-label">{zh ? '团队名称' : 'Team Name'}</label>
              <input required value={teamForm.name} onChange={(e) => setTeamForm({ ...teamForm, name: e.target.value })} className="kb-input" placeholder={zh ? '例如：订单研发组' : 'e.g. Payments Team'} />
            </div>
            <div>
              <label className="kb-label">{t.spaces.fieldDesc}</label>
              <textarea
                rows={2}
                value={teamForm.description}
                onChange={(e) => setTeamForm({ ...teamForm, description: e.target.value })}
                className="kb-input resize-none leading-relaxed"
                placeholder={zh ? '简短说明该团队负责的业务范围或用途' : 'Briefly describe this team'}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{t.teams.approverName}</label>
                <select
                  value={approverMode === 'custom' ? '__custom__' : approverMemberId}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '__custom__') {
                      setApproverMode('custom');
                      setApproverMemberId('');
                    } else {
                      const chosen = approverCandidates.find((m) => m.id === val);
                      setApproverMode('member');
                      setApproverMemberId(val);
                      if (chosen) {
                        setTeamForm((f) => ({ ...f, approverName: chosen.displayName || chosen.username }));
                      }
                    }
                  }}
                  className="kb-input"
                >
                  {approverCandidates.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName || m.username} (@{m.username} · {roleLabel(m.role)})
                    </option>
                  ))}
                  <option value="__custom__">{zh ? '自定义文本…' : 'Custom text…'}</option>
                </select>
                {approverMode === 'custom' && (
                  <input
                    value={teamForm.approverName}
                    onChange={(e) => setTeamForm({ ...teamForm, approverName: e.target.value })}
                    className="kb-input mt-2"
                    placeholder={zh ? '输入联系人姓名或团队值班名' : 'Enter contact name'}
                  />
                )}
              </div>
              <div>
                <label className="kb-label">{t.teams.approverContact}</label>
                <input value={teamForm.approverContact} onChange={(e) => setTeamForm({ ...teamForm, approverContact: e.target.value })} className="kb-input" placeholder={t.teams.approverContactPh} />
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
              {zh
                ? '说明：审批提醒联系人仅用于提交审批后展示给成员和 AI；真实审批权由成员角色（管理员 / 运维）决定。'
                : 'Note: approver contact is only displayed to members and agents after submitting a request. Actual approval rights are controlled by member role (admin / ops).'}
            </p>
            <div className="pt-2 border-t border-slate-100 dark:border-white/10 space-y-2.5">
              <div className="text-xs font-medium text-slate-700 dark:text-zinc-200">
                {zh ? '团队资源预算上限' : 'Team Resource Budget Limits'}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 -mt-1">
                {zh ? '限制该团队下所有项目空间配额累计总和与最大空间数；设置预算的维度在新建空间时必须填写正数配额，留空或填 0 表示该项不限制。' : 'Caps total allocated space quotas and max space count in this team. Spaces must specify positive quotas for every budgeted dimension; leave empty or 0 for unlimited.'}
              </p>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="kb-label">{zh ? 'CPU 预算上限（核）' : 'CPU Budget (cores)'}</label>
                  <input value={teamForm.cpuLimit} onChange={(e) => setTeamForm({ ...teamForm, cpuLimit: e.target.value })} className="kb-input kb-mono" placeholder="16" />
                </div>
                <div>
                  <label className="kb-label">{t.spaces.fieldQuotaMem}</label>
                  <input value={teamForm.memoryLimit} onChange={(e) => setTeamForm({ ...teamForm, memoryLimit: e.target.value })} className="kb-input kb-mono" placeholder="32Gi" />
                </div>
                <div>
                  <label className="kb-label">{t.spaces.fieldQuotaStorage}</label>
                  <input value={teamForm.storageLimit} onChange={(e) => setTeamForm({ ...teamForm, storageLimit: e.target.value })} className="kb-input kb-mono" placeholder="200Gi" />
                </div>
                <div>
                  <label className="kb-label">{zh ? 'Pod 预算上限' : 'Pod Budget'}</label>
                  <input type="number" min={0} value={teamForm.maxPods} onChange={(e) => setTeamForm({ ...teamForm, maxPods: Number(e.target.value) || 0 })} className="kb-input kb-mono" placeholder="100" />
                </div>
                <div className="col-span-2">
                  <label className="kb-label">{zh ? '最大项目空间数上限（0 表示不限）' : 'Max Spaces Limit (0 = unlimited)'}</label>
                  <input type="number" min={0} value={teamForm.maxSpaces} onChange={(e) => setTeamForm({ ...teamForm, maxSpaces: Number(e.target.value) || 0 })} className="kb-input kb-mono" placeholder={zh ? '0（不限，如填 10）' : '0 (unlimited)'} />
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowTeamModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}

      {/* Member Modal */}
      {showMemberModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleCreateMember} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {editMemberId ? (zh ? '编辑成员' : 'Edit Member') : t.teams.createMember}
              </h3>
              <button type="button" onClick={() => setShowMemberModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{zh ? '用户名' : 'Username'}</label>
                <input required disabled={Boolean(editMemberId)} value={memForm.username} onChange={(e) => setMemForm({ ...memForm, username: e.target.value })} className="kb-input kb-mono disabled:opacity-60" placeholder="zhangsan" />
              </div>
              <div>
                <label className="kb-label">{zh ? '显示名称' : 'Display Name'}</label>
                <input value={memForm.displayName} onChange={(e) => setMemForm({ ...memForm, displayName: e.target.value })} className="kb-input" placeholder={zh ? '张三' : 'Alice'} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{t.common.team}</label>
                <select value={memForm.teamId} onChange={(e) => setMemForm({ ...memForm, teamId: e.target.value })} className="kb-input">
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">{zh ? '角色' : 'Role'}</label>
                <select value={normalizeRole(memForm.role)} onChange={(e) => setMemForm({ ...memForm, role: e.target.value })} className="kb-input">
                  {(isGlobalAdmin ? ROLE_OPTIONS : ['dev']).map((r) => (
                    <option key={r} value={r}>{roleLabel(r)}</option>
                  ))}
                </select>
              </div>
              <p className="col-span-2 text-[11px] text-slate-500 dark:text-zinc-400 -mt-1">
                {roleDescription(memForm.role, zh)}
              </p>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer pt-1">
              <input type="checkbox" checked={memForm.canLogin} onChange={(e) => setMemForm({ ...memForm, canLogin: e.target.checked })} />
              {t.teams.canLogin}
            </label>
            {memForm.canLogin && (
              <div>
                <label className="kb-label">{t.teams.passwordHint}</label>
                <input required={!editMemberId} type="password" value={memForm.password} onChange={(e) => setMemForm({ ...memForm, password: e.target.value })} className="kb-input" placeholder={editMemberId ? (zh ? '留空不修改' : 'Leave blank to keep unchanged') : ''} />
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowMemberModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{editMemberId ? t.common.save : t.common.create}</button>
            </div>
          </form>
        </div>
      )}

      {/* Issue AI Access Pack Modal */}
      {showIssueModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleIssueToken} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.teams.issueToken}</h3>
              <button type="button" onClick={() => setShowIssueModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{t.common.member}</label>
                <select
                  required
                  value={issueMember?.id || ''}
                  onChange={(e) => {
                    const next = activeMembers.find((m) => m.id === e.target.value);
                    setErrMsg('');
                    setIssueForm({
                      ...issueForm,
                      memberId: next?.id || '',
                      spaceId: issueSpace && next?.teamId === issueSpace.teamId ? issueSpace.id : '',
                    });
                  }}
                  className="kb-input"
                >
                  <option value="">{zh ? '请选择成员' : 'Select a member'}</option>
                  {activeMembers.map((m) => (
                    <option key={m.id} value={m.id}>{m.displayName || m.username} (@{m.username}) · {teamDisplayName(m.teamName, m.teamId)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">{t.common.space}</label>
                <select
                  required
                  value={issueSpace?.id || ''}
                  disabled={!issueMember || teamSpaces.length === 0}
                  onChange={(e) => {
                    const next = teamSpaces.find((sp) => sp.id === e.target.value);
                    setIssueForm({
                      ...issueForm,
                      spaceId: next?.id || '',
                      permissions: next && isProduction(next) ? { ...PRESETS.readonly } : issueForm.permissions,
                    });
                  }}
                  className="kb-input"
                >
                  <option value="">{issueMember && !teamSpaces.length ? (zh ? '该团队暂无空间' : 'No spaces in this team') : (zh ? '请选择空间' : 'Select a space')}</option>
                  {teamSpaces.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name}{isProduction(sp) && (zh ? ' · 生产目标（只读）' : ' · Production (read-only)')}
                      {' '}({sp.clusterName || sp.clusterId} · {envLabel(sp.clusterEnv)} / ns/{sp.namespace})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="kb-label">{zh ? '授权名称' : 'Grant Name'}</label>
                <input value={issueForm.name} onChange={(e) => setIssueForm({ ...issueForm, name: e.target.value })} className="kb-input" placeholder="cursor-dev" />
              </div>
              <div>
                <label className="kb-label">{zh ? '权限预设' : 'Preset'}</label>
                <select
                  value={issuePermissions.preset}
                  disabled={productionIssue}
                  onChange={(e) => {
                    const p = PRESETS[e.target.value];
                    if (p) setIssueForm({ ...issueForm, permissions: { ...p } });
                  }}
                  className="kb-input"
                >
                  {!productionIssue && <option value="edit">{t.teams.presetEdit}</option>}
                  {!productionIssue && <option value="deploy">{t.teams.presetDeploy}</option>}
                  {!productionIssue && issuePermissions.preset === 'custom' && (
                    <option value="custom" disabled>{zh ? '自定义' : 'Custom'}</option>
                  )}
                  <option value="readonly">{t.teams.presetReadonly}</option>
                </select>
              </div>
              <div>
                <label className="kb-label">{t.teams.expiresDays}</label>
                <select value={issueForm.expiresInDays} onChange={(e) => setIssueForm({ ...issueForm, expiresInDays: Number(e.target.value) })} className="kb-input kb-mono">
                  <option value={7}>7 {zh ? '天' : 'days'}</option>
                  <option value={30}>30 {zh ? '天' : 'days'}</option>
                  <option value={90}>90 {zh ? '天' : 'days'}</option>
                  <option value={0}>{zh ? '长期有效' : 'No expiry'}</option>
                </select>
              </div>
            </div>
            {productionIssue ? (
              <p className="rounded-xl p-3 text-sm text-indigo-800 dark:text-indigo-200 bg-indigo-50 dark:bg-indigo-500/10">
                {productionNotice}
              </p>
            ) : (
              <PermCheckboxes value={issueForm.permissions} onChange={(p) => setIssueForm({ ...issueForm, permissions: p })} />
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowIssueModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving || loading || !issueSpace} className="kb-btn-primary">{t.teams.issueToken}</button>
            </div>
          </form>
        </div>
      )}

      {/* 3D Holographic Metallic Access Pass Modal */}
      {issuedPack && <HolographicAccessCard pack={issuedPack} onClose={() => setIssuedPack(null)} />}

      {/* Live RBAC Edit Modal */}
      {editingToken && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSavePerms} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.teams.editPerms}</h3>
              <button type="button" onClick={() => setEditingToken(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-indigo-700 dark:text-indigo-300 bg-indigo-50/70 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 rounded-xl p-2.5">
              {t.teams.liveRbacTip}
            </p>
            {productionEdit ? (
              <div className="space-y-2 text-sm">
                <p className="font-medium">{editingToken.displayName || editingToken.username} · {editingSpace?.name}</p>
                <p>{productionNotice}</p>
              </div>
            ) : editingSpace && <PermCheckboxes value={editPerms} onChange={setEditPerms} />}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingToken(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving || loading || !editingSpace} className="kb-btn-primary">
                {productionEdit ? restrictLabel : t.common.save}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
