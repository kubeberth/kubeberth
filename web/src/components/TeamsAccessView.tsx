import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Ban,
  Clock,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Shield,
  ShieldAlert,
  Trash2,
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
  Space,
  Team,
} from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';
import { HolographicAccessCard, SpotlightCard } from './ui/Primitives';

interface Props {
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
  preselectedSpaceId,
  onClearPreselect,
  onRefreshGlobal,
}) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<'access' | 'members' | 'teams'>('access');
  const [teams, setTeams] = useState<Team[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);
  const [loading, setLoading] = useState(true);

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

  const load = async () => {
    setLoading(true);
    try {
      const [tm, mb, sp, tk] = await Promise.all([
        api.listTeams(),
        api.listMembers(),
        api.listSpaces(),
        api.listTokens(),
      ]);
      setTeams(tm.items || []);
      setMembers(mb.items || []);
      setSpaces(sp.items || []);
      setTokens(tk.items || []);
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
    if (preselectedSpaceId) {
      setTab('access');
      setIssueForm((f) => ({
        ...f,
        spaceId: preselectedSpaceId,
        memberId: f.memberId || members.find((m) => m.username !== 'admin')?.id || members[0]?.id || '',
      }));
      setShowIssueModal(true);
      onClearPreselect?.();
    }
  }, [preselectedSpaceId, members]);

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

  const openEditTeam = (tm: Team) => {
    setEditTeamId(tm.id);
    setTeamForm({
      name: tm.name,
      description: tm.description || '',
      approverName: tm.approverName || '',
      approverContact: tm.approverContact || '',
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

  const openIssueModal = () => {
    setErrMsg('');
    setIssueForm({
      name: '',
      memberId: members.find((m) => m.username !== 'admin')?.id || members[0]?.id || '',
      spaceId: spaces[0]?.id || '',
      expiresInDays: 30,
      permissions: { ...PRESETS.deploy },
    });
    setShowIssueModal(true);
  };

  const handleIssueToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      const res = await api.issueToken(issueForm);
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
    if (!editingToken) return;
    setSaving(true);
    try {
      await api.updateTokenPermissions(editingToken.id, editPerms);
      setEditingToken(null);
      await load();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (id: string) => {
    if (!confirm(t.common.confirmDelete)) return;
    await api.revokeToken(id);
    await load();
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

  const tabs = [
    { id: 'access', label: `${t.teams.tabAccess} (${tokens.filter((x) => !x.revoked).length})` },
    { id: 'members', label: `${t.teams.tabMembers} (${members.length})` },
    { id: 'teams', label: `${t.teams.tabTeams} (${teams.length})` },
  ] as const;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.teams.title}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.teams.subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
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
          )}
          {tab === 'access' && (
            <button onClick={openIssueModal} disabled={spaces.length === 0 || members.length === 0} className="kb-btn-primary">
              <KeyRound className="w-4 h-4" />
              {t.teams.issueToken}
            </button>
          )}
        </div>
      </div>

      {/* Magnetic Tabs */}
      <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-200/60 dark:bg-zinc-900/90 border border-slate-200/80 dark:border-white/10">
        {tabs.map((tb) => {
          const active = tab === tb.id;
          return (
            <button
              key={tb.id}
              onClick={() => setTab(tb.id)}
              className={`relative px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                active
                  ? 'text-slate-900 dark:text-white'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
              }`}
            >
              {active && (
                <motion.div
                  layoutId="teams-tab-pill"
                  transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                  className="absolute inset-0 bg-white dark:bg-zinc-800 rounded-lg shadow-sm border border-slate-200/60 dark:border-white/10"
                />
              )}
              <span className="relative z-10">{tb.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: AI Access Packs */}
      {tab === 'access' && (
        <div className="kb-card p-4 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-500 dark:text-zinc-400">
              {t.teams.active}: {tokens.filter((x) => !x.revoked).length} · {t.teams.revoked}: {tokens.filter((x) => x.revoked).length}
            </span>
            <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-zinc-300 cursor-pointer">
              <input type="checkbox" checked={showRevokedTokens} onChange={(e) => setShowRevokedTokens(e.target.checked)} />
              {t.teams.revoked}
            </label>
          </div>
          {tokens.filter((tk) => showRevokedTokens || !tk.revoked).length === 0 ? (
            <div className="text-sm text-slate-400 py-10 text-center">{t.common.empty}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{t.common.member}</th>
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{t.common.space} / NS</th>
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">权限 / Permissions</th>
                    <th className="pb-2.5 pr-3 font-medium whitespace-nowrap">{t.common.status}</th>
                    <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                  {tokens.filter((tk) => showRevokedTokens || !tk.revoked).map((tk) => (
                    <tr key={tk.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                      <td className="py-3 pr-3 whitespace-nowrap max-w-[200px]">
                        <div className="font-semibold text-slate-800 dark:text-zinc-100 truncate">{tk.displayName || tk.username}</div>
                        <div className="text-slate-400 dark:text-zinc-500 kb-mono text-[11px] truncate" title={`${tk.name} · ${tk.tokenPrefix}`}>
                          {tk.name} · {tk.tokenPrefix}
                        </div>
                      </td>
                      <td className="py-3 pr-3 whitespace-nowrap max-w-[180px]">
                        <div className="font-medium text-slate-800 dark:text-zinc-100 truncate">{tk.spaceName || tk.namespace}</div>
                        <div className="text-slate-400 dark:text-zinc-500 kb-mono text-[11px] truncate">
                          {tk.clusterName || tk.clusterId} · ns/{tk.namespace}
                        </div>
                      </td>
                      <td className="py-3 pr-3">
                        <div className="flex flex-wrap gap-1">
                          {tk.permissions.allowWrite && (
                            <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono text-[10px] whitespace-nowrap">
                              WRITE
                            </span>
                          )}
                          {tk.permissions.allowDelete && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 kb-mono text-[10px] whitespace-nowrap">
                              DELETE
                            </span>
                          )}
                          {tk.permissions.allowPortForward && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono text-[10px] whitespace-nowrap">
                              PORT-FWD
                            </span>
                          )}
                          {tk.permissions.allowExec && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 kb-mono text-[10px] whitespace-nowrap">
                              EXEC
                            </span>
                          )}
                          {tk.permissions.allowSecrets ? (
                            <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 kb-mono text-[10px] whitespace-nowrap">
                              RAW-SECRET
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 kb-mono text-[10px] whitespace-nowrap">
                              VAULT-ONLY
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 pr-3 whitespace-nowrap">
                        <div className="flex flex-col gap-1 items-start">
                          <span
                            className={`px-2 py-0.5 rounded-full font-medium text-[11px] ${
                              tk.revoked
                                ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                : 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {tk.revoked ? t.teams.revoked : t.teams.active}
                          </span>
                          {tk.expiresAt && !tk.revoked ? (
                            <span className="inline-flex items-center gap-1 text-[10px] kb-mono text-slate-400 dark:text-zinc-500">
                              <Clock className="w-3 h-3" />
                              {formatTime(tk.expiresAt)}
                            </span>
                          ) : (
                            <span className="text-[10px] kb-mono text-slate-400 dark:text-zinc-500">
                              {formatTime(tk.createdAt)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 text-right whitespace-nowrap">
                        {!tk.revoked && (
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => {
                                setEditingToken(tk);
                                setEditPerms({ ...tk.permissions });
                              }}
                              className="kb-btn-secondary py-1 px-2 text-[11px]"
                            >
                              <Shield className="w-3 h-3 text-indigo-500" />
                              {t.teams.editPerms}
                            </button>
                            <button
                              disabled={rotatingId === tk.id}
                              onClick={() => handleRotate(tk.id)}
                              className="kb-btn-secondary py-1 px-2 text-[11px]"
                            >
                              <RotateCw className={`w-3 h-3 text-cyan-500 ${rotatingId === tk.id ? 'animate-spin' : ''}`} />
                              {t.teams.rotate}
                            </button>
                            <button onClick={() => handleRevoke(tk.id)} className="kb-btn-danger py-1 px-2 text-[11px]">
                              <Ban className="w-3 h-3" />
                              {t.teams.revoke}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: No-Login Developer / PM Members */}
      {tab === 'members' && (
        <div className="kb-card p-4">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                  <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.member}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">{t.common.team}</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">Role</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap">Console Access</th>
                  <th className="pb-2.5 font-medium whitespace-nowrap text-right">{t.common.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                {members.map((m) => (
                  <tr key={m.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                    <td className="py-3 whitespace-nowrap">
                      <span className="font-semibold text-slate-800 dark:text-zinc-100">{m.displayName}</span>
                      <span className="text-slate-400 dark:text-zinc-500 ml-1.5 kb-mono">@{m.username}</span>
                    </td>
                    <td className="py-3 text-slate-600 dark:text-zinc-300 whitespace-nowrap">{m.teamName || m.teamId}</td>
                    <td className="py-3 uppercase kb-mono text-slate-600 dark:text-zinc-300">{m.role}</td>
                    <td className="py-3 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded-full font-medium text-[11px] ${
                          m.canLogin
                            ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                            : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400'
                        }`}
                      >
                        {m.canLogin ? t.teams.adminLoginBadge : t.teams.noLoginBadge}
                      </span>
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      {m.username !== 'admin' && (
                        <div className="inline-flex items-center gap-1">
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

      {/* Tab 3: Teams & Approver Contacts */}
      {tab === 'teams' && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {teams.map((tm) => (
            <SpotlightCard key={tm.id} className="p-4">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="font-semibold text-base text-slate-900 dark:text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-indigo-500" />
                      {tm.name}
                    </h3>
                    {tm.description && <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{tm.description}</p>}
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
                  <div className="text-slate-500 dark:text-zinc-400">{t.teams.approverName}:</div>
                  <div className="font-medium text-slate-800 dark:text-zinc-100 mt-0.5">
                    {tm.approverName || 'Cluster Admin'} {tm.approverContact ? `· ${tm.approverContact}` : ''}
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5 text-[11px] kb-mono text-slate-600 dark:text-zinc-300">
                  {tm.quota?.cpuLimit && <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">CPU ≤ {tm.quota.cpuLimit}</span>}
                  {tm.quota?.memoryLimit && <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">Mem ≤ {tm.quota.memoryLimit}</span>}
                  {tm.quota?.storageLimit && <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">Storage ≤ {tm.quota.storageLimit}</span>}
                  {tm.quota?.maxPods ? <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">Pods ≤ {tm.quota.maxPods}</span> : null}
                </div>
              </div>
            </SpotlightCard>
          ))}
        </div>
      )}

      {/* Team Modal */}
      {showTeamModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveTeam} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{editTeamId ? t.common.edit : t.teams.createTeam}</h3>
              <button type="button" onClick={() => setShowTeamModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}
            <div>
              <label className="kb-label">{t.common.team}</label>
              <input required value={teamForm.name} onChange={(e) => setTeamForm({ ...teamForm, name: e.target.value })} className="kb-input" />
            </div>
            <div>
              <label className="kb-label">{t.spaces.fieldDesc}</label>
              <input value={teamForm.description} onChange={(e) => setTeamForm({ ...teamForm, description: e.target.value })} className="kb-input" />
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{t.teams.approverName}</label>
                <input value={teamForm.approverName} onChange={(e) => setTeamForm({ ...teamForm, approverName: e.target.value })} className="kb-input" placeholder="Admin" />
              </div>
              <div>
                <label className="kb-label">{t.teams.approverContact}</label>
                <input value={teamForm.approverContact} onChange={(e) => setTeamForm({ ...teamForm, approverContact: e.target.value })} className="kb-input" placeholder={t.teams.approverContactPh} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{t.spaces.fieldQuotaCpu}</label>
                <input value={teamForm.cpuLimit} onChange={(e) => setTeamForm({ ...teamForm, cpuLimit: e.target.value })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{t.spaces.fieldQuotaMem}</label>
                <input value={teamForm.memoryLimit} onChange={(e) => setTeamForm({ ...teamForm, memoryLimit: e.target.value })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{t.spaces.fieldQuotaStorage}</label>
                <input value={teamForm.storageLimit} onChange={(e) => setTeamForm({ ...teamForm, storageLimit: e.target.value })} className="kb-input kb-mono" />
              </div>
              <div>
                <label className="kb-label">{t.spaces.fieldQuotaPods}</label>
                <input type="number" value={teamForm.maxPods} onChange={(e) => setTeamForm({ ...teamForm, maxPods: Number(e.target.value) || 0 })} className="kb-input kb-mono" />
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
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{editMemberId ? t.common.edit : t.teams.createMember}</h3>
              <button type="button" onClick={() => setShowMemberModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/20 rounded-xl p-2.5">{errMsg}</div>}
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">Username</label>
                <input required disabled={Boolean(editMemberId)} value={memForm.username} onChange={(e) => setMemForm({ ...memForm, username: e.target.value })} className="kb-input kb-mono disabled:opacity-60" placeholder="zhangsan" />
              </div>
              <div>
                <label className="kb-label">Display Name</label>
                <input value={memForm.displayName} onChange={(e) => setMemForm({ ...memForm, displayName: e.target.value })} className="kb-input" placeholder="张三" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{t.common.team}</label>
                <select value={memForm.teamId} onChange={(e) => setMemForm({ ...memForm, teamId: e.target.value })} className="kb-input">
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>{tm.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">Role</label>
                <select value={memForm.role} onChange={(e) => setMemForm({ ...memForm, role: e.target.value })} className="kb-input">
                  <option value="dev">dev</option>
                  <option value="pm">pm</option>
                  <option value="qa">qa</option>
                  <option value="lead">lead</option>
                  <option value="ops">ops</option>
                  <option value="admin">admin</option>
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
                <input required={!editMemberId} type="password" value={memForm.password} onChange={(e) => setMemForm({ ...memForm, password: e.target.value })} className="kb-input" placeholder={editMemberId ? '(留空不修改)' : ''} />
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
                <select required value={issueForm.memberId} onChange={(e) => setIssueForm({ ...issueForm, memberId: e.target.value })} className="kb-input">
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>{m.displayName} (@{m.username})</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="kb-label">{t.common.space}</label>
                <select required value={issueForm.spaceId} onChange={(e) => setIssueForm({ ...issueForm, spaceId: e.target.value })} className="kb-input">
                  {spaces.map((sp) => (
                    <option key={sp.id} value={sp.id}>{sp.name} ({sp.clusterName} / ns/{sp.namespace})</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="kb-label">Grant Name</label>
                <input value={issueForm.name} onChange={(e) => setIssueForm({ ...issueForm, name: e.target.value })} className="kb-input" placeholder="cursor-dev" />
              </div>
              <div>
                <label className="kb-label">Preset</label>
                <select
                  value={issueForm.permissions.preset}
                  onChange={(e) => {
                    const p = PRESETS[e.target.value];
                    if (p) setIssueForm({ ...issueForm, permissions: { ...p } });
                  }}
                  className="kb-input"
                >
                  <option value="edit">{t.teams.presetEdit}</option>
                  <option value="deploy">{t.teams.presetDeploy}</option>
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
                  <option value={7}>7 d</option>
                  <option value={30}>30 d</option>
                  <option value={90}>90 d</option>
                  <option value={0}>∞ (0)</option>
                </select>
              </div>
            </div>
            <PermCheckboxes value={issueForm.permissions} onChange={(p) => setIssueForm({ ...issueForm, permissions: p })} />
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowIssueModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.teams.issueToken}</button>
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
            <PermCheckboxes value={editPerms} onChange={setEditPerms} />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingToken(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
