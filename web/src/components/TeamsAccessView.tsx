import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PaginationBar } from './ui/PaginationBar';
import {
  ArrowLeft,
  Ban,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  KeyRound,
  Layers,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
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
  AIKitSummary,
  api,
  GovernanceSpace,
  IssueTokenResponse,
  KubeconfigToken,
  Member,
  Permissions,
  RegistryConfig,
  SSOConfig,
  Space,
  Team,
  TeamInvite,
  TeamMembership,
} from '../api';
import { useI18n } from '../i18n';
import { formatRoleLabel, normalizeRole, ROLE_OPTIONS, roleDescription } from '../roles';
import { formatEnvLabel } from '../envLabel';
import { isProduction } from './ProductionReview';
import { copyToClipboard, formatTime } from '../utils';
import { AccessPackIssuedModal, TeamAIKitTab } from './TeamAIKitTab';
import { formatAIKitSummary } from './workbench';
import { teamMembershipRoleOptions } from './teamPortalSpacesHelpers';

interface Props {
  isGlobalAdmin?: boolean;
  currentTeamId?: string;
  managedTeamIds?: string[];
  registries?: RegistryConfig[];
  initialTab?: 'teams' | 'invites' | 'members' | 'access' | 'aikit' | 'settings';
  initialAikitTeamId?: string;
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

function memberMemberships(m: Member): TeamMembership[] {
  if (m.memberships && m.memberships.length > 0) return m.memberships;
  if (m.teamId) return [{ teamId: m.teamId, teamName: m.teamName, role: m.role === 'admin' || m.role === 'ops' ? 'lead' : (m.role || 'dev') }];
  return [];
}

function memberHasTeam(m: Member, teamId: string): boolean {
  if (!teamId) return false;
  if (m.role === 'admin' || m.role === 'ops') return true;
  return memberMemberships(m).some((tm) => tm.teamId === teamId);
}

function memberRoleInTeam(m: Member, teamId: string): string {
  if (!teamId) return '';
  if (m.role === 'admin' || m.role === 'ops') return m.role;
  const hit = memberMemberships(m).find((tm) => tm.teamId === teamId);
  return hit ? hit.role : '';
}

function formatBytesGiShort(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0Gi';
  const gi = bytes / (1024 * 1024 * 1024);
  if (gi >= 0.1) return `${fmtNum(gi)}Gi`;
  const mi = Math.round(bytes / (1024 * 1024));
  return `${mi}Mi`;
}

function formatCpuMilliShort(milli?: number | null, zh?: boolean): string {
  if (!milli || milli <= 0) return zh ? '0 核' : '0c';
  if (milli >= 1000) return `${fmtNum(milli / 1000)}${zh ? ' 核' : 'c'}`;
  return `${Math.round(milli)}m`;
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
  managedTeamIds,
  initialTab,
  initialAikitTeamId,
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
  const [aikitTeamId, setAikitTeamId] = useState<string | null>(initialTab === 'aikit' && initialAikitTeamId ? initialAikitTeamId : null);
  const [aiKitSummaries, setAiKitSummaries] = useState<Record<string, AIKitSummary> | undefined | null>(undefined);
  const [teamSearch, setTeamSearch] = useState('');
  const [teamPage, setTeamPage] = useState(1);
  const [memberPage, setMemberPage] = useState(1);
  const [memberSearch, setMemberSearch] = useState('');
  const [debouncedMemberSearch, setDebouncedMemberSearch] = useState('');
  const [pagedMembers, setPagedMembers] = useState<Member[] | null>(null);
  const [membersServerTotal, setMembersServerTotal] = useState<number | null>(null);
  const [membersPageLoading, setMembersPageLoading] = useState(false);
  const [membersPageError, setMembersPageError] = useState(false);
  const [memberReloadTick, setMemberReloadTick] = useState(0);
  const [tokenPage, setTokenPage] = useState(1);
  const LIST_PAGE_SIZE = 50;
  const loadSeqRef = useRef(0);
  const memberLoadSeqRef = useRef(0);
  const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
  const [memberTeamFilter, setMemberTeamFilter] = useState('');
  const [teams, setTeams] = useState<Team[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [govSpaces, setGovSpaces] = useState<GovernanceSpace[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [showAddExistingModal, setShowAddExistingModal] = useState(false);
  const [addExistingForm, setAddExistingForm] = useState({ teamId: '', username: '', role: 'dev' });
  const [ssoCfg, setSsoCfg] = useState<SSOConfig>({ provider: 'disabled', enabled: false, defaultTeamId: 'default', autoCreate: true });
  const [ssoSecretInput, setSsoSecretInput] = useState('');
  const [ssoClearSecret, setSsoClearSecret] = useState(false);
  const [ssoErrMsg, setSsoErrMsg] = useState('');
  const [loading, setLoading] = useState(true);

  // Secondary modals (formerly cluttered top-level tabs)
  const [showInvitesModal, setShowInvitesModal] = useState(initialTab === 'invites');
  const [showSSOModal, setShowSSOModal] = useState(initialTab === 'settings' && isGlobalAdmin);
  const [invForm, setInvForm] = useState<{
    teamId: string;
    role: string;
    spaceIds: string[];
    grantPreset: 'readonly' | 'deploy' | 'edit';
    grantTtlDays: number;
    maxUses: number;
    expiresInDays: number;
  }>({
    teamId: 'default',
    role: 'dev',
    spaceIds: [],
    grantPreset: 'deploy',
    grantTtlDays: 30,
    maxUses: 50,
    expiresInDays: 14,
  });
  const [copiedInvId, setCopiedInvId] = useState('');

  // CSV Import Modal
  const [showCsvModal, setShowCsvModal] = useState(false);
  const [csvText, setCsvText] = useState('username,displayName,team,role\nalice,张敏,default,dev\nbob,李涛,default,dev');
  const [csvTeamId, setCsvTeamId] = useState('default');
  const [csvResult, setCsvResult] = useState('');
  const [csvIsError, setCsvIsError] = useState(false);

  // Team modal
  const [showTeamModal, setShowTeamModal] = useState(false);
  const [showTeamBudgetFields, setShowTeamBudgetFields] = useState(false);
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

  // Member modal (create & edit with multi-team memberships)
  const [showMemberModal, setShowMemberModal] = useState(false);
  const [editMemberId, setEditMemberId] = useState<string | null>(null);
  const [memForm, setMemForm] = useState<{
    username: string;
    displayName: string;
    platformRole: 'member' | 'admin' | 'ops';
    memberships: TeamMembership[];
    canLogin: boolean;
    password: string;
  }>({
    username: '',
    displayName: '',
    platformRole: 'member',
    memberships: [{ teamId: 'default', role: 'dev' }],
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

  const effectiveManagedIds = isGlobalAdmin
    ? teams.map((tm) => tm.id)
    : managedTeamIds && managedTeamIds.length > 0
      ? managedTeamIds
      : currentTeamId
        ? [currentTeamId]
        : [];
  const managedTeams = isGlobalAdmin ? teams : teams.filter((tm) => effectiveManagedIds.includes(tm.id));

  const activeMembers = members.filter((m) => !m.disabled && (m.role === 'admin' || m.role === 'ops' || memberMemberships(m).length > 0));
  const approverCandidates = [...activeMembers].sort((a, b) => {
    const rank = (r: string) => (r === 'admin' ? 0 : r === 'ops' ? 1 : r === 'lead' ? 2 : 3);
    return rank(a.role) - rank(b.role) || (a.displayName || a.username).localeCompare(b.displayName || b.username);
  });
  const issueMember = activeMembers.find((m) => m.id === issueForm.memberId);
  const teamSpaces = issueMember
    ? spaces.filter((sp) => memberHasTeam(issueMember, sp.teamId) && (isGlobalAdmin || effectiveManagedIds.includes(sp.teamId)))
    : [];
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
    const seq = ++loadSeqRef.current;
    setMemberReloadTick((n) => n + 1);
    setLoading(true);
    try {
      const [tm, mb, sp, tk, invs, gov, kitSums] = await Promise.all([
        api.listTeams(),
        api.listMembers().catch(() => ({ items: [] as Member[] })),
        api.listSpaces(),
        api.listTokens(),
        api.listTeamInvites().catch(() => ({ items: [] })),
        api.governance().catch(() => null),
        api.listTeamAIKitSummaries().catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;
      setTeams(tm.items || []);
      setMembers(mb.items || []);
      setSpaces(sp.items || []);
      setTokens(tk.items || []);
      setInvites(invs.items || []);
      setGovSpaces(gov?.spaces || []);
      setAiKitSummaries(kitSums ? (kitSums.items || {}) : null);
      if (isGlobalAdmin) {
        api.getSSOConfig().then((cfg) => { if (seq === loadSeqRef.current) setSsoCfg(cfg); }).catch(() => {});
      }
    } catch {
      if (seq === loadSeqRef.current) setAiKitSummaries((prev) => prev ?? null);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (teams.length > 0 && !teams.some((tm) => tm.id === invForm.teamId)) {
      setInvForm((prev) => ({ ...prev, teamId: teams[0].id, spaceIds: [] }));
    }
  }, [teams, invForm.teamId]);

  useEffect(() => {
    if (initialTab === 'aikit' && initialAikitTeamId) {
      setTab('teams');
      setAikitTeamId(initialAikitTeamId);
      return;
    }
    setTab(resolveTab(initialTab));
    setAikitTeamId(null);
    if (initialTab === 'invites') setShowInvitesModal(true);
    if (initialTab === 'settings') setShowSSOModal(true);
  }, [initialTab, initialAikitTeamId]);

  const openTeamAIKit = (teamId: string) => {
    setAikitTeamId(teamId);
    setTab('teams');
    window.location.hash = `#/teams/aikit?team=${encodeURIComponent(teamId)}`;
  };

  const closeTeamAIKit = () => {
    setAikitTeamId(null);
    setTab('teams');
    window.location.hash = '#/teams';
  };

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
    setShowTeamBudgetFields(false);
    setApproverMode(defaultApprover ? 'member' : 'custom');
    setApproverMemberId(defaultApprover?.id || '');
    setTeamForm({
      name: '',
      description: '',
      approverName: defaultApprover ? (defaultApprover.displayName || defaultApprover.username) : '',
      approverContact: '',
      cpuLimit: '',
      memoryLimit: '',
      storageLimit: '',
      maxPods: 0,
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
    const hasBudget = Boolean(
      tm.quota?.cpuLimit || tm.quota?.memoryLimit || tm.quota?.storageLimit || tm.quota?.maxPods || tm.quota?.maxSpaces
    );
    setShowTeamBudgetFields(hasBudget);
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
      const cleanMemberships = memForm.memberships.filter((ms) => ms.teamId);
      const isPlatform = isGlobalAdmin && (memForm.platformRole === 'admin' || memForm.platformRole === 'ops');
      if (!isPlatform && cleanMemberships.length === 0) {
        setErrMsg(zh ? '请至少为成员分配一个所属团队。' : 'Assign at least one team to this member.');
        setSaving(false);
        return;
      }
      const primaryTeamId = cleanMemberships[0]?.teamId || managedTeams[0]?.id || teams[0]?.id || 'default';
      const derivedRole = isPlatform
        ? memForm.platformRole
        : cleanMemberships.some((ms) => ms.role === 'lead')
          ? 'lead'
          : cleanMemberships[0]?.role || 'dev';

      if (editMemberId) {
        await api.updateMember(editMemberId, {
          displayName: memForm.displayName || memForm.username,
          teamId: primaryTeamId,
          role: derivedRole,
          memberships: cleanMemberships,
          canLogin: memForm.canLogin,
          password: memForm.canLogin && memForm.password ? memForm.password : undefined,
        });
      } else {
        await api.createMember({
          username: memForm.username,
          displayName: memForm.displayName || memForm.username,
          teamId: primaryTeamId,
          role: derivedRole,
          memberships: cleanMemberships,
          canLogin: memForm.canLogin,
          password: memForm.canLogin ? memForm.password : undefined,
        });
      }
      setShowMemberModal(false);
      setEditMemberId(null);
      setMemForm({
        username: '',
        displayName: '',
        platformRole: 'member',
        memberships: [{ teamId: managedTeams[0]?.id || teams[0]?.id || 'default', role: 'dev' }],
        canLogin: false,
        password: '',
      });
      await load();
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleAddExistingToTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addExistingForm.teamId || !addExistingForm.username.trim()) return;
    setSaving(true);
    setErrMsg('');
    try {
      await api.addTeamMember(addExistingForm.teamId, {
        username: addExistingForm.username.trim(),
        role: addExistingForm.role,
      });
      setShowAddExistingModal(false);
      setAddExistingForm({ teamId: managedTeams[0]?.id || '', username: '', role: 'dev' });
      await load();
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const openIssueModal = (requestedSpaceId?: string, requestedMemberId?: string) => {
    const requested = requestedSpaceId ? spacesById.get(requestedSpaceId) : undefined;
    const candidates = activeMembers.filter((m) =>
      requestedSpaceId
        ? requested && memberHasTeam(m, requested.teamId)
        : spaces.some((sp) => memberHasTeam(m, sp.teamId) && (isGlobalAdmin || effectiveManagedIds.includes(sp.teamId)))
    );
    const member = requestedMemberId
      ? activeMembers.find((m) => m.id === requestedMemberId)
      : candidates.find((m) => m.username !== 'admin') || candidates[0];
    const memberEligibleSpaces = member
      ? spaces.filter((sp) => memberHasTeam(member, sp.teamId) && (isGlobalAdmin || effectiveManagedIds.includes(sp.teamId)))
      : [];
    const target = requestedSpaceId
      ? requested
      : memberEligibleSpaces.find((sp) => !isProduction(sp)) || memberEligibleSpaces[0];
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
      await api.createTeamInvite({
        teamId: invForm.teamId,
        role: invForm.role,
        spaceIds: invForm.spaceIds,
        grantPreset: invForm.spaceIds.length > 0 ? invForm.grantPreset : undefined,
        grantTtlDays: invForm.spaceIds.length > 0 ? invForm.grantTtlDays : undefined,
        maxUses: invForm.maxUses,
        expiresInDays: invForm.expiresInDays,
      });
      setInvForm((prev) => ({ ...prev, spaceIds: [] }));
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

  // Pre-index spaces, members, leads, and governance by teamId to eliminate O(T*(M+S+G)) render & filter scans
  const { spacesByTeam, membersByTeam, leadsByTeam, govByTeam, eligibleSpaceTeamIds } = useMemo(() => {
    const sByT = new Map<string, Space[]>();
    const eligT = new Set<string>();
    for (const sp of spaces) {
      const arr = sByT.get(sp.teamId);
      if (arr) arr.push(sp);
      else sByT.set(sp.teamId, [sp]);
      if (isGlobalAdmin || effectiveManagedIds.includes(sp.teamId)) eligT.add(sp.teamId);
    }
    const mByT = new Map<string, Member[]>();
    const lByT = new Map<string, Member[]>();
    for (const m of members) {
      if (m.disabled) continue;
      for (const ms of memberMemberships(m)) {
        const mArr = mByT.get(ms.teamId);
        if (mArr) mArr.push(m);
        else mByT.set(ms.teamId, [m]);
        if (ms.role === 'lead') {
          const lArr = lByT.get(ms.teamId);
          if (lArr) lArr.push(m);
          else lByT.set(ms.teamId, [m]);
        }
      }
    }
    const gByT = new Map<string, Map<string, GovernanceSpace>>();
    for (const g of govSpaces) {
      let inner = gByT.get(g.teamId);
      if (!inner) {
        inner = new Map<string, GovernanceSpace>();
        gByT.set(g.teamId, inner);
      }
      inner.set(g.spaceId, g);
    }
    return { spacesByTeam: sByT, membersByTeam: mByT, leadsByTeam: lByT, govByTeam: gByT, eligibleSpaceTeamIds: eligT };
  }, [spaces, members, govSpaces, isGlobalAdmin, effectiveManagedIds]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedMemberSearch(memberSearch.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [memberSearch]);

  useEffect(() => { setTeamPage(1); }, [teamSearch]);
  useEffect(() => { setMemberPage(1); }, [memberTeamFilter, debouncedMemberSearch]);
  useEffect(() => { setTokenPage(1); }, [showRevokedTokens]);

  useEffect(() => {
    if (tab !== 'members') return;
    const seq = ++memberLoadSeqRef.current;
    setMembersPageLoading(true);
    setMembersPageError(false);
    api
      .listMembers({
        teamId: memberTeamFilter || undefined,
        q: debouncedMemberSearch || undefined,
        limit: LIST_PAGE_SIZE,
        page: memberPage,
      })
      .then((res) => {
        if (seq !== memberLoadSeqRef.current) return;
        const items = res.items || [];
        if (typeof res.total === 'number') {
          setPagedMembers(items);
          setMembersServerTotal(res.total);
        } else {
          setPagedMembers(null);
          setMembersServerTotal(null);
        }
        // Sync full members state after a transient 503 retry so AI Access Grants CTA stays enabled.
        if (members.length === 0 && items.length > 0) {
          if (!memberTeamFilter && !debouncedMemberSearch && (typeof res.total !== 'number' || items.length >= res.total)) {
            setMembers(items);
          } else {
            api
              .listMembers()
              .then((full) => {
                if (full.items && full.items.length > 0) setMembers(full.items);
              })
              .catch(() => {});
          }
        }
      })
      .catch(() => {
        if (seq !== memberLoadSeqRef.current) return;
        setPagedMembers([]);
        setMembersServerTotal(null);
        setMembersPageError(true);
      })
      .finally(() => {
        if (seq === memberLoadSeqRef.current) setMembersPageLoading(false);
      });
  }, [tab, memberTeamFilter, debouncedMemberSearch, memberPage, memberReloadTick]);

  // Recover full member list if user switches directly to AI Access Grants after a transient members 503.
  useEffect(() => {
    if (tab !== 'access' || loading || members.length > 0) return;
    let active = true;
    api
      .listMembers()
      .then((res) => {
        if (active && res.items && res.items.length > 0) setMembers(res.items);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [tab, loading, members.length]);
  const activeCount = activeTokens.length;
  const expiredCount = tokens.length - revokedCount - activeCount;

  const tabs = [
    { id: 'teams', label: `${t.teams.tabTeams} (${teams.length})` },
    { id: 'members', label: `${t.teams.tabMembers} (${members.length || membersServerTotal || 0})` },
    { id: 'access', label: `${t.teams.tabAccess} (${activeCount})` },
  ] as const;

  const ssoActive = ssoCfg.enabled && ssoCfg.provider !== 'disabled';

  return (
    <div className="space-y-4 min-w-0 max-w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
          {t.teams.title}
        </h1>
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
                setAikitTeamId(null);
                setTab(tb.id);
                window.location.hash = tb.id === 'teams' ? '#/teams' : '#/teams/' + tb.id;
              }}
            >
              {tb.label}
            </button>
          );
        })}
      </div>

      {/* ================= TAB 1: TEAMS (with per-team Skill & MCP drill-down) ================= */}
      {tab === 'teams' && aikitTeamId ? (() => {
        const activeKitTeam = teams.find((tm) => tm.id === aikitTeamId);
        return (
          <div className="space-y-4">
            <div className="kb-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={closeTeamAIKit}
                  className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-zinc-300 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  {zh ? '返回团队管理' : 'Back to Teams'}
                </button>
                <span className="text-slate-300 dark:text-zinc-700">/</span>
                <span className="font-semibold text-slate-900 dark:text-white truncate">
                  {teamDisplayName(activeKitTeam?.name, aikitTeamId)}
                </span>
                <span className="text-slate-300 dark:text-zinc-700">/</span>
                <span className="text-indigo-600 dark:text-indigo-400 font-medium">
                  {zh ? 'Skill 与 MCP' : 'Skills & MCP'}
                </span>
              </div>
            </div>
            <TeamAIKitTab
              teams={teams}
              managedTeamIds={effectiveManagedIds}
              isGlobalAdmin={isGlobalAdmin}
              initialTeamId={aikitTeamId}
              hideTeamSelector={true}
              onKitChanged={() => {
                api.listTeamAIKitSummaries().then((r) => setAiKitSummaries(r.items || {})).catch(() => setAiKitSummaries(null));
              }}
            />
          </div>
        );
      })() : tab === 'teams' && (() => {
        const q = teamSearch.trim().toLowerCase();
        const filteredTeams = teams.filter((tm) => {
          if (!q) return true;
          const name = teamDisplayName(tm.name, tm.id).toLowerCase();
          const desc = (teamDisplayDesc(tm.description) || '').toLowerCase();
          const appr = (tm.approverName || '').toLowerCase();
          const leads = (leadsByTeam.get(tm.id) || [])
            .map((m) => `${m.displayName || ''} ${m.username}`.toLowerCase())
            .join(' ');
          return name.includes(q) || desc.includes(q) || appr.includes(q) || leads.includes(q);
        });

        const activeGrantsByTeam = new Map<string, number>();
        const spaceTeamLookup = new Map(spaces.map((sp) => [sp.id, sp.teamId]));
        for (const tk of activeTokens) {
          const tid = tk.spaceId ? spaceTeamLookup.get(tk.spaceId) : undefined;
          if (tid) activeGrantsByTeam.set(tid, (activeGrantsByTeam.get(tid) || 0) + 1);
        }

        const goTeamMembers = (teamId: string) => {
          setMemberTeamFilter(teamId);
          setTab('members');
          window.location.hash = '#/teams/members';
        };

        return (
          <div className="space-y-3">
            {/* Compact Toolbar */}
            <div className="kb-card px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
              <div className="relative w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={teamSearch}
                  onChange={(e) => setTeamSearch(e.target.value)}
                  placeholder={zh ? '搜团队名、负责人或说明…' : 'Filter teams or leads…'}
                  className="kb-input !pl-8 !py-1 text-xs"
                />
              </div>
              {isGlobalAdmin && (
                <button type="button" onClick={openCreateTeam} className="kb-btn-primary text-xs py-1.5 px-3 cursor-pointer">
                  <Plus className="w-3.5 h-3.5" />
                  {t.teams.createTeam}
                </button>
              )}
            </div>

            {filteredTeams.length === 0 ? (
              <div className="kb-card p-8 text-center text-xs text-slate-500 dark:text-zinc-400">
                {loading
                  ? t.common.loading
                  : q
                    ? zh
                      ? '没有匹配的团队，请调整筛选条件。'
                      : 'No matching teams.'
                    : zh
                      ? '还没有团队。请先创建团队并选择审批联系人。'
                      : 'Create a team and pick an approver contact to get started.'}
              </div>
            ) : (
              <section className="kb-card overflow-hidden">
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[11px] font-medium text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
                      <th className="py-2.5 pl-3.5 pr-1.5 whitespace-nowrap">{zh ? '团队' : 'Team'}</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap hidden sm:table-cell">{zh ? '团队管理员' : 'Team Admin'}</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap hidden md:table-cell">{zh ? '审批联系人' : 'Approver'}</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap hidden lg:table-cell">{zh ? '规模与 AI 授权' : 'Scale & AI'}</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">{zh ? 'AI 能力包' : 'AI Kit'}</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap hidden sm:table-cell" title={zh ? '下属项目空间配额总和 ÷ 团队总预算（留空表示不限）' : 'Sum of space quotas ÷ team budget cap (optional)'}>
                        {zh ? '团队预算' : 'Budget'}
                      </th>
                      <th className="py-2.5 pl-1.5 pr-3.5 text-right whitespace-nowrap">{t.common.actions}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {filteredTeams
                      .slice(
                        (Math.min(teamPage, Math.max(1, Math.ceil(filteredTeams.length / LIST_PAGE_SIZE))) - 1) * LIST_PAGE_SIZE,
                        Math.min(teamPage, Math.max(1, Math.ceil(filteredTeams.length / LIST_PAGE_SIZE))) * LIST_PAGE_SIZE
                      )
                      .map((tm) => {
                      const tmSpaces = spacesByTeam.get(tm.id) || [];
                      const tmMembers = membersByTeam.get(tm.id) || [];
                      const tmLeads = leadsByTeam.get(tm.id) || [];
                      const tmGrants = activeGrantsByTeam.get(tm.id) || 0;

                      const usedCPU = tmSpaces.reduce((sum, sp) => sum + parseCpuCores(sp.quota?.cpuLimit), 0);
                      const usedMem = tmSpaces.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.memoryLimit), 0);
                      const usedStorage = tmSpaces.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.storageLimit), 0);
                      const usedPods = tmSpaces.reduce((sum, sp) => sum + (sp.quota?.maxPods || 0), 0);

                      const tmGovBySpace = govByTeam.get(tm.id) || new Map<string, GovernanceSpace>();
                      const liveCpuMilli = Array.from(tmGovBySpace.values()).reduce((sum, g) => sum + (g.usage.cpuRequestMilli || 0), 0);
                      const liveMemBytes = Array.from(tmGovBySpace.values()).reduce((sum, g) => sum + (g.usage.memRequestBytes || 0), 0);
                      const livePvcBytes = Array.from(tmGovBySpace.values()).reduce((sum, g) => sum + (g.usage.pvcRequestBytes || 0), 0);
                      const livePods = Array.from(tmGovBySpace.values()).reduce((sum, g) => sum + (g.usage.podCount || 0), 0);
                      const hasLiveData = tmGovBySpace.size > 0;
                      const isManagedHere = isGlobalAdmin || effectiveManagedIds.includes(tm.id);

                      const limCPU = parseCpuCores(tm.quota?.cpuLimit);
                      const limMem = parseBytesGi(tm.quota?.memoryLimit);
                      const limStorage = parseBytesGi(tm.quota?.storageLimit);
                      const limPods = tm.quota?.maxPods || 0;
                      const limSpaces = tm.quota?.maxSpaces || 0;
                      const hasAnyBudget = limCPU > 0 || limMem > 0 || limStorage > 0 || limPods > 0 || limSpaces > 0;

                      // Compute single highest-pressure quota dimension for crisp 1-column budget gauge
                      const dims: Array<{ label: string; pct: number; text: string }> = [];
                      if (limCPU > 0) dims.push({ label: 'CPU', pct: Math.round((usedCPU / limCPU) * 100), text: `CPU ${fmtNum(usedCPU)}/${fmtNum(limCPU)}c` });
                      if (limMem > 0) dims.push({ label: zh ? '内存' : 'Mem', pct: Math.round((usedMem / limMem) * 100), text: `${zh ? '内存' : 'Mem'} ${fmtNum(usedMem)}/${fmtNum(limMem)}Gi` });
                      if (limStorage > 0) dims.push({ label: zh ? '存储' : 'Storage', pct: Math.round((usedStorage / limStorage) * 100), text: `${zh ? '存储' : 'Disk'} ${fmtNum(usedStorage)}/${fmtNum(limStorage)}Gi` });
                      if (limPods > 0) dims.push({ label: 'Pod', pct: Math.round((usedPods / limPods) * 100), text: `Pod ${usedPods}/${limPods}` });
                      if (limSpaces > 0) dims.push({ label: zh ? '空间' : 'Spaces', pct: Math.round((tmSpaces.length / limSpaces) * 100), text: `${zh ? '空间' : 'Spaces'} ${tmSpaces.length}/${limSpaces}` });
                      dims.sort((a, b) => b.pct - a.pct);
                      const topDim = dims[0];
                      const peakPct = topDim ? topDim.pct : null;
                      const peakBarColor =
                        peakPct === null
                          ? 'bg-slate-200 dark:bg-zinc-700'
                          : peakPct >= 95
                            ? 'bg-rose-500'
                            : peakPct >= 80
                              ? 'bg-amber-500'
                              : 'bg-indigo-500';
                      const peakTextCls =
                        peakPct !== null && peakPct >= 95
                          ? 'text-rose-600 dark:text-rose-400 font-semibold'
                          : peakPct !== null && peakPct >= 80
                            ? 'text-amber-700 dark:text-amber-300 font-semibold'
                            : 'text-slate-700 dark:text-zinc-200 font-medium';
                      const budgetSummary =
                        peakPct === null
                          ? zh ? '未设上限' : 'No cap'
                          : peakPct === 0
                            ? [limCPU > 0 ? `${fmtNum(limCPU)}c` : '', limMem > 0 ? `${fmtNum(limMem)}Gi` : ''].filter(Boolean).join('/') || (zh ? '已配额' : 'Configured')
                            : topDim.text;

                      const expanded = expandedTeamId === tm.id;
                      const cleanDesc = teamDisplayDesc(tm.description);
                      const apprText = approverDisplay(tm.approverName, tm.approverContact);

                      return (
                        <React.Fragment key={tm.id}>
                          <tr
                            onClick={() => setExpandedTeamId(expanded ? null : tm.id)}
                            className={`h-[56px] cursor-pointer transition-colors ${
                              expanded
                                ? 'bg-indigo-50/40 dark:bg-indigo-500/[0.06]'
                                : 'hover:bg-slate-50/80 dark:hover:bg-white/[0.02]'
                            }`}
                          >
                            {/* 1. Team name + concise 1-line description */}
                            <td className="py-2 pl-3.5 pr-1.5 whitespace-nowrap" title={cleanDesc || undefined}>
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="text-slate-400 dark:text-zinc-500 shrink-0">
                                  {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                </span>
                                <span className="w-6 h-6 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 grid place-items-center shrink-0">
                                  <Users size={13} />
                                </span>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-semibold text-slate-900 dark:text-white">
                                      {teamDisplayName(tm.name, tm.id)}
                                    </span>
                                    {!isGlobalAdmin && (
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                          isManagedHere
                                            ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                                            : 'bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400'
                                        }`}
                                      >
                                        {isManagedHere ? (zh ? '我管理' : 'Lead') : (zh ? '我参与' : 'Member')}
                                      </span>
                                    )}
                                  </div>
                                  {cleanDesc && (
                                    <div className="text-[11px] text-slate-400 dark:text-zinc-500 truncate max-w-[120px]">
                                      {cleanDesc}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>

                            {/* 2. Team admins */}
                            <td className="py-2 px-1.5 whitespace-nowrap hidden sm:table-cell">
                              {!isManagedHere ? (
                                <span className="text-slate-500 dark:text-zinc-400">
                                  {approverNameDisplay(tm.approverName) || '—'}
                                </span>
                              ) : tmLeads.length > 0 ? (
                                <div className="inline-flex items-center gap-1">
                                  {tmLeads.slice(0, 2).map((ld) => (
                                    <span
                                      key={ld.id}
                                      title={`@${ld.username}`}
                                      className="px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-medium text-[11px]"
                                    >
                                      {ld.displayName || `@${ld.username}`}
                                    </span>
                                  ))}
                                  {tmLeads.length > 2 && (
                                    <span className="text-[11px] text-slate-400">+{tmLeads.length - 2}</span>
                                  )}
                                </div>
                              ) : (
                                <span className="inline-flex items-center gap-1.5 text-slate-500 dark:text-zinc-400">
                                  <span>{zh ? '平台代管' : 'Platform admin'}</span>
                                  {isGlobalAdmin && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        goTeamMembers(tm.id);
                                      }}
                                      className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                    >
                                      {zh ? '指定' : 'Assign'}
                                    </button>
                                  )}
                                </span>
                              )}
                            </td>

                            {/* 3. Approver contact */}
                            <td className="py-2 px-1.5 whitespace-nowrap text-slate-600 dark:text-zinc-300 hidden md:table-cell" title={apprText}>
                              <span className="block max-w-[112px] truncate">{apprText}</span>
                            </td>

                            {/* 4. Scale & AI Grants (members clickable -> filtered Members tab) */}
                            <td className="py-2 px-1.5 whitespace-nowrap hidden lg:table-cell" onClick={(e) => e.stopPropagation()}>
                              {isManagedHere ? (
                                <div className="inline-flex items-center gap-1.5 text-[11px]">
                                  <button
                                    type="button"
                                    onClick={() => goTeamMembers(tm.id)}
                                    title={zh ? '查看该团队成员' : 'View team members'}
                                    className="kb-mono min-w-[40px] text-left text-slate-700 dark:text-zinc-200 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline cursor-pointer"
                                  >
                                    {tmMembers.length} {zh ? '成员' : 'mbr'}
                                  </button>
                                  <span className="text-slate-300 dark:text-zinc-700">·</span>
                                  <span className="kb-mono min-w-[52px] text-slate-600 dark:text-zinc-300">
                                    {limSpaces > 0 ? `${tmSpaces.length}/${limSpaces}` : tmSpaces.length} {zh ? '空间' : 'sp'}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setTab('access');
                                      window.location.hash = '#/teams/access';
                                    }}
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-medium kb-mono transition-colors cursor-pointer ${
                                      tmGrants > 0
                                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-500/25'
                                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 hover:text-indigo-600'
                                    }`}
                                  >
                                    <KeyRound size={10} />
                                    {tmGrants} AI
                                  </button>
                                </div>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>

                            {/* 4.5. Team AI Kit (Skills + MCPs bundled into every AI pack) */}
                            <td className="py-2 px-1.5 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                              {(() => {
                                const kitSummary = formatAIKitSummary(aiKitSummaries, tm.id, zh);
                                const isCustom = kitSummary.hasCustom;
                                return isManagedHere ? (
                                  <button
                                    type="button"
                                    onClick={() => openTeamAIKit(tm.id)}
                                    title={zh ? `团队 AI 能力包：${kitSummary.label}（点击配置）` : `Team AI Kit: ${kitSummary.label} (click to configure)`}
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer ${
                                      kitSummary.state === 'error'
                                        ? 'bg-amber-50/80 dark:bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-200/80 dark:border-amber-400/25 hover:border-amber-400'
                                        : isCustom
                                          ? 'bg-indigo-50/90 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/80 dark:border-indigo-400/25 hover:border-indigo-400'
                                          : 'bg-slate-50 dark:bg-white/[0.04] text-slate-600 dark:text-zinc-300 border-slate-200/80 dark:border-white/10 hover:border-indigo-300 hover:text-indigo-600'
                                    }`}
                                  >
                                    <Sparkles size={10} className={isCustom ? 'text-indigo-500' : 'text-slate-400'} />
                                    <span>{kitSummary.label}</span>
                                  </button>
                                ) : (
                                  <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                                    {kitSummary.label}
                                  </span>
                                );
                              })()}
                            </td>

                            {/* 5. Composite Budget Headroom (1 clean column summarizing peak utilization) */}
                            <td
                              className="py-2 px-1.5 whitespace-nowrap hidden sm:table-cell"
                              title={dims.map((d) => `${d.text} (${d.pct}%)`).join(' · ') || undefined}
                            >
                              {isManagedHere ? (
                                peakPct !== null ? (
                                  <div className="inline-flex items-center gap-1.5">
                                    <div className="w-9 h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden shrink-0">
                                      <div
                                        className={`h-full rounded-full ${peakBarColor}`}
                                        style={{ width: `${Math.min(100, Math.max(peakPct, peakPct > 0 ? 6 : 0))}%` }}
                                      />
                                    </div>
                                    <span className={`kb-mono text-[11px] w-7 text-right ${peakTextCls}`}>{peakPct}%</span>
                                    <span className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400">
                                      {budgetSummary}
                                    </span>
                                  </div>
                                ) : (
                                  <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                                    {zh ? '不限预算' : 'Unlimited'}
                                    {usedCPU > 0 || usedMem > 0 ? (
                                      <span className="kb-mono ml-1.5 text-slate-500 dark:text-zinc-400">
                                        · {zh ? '空间配额 ' : ''}{fmtNum(usedCPU)}c/{fmtNum(usedMem)}Gi
                                      </span>
                                    ) : null}
                                  </span>
                                )
                              ) : (
                                <span className="kb-mono text-[11px] text-slate-500">
                                  {limCPU > 0 || limMem > 0 ? `${fmtNum(limCPU)}c/${fmtNum(limMem)}Gi` : '—'}
                                </span>
                              )}
                            </td>

                            {/* 6. Actions */}
                            <td className="py-2 pl-2 pr-3.5 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setExpandedTeamId(expanded ? null : tm.id)}
                                  className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                >
                                  {expanded ? (zh ? '收起' : 'Hide') : (zh ? '详情' : 'Details')}
                                </button>
                                {isGlobalAdmin && (
                                  <>
                                    <span className="text-slate-300 dark:text-zinc-700 select-none">|</span>
                                    <button
                                      type="button"
                                      aria-label={t.common.edit}
                                      onClick={() => openEditTeam(tm)}
                                      className="text-xs font-medium text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                                    >
                                      {t.common.edit}
                                    </button>
                                    {tm.id !== 'default' ? (
                                      <button
                                        type="button"
                                        aria-label={t.common.delete}
                                        title={t.common.delete}
                                        onClick={async () => {
                                          if (confirm(t.common.confirmDelete)) {
                                            try {
                                              await api.deleteTeam(tm.id);
                                              if (expandedTeamId === tm.id) setExpandedTeamId(null);
                                              load();
                                            } catch (err: any) {
                                              alert(err?.message || (zh ? '删除团队失败' : 'Delete team failed'));
                                            }
                                          }
                                        }}
                                        className="w-6 h-6 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    ) : (
                                      <span className="w-6 h-6 inline-block" aria-hidden="true" />
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>

                          {/* Clean inline expandable detail panel */}
                          {expanded && (
                            <tr className="bg-slate-50/75 dark:bg-white/[0.02]">
                              <td colSpan={7} className="px-5 py-4">
                                <div className="space-y-3.5">
                                  {/* Top metadata row: description + approver contact */}
                                  <div className="flex flex-wrap items-center justify-between gap-3 text-xs pb-3 border-b border-slate-200/70 dark:border-white/10">
                                    <div className="text-slate-600 dark:text-zinc-300">
                                      <span className="font-medium text-slate-500 dark:text-zinc-400 mr-1.5">
                                        {zh ? '团队说明：' : 'Description: '}
                                      </span>
                                      {cleanDesc || (zh ? '暂无说明' : 'No description')}
                                    </div>
                                    <div className="flex items-center gap-3 flex-wrap">
                                      {(() => {
                                        const kitSummary = formatAIKitSummary(aiKitSummaries, tm.id, zh);
                                        const isErr = kitSummary.state === 'error';
                                        return (
                                          <button
                                            type="button"
                                            onClick={() => openTeamAIKit(tm.id)}
                                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border cursor-pointer ${
                                              isErr
                                                ? 'bg-amber-50/80 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-200/80 dark:border-amber-400/25 hover:border-amber-400'
                                                : 'bg-emerald-50/80 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 border-emerald-200/70 dark:border-emerald-400/20 hover:border-emerald-400'
                                            }`}
                                          >
                                            <Sparkles className={`w-3.5 h-3.5 ${isErr ? 'text-amber-600 dark:text-amber-300' : 'text-emerald-600 dark:text-emerald-300'}`} />
                                            <span>
                                              {zh ? `AI 能力包：${kitSummary.label}` : `AI Kit: ${kitSummary.label}`}
                                            </span>
                                            <span className={`font-medium ${isErr ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-600 dark:text-emerald-300'}`}>
                                              {zh ? '配置 →' : 'Configure →'}
                                            </span>
                                          </button>
                                        );
                                      })()}
                                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-50/80 dark:bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-200/70 dark:border-indigo-400/20">
                                        <span className="text-indigo-600/80 dark:text-indigo-300/80">{zh ? '审批提醒联系人：' : 'Approver contact: '}</span>
                                        <span className="font-medium">{approverDisplay(tm.approverName, tm.approverContact)}</span>
                                      </span>
                                      {!isManagedHere && (
                                        <a href="#/portal" className="kb-text-link text-xs">
                                          {zh ? '前往「我的工作空间」→' : 'Open My Workspace →'}
                                        </a>
                                      )}
                                    </div>
                                  </div>

                                  {!isManagedHere ? (
                                    <div className="text-xs text-slate-500 dark:text-zinc-400">
                                      {zh
                                        ? '你以普通成员身份参与该团队，不含控制台配额切分管理；如需查看已授权空间或领取接入包，请前往「成员视角 · 我的工作空间」。'
                                        : 'You participate in this team as a member. Open My Workspace to inspect authorized spaces and packs.'}
                                    </div>
                                  ) : (
                                    <>
                                      {/* 5-column horizontal budget breakdown */}
                                      {hasAnyBudget && (
                                        <div className="space-y-1.5">
                                          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                            {zh
                                              ? '团队预算分配进度（下属项目空间硬配额之和 ÷ 团队总预算上限）：'
                                              : 'Team budget allocation (sum of space hard quotas ÷ team budget cap):'}
                                          </div>
                                          <div className="grid grid-cols-2 sm:grid-cols-5 gap-4">
                                            {limSpaces > 0 && <BudgetBar label={zh ? '空间数' : 'Spaces'} used={tmSpaces.length} limit={limSpaces} unit={zh ? ' 个' : ''} />}
                                            {limCPU > 0 && <BudgetBar label="CPU" used={usedCPU} limit={limCPU} unit={zh ? ' 核' : 'c'} />}
                                            {limMem > 0 && <BudgetBar label={zh ? '内存' : 'Memory'} used={usedMem} limit={limMem} unit="Gi" />}
                                            {limStorage > 0 && <BudgetBar label={zh ? '存储' : 'Storage'} used={usedStorage} limit={limStorage} unit="Gi" />}
                                            {limPods > 0 && <BudgetBar label="Pod" used={usedPods} limit={limPods} unit="" />}
                                          </div>
                                        </div>
                                      )}

                                      {/* Per-space quota & live usage sub-table */}
                                      {tmSpaces.length > 0 ? (
                                        <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-white dark:bg-zinc-900/70 overflow-hidden">
                                          <div className="px-3.5 py-2 border-b border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                            <span className="font-semibold text-slate-700 dark:text-zinc-200">
                                              {zh ? `下属项目空间（${tmSpaces.length} 个）` : `Team project spaces (${tmSpaces.length})`}
                                            </span>
                                            {hasLiveData && (
                                              <span className="kb-mono text-slate-500 dark:text-zinc-400">
                                                {zh ? '运行中 Pod 预留合计：' : 'Active Pod requests total: '}
                                                CPU {formatCpuMilliShort(liveCpuMilli, zh)} · {zh ? '内存' : 'Mem'} {formatBytesGiShort(liveMemBytes)} · {zh ? 'PVC 申请' : 'PVC'} {formatBytesGiShort(livePvcBytes)} · {livePods} Pod
                                              </span>
                                            )}
                                          </div>
                                          <table className="w-full text-[11px]">
                                            <thead>
                                              <tr className="text-left text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-white/[0.02] border-b border-slate-100 dark:border-white/10">
                                                <th className="py-1.5 pl-3.5 pr-3 font-medium">{zh ? '项目空间' : 'Space'}</th>
                                                <th className="py-1.5 px-3 font-medium">{zh ? '命名空间' : 'Namespace'}</th>
                                                <th className="py-1.5 px-3 font-medium">{zh ? '空间硬配额上限 (K8s)' : 'Space hard quota'}</th>
                                                <th className="py-1.5 px-3 font-medium">{zh ? '当前运行（Pod 预留）' : 'Running (Pod req)'}</th>
                                                <th className="py-1.5 pl-3 pr-3.5 text-right font-medium">{t.common.actions}</th>
                                              </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                                              {tmSpaces.map((sp) => {
                                                const g = tmGovBySpace.get(sp.id);
                                                return (
                                                  <tr key={sp.id} className="h-[36px] hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                                                    <td className="py-1.5 pl-3.5 pr-3 font-medium text-slate-800 dark:text-zinc-100 whitespace-nowrap">
                                                      {sp.name}
                                                    </td>
                                                    <td className="py-1.5 px-3 kb-mono text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                                                      {sp.namespace}
                                                    </td>
                                                    <td className="py-1.5 px-3 kb-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                                                      {sp.quota?.cpuLimit || '∞'}c / {sp.quota?.memoryLimit || '∞'} / {sp.quota?.storageLimit || '∞'} / {sp.quota?.maxPods || '∞'} Pod
                                                    </td>
                                                    <td className="py-1.5 px-3 kb-mono text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                                                      {g
                                                        ? `${formatCpuMilliShort(g.usage.cpuRequestMilli, zh)} / ${formatBytesGiShort(g.usage.memRequestBytes)} / ${formatBytesGiShort(g.usage.pvcRequestBytes)} / ${g.usage.podCount ?? 0} Pod`
                                                        : '—'}
                                                    </td>
                                                    <td className="py-1.5 pl-3 pr-3.5 text-right whitespace-nowrap">
                                                      <a
                                                        href={`#/spaces/${sp.id}`}
                                                        className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                                                      >
                                                        {zh ? '进入空间 ›' : 'Open ›'}
                                                      </a>
                                                    </td>
                                                  </tr>
                                                );
                                              })}
                                            </tbody>
                                          </table>
                                        </div>
                                      ) : (
                                        <div className="text-xs text-slate-500 dark:text-zinc-400 flex items-center justify-between">
                                          <span>{zh ? '该团队下暂无项目空间。' : 'No spaces in this team yet.'}</span>
                                          <a href="#/spaces" className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                                            {zh ? '前往创建空间 →' : 'Create space →'}
                                          </a>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={teamPage}
                totalItems={filteredTeams.length}
                pageSize={LIST_PAGE_SIZE}
                onPageChange={setTeamPage}
                zh={zh}
              />
              </section>
            )}
          </div>
        );
      })()}

      {/* ================= TAB 2: MEMBERS (invites folded into modal) ================= */}
      {tab === 'members' && (() => {
        const useServerMembers = pagedMembers !== null && membersServerTotal !== null && !membersPageError;
        const fallbackVisibleMembers = members.filter((m) => {
          if (memberTeamFilter && !memberMemberships(m).some((ms) => ms.teamId === memberTeamFilter)) return false;
          if (debouncedMemberSearch) {
            const q = debouncedMemberSearch.toLowerCase();
            return (
              m.username.toLowerCase().includes(q) ||
              (m.displayName || '').toLowerCase().includes(q) ||
              (m.role || '').toLowerCase().includes(q)
            );
          }
          return true;
        });
        const totalMemberCount = useServerMembers ? membersServerTotal : fallbackVisibleMembers.length;
        const visibleMembers = useServerMembers
          ? pagedMembers
          : fallbackVisibleMembers.slice(
              (Math.min(memberPage, Math.max(1, Math.ceil(fallbackVisibleMembers.length / LIST_PAGE_SIZE))) - 1) * LIST_PAGE_SIZE,
              Math.min(memberPage, Math.max(1, Math.ceil(fallbackVisibleMembers.length / LIST_PAGE_SIZE))) * LIST_PAGE_SIZE
            );
        return (
        <div className="kb-card p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-white/10">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-xs font-medium text-slate-600 dark:text-zinc-300">
                {zh ? `共 ${totalMemberCount} 名成员` : `${totalMemberCount} members`}
              </span>
              <div className="relative w-48">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  aria-label={zh ? '搜索成员' : 'Search members'}
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder={zh ? '搜用户名或姓名…' : 'Filter members…'}
                  className="kb-input !pl-8 !py-1 text-xs"
                />
              </div>
              {teams.length > 1 && (
                <div className="w-40">
                  <select
                    aria-label={zh ? '按团队筛选成员' : 'Filter members by team'}
                    value={memberTeamFilter}
                    onChange={(e) => setMemberTeamFilter(e.target.value)}
                    className="kb-input !py-1.5 text-xs"
                  >
                    <option value="">{zh ? '全部团队' : 'All teams'}</option>
                    {teams.map((tm) => (
                      <option key={tm.id} value={tm.id}>
                        {teamDisplayName(tm.name, tm.id)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {memberTeamFilter && (
                <button
                  type="button"
                  onClick={() => setMemberTeamFilter('')}
                  className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  {zh ? '查看全部' : 'Show all'}
                </button>
              )}
            </div>
            <div className="flex items-center flex-wrap gap-2">
              <button
                onClick={() => {
                  setErrMsg('');
                  setInvForm({
                    teamId: memberTeamFilter || teams[0]?.id || 'default',
                    role: 'dev',
                    spaceIds: [],
                    grantPreset: 'deploy',
                    grantTtlDays: 30,
                    maxUses: 50,
                    expiresInDays: 14,
                  });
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
                  setAddExistingForm({ teamId: managedTeams[0]?.id || teams[0]?.id || 'default', username: '', role: 'dev' });
                  setShowAddExistingModal(true);
                }}
                className="kb-btn-secondary text-xs"
              >
                <Users className="w-3.5 h-3.5 text-indigo-500" />
                {zh ? '拉入已有成员' : 'Add existing'}
              </button>
              <button
                onClick={() => {
                  setErrMsg('');
                  setEditMemberId(null);
                  setMemForm({
                    username: '',
                    displayName: '',
                    platformRole: 'member',
                    memberships: [{ teamId: managedTeams[0]?.id || teams[0]?.id || 'default', role: 'dev' }],
                    canLogin: false,
                    password: '',
                  });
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
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '所属团队与角色' : 'Teams & Roles'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? '登录方式' : 'Login'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{zh ? 'AI 授权' : 'AI Grants'}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {membersPageError ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center">
                      <div role="alert" className="space-y-2">
                        <p className="text-rose-700 dark:text-rose-300 font-medium">
                          {zh ? '成员列表读取失败，请重试。' : 'Could not load members. Please retry.'}
                        </p>
                        <button
                          type="button"
                          onClick={() => setMemberReloadTick((n) => n + 1)}
                          className="kb-btn-secondary py-1 px-2.5 text-xs cursor-pointer"
                        >
                          {zh ? '重试' : 'Retry'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ) : visibleMembers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-500 dark:text-zinc-400">
                      {loading || membersPageLoading ? t.common.loading : memberTeamFilter || debouncedMemberSearch ? (zh ? '没有匹配的成员。' : 'No matching members.') : zh ? '还没有成员。可以添加成员，或点击上方「邀请链接」让成员自助加入。' : 'Add a member or use Invite links to onboard your team.'}
                    </td>
                  </tr>
                ) : null}
                {!membersPageError && visibleMembers.map((m) => {
                  const grantCnt = activeByMember.get(m.id) || 0;
                  const msList = memberMemberships(m);
                  const isPlatformRole = m.role === 'admin' || m.role === 'ops';
                  const hasEligibleSpace = msList.some((ms) => eligibleSpaceTeamIds.has(ms.teamId));
                  const isSharedAcrossTeams = msList.length > 1;
                  return (
                    <tr key={m.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                      <td data-label={t.common.member} className="py-3 whitespace-nowrap">
                        <span className="font-semibold text-slate-800 dark:text-zinc-100">{m.displayName}</span>
                        <span className="text-slate-400 dark:text-zinc-500 ml-1.5 kb-mono">@{m.username}</span>
                      </td>
                      <td data-label={zh ? '所属团队与角色' : 'Teams & Roles'} className="py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isPlatformRole && (
                            <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                              {roleLabel(m.role)}
                            </span>
                          )}
                          {msList.map((ms) => (
                            <span
                              key={ms.teamId}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 text-[11px]"
                            >
                              <span>{teamDisplayName(ms.teamName, ms.teamId)}</span>
                              {!isPlatformRole && (
                                <span className={ms.role === 'lead' ? 'text-indigo-600 dark:text-indigo-400 font-semibold' : 'text-slate-400'}>
                                  · {roleLabel(ms.role)}
                                </span>
                              )}
                            </span>
                          ))}
                          {!isPlatformRole && msList.length === 0 && (
                            <span className="text-slate-400">{zh ? '未分配团队' : 'No team'}</span>
                          )}
                        </div>
                      </td>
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
                          {!m.disabled && hasEligibleSpace && (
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
                              ) : (isGlobalAdmin || !isSharedAcrossTeams) ? (
                                <button
                                  onClick={() => handleOffboard(m)}
                                  title={t.scale.offboard}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-lg text-slate-600 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                                >
                                  <UserMinus className="w-3.5 h-3.5" />
                                  {t.scale.offboard}
                                </button>
                              ) : null}
                              <button
                                aria-label={t.common.edit}
                                onClick={() => {
                                  setErrMsg('');
                                  setEditMemberId(m.id);
                                  setMemForm({
                                    username: m.username,
                                    displayName: m.displayName || m.username,
                                    platformRole: m.role === 'admin' || m.role === 'ops' ? m.role : 'member',
                                    memberships: msList.length > 0 ? msList.map((ms) => ({ ...ms })) : [{ teamId: managedTeams[0]?.id || 'default', role: 'dev' }],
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
                                aria-label={!isGlobalAdmin && isSharedAcrossTeams ? (zh ? '移出本团队' : 'Remove from team') : t.common.delete}
                                title={!isGlobalAdmin && isSharedAcrossTeams ? (zh ? '移出本团队（保留其在其他团队的身份）' : 'Remove from your team only') : t.common.delete}
                                onClick={async () => {
                                  const msg =
                                    !isGlobalAdmin && isSharedAcrossTeams
                                      ? (zh ? `确认将 @${m.username} 移出你管理的团队？（不会删除其账号，也不影响其在其他团队的权限）` : `Remove @${m.username} from your managed team? Their account and other teams remain intact.`)
                                      : t.common.confirmDelete;
                                  if (confirm(msg)) {
                                    try {
                                      await api.deleteMember(m.id);
                                      load();
                                    } catch (err: any) {
                                      alert(err?.message || (zh ? '操作失败' : 'Action failed'));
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
          <PaginationBar
            page={memberPage}
            totalItems={totalMemberCount}
            pageSize={LIST_PAGE_SIZE}
            onPageChange={setMemberPage}
            zh={zh}
          />
        </div>
        );
      })()}

      {/* ================= TAB 3: AI ACCESS GRANTS ================= */}
      {tab === 'access' && (
        <div className="space-y-3">
          <div className="kb-card p-3.5 text-xs text-slate-600 dark:text-zinc-300">
            {zh
              ? '成员通过「邀请链接」加入团队并认领项目空间时会自动签发对应 AI 接入包（自动打包所属团队的 Skill 与 MCP）；此处用于集中审计、收窄权限、轮换或手动补发。'
              : 'AI Access Packs (with team Skills & MCPs) are auto-issued when members join via invite links for selected spaces. Use this view to audit, tighten, rotate, revoke, or manually issue grants.'}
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
                        ? '请先前往「项目空间」创建团队的研发/测试项目空间，再通过「成员管理 → 邀请链接」批量分发，或回到此处为成员手动签发实名 AI 接入包。'
                        : 'Create a dev/test project space first, then distribute AI Access Packs via Invite Links or issue manually here.'}
                    </p>
                    <div className="flex flex-wrap justify-center gap-2 pt-1">
                      <a href="#/spaces" className="kb-btn-primary text-xs">
                        <Layers className="w-3.5 h-3.5" />
                        {zh ? '前往「项目空间」新建' : 'Create a Space'}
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
              <>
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
                    {shownTokens
                      .slice(
                        (Math.min(tokenPage, Math.max(1, Math.ceil(shownTokens.length / LIST_PAGE_SIZE))) - 1) * LIST_PAGE_SIZE,
                        Math.min(tokenPage, Math.max(1, Math.ceil(shownTokens.length / LIST_PAGE_SIZE))) * LIST_PAGE_SIZE
                      )
                      .map((tk) => {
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
              <PaginationBar
                page={tokenPage}
                totalItems={shownTokens.length}
                pageSize={LIST_PAGE_SIZE}
                onPageChange={setTokenPage}
                zh={zh}
              />
              </>
            )}
          </div>
        </div>
      )}

      {/* ================= INVITE LINKS MODAL ================= */}
      {showInvitesModal && (() => {
        const teamSpaces = spaces.filter((sp) => sp.teamId === invForm.teamId);
        const grantableSpaces = teamSpaces.filter((sp) => !isProduction(sp));
        const hasProdSpaces = teamSpaces.length > grantableSpaces.length;
        const presetLabel = (p?: string) => {
          if (p === 'readonly') return zh ? '只读排障' : 'Read-only';
          if (p === 'edit') return zh ? '全功能调试' : 'Full debug';
          return zh ? '应用部署' : 'App deploy';
        };
        const toggleInviteSpace = (spaceId: string) => {
          setInvForm((prev) => ({
            ...prev,
            spaceIds: prev.spaceIds.includes(spaceId)
              ? prev.spaceIds.filter((id) => id !== spaceId)
              : [...prev.spaceIds, spaceId],
          }));
        };
        return (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-3xl max-h-[90vh] overflow-y-auto p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Link2 className="w-4 h-4 text-indigo-500" />
                {zh ? '团队与项目空间邀请链接' : 'Team & Project Space Invite Links'}
              </h3>
              <button type="button" onClick={() => setShowInvitesModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh
                ? '发给成员的 1 条链接即可完成加入团队并自动签发勾选项目空间的实名 AI 接入包（自动打包团队 Skill 与 MCP）；已在团队里的老成员点开也可一键补领新项目接入包。'
                : 'One link lets new members join the team and auto-receive real-name AI Access Packs (with team Skills & MCPs) for selected spaces. Existing members can also open it to claim newly added spaces.'}
            </p>
            <form onSubmit={handleCreateInvite} className="p-3.5 rounded-xl bg-slate-50/80 dark:bg-zinc-800/50 border border-slate-200/70 dark:border-white/10 space-y-3">
              {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2 rounded-lg">{errMsg}</div>}
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end">
                <div>
                  <label className="kb-label">{t.common.team}</label>
                  <select
                    value={invForm.teamId}
                    onChange={(e) => setInvForm({ ...invForm, teamId: e.target.value, spaceIds: [] })}
                    className="kb-input"
                  >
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
                  <label className="kb-label">{zh ? '可用次数 / 链接有效天数' : 'Uses / Link Days'}</label>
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

              {/* Optional bound non-production project spaces (multi-select) */}
              <div className="pt-2.5 border-t border-slate-200/70 dark:border-white/10 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-[11px] font-medium text-slate-700 dark:text-zinc-200">
                    {zh ? '加入后自动签发 AI 接入包的项目空间（可选多选）' : 'Auto-issue AI Access Packs for spaces (optional, multi-select)'}
                  </label>
                  {hasProdSpaces && (
                    <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                      {zh ? '生产空间受发布审批保护，不可通过邀请链接自动开放' : 'Production spaces are excluded for safety'}
                    </span>
                  )}
                </div>

                {grantableSpaces.length === 0 ? (
                  <div className="text-[11px] text-slate-400 dark:text-zinc-500">
                    {zh
                      ? '该团队暂无可绑定的开发/测试项目空间（不选则仅邀请加入团队，后续可手动或再发链接授权）。'
                      : 'No non-production spaces in this team yet. Leave unselected to invite into the team only.'}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {grantableSpaces.map((sp) => {
                      const checked = invForm.spaceIds.includes(sp.id);
                      return (
                        <button
                          key={sp.id}
                          type="button"
                          onClick={() => toggleInviteSpace(sp.id)}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-all cursor-pointer ${
                            checked
                              ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/20 text-indigo-800 dark:text-indigo-200 font-medium shadow-xs'
                              : 'border-slate-200 dark:border-white/10 bg-white dark:bg-zinc-900/70 text-slate-600 dark:text-zinc-300 hover:border-indigo-300'
                          }`}
                        >
                          <input type="checkbox" readOnly checked={checked} className="pointer-events-none accent-indigo-600" />
                          <span>{sp.name}</span>
                          <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-white/10 text-[10px] text-slate-500 dark:text-zinc-400">
                            {formatEnvLabel(sp.environment || sp.clusterEnv, zh)}
                          </span>
                          <span className="kb-mono text-[10px] text-slate-400">{sp.namespace}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {invForm.spaceIds.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <div>
                      <label className="kb-label">{zh ? '默认 AI 操作权限' : 'Default AI Permissions'}</label>
                      <select
                        value={invForm.grantPreset}
                        onChange={(e) => setInvForm({ ...invForm, grantPreset: e.target.value as 'readonly' | 'deploy' | 'edit' })}
                        className="kb-input text-xs"
                      >
                        <option value="deploy">{zh ? '应用部署（推荐：可写/改/删/端口转发，禁 Exec 与密钥）' : 'App deploy (recommended: write/delete/port-forward)'}</option>
                        <option value="readonly">{zh ? '只读排障（仅查看状态、事件与日志）' : 'Read-only (inspect status, events & logs)'}</option>
                        <option value="edit">{zh ? '全功能调试（含容器内 Exec，禁明文密钥）' : 'Full debug (includes Pod Exec, no plaintext secrets)'}</option>
                      </select>
                    </div>
                    <div>
                      <label className="kb-label">{zh ? '签发接入包有效期' : 'Issued Pack TTL'}</label>
                      <select
                        value={invForm.grantTtlDays}
                        onChange={(e) => setInvForm({ ...invForm, grantTtlDays: Number(e.target.value) })}
                        className="kb-input text-xs"
                      >
                        <option value={7}>{zh ? '7 天' : '7 days'}</option>
                        <option value={30}>{zh ? '30 天（推荐）' : '30 days (recommended)'}</option>
                        <option value={90}>{zh ? '90 天' : '90 days'}</option>
                        <option value={0}>{zh ? '长期有效' : 'Never expires'}</option>
                      </select>
                    </div>
                  </div>
                )}

                {/* Bundled Team AI Kit Preview Strip for Invite Link */}
                {(() => {
                  const invTeam = teams.find((tm) => tm.id === invForm.teamId);
                  const kitSummary = formatAIKitSummary(aiKitSummaries, invForm.teamId, zh);
                  const invTeamLabel = teamDisplayName(invTeam?.name, invForm.teamId);
                  const isErr = kitSummary.state === 'error';
                  return (
                    <div
                      className={`rounded-xl border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 ${
                        isErr
                          ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-200/80 dark:border-amber-400/25'
                          : 'bg-emerald-50/70 dark:bg-emerald-500/10 border-emerald-200/75 dark:border-emerald-400/20'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Sparkles className={`w-3.5 h-3.5 shrink-0 ${isErr ? 'text-amber-600 dark:text-amber-300' : 'text-emerald-600 dark:text-emerald-300'}`} />
                        <span className={isErr ? 'text-amber-900 dark:text-amber-200' : 'text-emerald-900 dark:text-emerald-200'}>
                          {zh
                            ? `「${invTeamLabel}」团队 AI 能力包：${kitSummary.label}${!isErr ? (invForm.spaceIds.length > 0 ? '（随所选空间接入包同步）' : '（后续领取该团队空间包时生效）') : ''}`
                            : `"${invTeamLabel}" AI Kit: ${kitSummary.label}`}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setShowInvitesModal(false);
                          openTeamAIKit(invForm.teamId);
                        }}
                        className={`${isErr ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'} hover:underline font-medium shrink-0 cursor-pointer`}
                      >
                        {zh ? '调整配置 →' : 'Configure →'}
                      </button>
                    </div>
                  );
                })()}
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
                      <th className="pb-2">{zh ? '团队与默认授权空间' : 'Team & Auto-Grant Spaces'}</th>
                      <th className="pb-2">{zh ? '使用 / 过期' : 'Uses / Expires'}</th>
                      <th className="pb-2 text-right">{t.common.actions}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {invites.map((inv) => {
                      const url = inv.portalUrl || `${window.location.origin}/#/portal?invite=${inv.code}`;
                      const boundNames = inv.spaceNames && inv.spaceNames.length > 0 ? inv.spaceNames : [];
                      return (
                        <tr key={inv.id}>
                          <td className="py-2.5 pr-3">
                            <div className="kb-mono font-semibold text-indigo-700 dark:text-indigo-300">{inv.code}</div>
                            <div className="kb-mono text-[11px] text-slate-400 truncate max-w-[200px]" title={url}>{url}</div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-medium text-slate-800 dark:text-zinc-100">{teamDisplayName(inv.teamName, inv.teamId)}</span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400">{roleLabel(inv.role)}</span>
                            </div>
                            {boundNames.length > 0 ? (
                              <div className="flex items-center gap-1 flex-wrap mt-1">
                                {boundNames.map((sn) => (
                                  <span key={sn} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                                    <KeyRound className="w-2.5 h-2.5" />
                                    {sn}
                                  </span>
                                ))}
                                <span className="text-[10px] text-slate-400">
                                  {presetLabel(inv.grantPreset)} · {inv.grantTtlDays ? `${inv.grantTtlDays}${zh ? '天' : 'd'}` : (zh ? '长期' : 'Never')}
                                </span>
                              </div>
                            ) : (
                              <div className="text-[10px] text-slate-400 mt-0.5">{zh ? '仅加入团队（不自动发空间包）' : 'Team join only'}</div>
                            )}
                          </td>
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <div className="kb-mono text-slate-700 dark:text-zinc-200">{inv.usedCount} / {inv.maxUses || '∞'}</div>
                            <div className="kb-mono text-[10px] text-slate-400">{inv.expiresAt ? formatTime(inv.expiresAt) : zh ? '长期' : 'Never'}</div>
                          </td>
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
        );
      })()}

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
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-slate-700 dark:text-zinc-200">
                    {zh ? '团队资源总预算上限（可选 · 默认不限制）' : 'Team Resource Budget Cap (Optional · Unlimited by default)'}
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                    {zh
                      ? '留空即不限制团队总额度；每个项目空间创建时仍会独立设置 K8s 硬配额防 AI 打爆集群。'
                      : 'Leave blank for no team-wide cap; individual project spaces still enforce K8s hard quotas.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowTeamBudgetFields((v) => !v)}
                  className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline shrink-0 cursor-pointer"
                >
                  {showTeamBudgetFields ? (zh ? '收起' : 'Hide') : (zh ? '按需设置上限' : 'Configure cap')}
                </button>
              </div>
              {showTeamBudgetFields && (
                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <div>
                    <label className="kb-label">{zh ? 'CPU 总预算（核，留空不限）' : 'CPU Budget (cores)'}</label>
                    <input value={teamForm.cpuLimit} onChange={(e) => setTeamForm({ ...teamForm, cpuLimit: e.target.value })} className="kb-input kb-mono" placeholder={zh ? '留空不限，如 16' : 'blank = unlimited'} />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '内存总预算（留空不限）' : 'Memory Budget'}</label>
                    <input value={teamForm.memoryLimit} onChange={(e) => setTeamForm({ ...teamForm, memoryLimit: e.target.value })} className="kb-input kb-mono" placeholder={zh ? '留空不限，如 32Gi' : 'blank = unlimited'} />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '存储总预算（留空不限）' : 'Storage Budget'}</label>
                    <input value={teamForm.storageLimit} onChange={(e) => setTeamForm({ ...teamForm, storageLimit: e.target.value })} className="kb-input kb-mono" placeholder={zh ? '留空不限，如 200Gi' : 'blank = unlimited'} />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? 'Pod 总预算（0 不限）' : 'Pod Budget (0 = unlimited)'}</label>
                    <input type="number" min={0} value={teamForm.maxPods} onChange={(e) => setTeamForm({ ...teamForm, maxPods: Number(e.target.value) || 0 })} className="kb-input kb-mono" placeholder="0" />
                  </div>
                  <div className="col-span-2">
                    <label className="kb-label">{zh ? '最大项目空间数（0 不限）' : 'Max Spaces (0 = unlimited)'}</label>
                    <input type="number" min={0} value={teamForm.maxSpaces} onChange={(e) => setTeamForm({ ...teamForm, maxSpaces: Number(e.target.value) || 0 })} className="kb-input kb-mono" placeholder={zh ? '0（不限，如填 10）' : '0 (unlimited)'} />
                  </div>
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowTeamModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}

      {/* Member Modal (supports multi-team memberships with independent roles per team) */}
      {showMemberModal && (
        <div className="fixed inset-0 !m-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleCreateMember} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {editMemberId ? (zh ? '编辑成员与团队归属' : 'Edit Member & Teams') : t.teams.createMember}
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

            {isGlobalAdmin && (
              <div>
                <label className="kb-label">{zh ? '平台级权限' : 'Platform Level'}</label>
                <select
                  value={memForm.platformRole}
                  onChange={(e) => setMemForm({ ...memForm, platformRole: e.target.value as 'member' | 'admin' | 'ops' })}
                  className="kb-input"
                >
                  <option value="member">{zh ? '按所属团队分配角色（普通/团队管理员）' : 'Scoped by team memberships'}</option>
                  <option value="admin">{roleLabel('admin')}</option>
                  <option value="ops">{roleLabel('ops')}</option>
                </select>
              </div>
            )}

            {memForm.platformRole === 'member' && (
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <label className="kb-label !mb-0">
                    {zh ? '所属团队与角色（支持一人多团队）' : 'Team Memberships (multi-team supported)'}
                  </label>
                  {(isGlobalAdmin ? teams : managedTeams).some((tm) => !memForm.memberships.some((ms) => ms.teamId === tm.id)) && (
                    <button
                      type="button"
                      onClick={() => {
                        const pool = isGlobalAdmin ? teams : managedTeams;
                        const nextTeam = pool.find((tm) => !memForm.memberships.some((ms) => ms.teamId === tm.id));
                        if (nextTeam) {
                          setMemForm((prev) => ({
                            ...prev,
                            memberships: [...prev.memberships, { teamId: nextTeam.id, role: 'dev' }],
                          }));
                        }
                      }}
                      className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {zh ? '添加团队' : 'Add team'}
                    </button>
                  )}
                </div>

                <div className="space-y-2">
                  {memForm.memberships.map((ms, idx) => {
                    const editableRow = isGlobalAdmin || effectiveManagedIds.includes(ms.teamId);
                    const rowTeams = isGlobalAdmin ? teams : managedTeams;
                    const rowRoles = teamMembershipRoleOptions(Boolean(isGlobalAdmin));
                    return (
                      <div key={`${ms.teamId}-${idx}`} className="flex flex-col sm:flex-row sm:items-center gap-2">
                        {editableRow ? (
                          <>
                            <select
                              value={ms.teamId}
                              onChange={(e) => {
                                const next = [...memForm.memberships];
                                next[idx] = { ...next[idx], teamId: e.target.value };
                                setMemForm({ ...memForm, memberships: next });
                              }}
                              className="kb-input w-full sm:flex-1 sm:min-w-[200px] text-xs"
                            >
                              {rowTeams.map((tm) => (
                                <option key={tm.id} value={tm.id} disabled={memForm.memberships.some((other, oi) => oi !== idx && other.teamId === tm.id)}>
                                  {teamDisplayName(tm.name, tm.id)}
                                </option>
                              ))}
                            </select>
                            <div className="flex items-center gap-2 sm:shrink-0">
                              <select
                                value={normalizeRole(ms.role)}
                                onChange={(e) => {
                                  const next = [...memForm.memberships];
                                  next[idx] = { ...next[idx], role: e.target.value };
                                  setMemForm({ ...memForm, memberships: next });
                                }}
                                className="kb-input flex-1 sm:flex-none sm:w-32 text-xs"
                              >
                                {rowRoles.map((r) => (
                                  <option key={r} value={r}>{roleLabel(r)}</option>
                                ))}
                              </select>
                              {memForm.memberships.length > 1 && (
                                <button
                                  type="button"
                                  aria-label={t.common.delete}
                                  onClick={() => setMemForm({ ...memForm, memberships: memForm.memberships.filter((_, oi) => oi !== idx) })}
                                  className="p-1.5 text-slate-400 hover:text-rose-500 cursor-pointer shrink-0"
                                >
                                  <X className="w-4 h-4" />
                                </button>
                              )}
                            </div>
                          </>
                        ) : (
                          <div className="flex-1 px-3 py-2 rounded-xl bg-slate-50 dark:bg-zinc-800/60 text-xs text-slate-500 dark:text-zinc-400 flex items-center justify-between">
                            <span>{teamDisplayName(ms.teamName, ms.teamId)}</span>
                            <span>{roleLabel(ms.role)} · {zh ? '其他团队（只读）' : 'Other team'}</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {zh
                    ? '同一成员可同时归属多个团队并拥有不同角色（如在订单组任团队管理员，在支付组任普通开发）。'
                    : 'A member can belong to multiple teams with independent roles in each team.'}
                </p>
              </div>
            )}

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

      {/* Add Existing Member to Managed Team Modal */}
      {showAddExistingModal && (
        <div className="fixed inset-0 !m-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleAddExistingToTeam} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {zh ? '拉入已有成员到团队' : 'Add Existing Member to Team'}
              </h3>
              <button type="button" onClick={() => setShowAddExistingModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh ? '直接输入公司内已有账号的用户名，将其加入指定团队并分配本团队角色，不影响其在其他团队的权限。' : 'Add an existing username to a team with an independent role without changing their other teams.'}
            </p>
            <div>
              <label className="kb-label">{zh ? '目标团队' : 'Target Team'}</label>
              <select
                required
                value={addExistingForm.teamId}
                onChange={(e) => setAddExistingForm({ ...addExistingForm, teamId: e.target.value })}
                className="kb-input"
              >
                {(isGlobalAdmin ? teams : managedTeams).map((tm) => (
                  <option key={tm.id} value={tm.id}>{teamDisplayName(tm.name, tm.id)}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{zh ? '已有用户名' : 'Existing Username'}</label>
                <input
                  required
                  value={addExistingForm.username}
                  onChange={(e) => setAddExistingForm({ ...addExistingForm, username: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="chen.dev"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '本团队角色' : 'Role in Team'}</label>
                <select
                  value={addExistingForm.role}
                  onChange={(e) => setAddExistingForm({ ...addExistingForm, role: e.target.value })}
                  className="kb-input"
                >
                  {teamMembershipRoleOptions(Boolean(isGlobalAdmin)).map((r) => (
                    <option key={r} value={r}>{roleLabel(r)}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAddExistingModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{zh ? '确认加入' : 'Add to team'}</button>
            </div>
          </form>
        </div>
      )}

      {/* Issue AI Access Pack Modal */}
      {showIssueModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleIssueToken} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-100 dark:border-white/10">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.teams.issueToken}</h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {zh
                    ? '为成员签发限定单个项目空间的 kubeconfig、MCP 与 SKILL.md 接入包。'
                    : 'Issue a namespace-scoped kubeconfig, MCP, and SKILL.md access pack.'}
                </p>
              </div>
              <button type="button" onClick={() => setShowIssueModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}

            {/* Row 1: Member & Target Space (2 clean equal columns, full context shown cleanly below) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="min-w-0">
                <label className="kb-label">{zh ? '目标成员' : t.common.member}</label>
                <select
                  required
                  value={issueMember?.id || ''}
                  onChange={(e) => {
                    const next = activeMembers.find((m) => m.id === e.target.value);
                    setErrMsg('');
                    setIssueForm({
                      ...issueForm,
                      memberId: next?.id || '',
                      spaceId: issueSpace && next && memberHasTeam(next, issueSpace.teamId) ? issueSpace.id : '',
                    });
                  }}
                  className="kb-input"
                >
                  <option value="">{zh ? '请选择成员' : 'Select a member'}</option>
                  {activeMembers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName || m.username} (@{m.username})
                    </option>
                  ))}
                </select>
                {issueMember && (
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1 truncate">
                    {zh ? '所属团队：' : 'Team: '}
                    {memberMemberships(issueMember).map((ms) => teamDisplayName(ms.teamName, ms.teamId)).join(' / ') || teamDisplayName(issueMember.teamName, issueMember.teamId)}
                  </p>
                )}
              </div>
              <div className="min-w-0">
                <label className="kb-label">{zh ? '目标项目空间' : t.common.space}</label>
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
                      {sp.name}{isProduction(sp) ? (zh ? '（生产只读）' : ' (prod RO)') : ''}
                    </option>
                  ))}
                </select>
                {issueSpace && (
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono mt-1 truncate">
                    {issueSpace.clusterName || issueSpace.clusterId} · {envLabel(issueSpace.environment || issueSpace.clusterEnv)} · ns/{issueSpace.namespace}
                  </p>
                )}
              </div>
            </div>

            {/* Row 2: Grant Name & Expiry (2 aligned columns, single-line labels) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="min-w-0">
                <label className="kb-label">{zh ? '授权名称' : 'Grant Name'}</label>
                <input
                  value={issueForm.name}
                  onChange={(e) => setIssueForm({ ...issueForm, name: e.target.value })}
                  className="kb-input"
                  placeholder={zh ? '如 cursor-dev（留空自动命名）' : 'e.g. cursor-dev (optional)'}
                />
              </div>
              <div className="min-w-0">
                <label className="kb-label">{zh ? '授权有效期' : 'Expiry'}</label>
                <select
                  value={issueForm.expiresInDays}
                  onChange={(e) => setIssueForm({ ...issueForm, expiresInDays: Number(e.target.value) })}
                  className="kb-input kb-mono"
                >
                  <option value={7}>{zh ? '7 天' : '7 days'}</option>
                  <option value={30}>{zh ? '30 天（推荐）' : '30 days (recommended)'}</option>
                  <option value={90}>{zh ? '90 天' : '90 days'}</option>
                  <option value={0}>{zh ? '长期有效' : 'No expiry'}</option>
                </select>
              </div>
            </div>

            {/* Row 3: Full-width Permission Presets (no clipped dropdown!) */}
            {productionIssue ? (
              <p className="rounded-xl p-3 text-xs leading-relaxed text-indigo-800 dark:text-indigo-200 bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20">
                {productionNotice}
              </p>
            ) : (
              <div className="space-y-3">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="kb-label !mb-0">{zh ? '权限预设' : 'Permission Preset'}</label>
                    {issuePermissions.preset === 'custom' && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                        {zh ? '已自定义细项' : 'Custom'}
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        {
                          id: 'deploy',
                          title: zh ? '应用部署' : 'App Deploy',
                          desc: zh ? '读写与端口转发，禁 exec' : 'Write & port-forward, no exec',
                        },
                        {
                          id: 'edit',
                          title: zh ? '开发调试' : 'Dev Debug',
                          desc: zh ? '含部署权限 + 容器内 exec' : 'Deploy + container exec',
                        },
                        {
                          id: 'readonly',
                          title: zh ? '只读排查' : 'Read-only',
                          desc: zh ? '仅查状态与日志，禁写入' : 'Inspect & logs only',
                        },
                      ] as const
                    ).map((opt) => {
                      const active = issuePermissions.preset === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setIssueForm({ ...issueForm, permissions: { ...PRESETS[opt.id] } })}
                          className={`text-left px-3 py-2 rounded-xl border transition-colors cursor-pointer ${
                            active
                              ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-500/15'
                              : 'border-slate-200/80 dark:border-white/10 bg-slate-50/50 dark:bg-white/[0.02] hover:border-slate-300 dark:hover:border-white/20'
                          }`}
                        >
                          <div className={`text-xs font-semibold ${active ? 'text-indigo-700 dark:text-indigo-300' : 'text-slate-800 dark:text-zinc-100'}`}>
                            {opt.title}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
                            {opt.desc}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <PermCheckboxes value={issueForm.permissions} onChange={(p) => setIssueForm({ ...issueForm, permissions: p })} />
              </div>
            )}

            {/* Bundled Team AI Kit Preview Strip */}
            {issueSpace && (() => {
              const issueTeam = teams.find((tm) => tm.id === issueSpace.teamId);
              const issueTeamLabel = teamDisplayName(issueTeam?.name, issueSpace.teamId);
              const kitSummary = formatAIKitSummary(aiKitSummaries, issueSpace.teamId, zh);
              const isErr = kitSummary.state === 'error';
              return (
                <div
                  className={`rounded-xl border px-3 py-2.5 text-xs flex items-center justify-between gap-3 ${
                    isErr
                      ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-200/80 dark:border-amber-400/25'
                      : 'bg-emerald-50/70 dark:bg-emerald-500/10 border-emerald-200/75 dark:border-emerald-400/20'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Sparkles className={`w-3.5 h-3.5 shrink-0 ${isErr ? 'text-amber-600 dark:text-amber-300' : 'text-emerald-600 dark:text-emerald-300'}`} />
                    <span className={isErr ? 'text-amber-900 dark:text-amber-200' : 'text-emerald-900 dark:text-emerald-200'}>
                      {zh
                        ? `「${issueTeamLabel}」团队 AI 能力包：${kitSummary.label}`
                        : `"${issueTeamLabel}" AI Kit: ${kitSummary.label}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setShowIssueModal(false);
                      openTeamAIKit(issueSpace.teamId);
                    }}
                    className={`${isErr ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'} hover:underline font-medium shrink-0 cursor-pointer whitespace-nowrap`}
                  >
                    {zh ? '调整配置 →' : 'Configure →'}
                  </button>
                </div>
              );
            })()}

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-100 dark:border-white/10">
              <button type="button" onClick={() => setShowIssueModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving || loading || !issueSpace} className="kb-btn-primary">
                {zh ? '签发接入包' : t.teams.issueToken}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 3D Holographic Metallic Access Pass Modal */}
      {issuedPack && <AccessPackIssuedModal pack={issuedPack} onClose={() => setIssuedPack(null)} />}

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
