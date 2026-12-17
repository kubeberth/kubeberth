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
  IssueTokenResponse,
  PortalMeResponse,
  SpaceTemplate,
} from '../api';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { copyToClipboard, formatTime } from '../utils';
import { HolographicAccessCard, SpotlightCard } from './ui/Primitives';

interface Props {
  inviteCodeFromUrl?: string;
  onBackToConsole: () => void;
}

export const PortalView: React.FC<Props> = ({ inviteCodeFromUrl, onBackToConsole }) => {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();

  const [portalData, setPortalData] = useState<PortalMeResponse | null>(null);
  const [checking, setChecking] = useState(true);

  const [inviteCode, setInviteCode] = useState(inviteCodeFromUrl || '');
  const [inviteInfo, setInviteInfo] = useState<{
    teamName: string;
    role: string;
    valid: boolean;
    templateCount: number;
  } | null>(null);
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
      return;
    }
    const timer = setTimeout(() => {
      api
        .portalPreviewInvite(code)
        .then((res) => setInviteInfo(res))
        .catch(() => setInviteInfo(null));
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
  };

  const cliExample = `kubeberth login --server ${window.location.origin} --invite ${inviteCode || '<INVITE_CODE>'} --username ${portalData?.user?.username || 'alice'} --space my-app`;

  return (
    <div className="min-h-screen kb-canvas-bg text-slate-900 dark:text-zinc-100 flex flex-col">
      {/* Top Bar */}
      <header className="h-14 px-6 bg-white/80 dark:bg-zinc-950/80 backdrop-blur-xl border-b border-slate-200/80 dark:border-white/10 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <img
            src="/logo.jpg"
            alt="KubeBerth"
            className="w-8 h-8 rounded-xl object-cover shadow-sm border border-indigo-400/25"
          />
          <span className="font-bold text-sm">{t.brand.name}</span>
          <span className="px-2 py-0.5 text-[10px] kb-mono font-semibold rounded-full bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-400/25">
            {t.nav.portal}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button onClick={onBackToConsole} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            <ArrowLeft className="w-3.5 h-3.5" />
            {t.portal.backConsole}
          </button>
          <button onClick={toggleTheme} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            {theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5 text-amber-400" />}
          </button>
          <button onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            <Globe className="w-3.5 h-3.5" />
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
          {portalData && (
            <button onClick={handleLogout} className="kb-btn-secondary py-1.5 px-2.5 text-xs text-rose-600">
              <LogOut className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-6 py-8 space-y-6">
        {/* Hero Banner */}
        <div className="text-center space-y-2 max-w-2xl mx-auto">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25">
            <Sparkles className="w-3.5 h-3.5" />
            {t.portal.badge}
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            {t.portal.title}
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-zinc-400">{t.portal.subtitle}</p>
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
                    ? `Team: ${inviteInfo.teamName} · Role: ${inviteInfo.role.toUpperCase()} · ${inviteInfo.templateCount} sandbox template(s) ready`
                    : 'Invite code expired or usage limit reached'}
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
                    placeholder="Alice (PM)"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    className="kb-input"
                  />
                </div>
                <div>
                  <label className="kb-label">{t.portal.password}</label>
                  <input
                    type="password"
                    placeholder="Min 6 chars (optional)"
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
            <div className="kb-card p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-bold text-slate-900 dark:text-white">
                  {portalData.user.displayName || portalData.user.username}{' '}
                  <span className="kb-mono text-xs text-slate-400">@{portalData.user.username}</span>
                </div>
                <div className="text-xs text-slate-500 dark:text-zinc-400">
                  Team: {portalData.team?.name || portalData.user.teamId} · Role: {portalData.user.role}
                </div>
              </div>
              <div className="flex items-center gap-2 text-xs kb-mono bg-slate-100 dark:bg-zinc-900 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-white/10">
                <Terminal className="w-3.5 h-3.5 text-indigo-500" />
                <span className="truncate max-w-xs sm:max-w-md">{cliExample}</span>
                <button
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
            </div>

            {errMsg && (
              <div className="p-3 rounded-xl text-xs bg-rose-50 dark:bg-rose-500/10 border border-rose-200 text-rose-700 dark:text-rose-300">
                {errMsg}
              </div>
            )}

            {issuedPack && (
              <HolographicAccessCard pack={issuedPack} onClose={() => setIssuedPack(null)} />
            )}

            {/* Self-Service Sandbox Vending */}
            <SpotlightCard className="p-5">
              <div className="space-y-4">
                <div className="flex items-center gap-2">
                  <Plus className="w-4 h-4 text-indigo-500" />
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">{t.portal.vendBtn}</h2>
                </div>

                {portalData.templates.length === 0 ? (
                  <div className="text-xs text-slate-500 dark:text-zinc-400 py-4">
                    No Space Templates configured yet. Ask your administrator to create one under Teams & Access → Space Templates.
                  </div>
                ) : (
                  <form onSubmit={handleVend} className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {portalData.templates.map((tpl) => {
                        const active = selectedTpl?.id === tpl.id;
                        return (
                          <button
                            type="button"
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
                              <span>· Mem {tpl.quota.memoryLimit}</span>
                              <span>· TTL {tpl.ttlDays}d</span>
                              <span>· Max {tpl.maxActivePerMember}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                      <div>
                        <label className="kb-label">Sandbox App Name *</label>
                        <input
                          required
                          placeholder="e.g. demo-crm"
                          value={sandboxName}
                          onChange={(e) => setSandboxName(e.target.value)}
                          className="kb-input"
                        />
                      </div>
                      <div>
                        <label className="kb-label">Description (optional)</label>
                        <input
                          placeholder="Prototype for Q3 review"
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
                  </form>
                )}
              </div>
            </SpotlightCard>

            {/* My Active Sandboxes & Tokens */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="kb-card p-5 space-y-3">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <Layers className="w-4 h-4 text-indigo-500" />
                  {t.portal.mySandboxes} ({portalData.mySpaces.length})
                </h3>
                {portalData.mySpaces.length === 0 ? (
                  <div className="text-xs text-slate-400 py-4">{t.common.empty}</div>
                ) : (
                  <div className="space-y-2">
                    {portalData.mySpaces.map((sp) => (
                      <div
                        key={sp.id}
                        className="p-3 rounded-xl bg-slate-50 dark:bg-zinc-900 border border-slate-200/70 dark:border-white/10 flex items-center justify-between"
                      >
                        <div>
                          <div className="text-sm font-semibold">{sp.name}</div>
                          <div className="text-[11px] kb-mono text-slate-500">
                            ns/{sp.namespace} · {sp.clusterName}
                          </div>
                        </div>
                        <span className="text-[10px] kb-mono px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                          {sp.quota.cpuLimit} CPU / {sp.quota.memoryLimit}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="kb-card p-5 space-y-3">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <KeyRound className="w-4 h-4 text-cyan-500" />
                  My AI Access Tokens ({portalData.myTokens.filter((tk) => !tk.revoked).length})
                </h3>
                {portalData.myTokens.filter((tk) => !tk.revoked).length === 0 ? (
                  <div className="text-xs text-slate-400 py-4">{t.common.empty}</div>
                ) : (
                  <div className="space-y-2">
                    {portalData.myTokens
                      .filter((tk) => !tk.revoked)
                      .map((tk) => (
                        <div
                          key={tk.id}
                          className="p-3 rounded-xl bg-slate-50 dark:bg-zinc-900 border border-slate-200/70 dark:border-white/10 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-semibold truncate">{tk.name}</div>
                            <div className="text-[11px] kb-mono text-slate-500">
                              ns/{tk.namespace} · {tk.tokenPrefix} · {tk.expiresAt ? formatTime(tk.expiresAt) : '∞'}
                            </div>
                          </div>
                          <button
                            onClick={() => handleRenew(tk.id)}
                            className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                          >
                            <RotateCw className="w-3 h-3" />
                            {t.portal.renewToken}
                          </button>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
