import { StageArt } from './StageArt';
import { guideURL } from './SetupGuide';
import { grantActive } from './workbench';
import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Globe,
  KeyRound,
  Layers,
  LogOut,
  Moon,
  Plus,
  RotateCw,
  Sparkles,
  Sun,
  Terminal,
} from 'lucide-react';
import {
  api,
  Identity,
  IssueTokenResponse,
  PortalMeResponse,
  SpaceTemplate,
} from '../api';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { copyToClipboard, formatTime } from '../utils';
import { formatEnvLabel } from '../envLabel';
import { formatRoleLabel } from '../roles';
import { PortalSpaceInspector } from './PortalSpaceInspector';
import { HolographicAccessCard, SpotlightCard } from './ui/Primitives';

interface Props {
  inviteCodeFromUrl?: string;
  onBackToConsole: () => void;
  onLogout?: () => void;
  onAuthChange?: (user: Identity) => void;
}

export const PortalView: React.FC<Props> = ({ inviteCodeFromUrl, onBackToConsole, onLogout, onAuthChange }) => {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const zh = lang === 'zh';
  const roleLabel = (role: string) => formatRoleLabel(role, zh);

  const [portalData, setPortalData] = useState<PortalMeResponse | null>(null);
  const [checking, setChecking] = useState(true);
  const portalTitle = t.portal.title;
  const reviewReleases = portalData?.reviewReleases || [];
  const hasReviewReleases = reviewReleases.length > 0;

  const [inviteCode, setInviteCode] = useState(inviteCodeFromUrl || '');
  const [inviteInfo, setInviteInfo] = useState<{
    teamName: string;
    role: string;
    valid: boolean;
    templateCount: number;
  } | null>(null);
  const [inviteInvalid, setInviteInvalid] = useState(false);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Vending state
  const [selectedTpl, setSelectedTpl] = useState<SpaceTemplate | null>(null);
  const [sandboxName, setSandboxName] = useState('');
  const [sandboxDesc, setSandboxDesc] = useState('');
  const [vending, setVending] = useState(false);
  const [issuedPack, setIssuedPack] = useState<IssueTokenResponse | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);
  const [openGuideSpaceId, setOpenGuideSpaceId] = useState<string | null>(null);
  const [openInspectSpaceId, setOpenInspectSpaceId] = useState<string | null>(null);
  const [copiedReleaseKey, setCopiedReleaseKey] = useState('');
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [pwdForm, setPwdForm] = useState({ currentPassword: '', newPassword: '' });
  const [pwdMsg, setPwdMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadPortalMe = async () => {
    setChecking(true);
    try {
      const res = await api.portalMe();
      setPortalData(res);
      if (!selectedTpl && res.templates?.length > 0) {
        setSelectedTpl(res.templates[0]);
      }
    } catch {
      setPortalData(null);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    loadPortalMe();
  }, []);

  useEffect(() => {
    if (inviteCodeFromUrl) {
      setInviteCode(inviteCodeFromUrl);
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

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrMsg('');
    try {
      const res = await api.portalJoin({ inviteCode, username, displayName, password });
      localStorage.setItem('kb_token', res.token);
      if (onAuthChange && res.user) onAuthChange(res.user);
      await loadPortalMe();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleVend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTpl) return;
    setVending(true);
    setErrMsg('');
    try {
      const pack = await api.portalVendSpace({
        templateId: selectedTpl.id,
        name: sandboxName,
        description: sandboxDesc,
      });
      setIssuedPack(pack);
      setSandboxName('');
      setSandboxDesc('');
      await loadPortalMe();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setVending(false);
    }
  };

  const handleRenew = async (tokenId: string) => {
    if (!confirm(zh ? '续期后旧接入包立即失效，请手动更新客户端。确认续期？' : 'Renew this grant? Update the client with the new pack. The old pack will stop working.')) return;
    try {
      const pack = await api.portalRenewToken(tokenId);
      setIssuedPack(pack);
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

  const canCreateTemplate = portalData && ['admin', 'ops', 'lead'].includes(portalData.user.role);
  const myGrants = portalData?.myTokens.filter((tk) => !tk.revoked) || [];
  const now = Date.now();
  const hasActiveGrant = myGrants.some(grant => grantActive(grant, now));
  const needsGrant = myGrants.length > 0 || !!portalData?.mySpaces.length;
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
          <span className="px-2 py-0.5 text-[10px] hidden sm:inline kb-mono font-semibold rounded-full bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-400/25">
            {portalTitle}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {(!portalData || canCreateTemplate) && (
            <button onClick={onBackToConsole} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
              <ArrowLeft className="w-3.5 h-3.5" />
              {t.portal.backConsole}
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

      <main className="flex-1 max-w-5xl w-full mx-auto px-6 py-5 space-y-4">
        <div className="kb-portal-intro">
          <div>
            <h1>{portalTitle}</h1>
            <p>{!portalData?t.portal.subtitle:
              hasActiveGrant?
              (zh?'查看已授权的空间、实时服务状态、日志与申请进度，按需连接开发工具。':'Review active grants, live service status, logs, requests, and connect your tools.'):
              needsGrant ? (zh ? '当前没有生效的接入授权，请联系管理员为已有空间重新授权。' : 'No active grants. Ask an administrator for a new grant to your existing space.') :
              (zh?'查看分配给你的项目空间、实时服务状态、测试预览版本，或按需领取个人临时沙盒。':'Inspect assigned project spaces, live status, preview releases, or claim a personal sandbox.')}</p>
            <a href={guideURL(zh,hasActiveGrant?'first-deployment#verify':needsGrant?'admin-handbook':'first-deployment#claim')} className="kb-text-link" target="_blank" rel="noopener noreferrer">
              {!hasActiveGrant&&needsGrant?(zh?'查看授权说明':'Access grant guidance'):(zh?'查看接入和部署示例':'Access and deployment guide')} →
            </a>
          </div>
          <StageArt stage="dev"/>
        </div>

        {checking ? (
          <div className="text-center text-sm text-slate-400 py-10">{t.common.loading}</div>
        ) : !portalData ? (
          /* Step 1: Join via Team Invite Code */
          <div className="max-w-md mx-auto kb-border-beam">
            <div className="rounded-[15px] bg-white/95 dark:bg-zinc-900/95 p-6 space-y-4">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">{t.portal.joinTitle}</h2>
              {inviteInfo && (
                <div
                  className={`p-3 rounded-xl text-xs border ${
                    inviteInfo.valid
                      ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-400/30 text-emerald-800 dark:text-emerald-200'
                      : 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 text-rose-700'
                  }`}
                >
                  {inviteInfo.valid
                    ? zh
                      ? `团队 ${teamDisplayName(inviteInfo.teamName)} · 角色 ${roleLabel(inviteInfo.role)} · 可用模板 ${inviteInfo.templateCount} 个`
                      : `Team: ${teamDisplayName(inviteInfo.teamName)} · Role: ${roleLabel(inviteInfo.role)} · Templates: ${inviteInfo.templateCount}`
                    : zh ? '邀请码已过期或达到使用上限，请联系团队管理员。' : 'Invite code expired or usage limit reached'}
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
            </div>
          </div>
        ) : (
          /* Step 2: Signed-in Employee Self-Service Workbench */
          <div className="space-y-6">
            {inviteCodeFromUrl && (
              <div role="status" className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
                <span>
                  {zh
                    ? `你当前已登录为 @${portalData.user.username}，链接里的邀请码（${inviteCodeFromUrl}）不会自动切换账号。如需以新成员身份测试领取，请退出当前账号或改用浏览器无痕窗口打开此链接。`
                    : `You are already signed in as @${portalData.user.username}. The invite code (${inviteCodeFromUrl}) was not applied automatically. Sign out or open this link in an incognito window to join as a new member.`}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                >
                  {zh ? '退出并接受此邀请' : 'Sign out & use invite'}
                </button>
              </div>
            )}
            <div className="kb-portal-account flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-bold text-slate-900 dark:text-white">
                  {portalData.user.displayName || portalData.user.username}{' '}
                  {portalData.user.displayName && portalData.user.displayName!==portalData.user.username && <span className="kb-mono text-xs text-slate-400">@{portalData.user.username}</span>}
                </div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span>{t.common.team} {teamDisplayName(portalData.team?.name, portalData.user.teamId)}</span>
                  <span>·</span>
                  <span>{zh ? '角色' : 'Role'} {roleLabel(portalData.user.role)}</span>
                  <span>·</span>
                  <span>
                    {zh ? '团队管理员：' : 'Team admin: '}
                    {portalData.teamLeads && portalData.teamLeads.length > 0
                      ? portalData.teamLeads
                          .map((l) => (l.displayName && l.displayName !== l.username ? `${l.displayName} (@${l.username})` : `@${l.username}`))
                          .join('、')
                      : zh
                        ? '平台管理员代管'
                        : 'Platform admin'}
                  </span>
                </div>
              </div>
              {(portalData.mySpaces.length > 0 || myGrants.length > 0) && (
                <details className="min-w-0 max-w-full text-xs text-slate-600 dark:text-zinc-300">
                  <summary className="cursor-pointer">
                    <Terminal className="inline w-3.5 h-3.5 text-indigo-500 mx-1" />
                    {t.portal.cliTip}
                  </summary>
                  <p className="my-2">
                    {zh ? '适合习惯终端的开发者，需先在本机安装 kubeberth 命令行工具（' : 'Requires the kubeberth CLI ('}
                    <a className="kb-text-link" href={guideURL(zh, 'quickstart#install')} target="_blank" rel="noopener noreferrer">
                      {zh ? '查看安装方式' : 'install guide'}
                    </a>
                    {zh ? '），并将命令中的邀请码、用户名和空间名称替换为实际值。' : '), then replace invite, username and space name.'}
                  </p>
                  <div className="flex items-center gap-2 text-xs kb-mono bg-slate-100 dark:bg-zinc-900 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-white/10">
                    <span className="break-all">{cliExample}</span>
                    <button
                      aria-label={copiedCli ? t.common.copied : t.common.copy}
                      onClick={async () => {
                        await copyToClipboard(cliExample);
                        setCopiedCli(true);
                        setTimeout(() => setCopiedCli(false), 1800);
                      }}
                      className="text-indigo-600 dark:text-indigo-400 cursor-pointer"
                    >
                      {copiedCli ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </details>
              )}
            </div>

            {errMsg && (
              <div className="p-3 rounded-xl text-xs bg-rose-50 dark:bg-rose-500/10 border border-rose-200 text-rose-700 dark:text-rose-300">
                {errMsg}
              </div>
            )}

            {issuedPack && (
              <HolographicAccessCard pack={issuedPack} onClose={() => setIssuedPack(null)} />
            )}

            {(() => {
              const mySpaceIds = new Set(portalData.mySpaces.map((sp) => sp.id));
              const grantForSpace = (spaceId: string) => {
                const matching = myGrants.filter((tk) => tk.spaceId === spaceId);
                return matching.find((tk) => grantActive(tk, now)) || matching[0];
              };
              const extraGrants = myGrants.filter((tk) => !tk.spaceId || !mySpaceIds.has(tk.spaceId));
              const projectSpacesCard = (
                <div className="kb-card p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
                      <Layers className="w-4 h-4 text-indigo-500" />
                      {zh ? '我参与的项目空间与 AI 接入包' : 'My Project Spaces & AI Packs'} ({portalData.mySpaces.length})
                    </h3>
                    <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                      {zh ? '包含团队分配的正式项目与你领取的个人沙盒' : 'Includes team-assigned projects and personal sandboxes'}
                    </span>
                  </div>
                  {portalData.mySpaces.length === 0 && extraGrants.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 dark:border-white/15 bg-slate-50/70 dark:bg-white/[0.02] p-4 text-xs text-slate-600 dark:text-zinc-300 space-y-1.5">
                      <p className="font-medium text-slate-800 dark:text-zinc-100">
                        {zh ? '目前还没有分配给你的项目空间' : 'No project spaces assigned to you yet'}
                      </p>
                      <p>
                        {zh
                          ? '正式业务项目由团队管理员创建并签发 AI 接入授权后会自动出现在这里。'
                          : 'Team project spaces appear here once your Team Admin creates them and issues an AI access grant.'}
                        {portalData.templates.length > 0
                          ? (zh ? '如果你只是想做个人实验或原型验证，可以直接在下方「个人临时沙盒」自助领取。' : ' If you need a temporary workspace for experiments, claim a personal sandbox below.')
                          : (portalData.teamLeads && portalData.teamLeads.length > 0
                              ? (zh ? ` 可联系团队管理员：${portalData.teamLeads.map((l) => l.displayName || l.username).join('、')}。` : ` Contact your Team Admin: ${portalData.teamLeads.map((l) => l.displayName || l.username).join(', ')}.`)
                              : '')}
                      </p>
                    </div>
                  ) : null}
                  {portalData.mySpaces.length > 0 && (
                    <div className="space-y-2.5">
                      {portalData.mySpaces.map((sp) => {
                        const grant = grantForSpace(sp.id);
                        const active = grant ? grantActive(grant, now) : false;
                        const guideOpen = openGuideSpaceId === sp.id;
                        const isOwnedSandbox = sp.ownerMemberId === portalData.user.id || sp.ownerUsername === portalData.user.username;
                        const provenance = isOwnedSandbox && !sp.ttlExpiresAt
                          ? { label: zh ? '我创建的空间' : 'Created by me', cls: 'bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-200/70 dark:border-sky-400/25' }
                          : isOwnedSandbox
                            ? { label: zh ? '个人自助沙盒' : 'Personal sandbox', cls: 'bg-violet-50 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-200/70 dark:border-violet-400/25' }
                            : { label: zh ? '团队分配项目' : 'Team assigned', cls: 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/70 dark:border-cyan-400/25' };
                        return (
                          <div
                            key={sp.id}
                            className="p-3.5 rounded-xl bg-slate-50 dark:bg-zinc-900 border border-slate-200/70 dark:border-white/10 space-y-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-semibold text-slate-900 dark:text-white">{sp.name}</span>
                                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium border ${provenance.cls}`}>
                                    {provenance.label}
                                  </span>
                                  <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-zinc-200">
                                    {formatEnvLabel(sp.environment || sp.clusterEnv, zh)}
                                  </span>
                                  <span className="text-[10px] kb-mono px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                                    {sp.quota.cpuLimit} CPU / {sp.quota.memoryLimit}
                                  </span>
                                  {grant && (
                                    <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${active ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'}`}>
                                      {active
                                        ? (grant.expiresAt ? `${zh ? '授权至' : 'Grant until'} ${formatTime(grant.expiresAt)}` : zh ? '授权长期有效' : 'Active')
                                        : zh ? '授权已过期' : 'Expired'}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] kb-mono text-slate-500 mt-1">
                                  {sp.clusterName || sp.clusterId} · {t.common.namespace} {sp.namespace}
                                  {sp.ttlExpiresAt && ` · ${zh ? '空间到期' : 'Space expires'} ${formatTime(sp.ttlExpiresAt)}`}
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  disabled={!isOwnedSandbox && !!grant && !active}
                                  title={!isOwnedSandbox && !!grant && !active ? (zh ? '授权已过期，请联系管理员重新签发后再查看状态与日志' : 'Grant expired. Ask your admin to reissue access before inspecting status.') : undefined}
                                  aria-expanded={openInspectSpaceId === sp.id}
                                  onClick={() => {
                                    const next = openInspectSpaceId === sp.id ? null : sp.id;
                                    setOpenInspectSpaceId(next);
                                    if (next) setOpenGuideSpaceId(null);
                                  }}
                                  className="kb-btn-primary py-1 px-2.5 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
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
                            {guideOpen && (
                              <div className="rounded-lg bg-white dark:bg-zinc-950 border border-slate-200/80 dark:border-white/10 p-3 text-xs text-slate-600 dark:text-zinc-300 space-y-1.5">
                                <div>
                                  <strong className="text-slate-800 dark:text-zinc-100">{zh ? '1. MCP 服务地址：' : '1. MCP endpoint: '}</strong>
                                  <code className="kb-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10">{`${window.location.origin}/mcp`}</code>
                                  <span className="ml-2">{zh ? '目标命名空间：' : 'Namespace: '}</span>
                                  <code className="kb-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10">{sp.namespace}</code>
                                </div>
                                <div>
                                  <strong className="text-slate-800 dark:text-zinc-100">{zh ? '2. 接入步骤：' : '2. Workflow: '}</strong>
                                  {zh
                                    ? '把领取时下载的 MCP 配置（含凭据）粘贴到本地 Cursor / Claude Code / Codex，先让 AI 调用 get_space_context 自查授权范围，再部署应用并通过 kubectl port-forward 在本机自测。'
                                    : 'Paste the downloaded MCP config into your local Cursor / Claude Code / Codex client, ask AI to call get_space_context first, then deploy and test locally via kubectl port-forward.'}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                  {zh
                                    ? '提示：这里不会重复显示明文凭据；如果当时忘记复制或下载，点击「续期并更换接入包」即可重新生成（旧凭据会同步失效）。'
                                    : 'Credentials are not shown again for safety. If you lost them, click Renew to issue a fresh pack (the old credential will be revoked).'}
                                </div>
                              </div>
                            )}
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

            {hasReviewReleases && (
              <SpotlightCard className="p-5">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-base font-bold text-slate-900 dark:text-white">
                      {zh ? `待验收与可体验版本 (${reviewReleases.length})` : `Releases for review & preview (${reviewReleases.length})`}
                    </h2>
                    {portalData.team?.approverName && (
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        {zh ? '反馈对象：' : 'Feedback contact: '}
                        {[portalData.team.approverName, portalData.team.approverContact].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </div>
                  {reviewReleases.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-zinc-400 py-3">
                      {zh
                        ? '当前团队暂无已部署到测试或生产环境的待验收版本。开发完成并推送到测试环境后，这里会自动列出版本信息与访问地址。'
                        : 'No releases are currently deployed to test or production for your team.'}
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-100 dark:divide-white/10">
                      {reviewReleases.map((rel) => {
                        const badge = rel.stage === 'prod'
                          ? (zh ? '线上运行' : 'Live in Prod')
                          : rel.testVerified
                            ? (zh ? '测试已通过' : 'Test verified')
                            : (zh ? '待测试验收' : 'Awaiting QA');
                        const badgeCls = rel.stage === 'prod'
                          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : rel.testVerified
                            ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                            : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
                        const summary = `${rel.trackName} ${rel.version} (${rel.stage === 'prod' ? 'prod' : 'test'} / ${rel.spaceName}) - ${badge}${rel.accessUrls.length ? ' - ' + rel.accessUrls.join(', ') : ''}`;
                        return (
                          <div key={`${rel.releaseId}-${rel.stage}`} className="py-3 flex flex-wrap items-start justify-between gap-3 text-xs">
                            <div className="space-y-1 min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-sm text-slate-900 dark:text-white">{rel.trackName}</span>
                                <span className="kb-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200">{rel.version}</span>
                                <span className={`px-2 py-0.5 rounded-full font-medium ${badgeCls}`}>{badge}</span>
                              </div>
                              <div className="text-slate-500 dark:text-zinc-400">
                                {rel.stage === 'prod' ? (zh ? '生产空间' : 'Prod space') : (zh ? '测试空间' : 'Test space')}: {rel.spaceName} (<span className="kb-mono">{rel.namespace}</span>)
                              </div>
                              {rel.notes && <div className="text-slate-700 dark:text-zinc-300">{rel.notes}</div>}
                              {rel.accessUrls.length > 0 ? (
                                <div className="flex flex-wrap gap-2 pt-0.5">
                                  {rel.accessUrls.map((u) => (
                                    <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="kb-text-link kb-mono">{u}</a>
                                  ))}
                                </div>
                              ) : (
                                <div className="text-slate-500 dark:text-zinc-400">
                                  {zh ? '当前为集群内访问，请联系开发或负责人提供预览路由或端口转发方式。' : 'Cluster-internal only; ask engineering for a preview route or port-forward.'}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                              onClick={async () => {
                                const rk = `${rel.trackId}:${rel.version}`;
                                const ok = await copyToClipboard(summary);
                                if (ok) {
                                  setCopiedReleaseKey(rk);
                                  setTimeout(() => setCopiedReleaseKey(''), 1800);
                                }
                              }}
                            >
                              {copiedReleaseKey === `${rel.trackId}:${rel.version}`
                                ? (zh ? '已复制' : 'Copied')
                                : (zh ? '复制验收信息' : 'Copy summary')}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </SpotlightCard>
            )}

            {/* Self-Service Sandbox Vending */}
            {(() => {
              const vendingBody = (
              <div className="space-y-4">
                <div>
                  <div className="flex items-center gap-2">
                    <Plus className="w-4 h-4 text-indigo-500" />
                    <h2 className="text-base font-bold text-slate-900 dark:text-white">
                      {zh ? '个人临时沙盒（按需自助领取）' : 'Personal Temporary Sandbox (Self-service)'}
                    </h2>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                    {zh
                      ? '适合个人原型验证与临时特性调试，带有效期自动回收，不影响团队正式项目空间。'
                      : 'Best for quick prototypes and isolated experiments. Automatically expires and reclaims resources without affecting team project spaces.'}
                  </p>
                </div>

                {portalData.templates.length === 0 ? (
                  <div className="kb-portal-empty text-sm text-slate-600 dark:text-zinc-300">
                    <p>{zh ? '当前团队尚未开启个人临时沙盒模板。' : 'Your team has not enabled personal sandbox templates yet.'}</p>
                    {canCreateTemplate ? (
                      <a href="#/spaces/templates" className="kb-btn-primary">
                        {zh ? '前往配置自助空间模板' : 'Configure sandbox templates'}
                      </a>
                    ) : (
                      <p>
                        {zh ? '如需临时沙盒，请联系团队管理员或平台管理员开启模板。' : 'Ask your Team Admin or Platform Admin to enable a template.'}
                        {(portalData.team?.approverName || portalData.team?.approverContact) && (
                          <span className="block mt-1 break-words">
                            {zh ? '团队审批人' : 'Team approver'} {[portalData.team.approverName, portalData.team.approverContact].filter(Boolean).join(' · ')}
                          </span>
                        )}
                      </p>
                    )}
                  </div>
                ) : (
                  <form onSubmit={handleVend} className="space-y-4">
                    <div className="kb-template-options">
                      {portalData.templates.map((tpl) => {
                        const active = selectedTpl?.id === tpl.id;
                        return (
                          <button
                            type="button"
                            aria-pressed={active}
                            key={tpl.id}
                            onClick={() => setSelectedTpl(tpl)}
                            className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
                              active
                                ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-500/15'
                                : 'border-slate-200 dark:border-white/10 hover:border-indigo-300'
                            }`}
                          >
                            <div className="font-semibold text-sm text-slate-900 dark:text-white">{tpl.name}</div>
                            <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">{tpl.description || tpl.clusterName}</div>
                            <div className="flex flex-wrap gap-1.5 mt-2 text-[10px] kb-mono text-indigo-700 dark:text-indigo-300">
                              <span>CPU {tpl.quota.cpuLimit}</span>
                              <span>· {zh ? '内存' : 'Memory'} {tpl.quota.memoryLimit}</span>
                              <span>· {zh ? `有效期 ${tpl.ttlDays} 天` : `TTL ${tpl.ttlDays}d`}</span>
                              <span>· {zh ? `每人最多 ${tpl.maxActivePerMember} 个` : `Max ${tpl.maxActivePerMember} per member`}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                      <div>
                        <label className="kb-label">{zh ? '开发空间 / 应用名称' : 'Space / Application name'} *</label>
                        <input
                          required
                          placeholder={zh ? '例如 demo-crm' : 'e.g. demo-crm'}
                          value={sandboxName}
                          onChange={(e) => setSandboxName(e.target.value)}
                          className="kb-input"
                        />
                      </div>
                      <div>
                        <label className="kb-label">{zh ? '用途说明（选填）' : 'Description (optional)'}</label>
                        <input
                          placeholder={zh ? '例如 产品原型评审' : 'Prototype for Q3 review'}
                          value={sandboxDesc}
                          onChange={(e) => setSandboxDesc(e.target.value)}
                          className="kb-input"
                        />
                      </div>
                      <button type="submit" disabled={vending || !selectedTpl} className="kb-btn-primary py-2.5">
                        <Sparkles className="w-4 h-4" />
                        {vending ? t.common.loading : t.portal.vendBtn}
                      </button>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {zh ? '领取后会自动为你创建一个独立的「开发」项目空间，并弹出专属的 AI 接入包（支持一键复制到 Cursor / Claude Code / Codex）。' : 'Creates an isolated dev space and immediately displays your AI Access Pack (MCP + SKILL.md + kubeconfig).'}
                    </p>
                  </form>
                )}
              </div>
              );
              return <SpotlightCard className="p-5">{vendingBody}</SpotlightCard>;
            })()}
          </div>
        )}
      </main>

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
