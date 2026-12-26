import { guideURL } from './SetupGuide';
import { grantActive, hasConsoleAccess } from './workbench';
import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  FileCode2,
  Globe,
  KeyRound,
  Layers,
  LogOut,
  Moon,
  RotateCw,
  Sparkles,
  Sun,
  Terminal,
} from 'lucide-react';
import {
  api,
  AISkill,
  Identity,
  InvitePreviewResponse,
  IssueTokenResponse,
  PortalMeResponse,
  PortalTeamAIKit,
} from '../api';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { copyToClipboard, formatTime } from '../utils';
import { formatEnvLabel } from '../envLabel';
import { formatRoleLabel } from '../roles';
import { PortalSpaceInspector } from './PortalSpaceInspector';
import { AccessPackIssuedModal, sanitizeMcpTemplateJson } from './TeamAIKitTab';
import { SpotlightCard } from './ui/Primitives';
import { describePortalReviewReleaseStatus, partitionPortalReviewReleases } from './teamPortalSpacesHelpers';

interface Props {
  inviteCodeFromUrl?: string;
  requestedRoute?: { tab: string; spaceId?: string; trackId?: string };
  onBackToConsole: () => void;
  onLogout?: () => void;
  onAuthChange?: (user: Identity) => void;
}

export const PortalView: React.FC<Props> = ({ inviteCodeFromUrl, requestedRoute, onBackToConsole, onLogout, onAuthChange }) => {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const zh = lang === 'zh';
  const roleLabel = (role: string) => formatRoleLabel(role, zh);

  const [portalData, setPortalData] = useState<PortalMeResponse | null>(null);
  const [teamKits, setTeamKits] = useState<PortalTeamAIKit[]>([]);
  const [teamKitsState, setTeamKitsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [copiedKitMcpTeamId, setCopiedKitMcpTeamId] = useState('');
  const [inspectSkill, setInspectSkill] = useState<AISkill | null>(null);
  const [downloadingKitTeamId, setDownloadingKitTeamId] = useState('');
  const [checking, setChecking] = useState(true);
  const portalTitle = t.portal.title;
  const reviewReleases = portalData?.reviewReleases || [];
  const hasReviewReleases = reviewReleases.length > 0;

  const [inviteCode, setInviteCode] = useState(inviteCodeFromUrl || '');
  const [inviteInfo, setInviteInfo] = useState<InvitePreviewResponse | null>(null);
  const [inviteInvalid, setInviteInvalid] = useState(false);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [acceptingInvite, setAcceptingInvite] = useState(false);
  const [inviteHandled, setInviteHandled] = useState(false);
  const [inviteBannerMsg, setInviteBannerMsg] = useState('');

  // Issued AI Access Packs (1 or multiple when invite binds multiple project spaces)
  const [issuedPacks, setIssuedPacks] = useState<IssueTokenResponse[]>([]);
  const [activePackIdx, setActivePackIdx] = useState(0);
  const [copiedCli, setCopiedCli] = useState(false);
  const [openGuideSpaceId, setOpenGuideSpaceId] = useState<string | null>(null);
  const [openInspectSpaceId, setOpenInspectSpaceId] = useState<string | null>(null);
  const [routeNoticeDismissed, setRouteNoticeDismissed] = useState(false);

  useEffect(() => {
    setRouteNoticeDismissed(false);
    if (!portalData || !requestedRoute) return;
    if (requestedRoute.spaceId) {
      const matched = portalData.mySpaces.find((sp) => sp.id === requestedRoute.spaceId);
      if (matched) {
        setOpenInspectSpaceId(matched.id);
      }
    }
  }, [portalData, requestedRoute?.tab, requestedRoute?.spaceId, requestedRoute?.trackId]);
  const [copiedReleaseKey, setCopiedReleaseKey] = useState('');
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [pwdForm, setPwdForm] = useState({ currentPassword: '', newPassword: '' });
  const [pwdMsg, setPwdMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadPortalMe = async () => {
    setChecking(true);
    setTeamKitsState('loading');
    try {
      const [res, kitsOutcome] = await Promise.all([
        api.portalMe(),
        api
          .portalAIKit()
          .then((r) => ({ ok: true as const, items: r.items || [] }))
          .catch(() => ({ ok: false as const, items: [] as PortalTeamAIKit[] })),
      ]);
      setPortalData(res);
      setTeamKits(kitsOutcome.items);
      setTeamKitsState(kitsOutcome.ok ? 'ready' : 'error');
    } catch {
      setPortalData(null);
      setTeamKits([]);
    } finally {
      setChecking(false);
    }
  };

  const reloadTeamKitsOnly = async () => {
    setTeamKitsState('loading');
    try {
      const r = await api.portalAIKit();
      setTeamKits(r.items || []);
      setTeamKitsState('ready');
    } catch {
      setTeamKits([]);
      setTeamKitsState('error');
    }
  };

  useEffect(() => {
    loadPortalMe();
  }, []);

  useEffect(() => {
    if (inviteCodeFromUrl) {
      setInviteCode(inviteCodeFromUrl);
      setInviteHandled(false);
      setIssuedPacks([]);
    }
  }, [inviteCodeFromUrl]);

  useEffect(() => {
    const code = inviteCode.trim();
    if (!code) {
      setInviteInfo(null);
      setInviteInvalid(false);
      return;
    }
    const timer = setTimeout(() => {
      api
        .portalPreviewInvite(code)
        .then((res) => {
          setInviteInfo(res);
          setInviteInvalid(false);
        })
        .catch(() => {
          setInviteInfo(null);
          setInviteInvalid(true);
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [inviteCode]);

  const presetLabel = (p?: string) => {
    if (p === 'readonly') return zh ? '只读排障' : 'Read-only';
    if (p === 'edit') return zh ? '全功能调试' : 'Full debug';
    return zh ? '应用部署' : 'App deploy';
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrMsg('');
    setInviteBannerMsg('');
    try {
      const res = await api.portalJoin({ inviteCode, username, displayName, password });
      localStorage.setItem('kb_token', res.token);
      if (onAuthChange && res.user) onAuthChange(res.user);
      const packs = res.issuedPacks || [];
      if (packs.length > 0) {
        setIssuedPacks(packs);
        setActivePackIdx(0);
      }
      const notes: string[] = [];
      if (res.skippedSpaces && res.skippedSpaces.length > 0) {
        notes.push(zh ? `以下空间你已有生效授权，已保留原凭据：${res.skippedSpaces.join('、')}` : `Kept existing active grants for: ${res.skippedSpaces.join(', ')}`);
      }
      if (res.warnings && res.warnings.length > 0) {
        notes.push(res.warnings.join('；'));
      }
      if (notes.length > 0) setInviteBannerMsg(notes.join('；'));
      setInviteHandled(true);
      if (window.location.hash.includes('invite=')) {
        window.location.hash = '#/portal';
      }
      await loadPortalMe();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleAcceptInviteSignedIn = async () => {
    const code = (inviteCodeFromUrl || inviteCode).trim();
    if (!code) return;
    setAcceptingInvite(true);
    setErrMsg('');
    setInviteBannerMsg('');
    try {
      const res = await api.portalAcceptInvite(code);
      if (onAuthChange && res.user) onAuthChange(res.user);
      const packs = res.issuedPacks || [];
      if (packs.length > 0) {
        setIssuedPacks(packs);
        setActivePackIdx(0);
      }
      const notes: string[] = [];
      if (res.addedTeam && res.team?.name) {
        notes.push(zh ? `已加入团队「${teamDisplayName(res.team.name, res.team.id)}」` : `Joined team "${teamDisplayName(res.team.name, res.team.id)}"`);
      }
      if (packs.length > 0) {
        notes.push(zh ? `已自动签发 ${packs.length} 份项目空间 AI 接入包` : `Auto-issued ${packs.length} AI Access Pack(s)`);
      }
      if (res.skippedSpaces && res.skippedSpaces.length > 0) {
        notes.push(zh ? `已持有生效授权（未重复签发）：${res.skippedSpaces.join('、')}` : `Already active (kept): ${res.skippedSpaces.join(', ')}`);
      }
      if (res.warnings && res.warnings.length > 0) {
        notes.push(res.warnings.join('；'));
      }
      if (notes.length > 0) setInviteBannerMsg(notes.join('；'));
      setInviteHandled(true);
      if (window.location.hash.includes('invite=')) {
        window.location.hash = '#/portal';
      }
      await loadPortalMe();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setAcceptingInvite(false);
    }
  };

  const handleRenew = async (tokenId: string) => {
    if (!confirm(zh ? '续期后旧接入包立即失效，请手动更新客户端。确认续期？' : 'Renew this grant? Update the client with the new pack. The old pack will stop working.')) return;
    try {
      const pack = await api.portalRenewToken(tokenId);
      setIssuedPacks([pack]);
      setActivePackIdx(0);
      await loadPortalMe();
    } catch (e: any) {
      alert(e.message);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    localStorage.removeItem('kb_token');
    setPortalData(null);
    if (onLogout) onLogout();
  };

  const canCreateTemplate = Boolean(portalData && hasConsoleAccess(portalData.user));
  const myGrants = portalData?.myTokens.filter((tk) => !tk.revoked) || [];
  const now = Date.now();
  const sampleSpaceName = portalData?.mySpaces?.[0]?.name || 'my-app';
  const cliExample = `kubeberth login --server ${window.location.origin} --invite ${inviteCode || (zh ? '<邀请码>' : '<invite-code>')} --username ${portalData?.user?.username || 'alice'} --space ${sampleSpaceName}`;
  const teamDisplayName = (name?: string, id?: string) => (zh && (name === 'Default Team' || (!name && id === 'default'))) ? '默认团队' : (!zh && (name === '默认团队' || (!name && id === 'default'))) ? 'Default Team' : (name || id || '—');

  return (
    <div className="min-h-screen kb-portal text-slate-900 dark:text-zinc-100 flex flex-col">
      {/* Top Bar */}
      <header className="h-14 px-6 bg-white/80 dark:bg-zinc-950/80 backdrop-blur-xl border-b border-slate-200/80 dark:border-white/10 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <img
            src="/logo.jpg"
            alt="KubeBerth"
            className="w-8 h-8 rounded-xl object-cover shadow-sm border border-indigo-400/25"
          />
          <span className="font-bold text-sm">{t.brand.name}</span>
          {!portalData && (
            <span className="px-2 py-0.5 text-[10px] hidden sm:inline kb-mono font-semibold rounded-full bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-400/25">
              {portalTitle}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {(!portalData || canCreateTemplate) && (
            <button onClick={onBackToConsole} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
              <ArrowLeft className="w-3.5 h-3.5" />
              {portalData ? t.portal.backConsole : zh ? '账号登录' : 'Sign in'}
            </button>
          )}
          <button aria-label={theme === 'light' ? t.nav.themeDark : t.nav.themeLight} onClick={toggleTheme} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            {theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5 text-amber-400" />}
          </button>
          <button onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            <Globe className="w-3.5 h-3.5" />
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
          {portalData && (
            <>
              <button
                type="button"
                aria-label={zh ? '修改密码' : 'Change password'}
                title={zh ? '修改密码' : 'Change password'}
                onClick={() => { setPwdMsg(null); setPwdForm({ currentPassword: '', newPassword: '' }); setShowPwdModal(true); }}
                className="kb-btn-secondary py-1.5 px-2.5 text-xs"
              >
                <KeyRound className="w-3.5 h-3.5" />
              </button>
              <button aria-label={t.nav.logout} onClick={handleLogout} className="kb-btn-secondary py-1.5 px-2.5 text-xs text-rose-600">
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-4 sm:py-5 space-y-4">
        {!portalData && (
          <div className="kb-portal-intro">
            <div>
              <h1>{portalTitle}</h1>
              <p>{t.portal.subtitle}</p>
              <a href={guideURL(zh, 'first-deployment#claim')} className="kb-text-link" target="_blank" rel="noopener noreferrer">
                {zh ? '查看接入和部署示例' : 'Access and deployment guide'} →
              </a>
            </div>
          </div>
        )}

        {checking ? (
          <div className="text-center text-sm text-slate-400 py-10">{t.common.loading}</div>
        ) : !portalData ? (
          /* Step 1: Join via Team Invite Code */
          <div className="max-w-md mx-auto kb-border-beam">
            <div className="rounded-[15px] bg-white/95 dark:bg-zinc-900/95 p-6 space-y-4">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">{t.portal.joinTitle}</h2>
              {inviteInfo && (
                <div
                  className={`p-3 rounded-xl text-xs border space-y-1.5 ${
                    inviteInfo.valid
                      ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-400/30 text-emerald-800 dark:text-emerald-200'
                      : 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 text-rose-700'
                  }`}
                >
                  {inviteInfo.valid ? (
                    <>
                      <div className="font-medium">
                        {zh
                          ? `受邀加入「${teamDisplayName(inviteInfo.teamName, inviteInfo.teamId)}」 · 角色：${roleLabel(inviteInfo.role)}`
                          : `Invited to "${teamDisplayName(inviteInfo.teamName, inviteInfo.teamId)}" · Role: ${roleLabel(inviteInfo.role)}`}
                      </div>
                      {(inviteInfo.skillCount || inviteInfo.mcpCount) ? (
                        <div className="text-[11px] opacity-90">
                          {zh
                            ? `随团队自动同步：${inviteInfo.skillCount || 0} 个 Skill 规范 · ${inviteInfo.mcpCount || 0} 个受控 MCP`
                            : `Includes team AI kit: ${inviteInfo.skillCount || 0} Skills · ${inviteInfo.mcpCount || 0} MCPs`}
                        </div>
                      ) : null}
                      {inviteInfo.spaces && inviteInfo.spaces.length > 0 && (
                        <div className="pt-1 flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] font-medium">
                            {zh ? '加入即自动发包：' : 'Auto-issued packs:'}
                          </span>
                          {inviteInfo.spaces.map((sp) => (
                            <span
                              key={sp.id}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/80 dark:bg-zinc-900/70 border border-emerald-200/80 dark:border-emerald-400/30 text-[11px]"
                            >
                              <KeyRound className="w-3 h-3" />
                              {sp.name}
                            </span>
                          ))}
                          <span className="text-[11px] opacity-80">
                            ({presetLabel(inviteInfo.grantPreset)} · {inviteInfo.grantTtlDays ? `${inviteInfo.grantTtlDays}${zh ? '天' : 'd'}` : (zh ? '长期' : 'Never')})
                          </span>
                        </div>
                      )}
                    </>
                  ) : (
                    zh ? '邀请码已过期或达到使用上限，请联系团队管理员。' : 'Invite code expired or usage limit reached'
                  )}
                </div>
              )}
              {!inviteInfo && inviteInvalid && (
                <div className="p-3 rounded-xl text-xs border bg-rose-50 dark:bg-rose-500/10 border-rose-200 text-rose-700 dark:text-rose-300">
                  {zh ? '邀请码不存在或已撤销，请核对后重试。' : 'Invite code not found or revoked.'}
                </div>
              )}
              {errMsg && (
                <div className="p-3 rounded-xl text-xs bg-rose-50 dark:bg-rose-500/10 border border-rose-200 text-rose-700 dark:text-rose-300">
                  {errMsg}
                </div>
              )}
              <form onSubmit={handleJoin} className="space-y-3">
                <div>
                  <label className="kb-label">{t.portal.inviteCode} *</label>
                  <input
                    required
                    placeholder="kb-inv-..."
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value)}
                    className="kb-input kb-mono"
                  />
                </div>
                <div>
                  <label className="kb-label">{t.portal.username} *</label>
                  <input
                    required
                    placeholder="alice"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="kb-input kb-mono"
                  />
                </div>
                <div>
                  <label className="kb-label">{t.portal.displayName}</label>
                  <input
                    placeholder={zh ? '张三' : 'Alice (PM)'}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    className="kb-input"
                  />
                </div>
                <div>
                  <label className="kb-label">{t.portal.password}</label>
                  <input
                    type="password"
                    placeholder={zh ? '至少 6 个字符，选填' : 'Min 6 chars (optional)'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="kb-input"
                  />
                </div>
                <button type="submit" disabled={submitting} className="kb-btn-primary w-full py-2.5">
                  {submitting ? t.common.loading : t.portal.joinBtn}
                </button>
              </form>
              <div className="pt-2 border-t border-slate-200/80 dark:border-white/10 text-center">
                <button type="button" onClick={onBackToConsole} className="kb-text-link text-xs cursor-pointer">
                  {zh ? '已有账号？返回统一登录 →' : 'Already have an account? Sign in →'}
                </button>
              </div>
            </div>
          </div>
        ) : (
          /* Step 2: Signed-in Employee Self-Service Workbench */
          <div className="space-y-6">
            {inviteCodeFromUrl && !inviteHandled && (
              <div role="status" className="rounded-xl border border-indigo-200 dark:border-indigo-500/35 bg-indigo-50/80 dark:bg-indigo-500/10 p-4 text-xs text-slate-800 dark:text-zinc-100 space-y-2.5">
                {inviteInvalid ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-rose-700 dark:text-rose-300">
                    <span>{zh ? `链接中的邀请码（${inviteCodeFromUrl}）不存在或已撤销。` : `Invite code (${inviteCodeFromUrl}) was not found or has been revoked.`}</span>
                  </div>
                ) : inviteInfo ? (
                  <>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="font-semibold text-sm text-indigo-900 dark:text-indigo-200 flex items-center gap-2 flex-wrap">
                          <Sparkles className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                          <span>
                            {zh
                              ? `收到团队「${teamDisplayName(inviteInfo.teamName, inviteInfo.teamId)}」的邀请`
                              : `You are invited to team "${teamDisplayName(inviteInfo.teamName, inviteInfo.teamId)}"`}
                          </span>
                          <span className="px-2 py-0.5 rounded-full bg-white/80 dark:bg-zinc-900/70 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-400/30">
                            {roleLabel(inviteInfo.role)}
                          </span>
                        </div>
                        <p className="text-slate-600 dark:text-zinc-300">
                          {zh
                            ? `当前账号为 @${portalData.user.username}。你可以直接接受邀请加入该团队并一键领取下方项目空间的实名 AI 接入包（已有的其他项目授权不受影响）。`
                            : `Signed in as @${portalData.user.username}. Accept this invite directly to join the team and claim AI Access Packs for the spaces below without affecting your existing grants.`}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={acceptingInvite || !inviteInfo.valid}
                          onClick={handleAcceptInviteSignedIn}
                          className="kb-btn-primary py-1.5 px-3 text-xs disabled:opacity-50"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          {acceptingInvite
                            ? t.common.loading
                            : inviteInfo.spaces && inviteInfo.spaces.length > 0
                              ? (zh ? '接受邀请并领取接入包' : 'Accept & claim packs')
                              : (zh ? '接受并加入团队' : 'Accept & join team')}
                        </button>
                        <button
                          type="button"
                          onClick={handleLogout}
                          className="kb-btn-secondary py-1.5 px-2.5 text-xs"
                        >
                          {zh ? '换新账号测试' : 'Use another account'}
                        </button>
                      </div>
                    </div>
                    {!inviteInfo.valid && (
                      <div className="text-rose-700 dark:text-rose-300 font-medium">
                        {zh ? '该邀请码已过期或达到使用上限，请联系团队管理员重新生成。' : 'This invite code has expired or reached its limit.'}
                      </div>
                    )}
                    {inviteInfo.spaces && inviteInfo.spaces.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <span className="text-[11px] text-slate-500 dark:text-zinc-400">{zh ? '关联项目空间：' : 'Bound spaces:'}</span>
                        {inviteInfo.spaces.map((sp) => {
                          const alreadyActive = myGrants.some((tk) => tk.spaceId === sp.id && grantActive(tk, now));
                          return (
                            <span
                              key={sp.id}
                              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] border ${
                                alreadyActive
                                  ? 'bg-slate-100 dark:bg-zinc-800 border-slate-200 dark:border-white/10 text-slate-500 dark:text-zinc-400'
                                  : 'bg-white dark:bg-zinc-900 border-emerald-200 dark:border-emerald-400/30 text-emerald-700 dark:text-emerald-300 font-medium'
                              }`}
                            >
                              <span>{sp.name}</span>
                              <span className="kb-mono text-[10px] opacity-75">{sp.namespace}</span>
                              <span className="text-[10px]">
                                {alreadyActive ? (zh ? '· 已有生效授权' : '· Active') : (zh ? '· 将自动签发' : '· Will issue')}
                              </span>
                            </span>
                          );
                        })}
                        <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                          ({presetLabel(inviteInfo.grantPreset)} · {inviteInfo.grantTtlDays ? `${inviteInfo.grantTtlDays}${zh ? '天' : 'd'}` : (zh ? '长期' : 'Never')})
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <span>{t.common.loading}</span>
                )}
              </div>
            )}
            {inviteBannerMsg && (
              <div role="status" className="rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/80 dark:bg-emerald-500/10 p-3 text-xs text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-3">
                <span>{inviteBannerMsg}</span>
                <button type="button" onClick={() => setInviteBannerMsg('')} className="text-emerald-700 dark:text-emerald-300 hover:underline shrink-0 cursor-pointer">
                  {t.common.close}
                </button>
              </div>
            )}
            {requestedRoute && !routeNoticeDismissed && (() => {
              const matchedSpace = requestedRoute.spaceId
                ? portalData.mySpaces.find((sp) => sp.id === requestedRoute.spaceId)
                : undefined;
              const matchedTrack = requestedRoute.trackId
                ? reviewReleases.find((r) => r.trackId === requestedRoute.trackId)
                : undefined;
              if (matchedSpace || matchedTrack) return null;
              return (
                <div role="status" className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-3">
                  <span>
                    {zh
                      ? '当前账号为成员视角，已回到我的工作空间；该链接需要管理员权限或不属于当前账号可访问范围。'
                      : 'Returned to My Workspace. The requested link requires console permissions or is outside your assigned scope.'}
                  </span>
                  <button type="button" onClick={() => setRouteNoticeDismissed(true)} className="shrink-0 underline cursor-pointer">
                    {t.common.close}
                  </button>
                </div>
              );
            })()}
            {/* Compact single-line workspace header */}
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5 pb-2 border-b border-slate-200/80 dark:border-white/10">
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 min-w-0">
                <h1 className="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-white">{portalTitle}</h1>
                <span className="text-xs font-medium text-slate-700 dark:text-zinc-200">
                  {portalData.user.displayName || portalData.user.username}
                  {portalData.user.displayName && portalData.user.displayName !== portalData.user.username && (
                    <span className="kb-mono text-slate-500 dark:text-zinc-400 ml-1">@{portalData.user.username}</span>
                  )}
                </span>
                {(() => {
                  const teamNameById = new Map((portalData.teams || []).map((tm) => [tm.id, tm.name]));
                  if (portalData.team?.id && portalData.team?.name) {
                    teamNameById.set(portalData.team.id, portalData.team.name);
                  }
                  if (portalData.user.memberships && portalData.user.memberships.length > 1) {
                    return portalData.user.memberships.map((ms) => (
                      <span
                        key={ms.teamId}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-50/70 dark:bg-indigo-500/15 text-slate-700 dark:text-zinc-200 text-[11px]"
                      >
                        {teamDisplayName(ms.teamName || teamNameById.get(ms.teamId), ms.teamId)} · {roleLabel(ms.role)}
                      </span>
                    ));
                  }
                  return (
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {teamDisplayName(portalData.team?.name || teamNameById.get(portalData.user.teamId || ''), portalData.user.teamId)} · {roleLabel(portalData.user.role)}
                    </span>
                  );
                })()}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                {canCreateTemplate && (
                  <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-zinc-300 text-[11px]">
                    {zh ? '当前为本人账号（非模拟其他成员）' : 'Viewing as your own account'}
                  </span>
                )}
                {portalData.teamLeads && portalData.teamLeads.length > 0 && (
                  <span>
                    {zh ? '负责人：' : 'Lead: '}
                    {portalData.teamLeads.map((l) => l.displayName || l.username).join('、')}
                  </span>
                )}
              </div>
            </div>

            {errMsg && (
              <div className="p-3 rounded-xl text-xs bg-rose-50 dark:bg-rose-500/10 border border-rose-200 text-rose-700 dark:text-rose-300">
                {errMsg}
              </div>
            )}

            {issuedPacks.length > 0 && (
              <AccessPackIssuedModal
                pack={issuedPacks[Math.min(activePackIdx, issuedPacks.length - 1)]}
                onClose={() => setIssuedPacks([])}
                headerSlot={
                  issuedPacks.length > 1 ? (
                    <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-500/30 bg-indigo-50/70 dark:bg-indigo-500/10 px-3.5 py-2.5 space-y-2 text-xs">
                      <div className="font-medium text-indigo-900 dark:text-indigo-200">
                        {zh
                          ? `已为你自动签发 ${issuedPacks.length} 份项目空间 AI 接入包（均已含团队 Skill & MCP），点击切换逐个下载或复制：`
                          : `Auto-issued ${issuedPacks.length} AI Access Packs (with team Skills & MCPs). Switch spaces below:`}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {issuedPacks.map((pk, idx) => (
                          <button
                            key={pk.token?.id || idx}
                            type="button"
                            onClick={() => setActivePackIdx(idx)}
                            className={`px-2.5 py-1 rounded-lg font-medium transition-colors cursor-pointer ${
                              idx === activePackIdx
                                ? 'bg-indigo-600 text-white shadow-xs'
                                : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 border border-slate-200 dark:border-white/10 hover:border-indigo-400'
                            }`}
                          >
                            {idx + 1}/{issuedPacks.length} · {pk.token?.spaceName || pk.token?.namespace || `#${idx + 1}`}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : undefined
                }
              />
            )}

            {(() => {
              const envRank = (env?: string) => {
                const e = (env || '').toLowerCase();
                if (e === 'dev' || e === 'development') return 0;
                if (e === 'test' || e === 'staging') return 1;
                if (e === 'prod' || e === 'production') return 2;
                return 3;
              };
              const sortedSpaces = [...portalData.mySpaces].sort(
                (a, b) => envRank(a.environment || a.clusterEnv) - envRank(b.environment || b.clusterEnv)
              );
              const mySpaceIds = new Set(portalData.mySpaces.map((sp) => sp.id));
              const grantForSpace = (spaceId: string) => {
                const matching = myGrants.filter((tk) => tk.spaceId === spaceId);
                return matching.find((tk) => grantActive(tk, now)) || matching[0];
              };
              const extraGrants = myGrants.filter((tk) => !tk.spaceId || !mySpaceIds.has(tk.spaceId));
              const projectSpacesCard = (
                <div className="kb-card p-4 sm:p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
                      <Layers className="w-4 h-4 text-indigo-500" />
                      {zh ? '项目空间' : 'Project Spaces'} ({portalData.mySpaces.length})
                    </h3>
                  </div>
                  {portalData.mySpaces.length === 0 && extraGrants.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 dark:border-white/15 bg-slate-50/70 dark:bg-white/[0.02] p-4 text-xs text-slate-600 dark:text-zinc-300 space-y-1.5">
                      <p className="font-medium text-slate-800 dark:text-zinc-100">
                        {zh ? '目前还没有分配给你的项目空间' : 'No project spaces assigned to you yet'}
                      </p>
                      <p>
                        {zh
                          ? '项目空间由团队管理员创建并授权。管理员签发授权或发送绑定了项目空间的邀请链接后，你的项目空间与实名 AI 接入包会自动出现在这里。'
                          : 'Project spaces are created and granted by your Team Admin. Once granted—or claimed via a space-bound invite link—they appear here automatically.'}
                        {portalData.teamLeads && portalData.teamLeads.length > 0
                          ? (zh ? ` 可联系团队管理员：${portalData.teamLeads.map((l) => l.displayName || l.username).join('、')}。` : ` Contact your Team Admin: ${portalData.teamLeads.map((l) => l.displayName || l.username).join(', ')}.`)
                          : ''}
                      </p>
                    </div>
                  ) : null}
                  {sortedSpaces.length > 0 && (
                    <div className="space-y-2">
                      {sortedSpaces.map((sp) => {
                        const grant = grantForSpace(sp.id);
                        const active = grant ? grantActive(grant, now) : false;
                        const guideOpen = openGuideSpaceId === sp.id;
                        const envLower = (sp.environment || sp.clusterEnv || '').toLowerCase();
                        const isProdSpace = envLower === 'prod' || envLower === 'production';
                        const matchedRelease = reviewReleases.find((r) => r.spaceId === sp.id);
                        const matchedStatus = matchedRelease ? describePortalReviewReleaseStatus(matchedRelease, zh) : null;
                        const approvedUrls = (matchedRelease?.accessUrls || []).filter((u) => /^https?:\/\//i.test(u));
                        return (
                          <div
                            key={sp.id}
                            className={`p-3 sm:p-3.5 rounded-xl bg-slate-50/90 dark:bg-zinc-900 border transition-colors space-y-2.5 ${
                              requestedRoute?.spaceId === sp.id
                                ? 'border-indigo-400 dark:border-indigo-400/60'
                                : 'border-slate-200/80 dark:border-white/10 hover:border-indigo-200 dark:hover:border-indigo-500/30'
                            }`}
                          >
                            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-zinc-200">
                                    {formatEnvLabel(sp.environment || sp.clusterEnv, zh)}
                                  </span>
                                  <span className="text-sm font-semibold text-slate-900 dark:text-white">{sp.name}</span>
                                  {isProdSpace && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-400/25">
                                      {zh ? '只读' : 'Read-only'}
                                    </span>
                                  )}
                                  {matchedRelease?.version && (
                                    <span className="text-[10px] kb-mono px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                                      {matchedRelease.version}
                                    </span>
                                  )}
                                  {matchedStatus && (
                                    <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                                      {matchedStatus.label}
                                    </span>
                                  )}
                                  {grant && (
                                    <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium kb-mono ${active ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'}`}>
                                      {active
                                        ? (grant.expiresAt ? `${zh ? '授权至' : 'Until'} ${grant.expiresAt.slice(0, 10)}` : zh ? '授权长期有效' : 'Active')
                                        : zh ? '授权已过期' : 'Expired'}
                                    </span>
                                  )}
                                  {matchedRelease && (
                                    approvedUrls.length > 0 ? (
                                      <a
                                        href={approvedUrls[0]}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline whitespace-nowrap ml-1"
                                      >
                                        {zh ? '打开应用 ↗' : 'Open app ↗'}
                                      </a>
                                    ) : (
                                      <span className="text-[11px] text-slate-500 dark:text-zinc-400 ml-1">
                                        {zh ? '暂无已登记访问地址' : 'No registered URL'}
                                      </span>
                                    )
                                  )}
                                </div>
                              </div>
                              <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  aria-expanded={openInspectSpaceId === sp.id}
                                  onClick={() => {
                                    const next = openInspectSpaceId === sp.id ? null : sp.id;
                                    setOpenInspectSpaceId(next);
                                    if (next) setOpenGuideSpaceId(null);
                                  }}
                                  className="kb-btn-primary py-1 px-2.5 text-xs"
                                >
                                  <Layers className="w-3 h-3" />
                                  {zh ? (openInspectSpaceId === sp.id ? '收起状态' : '服务与日志') : (openInspectSpaceId === sp.id ? 'Hide status' : 'Status & logs')}
                                </button>
                                <button
                                  type="button"
                                  aria-expanded={guideOpen}
                                  onClick={() => {
                                    const next = guideOpen ? null : sp.id;
                                    setOpenGuideSpaceId(next);
                                    if (next) setOpenInspectSpaceId(null);
                                  }}
                                  className="kb-btn-secondary py-1 px-2.5 text-xs"
                                >
                                  <KeyRound className="w-3 h-3 text-cyan-600" />
                                  {zh ? '连接指引' : 'Connect guide'}
                                </button>
                                {grant && (
                                  grant.expiresAt && !active ? (
                                    <span className="text-xs text-amber-700 dark:text-amber-300">
                                      {zh ? '授权已过期，请联系管理员重新签发' : 'Expired — ask an admin to reissue'}
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => handleRenew(grant.id)}
                                      className="kb-btn-secondary py-1 px-2.5 text-xs"
                                    >
                                      <RotateCw className="w-3 h-3" />
                                      {t.portal.renewToken}
                                    </button>
                                  )
                                )}
                                {canCreateTemplate && (
                                  <a
                                    href={'#/spaces/' + encodeURIComponent(sp.id)}
                                    className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline px-1"
                                  >
                                    {zh ? '进入控制台查看 →' : 'Open in console →'}
                                  </a>
                                )}
                              </div>
                            </div>
                            {openInspectSpaceId === sp.id && (
                              <PortalSpaceInspector
                                spaceId={sp.id}
                                spaceName={sp.name}
                                zh={zh}
                                onClose={() => setOpenInspectSpaceId(null)}
                              />
                            )}
                            {guideOpen && (() => {
                              const spaceKit = teamKitsState === 'ready' ? teamKits.find((k) => k.teamId === sp.teamId) : undefined;
                              const builtinOff = spaceKit ? !spaceKit.includeBuiltinMcp : false;
                              return (
                                <div className="rounded-lg bg-white dark:bg-zinc-950 border border-slate-200/80 dark:border-white/10 p-3 text-xs text-slate-600 dark:text-zinc-300 space-y-1.5">
                                  <div className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono">
                                    {sp.clusterName || sp.clusterId} · {t.common.namespace} {sp.namespace} · {sp.quota.cpuLimit} CPU / {sp.quota.memoryLimit}
                                    {sp.ttlExpiresAt ? ` · ${zh ? '到期' : 'Expires'} ${formatTime(sp.ttlExpiresAt)}` : ''}
                                  </div>
                                  <div>
                                    <strong className="text-slate-800 dark:text-zinc-100">{zh ? '1. 空间与 MCP 边界：' : '1. Space & MCP scope: '}</strong>
                                    {builtinOff ? (
                                      <span>
                                        {zh
                                          ? '当前团队已关闭内置 KubeBerth MCP 随包下发，请使用接入包内的 kubeconfig.yaml 与 SKILL.md 访问本空间'
                                          : 'Built-in KubeBerth MCP is disabled for this team; use kubeconfig.yaml + SKILL.en.md from your pack'}
                                      </span>
                                    ) : (
                                      <>
                                        <code className="kb-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10">{`${window.location.origin}/mcp`}</code>
                                      </>
                                    )}
                                    <span className="ml-2">{zh ? '目标命名空间：' : 'Namespace: '}</span>
                                    <code className="kb-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10">{sp.namespace}</code>
                                  </div>
                                  <div>
                                    <strong className="text-slate-800 dark:text-zinc-100">{zh ? '2. 接入步骤：' : '2. Workflow: '}</strong>
                                    {builtinOff
                                      ? zh
                                        ? '解压完整接入包并执行 ./install-ai-env.sh，加载私有 kubeconfig（若团队绑定了外部 MCP，按模板配置对应外部环境变量），再通过 kubectl port-forward 在本机自测。'
                                        : 'Unzip your access pack, run ./install-ai-env.sh to load the private kubeconfig (and external MCP env vars if any), then test via kubectl port-forward.'
                                      : zh
                                        ? '把领取或续期时复制的完整 MCP 配置（仅内置项带空间凭据，外部服务保持环境变量占位）粘贴到本地客户端，先让 AI 调用 get_space_context 自查授权范围，再部署应用并通过 kubectl port-forward 在本机自测。'
                                        : 'Paste your MCP config into Cursor / Claude Code / Codex, ask AI to call get_space_context first, then deploy and test locally via kubectl port-forward.'}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                    {zh
                                      ? '提示：这里不会重复显示明文凭据；如需重新获取带空间凭据的完整接入包，点击「续期并更换接入包」即可重新签发（旧凭据会同步失效）。'
                                      : 'Credentials are not shown again for safety. Click Renew to issue a fresh credentialed pack (the old credential will be revoked).'}
                                  </div>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {extraGrants.length > 0 && (
                    <div className="pt-2 border-t border-slate-200/70 dark:border-white/10 space-y-2">
                      <div className="text-xs font-semibold text-slate-500 dark:text-zinc-400">
                        {zh ? '其他已授权空间' : 'Other authorized spaces'} ({extraGrants.length})
                      </div>
                      {extraGrants.map((tk) => {
                        const active = grantActive(tk, now);
                        return (
                          <div
                            key={tk.id}
                            className="p-3 rounded-xl bg-slate-50 dark:bg-zinc-900 border border-slate-200/70 dark:border-white/10 flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="text-sm font-semibold truncate">{tk.name}</div>
                              <div className="text-[11px] kb-mono text-slate-500">
                                {tk.spaceName || tk.namespace} · {tk.expiresAt
                                  ? `${zh ? '到期时间' : 'Expires'} ${formatTime(tk.expiresAt)}`
                                  : zh ? '长期有效' : 'No expiry'}
                              </div>
                            </div>
                            {tk.expiresAt && !active ? (
                              <span className="text-xs text-amber-700 dark:text-amber-300">
                                {zh ? '已过期，请联系管理员重新授权' : 'Expired. Request a new grant from your administrator.'}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleRenew(tk.id)}
                                className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                              >
                                <RotateCw className="w-3 h-3" />
                                {t.portal.renewToken}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
              return projectSpacesCard;
            })()}

            {hasReviewReleases && (() => {
              const { current: currentReviewReleases, history: historyReviewReleases } = partitionPortalReviewReleases(reviewReleases);
              const toneClass = (tone: 'emerald' | 'indigo' | 'amber' | 'rose' | 'slate') =>
                tone === 'emerald'
                  ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : tone === 'indigo'
                    ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : tone === 'rose'
                      ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : tone === 'slate'
                        ? 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
                        : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
              const renderReviewRow = (rel: typeof reviewReleases[number], isHistory = false) => {
                const statusInfo = describePortalReviewReleaseStatus(rel, zh);
                const summary = `${rel.trackName} ${rel.version} (${rel.stage === 'prod' ? 'prod' : 'test'} / ${rel.spaceName}) - ${statusInfo.label}${rel.accessUrls.length ? ' - ' + rel.accessUrls.join(', ') : ''}`;
                const rk = `${rel.trackId}:${rel.stage}:${rel.version}`;
                return (
                  <div key={`${rel.releaseId}-${rel.stage}`} className={`py-3 flex flex-wrap items-start justify-between gap-3 text-xs ${isHistory ? 'opacity-80' : ''}`}>
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-sm text-slate-900 dark:text-white">{rel.trackName}</span>
                        <span className="kb-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200">{rel.version}</span>
                        <span className={`px-2 py-0.5 rounded-full font-medium ${toneClass(statusInfo.tone)}`}>{statusInfo.label}</span>
                        {isHistory && (
                          <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400">
                            {zh ? '历史记录' : 'Historical'}
                          </span>
                        )}
                      </div>
                      <div className="text-slate-500 dark:text-zinc-400">
                        {rel.stage === 'prod' ? (zh ? '生产空间' : 'Prod space') : (zh ? '测试空间' : 'Test space')}: {rel.spaceName} (<span className="kb-mono">{rel.namespace}</span>)
                        {rel.updatedAt ? ` · ${formatTime(rel.updatedAt)}` : ''}
                      </div>
                      {rel.notes && <div className="text-slate-700 dark:text-zinc-300">{rel.notes}</div>}
                      {!isHistory && (
                        rel.accessUrls.length > 0 ? (
                          <div className="flex flex-wrap gap-2 pt-0.5">
                            {rel.accessUrls.map((u) => (
                              <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="kb-text-link kb-mono">{u}</a>
                            ))}
                          </div>
                        ) : (
                          <div className="text-slate-500 dark:text-zinc-400">
                            {zh ? '暂无已登记的外部访问地址，如需访问请联系开发或负责人提供预览路由或端口转发方式。' : 'No registered external URL; ask engineering for a preview route or port-forward.'}
                          </div>
                        )
                      )}
                    </div>
                    {!isHistory && (
                      <button
                        type="button"
                        className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                        onClick={async () => {
                          const ok = await copyToClipboard(summary);
                          if (ok) {
                            setCopiedReleaseKey(rk);
                            setTimeout(() => setCopiedReleaseKey(''), 1800);
                          }
                        }}
                      >
                        {copiedReleaseKey === rk
                          ? (zh ? '已复制' : 'Copied')
                          : (zh ? '复制验收信息' : 'Copy summary')}
                      </button>
                    )}
                  </div>
                );
              };
              return (
                <SpotlightCard className="p-5">
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-base font-bold text-slate-900 dark:text-white">
                        {zh ? `当前可体验与待验收版本 (${currentReviewReleases.length})` : `Current releases for review & preview (${currentReviewReleases.length})`}
                      </h2>
                      {portalData.team?.approverName && (
                        <span className="text-xs text-slate-500 dark:text-zinc-400">
                          {zh ? '反馈对象：' : 'Feedback contact: '}
                          {[portalData.team.approverName, portalData.team.approverContact].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </div>
                    <div className="divide-y divide-slate-100 dark:divide-white/10">
                      {currentReviewReleases.map((rel) => renderReviewRow(rel, false))}
                    </div>
                    {historyReviewReleases.length > 0 && (
                      <details className="rounded-xl border border-slate-200/70 dark:border-white/10 bg-slate-50/60 dark:bg-white/[0.02] px-3.5 py-2.5 text-xs">
                        <summary className="cursor-pointer font-medium text-slate-600 dark:text-zinc-300 select-none">
                          {zh
                            ? `历史验收记录 (${historyReviewReleases.length}) · 已被上方当前版本替代`
                            : `Past verified releases (${historyReviewReleases.length}) · superseded by current version`}
                        </summary>
                        <div className="mt-2 divide-y divide-slate-200/60 dark:divide-white/10">
                          {historyReviewReleases.map((rel) => renderReviewRow(rel, true))}
                        </div>
                      </details>
                    )}
                  </div>
                </SpotlightCard>
              );
            })()}

            {/* Team AI Kit: Skills & MCPs (Token-free rule sync + explicit failure & zero-config honesty) */}
            {teamKitsState === 'error' ? (
              <SpotlightCard className="p-5">
                <div role="status" className="space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-bold text-sm text-amber-800 dark:text-amber-200">
                      <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                      <span>{zh ? '团队 AI 规范与工具配置读取失败' : 'Team AI Skills & MCP configuration unavailable'}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void reloadTeamKitsOnly()}
                      className="kb-btn-secondary py-1 px-2.5 text-xs"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      {zh ? '重试读取' : 'Retry'}
                    </button>
                  </div>
                  <p className="text-slate-600 dark:text-zinc-300 leading-relaxed">
                    {zh
                      ? '未能获取当前团队绑定的 Skill 与 MCP 清单（状态未知，不显示默认数量）。你已持有的项目空间授权仍可正常使用，请稍后重试刷新。'
                      : 'Unable to verify bound team Skills and MCPs (status unknown; default counts are suppressed). Existing space grants remain active — retry shortly.'}
                  </p>
                </div>
              </SpotlightCard>
            ) : teamKitsState === 'ready' && teamKits.length > 0 ? (
              <SpotlightCard className="p-5">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <Sparkles className="w-4 h-4 text-indigo-500" />
                        <h2 className="text-base font-bold text-slate-900 dark:text-white">
                          {zh ? '团队 AI 规范与工具（Skill & MCP）' : 'Team AI Skills & MCP Catalog'}
                        </h2>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                        {zh
                          ? '以下团队规范与 MCP 模板会自动打入空间 AI 接入包；此处复制或下载的均为零明文凭据规则包（${ENV_VAR} 占位，绝不暴露或传播空间凭据）。如需获取含空间凭据的完整接入包，请在上方项目空间点击「续期并更换接入包」或通过空间邀请链接领取。'
                          : 'Bundled into every space AI Access Pack. Templates copied or downloaded here are strictly credential-free (${ENV_VAR} placeholders). To obtain a space-credentialed pack, use Renew on an authorized project space above.'}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-3">
                    {teamKits.map((tk) => {
                      const sanitizedKitMcp = sanitizeMcpTemplateJson(
                        tk.mcpTemplateJson,
                        tk.includeBuiltinMcp,
                        tk.mcpTemplateJson ? undefined : portalData?.mcpUrl,
                        '',
                        tk.summary?.mcpSlugs
                      );
                      const mcpCount = Object.keys(sanitizedKitMcp.servers).length;
                      return (
                        <div
                          key={tk.teamId}
                          className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02] p-4 space-y-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-semibold text-sm text-slate-900 dark:text-white">
                                {teamDisplayName(tk.teamName, tk.teamId)}
                              </span>
                              <span className="px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[11px] font-medium">
                                {tk.skills.length} {zh ? '个规范 Skill' : 'Skills'}
                              </span>
                              <span className="px-2 py-0.5 rounded-md bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 text-[11px] font-medium">
                                {mcpCount} {zh ? '个 MCP' : 'MCPs'}
                              </span>
                              <span className="text-[11px] kb-mono text-slate-400">hash {tk.kitHash}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={async () => {
                                  if (await copyToClipboard(sanitizedKitMcp.templateJson)) {
                                    setCopiedKitMcpTeamId(tk.teamId);
                                    setTimeout(() => setCopiedKitMcpTeamId(''), 1800);
                                  }
                                }}
                                className="kb-btn-secondary py-1.5 px-3 text-xs"
                              >
                                {copiedKitMcpTeamId === tk.teamId ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                                ) : (
                                  <FileCode2 className="w-3.5 h-3.5" />
                                )}
                                {copiedKitMcpTeamId === tk.teamId
                                  ? t.common.copied
                                  : zh
                                    ? '复制零明文 MCP 模板'
                                    : 'Copy MCP template'}
                              </button>
                              <button
                                type="button"
                                disabled={downloadingKitTeamId === tk.teamId}
                                onClick={async () => {
                                  setDownloadingKitTeamId(tk.teamId);
                                  try {
                                    await api.portalDownloadAIKitZip(tk.teamId, `kubeberth-ai-kit-${tk.teamId}.zip`);
                                  } catch (e: any) {
                                    alert(e?.message || (zh ? '下载失败' : 'Download failed'));
                                  } finally {
                                    setDownloadingKitTeamId('');
                                  }
                                }}
                                className="kb-btn-secondary py-1.5 px-3 text-xs"
                              >
                                <RotateCw className={`w-3.5 h-3.5 ${downloadingKitTeamId === tk.teamId ? 'animate-spin' : ''}`} />
                                {zh ? '下载纯规则同步包 (.zip)' : 'Download rules sync (.zip)'}
                              </button>
                            </div>
                          </div>

                          {tk.skills.length > 0 ? (
                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                              {tk.skills.map((sk) => (
                                <button
                                  key={sk.id}
                                  type="button"
                                  onClick={() => setInspectSkill(sk)}
                                  className="text-left rounded-lg border border-slate-200/80 dark:border-white/10 bg-white dark:bg-zinc-900/70 p-2.5 hover:border-indigo-400 transition-colors cursor-pointer space-y-1"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-medium text-xs text-slate-900 dark:text-white truncate">{sk.name}</span>
                                    <span className="text-[10px] kb-mono text-slate-400 shrink-0">v{sk.version}</span>
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-zinc-400 line-clamp-2">{sk.description}</div>
                                </button>
                              ))}
                            </div>
                          ) : (
                            <div className="text-xs text-slate-500 dark:text-zinc-400">
                              {zh ? '当前团队未绑定额外规范 Skill（0 个规范 Skill）。' : 'No team Skills configured for this team (0 Skills).'}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-300">
                            <span className="text-slate-400">{zh ? '随包 MCP：' : 'Bundled MCPs:'}</span>
                            {!sanitizedKitMcp.includeBuiltinMcp && tk.mcps.length === 0 ? (
                              <span className="text-slate-500 dark:text-zinc-400">
                                {zh ? '未启用（内置已关闭 · 0 外部 MCP）' : 'None enabled (built-in off · 0 external)'}
                              </span>
                            ) : (
                              <>
                                {sanitizedKitMcp.includeBuiltinMcp && (
                                  <span className="px-2 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono text-[10px]">
                                    kubeberth ({zh ? '内置受控' : 'governed'})
                                  </span>
                                )}
                                {tk.mcps.map((srv) => (
                                  <span key={srv.id} className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 kb-mono text-[10px]">
                                    {srv.slug} ({srv.transport})
                                  </span>
                                ))}
                              </>
                            )}
                          </div>

                          <details className="rounded-lg border border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/60 px-3 py-2 text-xs">
                            <summary className="cursor-pointer font-medium text-slate-700 dark:text-zinc-300">
                              {zh
                                ? '▸ mcp/mcp.template.json 预览（与纯规则同步包一致 · 零明文凭据）'
                                : '▸ mcp/mcp.template.json preview (matches rules sync ZIP · credential-free)'}
                            </summary>
                            <pre className="mt-2 p-3 rounded-lg bg-slate-950 text-zinc-200 text-[11px] kb-mono overflow-auto max-h-48 border border-white/10">
                              {sanitizedKitMcp.templateJson}
                            </pre>
                          </details>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </SpotlightCard>
            ) : null}

            {/* Compact CLI tip placed below workspace & review releases */}
            {(portalData.mySpaces.length > 0 || myGrants.length > 0) && (
              <details className="kb-card px-4 py-2.5 min-w-0 max-w-full text-xs text-slate-600 dark:text-zinc-300">
                <summary className="cursor-pointer font-medium text-slate-700 dark:text-zinc-200 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors">
                  <Terminal className="inline w-3.5 h-3.5 text-indigo-500 mr-1.5" />
                  {t.portal.cliTip}
                </summary>
                <p className="my-2 text-slate-500 dark:text-zinc-400">
                  {zh ? '适合习惯终端的开发者，需先在本机安装 kubeberth 命令行工具（' : 'Requires the kubeberth CLI ('}
                  <a className="kb-text-link" href={guideURL(zh, 'quickstart#install')} target="_blank" rel="noopener noreferrer">
                    {zh ? '查看安装方式' : 'install guide'}
                  </a>
                  {zh ? '），并将命令中的邀请码、用户名和空间名称替换为实际值。' : '), then replace invite, username and space name.'}
                </p>
                <div className="flex items-center justify-between gap-2 text-xs kb-mono bg-slate-100/90 dark:bg-zinc-900 px-3 py-2 rounded-xl border border-slate-200 dark:border-white/10">
                  <span className="break-all">{cliExample}</span>
                  <button
                    aria-label={copiedCli ? t.common.copied : t.common.copy}
                    onClick={async () => {
                      await copyToClipboard(cliExample);
                      setCopiedCli(true);
                      setTimeout(() => setCopiedCli(false), 1800);
                    }}
                    className="text-indigo-600 dark:text-indigo-400 cursor-pointer shrink-0 p-1"
                  >
                    {copiedCli ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </details>
            )}

          </div>
        )}
      </main>

      {inspectSkill && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setInspectSkill(null)}>
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-2xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="px-5 py-3.5 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{inspectSkill.name}</h3>
                <div className="text-[11px] kb-mono text-slate-400">skills/{inspectSkill.slug}/SKILL.md · v{inspectSkill.version}</div>
              </div>
              <button type="button" onClick={() => setInspectSkill(null)} className="kb-btn-secondary py-1 px-2.5 text-xs">
                {t.common.close}
              </button>
            </div>
            <pre className="p-5 overflow-auto text-xs kb-mono bg-slate-950 text-zinc-200 whitespace-pre-wrap leading-relaxed flex-1">
              {inspectSkill.content}
            </pre>
          </div>
        </div>
      )}

      {showPwdModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setShowPwdModal(false)}>
          <form
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-sm p-5 space-y-3.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              setPwdMsg(null);
              try {
                const res = await api.changePassword(pwdForm.currentPassword, pwdForm.newPassword);
                if (res && (res as any).token) {
                  localStorage.setItem('kb_token', (res as any).token);
                }
                setPwdMsg({ ok: true, text: zh ? '密码已更新，其他设备会话已失效。' : 'Password updated. Other sessions revoked.' });
                setPwdForm({ currentPassword: '', newPassword: '' });
              } catch (err: any) {
                setPwdMsg({ ok: false, text: err?.message || (zh ? '修改失败' : 'Update failed') });
              }
            }}
          >
            <h3 className="text-base font-semibold text-slate-900 dark:text-white">{zh ? '修改登录密码' : 'Change Password'}</h3>
            {pwdMsg && (
              <div className={`text-xs rounded-xl p-2.5 border ${pwdMsg.ok ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-200' : 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-200'}`}>
                {pwdMsg.text}
              </div>
            )}
            <div>
              <label className="kb-label">{zh ? '当前密码（首次设置可留空）' : 'Current password (blank if unset)'}</label>
              <input type="password" value={pwdForm.currentPassword} onChange={(e) => setPwdForm({ ...pwdForm, currentPassword: e.target.value })} className="kb-input" />
            </div>
            <div>
              <label className="kb-label">{zh ? '新密码（至少 6 位）' : 'New password (min 6 chars)'} *</label>
              <input type="password" required minLength={6} value={pwdForm.newPassword} onChange={(e) => setPwdForm({ ...pwdForm, newPassword: e.target.value })} className="kb-input" />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setShowPwdModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
