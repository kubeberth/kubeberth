import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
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
  Cluster,
  IssueTokenResponse,
  KubeconfigToken,
  Member,
  Permissions,
  RegistryConfig,
  SSOConfig,
  Space,
  SpaceTemplate,
  Team,
  TeamInvite,
} from '../api';
import { useI18n } from '../i18n';
import { isProduction } from './ProductionReview';
import { copyToClipboard, formatTime } from '../utils';
import { HolographicAccessCard, SpotlightCard } from './ui/Primitives';

interface Props {
  registries?: RegistryConfig[];
  initialTab?: 'templates' | 'teams' | 'invites' | 'members' | 'access' | 'settings';
  preselectedSpaceId?: string;
  onClearPreselect?: () => void;
  onRefreshGlobal: () => void;
}

const PRESETS: Record<string, Permissions> = {
  deploy: { preset: 'deploy', allowWrite: true, allowDelete: true, allowExec: false, allowPortForward: true, allowSecrets: false },
  edit: { preset: 'edit', allowWrite: true, allowDelete: true, allowExec: true, allowPortForward: true, allowSecrets: false },
  readonly: { preset: 'readonly', allowWrite: false, allowDelete: false, allowExec: false, allowPortForward: false, allowSecrets: false },
};

export const TeamsAccessView: React.FC<Props> = ({
  registries = [],
  initialTab,
  preselectedSpaceId,
  onClearPreselect,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const roles: Record<string, string> = {
    admin: '管理员', ops: '运维', lead: '团队负责人', dev: '开发', qa: '测试', pm: '产品经理',
  };
  const environments: Record<string, string> = { dev: '开发', test: '测试', staging: '预发布', prod: '生产' };
  const envLabel = (env?: string) => env ? (zh ? environments[env] || env : env) : (zh ? '未指定' : 'Unspecified');
  const roleLabel = (role: string) => zh ? roles[role] || role : role.toUpperCase();
  const teamDisplayName = (name?: string, id?: string) => {
    if (zh && (name === 'Default Team' || (!name && id === 'default'))) return '默认团队';
    if (!zh && (name === '默认团队' || (!name && id === 'default'))) return 'Default Team';
    return name || id || '—';
  };
  const teamDisplayDesc = (desc?: string) => {
    if (zh && desc && /^Built-in default team/i.test(desc)) {
      return '系统内置默认团队，用于成员分组、资源配额管理与审批联系。';
    }
    if (!zh && desc && /^系统内置默认团队/.test(desc)) {
      return 'Built-in default team for member grouping, resource quotas and approvals.';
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
  const [tab, setTab] = useState<'access' | 'members' | 'teams' | 'templates' | 'invites' | 'settings'>(
    preselectedSpaceId ? 'access' : initialTab ?? 'teams'
  );
  const [teams, setTeams] = useState<Team[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);
  const [templates, setTemplates] = useState<SpaceTemplate[]>([]);
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [ssoCfg, setSsoCfg] = useState<SSOConfig>({ provider: 'disabled', enabled: false, defaultTeamId: 'default', autoCreate: true });
  const [ssoSecretInput, setSsoSecretInput] = useState('');
  const [loading, setLoading] = useState(true);

  // CSV Import Modal
  const [showCsvModal, setShowCsvModal] = useState(false);
  const [csvText, setCsvText] = useState('username,displayName,team,role\nalice,Alice PM,default,pm\nbob,Bob Dev,default,dev');
  const [csvTeamId, setCsvTeamId] = useState('default');
  const [csvResult, setCsvResult] = useState('');

  // Space Template Modal
  const [showTplModal, setShowTplModal] = useState(false);
  const [tplForm, setTplForm] = useState({
    name: '',
    description: '',
    clusterId: '',
    teamId: '',
    registryId: '',
    cpuLimit: '2',
    memoryLimit: '4Gi',
    storageLimit: '20Gi',
    maxPods: 20,
    ttlDays: 14,
    maxActivePerMember: 2,
    defaultPreset: 'deploy',
    defaultTokenDays: 30,
    autoSleepSchedule: '',
    blockDirectPvc: true,
    blockDirectExposure: true,
    blockHostPath: true,
    blockStatefulDelete: true,
  });

  // Invite Modal
  const [showInvModal, setShowInvModal] = useState(false);
  const [invForm, setInvForm] = useState({ teamId: 'default', role: 'dev', maxUses: 50, expiresInDays: 14 });
  const [copiedInvId, setCopiedInvId] = useState('');

  // Team modal
  const [showTeamModal, setShowTeamModal] = useState(false);
  const [editTeamId, setEditTeamId] = useState<string | null>(null);
  const [teamForm, setTeamForm] = useState({
    name: '',
    description: '',
    approverName: '',
    approverContact: '',
    cpuLimit: '16',
    memoryLimit: '32Gi',
    storageLimit: '200Gi',
    maxPods: 80,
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

  const templateClusters = clusters.filter(c => !['prod', 'production'].includes((c.env || '').trim().toLowerCase()));
  const templateCluster = templateClusters.find(c => c.id === tplForm.clusterId);
  const activeMembers = members.filter(m => !m.disabled && m.teamId);
  const issueMember = activeMembers.find(m => m.id === issueForm.memberId);
  const teamSpaces = issueMember ? spaces.filter(sp => sp.teamId === issueMember.teamId) : [];
  const issueSpace = teamSpaces.find(sp => sp.id === issueForm.spaceId);
  const productionIssue = !!issueSpace && isProduction(issueSpace);
  const issuePermissions = productionIssue ? PRESETS.readonly : issueForm.permissions;
  const spacesById = new Map(spaces.map(sp => [sp.id, sp]));
  const editingSpace = editingToken && spacesById.get(editingToken.spaceId);
  const productionEdit = !!editingSpace && isProduction(editingSpace);
  const productionNotice = zh
    ? '生产目标的开发工具接入仅限只读，由平台管理员或运维授权。请前往“生产应用”提交变更。'
    : 'Only administrators or operators can grant read-only tool access to production. Submit changes in Production.';
  const restrictLabel = zh ? '收窄为只读' : 'Restrict to read-only';

  const load = async () => {
    setLoading(true);
    try {
      const [tm, mb, sp, tk, cl, tpls, invs] = await Promise.all([
        api.listTeams(),
        api.listMembers(),
        api.listSpaces(),
        api.listTokens(),
        api.listClusters(),
        api.listSpaceTemplates().catch(() => ({ items: [] })),
        api.listTeamInvites().catch(() => ({ items: [] })),
      ]);
      setTeams(tm.items || []);
      setMembers(mb.items || []);
      setSpaces(sp.items || []);
      setTokens(tk.items || []);
      setClusters(cl.items || []);
      setTemplates(tpls.items || []);
      setInvites(invs.items || []);
      api.getSSOConfig().then((cfg) => setSsoCfg(cfg)).catch(() => {});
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
    setTab(preselectedSpaceId ? 'access' : initialTab ?? 'teams');
  }, [initialTab]);

  useEffect(() => {
    if (!preselectedSpaceId || loading) return;
    setTab('access');
    openIssueModal(preselectedSpaceId);
    onClearPreselect?.();
  }, [preselectedSpaceId, loading]);

  const openCreateTeam = () => {
    setEditTeamId(null);
    setTeamForm({
      name: '',
      description: '',
      approverName: '',
      approverContact: '',
      cpuLimit: '16',
      memoryLimit: '32Gi',
      storageLimit: '200Gi',
      maxPods: 80,
    });
    setErrMsg('');
    setShowTeamModal(true);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editingToken) setEditingToken(null);
      else if (showIssueModal) setShowIssueModal(false);
      else if (showMemberModal) setShowMemberModal(false);
      else if (showTeamModal) setShowTeamModal(false);
      else if (showInvModal) setShowInvModal(false);
      else if (showTplModal) setShowTplModal(false);
      else if (showCsvModal) setShowCsvModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingToken, showIssueModal, showMemberModal, showTeamModal, showInvModal, showTplModal, showCsvModal]);

  const openEditTeam = (tm: Team) => {
    setEditTeamId(tm.id);
    setTeamForm({
      name: teamDisplayName(tm.name, tm.id),
      description: teamDisplayDesc(tm.description) || '',
      approverName: approverNameDisplay(tm.approverName),
      approverContact: approverContactDisplay(tm.approverContact),
      cpuLimit: tm.quota?.cpuLimit || '',
      memoryLimit: tm.quota?.memoryLimit || '',
      storageLimit: tm.quota?.storageLimit || '',
      maxPods: tm.quota?.maxPods || 0,
    });
    setErrMsg('');
    setShowTeamModal(true);
  };

  const handleSaveTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      const payload = {
        name: teamForm.name,
        description: teamForm.description,
        approverName: teamForm.approverName,
        approverContact: teamForm.approverContact,
        quota: {
          cpuLimit: teamForm.cpuLimit,
          memoryLimit: teamForm.memoryLimit,
          storageLimit: teamForm.storageLimit,
          maxPods: Number(teamForm.maxPods) || 0,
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

  const openIssueModal = (requestedId?: string) => {
    const requested = requestedId ? spacesById.get(requestedId) : undefined;
    const candidates = activeMembers.filter(m => requestedId
      ? m.teamId === requested?.teamId
      : spaces.some(sp => sp.teamId === m.teamId));
    const member = candidates.find(m => m.username !== 'admin') || candidates[0];
    const target = requestedId ? requested : spaces.find(sp => sp.teamId === member?.teamId && !isProduction(sp));
    setErrMsg(requestedId && !requested
      ? (zh ? '指定空间不可用，请重新选择成员和空间。' : 'This space is unavailable. Select a member and space.')
      : requested && !member
        ? (zh ? '该空间所属团队暂无可授权成员。' : 'No eligible members in the team that owns this space.')
        : '');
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
    try {
      const res = await api.importMembersCSV({ csvText, defaultTeamId: csvTeamId });
      setCsvResult(zh
        ? `已导入 ${res.created} 名成员，跳过 ${res.skipped} 条重复记录。`
        : `Imported ${res.created} member(s), skipped ${res.skipped} duplicate(s).`);
      await load();
    } catch (err: any) {
      setCsvResult((zh ? '导入失败。' : 'Error: ') + err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!templateCluster || loading) return;
    setSaving(true);
    setErrMsg('');
    try {
      await api.createSpaceTemplate({
        name: tplForm.name,
        description: tplForm.description,
        clusterId: templateCluster.id,
        teamId: tplForm.teamId || undefined,
        registryId: tplForm.registryId || undefined,
        quota: {
          cpuLimit: tplForm.cpuLimit,
          memoryLimit: tplForm.memoryLimit,
          storageLimit: tplForm.storageLimit,
          maxPods: Number(tplForm.maxPods) || 20,
        },
        guardrails: {
          blockDirectPvc: tplForm.blockDirectPvc,
          blockDirectExposure: tplForm.blockDirectExposure,
          blockHostPath: tplForm.blockHostPath,
          blockStatefulDelete: tplForm.blockStatefulDelete,
        },
        ttlDays: Number(tplForm.ttlDays) || 14,
        maxActivePerMember: Number(tplForm.maxActivePerMember) || 2,
        defaultPreset: tplForm.defaultPreset,
        defaultTokenDays: Number(tplForm.defaultTokenDays) || 30,
        autoSleepSchedule: tplForm.autoSleepSchedule.trim() || undefined,
      });
      setShowTplModal(false);
      await load();
    } catch (err: any) {
      setErrMsg(err.message);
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
      setShowInvModal(false);
      await load();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSSO = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const saved = await api.saveSSOConfig({ ...ssoCfg, clientSecret: ssoSecretInput || undefined });
      setSsoCfg(saved);
      setSsoSecretInput('');
      alert(zh ? '已保存单点登录设置。' : 'SSO configuration saved.');
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const PermCheckboxes = ({ value, onChange }: { value: Permissions; onChange: (p: Permissions) => void }) => (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 gap-2 text-xs text-slate-700 dark:text-zinc-300 bg-slate-50/80 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-white/10 rounded-xl p-3">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={value.allowWrite}
            onChange={(e) => onChange({ ...value, preset: 'custom', allowWrite: e.target.checked })}
          />
          {t.teams.permWrite}
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={value.allowDelete}
            onChange={(e) => onChange({ ...value, preset: 'custom', allowDelete: e.target.checked })}
          />
          {t.teams.permDelete}
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={value.allowPortForward}
            onChange={(e) => onChange({ ...value, preset: 'custom', allowPortForward: e.target.checked })}
          />
          {t.teams.permPortForward}
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={value.allowExec}
            onChange={(e) => onChange({ ...value, preset: 'custom', allowExec: e.target.checked })}
          />
          {t.teams.permExec}
        </label>
        <label className="flex items-center gap-2 cursor-pointer col-span-2 pt-1 border-t border-slate-200/70 dark:border-white/10">
          <input
            type="checkbox"
            checked={value.allowSecrets}
            onChange={(e) => onChange({ ...value, preset: 'custom', allowSecrets: e.target.checked })}
          />
          <span className={value.allowSecrets ? 'text-amber-700 dark:text-amber-300 font-medium' : ''}>
            {t.teams.permSecrets}
          </span>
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
  const now = Date.now();
  const isExpired = (tk: KubeconfigToken) => !!tk.expiresAt && Date.parse(tk.expiresAt) <= now;
  const activeCount = tokens.filter((tk) => !tk.revoked && !isExpired(tk)).length;
  const expiredCount = tokens.length - revokedCount - activeCount;
  const tabs = [
    { id: 'teams', label: `${t.teams.tabTeams} (${teams.length})` },
    { id: 'templates', label: `${t.scale.tabTemplates} (${templates.length})` },
    { id: 'invites', label: `${t.scale.tabInvites} (${invites.length})` },
    { id: 'members', label: `${t.teams.tabMembers} (${members.length})` },
    { id: 'access', label: `${t.teams.tabAccess} (${activeCount})` },
    { id: 'settings', label: zh ? '企业登录（可选）' : 'Enterprise SSO (Optional)' },
  ] as const;

  return (
    <div className="space-y-5 min-w-0 max-w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.teams.title}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.teams.subtitle}</p>
        </div>
        <div className="flex items-center flex-wrap gap-2">
          <button onClick={load} className="kb-btn-secondary">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
          {tab === 'teams' && (
            <button onClick={openCreateTeam} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.teams.createTeam}
            </button>
          )}
          {tab === 'members' && (
            <>
              <button
                onClick={() => {
                  setCsvResult('');
                  setCsvTeamId(teams[0]?.id || 'default');
                  setShowCsvModal(true);
                }}
                className="kb-btn-secondary"
              >
                <Upload className="w-4 h-4 text-indigo-500" />
                {t.scale.importCsv}
              </button>
              <button
                onClick={() => {
                  setErrMsg('');
                  setEditMemberId(null);
                  setMemForm({ username: '', displayName: '', teamId: teams[0]?.id || 'default', role: 'dev', canLogin: false, password: '' });
                  setShowMemberModal(true);
                }}
                className="kb-btn-primary"
              >
                <UserPlus className="w-4 h-4" />
                {t.teams.createMember}
              </button>
            </>
          )}
          {tab === 'templates' && (
            <button
              onClick={() => {
                setErrMsg('');
                setTplForm(f => ({ ...f, clusterId: templateCluster?.id || templateClusters[0]?.id || '' }));
                setShowTplModal(true);
              }}
              className="kb-btn-primary"
            >
              <Plus className="w-4 h-4" />
              {t.scale.newTemplate}
            </button>
          )}
          {tab === 'invites' && (
            <button
              onClick={() => {
                setErrMsg('');
                setInvForm({ teamId: teams[0]?.id || 'default', role: 'dev', maxUses: 50, expiresInDays: 14 });
                setShowInvModal(true);
              }}
              className="kb-btn-primary"
            >
              <Link2 className="w-4 h-4" />
              {t.scale.newInvite}
            </button>
          )}
          {tab === 'access' && (
            <button
              onClick={() => openIssueModal()}
              disabled={loading || spaces.length === 0 || activeMembers.length === 0}
              title={
                spaces.length === 0
                  ? (zh ? '请先在「我的开发环境」领取或到「项目空间」创建一个空间，再签发接入授权' : 'Create or claim a space before issuing an access grant')
                  : activeMembers.length === 0
                    ? (zh ? '请先添加可授权成员' : 'Add an active member first')
                    : ''
              }
              className="kb-btn-primary"
            >
              <KeyRound className="w-4 h-4" />
              {t.teams.issueToken}
            </button>
          )}
        </div>
      </div>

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

      {/* Development tool access grants */}
      {tab === 'access' && (
        <div className="kb-card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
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
          {shownTokens.length === 0 ? (
            <div className="text-sm text-slate-600 dark:text-zinc-300 py-8 px-4 text-center space-y-3">
              <p className="font-medium">
                {loading
                  ? t.common.loading
                  : spaces.length === 0
                    ? (zh ? '还没有项目空间，因此暂时无法手动签发 AI 接入授权。' : 'No spaces yet, so manual AI access grants are disabled.')
                    : (zh ? '暂无生效中的 AI 工具接入授权。' : 'No active access grants yet.')}
              </p>
              {!loading && spaces.length === 0 && (
                <>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-lg mx-auto">
                    {zh
                      ? '最简单的方式：去「我的开发环境」按模板一键领取开发空间，系统会自动签发接入包并同步显示在这里；也可以先到「项目空间」手动新建一个空间再回来授权。'
                      : 'Fastest path: claim a dev space in My Dev Spaces to auto-issue an AI Access Pack, or create a space manually first.'}
                  </p>
                  <div className="flex flex-wrap justify-center gap-2 pt-1">
                    <a href="#/portal" className="kb-btn-primary text-xs">
                      <Sparkles className="w-3.5 h-3.5" />
                      {zh ? '去「我的开发环境」一键领取' : 'Claim in My Dev Spaces'}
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
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{t.common.member}</th>
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{t.common.space} / {t.common.namespace}</th>
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{lang === 'zh' ? '权限' : 'Permissions'}</th>
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{t.common.status}</th>
                    <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                  {shownTokens.map((tk) => {
                    const target = spacesById.get(tk.spaceId);
                    const production = !!target && isProduction(target);
                    const perms = tk.permissions;
                    const hasExtraPermissions = perms.allowWrite || perms.allowDelete || perms.allowPortForward || perms.allowExec || perms.allowSecrets;
                    return (
                      <tr key={tk.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td data-label={t.common.member} className="py-3 pr-3 whitespace-nowrap max-w-[200px]">
                          <div className="font-semibold text-slate-800 dark:text-zinc-100 truncate">{tk.displayName || tk.username}</div>
                          <div className="text-slate-400 dark:text-zinc-500 kb-mono text-[11px] truncate" title={`${tk.name} · ${tk.tokenPrefix}`}>
                            {tk.name} · {tk.tokenPrefix}
                          </div>
                        </td>
                        <td data-label={t.common.space+' / '+t.common.namespace} className="py-3 pr-3 whitespace-nowrap max-w-[180px]">
                          <div className="font-medium text-slate-800 dark:text-zinc-100 truncate">{tk.spaceName || tk.namespace}</div>
                          <div className="text-slate-400 dark:text-zinc-500 kb-mono text-[11px] truncate">
                            {tk.clusterName || tk.clusterId} · ns/{tk.namespace}
                          </div>
                        </td>
                        <td data-label={lang === 'zh' ? '权限' : 'Permissions'} className="py-3 pr-3">
                          <div className="flex flex-wrap gap-1">
                            {production && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                                {zh ? '生产目标' : 'Production'}
                              </span>
                            )}
                            {!hasExtraPermissions && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800">{t.teams.presetReadonly}</span>
                            )}
                            {tk.permissions.allowWrite && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono text-[10px] whitespace-nowrap">
                                {zh ? '创建和更新' : 'WRITE'}
                              </span>
                            )}
                            {tk.permissions.allowDelete && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 kb-mono text-[10px] whitespace-nowrap">
                                {zh ? '删除' : 'DELETE'}
                              </span>
                            )}
                            {tk.permissions.allowPortForward && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono text-[10px] whitespace-nowrap">
                                {zh ? '端口转发' : 'PORT-FWD'}
                              </span>
                            )}
                            {tk.permissions.allowExec && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 kb-mono text-[10px] whitespace-nowrap">
                                {zh ? '执行命令' : 'EXEC'}
                              </span>
                            )}
                            {tk.permissions.allowSecrets ? (
                              <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 kb-mono text-[10px] whitespace-nowrap">
                                {zh ? '访问密钥明文' : 'Plaintext secret access'}
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 kb-mono text-[10px] whitespace-nowrap">
                                {zh ? '仅引用密钥' : 'VAULT-ONLY'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td data-label={t.common.status} className="py-3 pr-3 whitespace-nowrap">
                          <div className="flex flex-col gap-1 items-start">
                            <span
                              className={`px-2 py-0.5 rounded-full font-medium text-[11px] ${
                                tk.revoked || isExpired(tk)
                                  ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                  : 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              }`}
                            >
                              {tk.revoked ? t.teams.revoked : isExpired(tk) ? (zh ? '已过期' : 'Expired') : t.teams.active}
                            </span>
                            {tk.expiresAt && !tk.revoked ? (
                              <span className="inline-flex items-center gap-1 text-[10px] kb-mono text-slate-400 dark:text-zinc-500">
                                <Clock className="w-3 h-3" />
                                {zh ? '到期' : 'Expires'} {formatTime(tk.expiresAt)}
                              </span>
                            ) : (
                              <span className="text-[10px] kb-mono text-slate-400 dark:text-zinc-500">
                                {tk.revoked ? `${t.common.createdAt} ${formatTime(tk.createdAt)}` : zh ? '长期有效' : 'No expiry'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td data-label={t.common.actions} className="py-3 text-right whitespace-nowrap">
                          {!tk.revoked && (
                            <div className="inline-flex items-center gap-1">
                              {target && !isExpired(tk) && (!production || hasExtraPermissions) && (
                                <button
                                  onClick={() => {
                                    setEditingToken(tk);
                                    setEditPerms({ ...(production ? PRESETS.readonly : tk.permissions) });
                                  }}
                                  className="kb-btn-secondary py-1 px-2 text-[11px]"
                                >
                                  <Shield className="w-3 h-3 text-indigo-500" />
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
      )}

      {/* Members */}
      {tab === 'members' && (
        <div className="kb-card p-4">
          <div className="overflow-x-auto">
            <table className="kb-responsive-table w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                  <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.member}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.team}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{lang === 'zh' ? '角色' : 'Role'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '接入方式' : 'Access method'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {members.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-500 dark:text-zinc-400">
                      {loading ? t.common.loading : zh ? '还没有成员。可以添加成员，或发送团队邀请。' : 'Add a member or send a team invitation to get started.'}
                    </td>
                  </tr>
                )}
                {members.map((m) => (
                  <tr key={m.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                    <td data-label={t.common.member} className="py-3 whitespace-nowrap">
                      <span className="font-semibold text-slate-800 dark:text-zinc-100">{m.displayName}</span>
                      <span className="text-slate-400 dark:text-zinc-500 ml-1.5 kb-mono">@{m.username}</span>
                    </td>
                    <td data-label={t.common.team} className="py-3 text-slate-600 dark:text-zinc-300 whitespace-nowrap">{teamDisplayName(m.teamName, m.teamId)}</td>
                    <td data-label={lang === 'zh' ? '角色' : 'Role'} className="py-3 uppercase kb-mono text-slate-600 dark:text-zinc-300">{roleLabel(m.role)}</td>
                    <td data-label={zh ? '接入方式' : 'Access method'} className="py-3 whitespace-nowrap">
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
                    <td data-label={t.common.actions} className="py-3 text-right whitespace-nowrap">
                      {m.username !== 'admin' && (
                        <div className="inline-flex items-center gap-1">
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
                                await api.deleteMember(m.id);
                                load();
                              }
                            }}
                            className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Teams and approvers */}
      {tab === 'teams' && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {teams.length === 0 && (
            <p className="kb-card p-6 col-span-full text-center text-sm text-slate-500 dark:text-zinc-400">
              {loading ? t.common.loading : zh ? '还没有团队。请先创建团队并指定审批人。' : 'Create a team and assign an approver to get started.'}
            </p>
          )}
          {teams.map((tm) => (
            <SpotlightCard key={tm.id} className="p-4">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="font-semibold text-base text-slate-900 dark:text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-indigo-500" />
                      {teamDisplayName(tm.name, tm.id)}
                    </h3>
                    {tm.description && <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{teamDisplayDesc(tm.description)}</p>}
                  </div>
                  <div className="flex items-center gap-1">
                    <button onClick={() => openEditTeam(tm)} className="p-1.5 text-slate-400 hover:text-indigo-500 cursor-pointer">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    {tm.id !== 'default' && (
                      <button
                        onClick={async () => {
                          if (confirm(t.common.confirmDelete)) {
                            await api.deleteTeam(tm.id);
                            load();
                          }
                        }}
                        className="p-1.5 text-slate-400 hover:text-rose-500 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="bg-indigo-50/60 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 rounded-xl p-2.5 text-xs">
                  <div className="text-slate-500 dark:text-zinc-400">{zh ? '审批联系人（提示给申请成员）：' : `${t.teams.approverName}:`}</div>
                  <div className="font-medium text-slate-800 dark:text-zinc-100 mt-0.5">
                    {approverDisplay(tm.approverName, tm.approverContact)}
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5 text-[11px] kb-mono text-slate-600 dark:text-zinc-300">
                  {tm.quota?.cpuLimit && <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">CPU ≤ {tm.quota.cpuLimit}</span>}
                  {tm.quota?.memoryLimit && <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">{zh ? '内存' : 'Memory'} ≤ {tm.quota.memoryLimit}</span>}
                  {tm.quota?.storageLimit && <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">{zh ? '存储' : 'Storage'} ≤ {tm.quota.storageLimit}</span>}
                  {tm.quota?.maxPods ? <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">{zh ? 'Pod 数量' : 'Pods'} ≤ {tm.quota.maxPods}</span> : null}
                </div>
              </div>
            </SpotlightCard>
          ))}
        </div>
      )}

      {/* Self-service templates */}
      {tab === 'templates' && (
        <div className="space-y-4">
          <div className="kb-card p-3.5 text-xs text-slate-600 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-2">
            <span>
              {zh
                ? '开发环境模板用于规定成员一键领取空间时的配额与安全护栏。平台管理员创建的模板默认对全部团队可见。'
                : 'Dev templates define default quotas and safety guardrails for self-service spaces. Templates created by platform admins are available to all teams.'}
            </span>
            <a href="#/portal" className="kb-text-link">
              <Sparkles className="w-3.5 h-3.5" />
              {zh ? '去「我的开发环境」体验领取' : 'Try in My Dev Spaces'}
              <ArrowRight className="w-3.5 h-3.5" />
            </a>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {templates.length === 0 ? (
            <div className="kb-card p-8 col-span-full text-center text-sm text-slate-600 dark:text-zinc-300 space-y-3">
              <p>{loading ? t.common.loading : zh
                ? '还没有开发环境模板。新建一个模板后，你和团队成员就能在「我的开发环境」一键领取独立空间和 AI 接入包。'
                : 'No development templates yet. Create one so you and your team can claim scoped dev spaces and AI access packs.'}</p>
              {!loading && <a href="#/portal" className="kb-btn-secondary">{zh ? '查看我的开发环境' : 'View My Dev Spaces'}</a>}
            </div>
          ) : (
            templates.map((tpl) => (
              <SpotlightCard key={tpl.id} className="p-4">
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Layers className="w-4 h-4 text-indigo-500" />
                        <h3 className="font-semibold text-sm text-slate-900 dark:text-white">{tpl.name}</h3>
                        <span className="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                          {tpl.teamId ? teamDisplayName(teams.find(tm => tm.id === tpl.teamId)?.name, tpl.teamId) : (zh ? '全部团队可用' : 'All teams')}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{tpl.description || tpl.clusterName}</p>
                    </div>
                    <button
                      onClick={async () => {
                        if (confirm(t.common.confirmDelete)) {
                          await api.deleteSpaceTemplate(tpl.id);
                          load();
                        }
                      }}
                      className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[11px] kb-mono">
                    <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                      CPU {tpl.quota.cpuLimit} / {zh ? '内存' : 'Memory'} {tpl.quota.memoryLimit}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                      {lang === 'zh' ? `有效期 ${tpl.ttlDays} 天` : `TTL ${tpl.ttlDays}d`}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                      {lang === 'zh' ? `每人最多 ${tpl.maxActivePerMember} 个` : `Max ${tpl.maxActivePerMember}/member`}
                    </span>
                  </div>
                </div>
              </SpotlightCard>
            ))
          )}
          </div>
        </div>
      )}

      {/* Team invitations */}
      {tab === 'invites' && (
        <div className="space-y-5">
          <div className="kb-card p-4 space-y-3">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Link2 className="w-4 h-4 text-indigo-500" />
              {lang === 'zh' ? `团队自助邀请链接 (${invites.length})` : `Team Self-Service Invite Links (${invites.length})`}
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh
                ? '将下方邀请链接私下发给新成员，打开后填写用户名即可加入团队并自助领取开发空间。自己测试时请使用浏览器无痕窗口打开。'
                : 'Share an invite link privately so new members can join and claim a dev space. Use an incognito window when testing as an admin.'}
            </p>
            {invites.length === 0 ? (
              <div className="text-xs text-slate-400 py-6 text-center">
                {loading ? t.common.loading : zh
                  ? '还没有团队邀请。生成邀请码后，将邀请链接发给新成员即可。'
                  : 'No invitations yet. Generate a code and share the invite link with new team members.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="kb-responsive-table w-full text-xs">
                  <thead>
                    <tr className="text-left text-slate-500 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2">{lang === 'zh' ? '邀请码' : 'Code'}</th>
                      <th className="pb-2">{t.common.team}</th>
                      <th className="pb-2">{lang === 'zh' ? '角色' : 'Role'}</th>
                      <th className="pb-2">{lang === 'zh' ? '使用次数' : 'Usage'}</th>
                      <th className="pb-2">{lang === 'zh' ? '过期时间' : 'Expires'}</th>
                      <th className="pb-2 text-right">{t.common.actions}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {invites.map((inv) => {
                      const url = inv.portalUrl || `${window.location.origin}/#/portal?invite=${inv.code}`;
                      return (
                      <tr key={inv.id}>
                        <td data-label={lang === 'zh' ? '邀请码' : 'Code'} className="py-2.5">
                          <div className="kb-mono font-semibold text-indigo-700 dark:text-indigo-300">{inv.code}</div>
                          <div className="kb-mono text-[11px] text-slate-400 dark:text-zinc-500 truncate max-w-[260px]" title={url}>{url}</div>
                        </td>
                        <td data-label={t.common.team} className="py-2.5">{teamDisplayName(inv.teamName, inv.teamId)}</td>
                        <td data-label={lang === 'zh' ? '角色' : 'Role'} className="py-2.5 uppercase kb-mono">{roleLabel(inv.role)}</td>
                        <td data-label={lang === 'zh' ? '使用次数' : 'Usage'} className="py-2.5 kb-mono">
                          {inv.usedCount} / {inv.maxUses || '∞'}
                        </td>
                        <td data-label={lang === 'zh' ? '过期时间' : 'Expires'} className="py-2.5 kb-mono text-slate-500">{inv.expiresAt ? formatTime(inv.expiresAt) : zh ? '长期有效' : 'Never'}</td>
                        <td data-label={t.common.actions} className="py-2.5 text-right whitespace-nowrap">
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
                                await api.deleteTeamInvite(inv.id);
                                load();
                              }}
                              className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ); })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'settings' && (
        <div className="space-y-5">
          <form onSubmit={handleSaveSSO} className="kb-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">{t.scale.ssoTitle}</h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {zh ? '可选配置。接入后成员可在登录页使用企业账号一键登录，无需单独记密码。' : 'Optional. Let members sign in with corporate identity providers.'}
                </p>
              </div>
              <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${ssoCfg.enabled && ssoCfg.provider !== 'disabled' ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'}`}>
                {ssoCfg.enabled && ssoCfg.provider !== 'disabled' ? t.common.enabled : t.common.disabled}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="kb-label">{lang === 'zh' ? '登录方式' : 'Identity Provider'}</label>
                <select
                  value={ssoCfg.enabled ? ssoCfg.provider : 'disabled'}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSsoCfg({ ...ssoCfg, provider: next, enabled: next !== 'disabled' });
                  }}
                  className="kb-input"
                >
                  <option value="disabled">{lang === 'zh' ? '不启用企业单点登录' : 'Disabled'}</option>
                  <option value="feishu">{zh ? '飞书' : 'Feishu / Lark'}</option>
                  <option value="dingtalk">{zh ? '钉钉' : 'DingTalk'}</option>
                  <option value="wecom">{zh ? '企业微信' : 'WeCom'}</option>
                  <option value="oidc">{zh ? '通用 OIDC（Keycloak / Okta / GitLab）' : 'Generic OIDC (Keycloak / Okta / GitLab)'}</option>
                </select>
              </div>
              {ssoCfg.enabled && ssoCfg.provider !== 'disabled' && (
                <>
                  <div>
                    <label className="kb-label">{lang === 'zh' ? '认证地址 (Issuer / Auth URL)' : 'Issuer / Auth URL'}</label>
                    <input
                      value={ssoCfg.issuerUrl || ''}
                      onChange={(e) => setSsoCfg({ ...ssoCfg, issuerUrl: e.target.value })}
                      placeholder="https://open.feishu.cn/open-apis/authen/v1"
                      className="kb-input kb-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{lang === 'zh' ? '应用 ID (Client ID / App ID)' : 'Client ID / App ID'}</label>
                    <input
                      value={ssoCfg.clientId || ''}
                      onChange={(e) => setSsoCfg({ ...ssoCfg, clientId: e.target.value })}
                      className="kb-input kb-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="kb-label">
                      {lang === 'zh' ? '应用密钥 (Client Secret)' : 'Client Secret'}{' '}
                      {ssoCfg.hasSecret ? (lang === 'zh' ? '(已保存)' : '(Saved)') : ''}
                    </label>
                    <input
                      type="password"
                      value={ssoSecretInput}
                      onChange={(e) => setSsoSecretInput(e.target.value)}
                      placeholder={lang === 'zh' ? '留空则保持当前密钥不变' : 'Leave blank to keep existing secret'}
                      className="kb-input"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{lang === 'zh' ? '新成员默认归属团队' : 'Default Team'}</label>
                    <select
                      value={ssoCfg.defaultTeamId || 'default'}
                      onChange={(e) => setSsoCfg({ ...ssoCfg, defaultTeamId: e.target.value })}
                      className="kb-input"
                    >
                      {teams.map((tm) => (
                        <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>
                      ))}
                    </select>
                  </div>
                </>
              )}
              <div className="flex items-end">
                <button type="submit" disabled={saving} className="kb-btn-primary w-full">
                  {zh ? '保存单点登录设置' : 'Save SSO settings'}
                </button>
              </div>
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
            {csvResult && <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/10 p-2.5 rounded-xl">{csvResult}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowCsvModal(false)} className="kb-btn-secondary">{t.common.close}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.scale.importCsv}</button>
            </div>
          </form>
        </div>
      )}

      {/* Create Space Template Modal */}
      {showTplModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleCreateTemplate} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl max-h-[90vh] overflow-y-auto p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.scale.newTemplate}</h3>
              <button type="button" onClick={() => setShowTplModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 p-2 rounded-xl">{errMsg}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{lang === 'zh' ? '模板名称 *' : 'Template Name *'}</label>
                <input required placeholder={zh ? '产品原型环境' : 'Product prototype'} value={tplForm.name} onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })} className="kb-input" />
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '目标集群 *' : 'Target Cluster *'}</label>
                <select required value={tplForm.clusterId} onChange={(e) => setTplForm({ ...tplForm, clusterId: e.target.value })} className="kb-input">
                  {!templateCluster && (
                    <option value="">{templateClusters.length
                      ? (zh ? '请选择集群' : 'Select a cluster')
                      : (zh ? '暂无非生产集群' : 'No non-production clusters available')}</option>
                  )}
                  {templateClusters.map((c) => <option key={c.id} value={c.id}>{c.name} ({envLabel(c.env)})</option>)}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{lang === 'zh' ? '默认绑定镜像仓库' : 'Default Container Registry'}</label>
                <select value={tplForm.registryId} onChange={(e) => setTplForm({ ...tplForm, registryId: e.target.value })} className="kb-input">
                  <option value="">{lang === 'zh' ? '暂不绑定' : 'None'}</option>
                  {registries.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.url})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '每日自动休眠 (HH:MM)' : 'Daily Auto-Sleep (HH:MM)'}</label>
                <input
                  value={tplForm.autoSleepSchedule}
                  onChange={(e) => setTplForm({ ...tplForm, autoSleepSchedule: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="22:00"
                />
              </div>
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? '模板说明' : 'Description'}</label>
              <input value={tplForm.description} onChange={(e) => setTplForm({ ...tplForm, description: e.target.value })} className="kb-input" />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="kb-label">{lang === 'zh' ? 'CPU 配额' : 'CPU Limit'}</label>
                <input value={tplForm.cpuLimit} onChange={(e) => setTplForm({ ...tplForm, cpuLimit: e.target.value })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '内存配额' : 'Memory Limit'}</label>
                <input value={tplForm.memoryLimit} onChange={(e) => setTplForm({ ...tplForm, memoryLimit: e.target.value })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '存储上限' : 'Storage Limit'}</label>
                <input value={tplForm.storageLimit} onChange={(e) => setTplForm({ ...tplForm, storageLimit: e.target.value })} className="kb-input kb-mono" />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="kb-label">{lang === 'zh' ? '有效期 (天)' : 'TTL (Days)'}</label>
                <input type="number" min={1} value={tplForm.ttlDays} onChange={(e) => setTplForm({ ...tplForm, ttlDays: Number(e.target.value) })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '每人活跃上限' : 'Max / Member'}</label>
                <input type="number" min={1} value={tplForm.maxActivePerMember} onChange={(e) => setTplForm({ ...tplForm, maxActivePerMember: Number(e.target.value) })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '授权预设（AI 默认权限）' : 'Token Preset'}</label>
                <select value={tplForm.defaultPreset} onChange={(e) => setTplForm({ ...tplForm, defaultPreset: e.target.value })} className="kb-input">
                  <option value="deploy">{t.teams.presetDeploy}</option>
                  <option value="edit">{t.teams.presetEdit}</option>
                  <option value="readonly">{t.teams.presetReadonly}</option>
                </select>
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh
                ? '说明：模板默认面向全部团队开放；推荐选「应用部署」（AI 可部署与排查，但不能进容器敲命令）；若需要让 AI 进容器调试，选「开发调试」。自动休眠到点后会暂停实例，次日可在空间页一键恢复。'
                : 'Templates created by admins are available to all teams. Use Controlled Deploy for safe AI deploys, or Developer Full if pod exec is needed.'}
            </p>
            <div className="p-3 rounded-xl bg-slate-50/80 dark:bg-zinc-800/60 border border-slate-200/70 dark:border-white/10 space-y-2">
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-200">
                {lang === 'zh' ? 'AI 安全护栏（4 项默认拦截规则）' : 'Default Security Guardrails'}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-700 dark:text-zinc-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={tplForm.blockDirectPvc} onChange={(e) => setTplForm({ ...tplForm, blockDirectPvc: e.target.checked })} />
                  <span>{lang === 'zh' ? '禁止直建数据盘（PVC，须走审批）' : 'Block Direct PVC'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={tplForm.blockDirectExposure} onChange={(e) => setTplForm({ ...tplForm, blockDirectExposure: e.target.checked })} />
                  <span>{lang === 'zh' ? '禁止直接暴露公网入口（须走申请）' : 'Block Direct Exposure'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={tplForm.blockHostPath} onChange={(e) => setTplForm({ ...tplForm, blockHostPath: e.target.checked })} />
                  <span>{lang === 'zh' ? '禁止挂载宿主机目录（hostPath）' : 'Block hostPath'}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={tplForm.blockStatefulDelete} onChange={(e) => setTplForm({ ...tplForm, blockStatefulDelete: e.target.checked })} />
                  <span>{lang === 'zh' ? '禁止删除数据盘或数据库（PVC / StatefulSet）' : 'Block Stateful Delete'}</span>
                </label>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowTplModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving || loading || !templateCluster} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
        </div>
      )}

      {/* Create Team Invite Modal */}
      {showInvModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleCreateInvite} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.scale.newInvite}</h3>
              <button type="button" onClick={() => setShowInvModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="kb-label">{t.common.team}</label>
              <select value={invForm.teamId} onChange={(e) => setInvForm({ ...invForm, teamId: e.target.value })} className="kb-input">
                {teams.map((tm) => <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>)}
              </select>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="kb-label">{lang === 'zh' ? '邀请加入后的角色' : 'Role'}</label>
                <select value={invForm.role} onChange={(e) => setInvForm({ ...invForm, role: e.target.value })} className="kb-input">
                  <option value="dev">{roleLabel('dev')}</option>
                  <option value="qa">{roleLabel('qa')}</option>
                  <option value="pm">{roleLabel('pm')}</option>
                </select>
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '最大使用次数' : 'Max Uses'}</label>
                <input type="number" min={1} value={invForm.maxUses} onChange={(e) => setInvForm({ ...invForm, maxUses: Number(e.target.value) })} className="kb-input" />
              </div>
              <div>
                <label className="kb-label">{lang === 'zh' ? '有效天数' : 'Valid Days'}</label>
                <input type="number" min={1} value={invForm.expiresInDays} onChange={(e) => setInvForm({ ...invForm, expiresInDays: Number(e.target.value) })} className="kb-input" />
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh ? '自助邀请仅用于加入普通研发 / 测试 / 产品成员；如需委派团队负责人或运维管理员，请在「成员管理」中直接添加。' : 'Self-service invites onboard dev, QA, or PM members. Add leads or ops directly under Members.'}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowInvModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
        </div>
      )}

      {/* Team Modal */}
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
                <input value={teamForm.approverName} onChange={(e) => setTeamForm({ ...teamForm, approverName: e.target.value })} className="kb-input" placeholder={zh ? '例如：张工（平台管理员）' : 'Admin'} />
              </div>
              <div>
                <label className="kb-label">{t.teams.approverContact}</label>
                <input value={teamForm.approverContact} onChange={(e) => setTeamForm({ ...teamForm, approverContact: e.target.value })} className="kb-input" placeholder={t.teams.approverContactPh} />
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
              {zh ? '提示：审批联系人仅用于待审批时告知开发者联系谁；实际点击批准的权限由成员角色（管理员 / 运维 / 团队负责人）控制。' : 'Note: approver contact is displayed to developers when requests wait for review. Actual approval rights depend on member roles.'}
            </p>
            <div className="pt-1 border-t border-slate-100 dark:border-white/10 space-y-2.5">
              <div className="text-xs font-medium text-slate-600 dark:text-zinc-300">
                {zh ? '团队资源配额上限' : 'Team Resource Quota Limits'}
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="kb-label">{zh ? 'CPU 上限（核）' : t.spaces.fieldQuotaCpu}</label>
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
                  <label className="kb-label">{zh ? '实例数上限（Pod）' : t.spaces.fieldQuotaPods}</label>
                  <input type="number" min={0} value={teamForm.maxPods} onChange={(e) => setTeamForm({ ...teamForm, maxPods: Number(e.target.value) || 0 })} className="kb-input kb-mono" placeholder="100" />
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
                <label className="kb-label">{lang === 'zh' ? '角色' : 'Role'}</label>
                <select value={memForm.role} onChange={(e) => setMemForm({ ...memForm, role: e.target.value })} className="kb-input">
                  <option value="dev">{roleLabel('dev')}</option>
                  <option value="pm">{roleLabel('pm')}</option>
                  <option value="qa">{roleLabel('qa')}</option>
                  <option value="lead">{roleLabel('lead')}</option>
                  <option value="ops">{roleLabel('ops')}</option>
                  <option value="admin">{roleLabel('admin')}</option>
                </select>
              </div>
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
                  onChange={e => {
                    const next = activeMembers.find(m => m.id === e.target.value);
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
                  {activeMembers.map(m => (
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
                  onChange={e => {
                    const next = teamSpaces.find(sp => sp.id === e.target.value);
                    setIssueForm({
                      ...issueForm,
                      spaceId: next?.id || '',
                      permissions: next && isProduction(next) ? { ...PRESETS.readonly } : issueForm.permissions,
                    });
                  }}
                  className="kb-input"
                >
                  <option value="">{issueMember && !teamSpaces.length
                    ? (zh ? '该团队暂无空间' : 'No spaces in this team')
                    : (zh ? '请选择空间' : 'Select a space')}</option>
                  {teamSpaces.map(sp => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name}{isProduction(sp) && (zh ? ' · 生产目标（只读）' : ' · Production (read-only)')}
                      {' '}({sp.clusterName || sp.clusterId} · {zh ? '集群环境' : 'Cluster environment'} {envLabel(sp.clusterEnv)} / ns/{sp.namespace})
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
                <select
                  value={issueForm.expiresInDays}
                  onChange={(e) => setIssueForm({ ...issueForm, expiresInDays: Number(e.target.value) })}
                  className="kb-input kb-mono"
                >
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
