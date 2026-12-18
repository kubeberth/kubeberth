import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { ArrowRight, Globe, Moon, ShieldCheck, Sun, UserPlus } from 'lucide-react';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { api, Identity } from '../api';

interface Props {
  version: string;
  onSuccess: (user: Identity, token: string) => void;
  onGoPortal?: () => void;
}

export const LoginScreen: React.FC<Props> = ({ version, onSuccess, onGoPortal }) => {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [ssoInfo, setSsoInfo] = useState<{ enabled: boolean; provider: string }>({ enabled: false, provider: '' });

  const [username, setUsername] = useState('admin');
  const [displayName, setDisplayName] = useState('平台管理员');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [err, setErr] = useState<'' | 'auth' | 'network' | 'unavailable' | 'setup' | 'short' | 'mismatch'>('');
  const errorText = err === 'auth' ? t.login.errFailed : err === 'network' ? t.login.errNetwork : err === 'unavailable' ? t.login.errUnavailable : err === 'setup' ? t.login.errSetup : err === 'short' ? t.setup.errShort : err === 'mismatch' ? t.setup.errMismatch : '';
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    api
      .authStatus()
      .then((res) => {
        setInitialized(res.initialized);
        setSsoInfo({ enabled: !!res.ssoEnabled, provider: res.ssoProvider || '' });
      })
      .catch(() => setInitialized(true));
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (initialized === false) {
      if (password.length < 6) {
        setErr('short');
        return;
      }
      if (password !== confirmPassword) {
        setErr('mismatch');
        return;
      }
      setLoading(true);
      try {
        const res = await api.firstBootSetup({ username, displayName, password });
        localStorage.setItem('kb_token', res.token);
        onSuccess(res.user, res.token);
      } catch (e: any) {
        setErr(e instanceof TypeError ? 'network' : 'setup');
      } finally {
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      const res = await api.login(username, password);
      localStorage.setItem('kb_token', res.token);
      onSuccess(res.user, res.token);
    } catch (e: any) {
      setErr(e instanceof TypeError ? 'network' : e?.status === 401 || e?.status === 403 ? 'auth' : 'unavailable');
    } finally {
      setLoading(false);
    }
  };

  const isSetup = initialized === false;

  return (
    <div className="min-h-screen kb-canvas-bg relative overflow-hidden flex flex-col">
      {/* Subtle top-right theme + language bar */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-4">
        <div className="flex items-center gap-2.5">
          <img
            src="/logo.jpg"
            alt="KubeBerth"
            className="w-9 h-9 rounded-xl object-cover shadow-md shadow-indigo-500/20 border border-indigo-400/25"
          />
          <div className="flex items-center gap-2">
            <span className="font-bold text-base text-slate-900 dark:text-white tracking-tight">{t.brand.name}</span>
            {version && <span title={version} className="max-w-24 truncate px-2 py-0.5 text-[11px] kb-mono font-medium rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-400/25">
              {version}
            </span>}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button onClick={toggleTheme} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            {theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5 text-amber-400" />}
            {theme === 'light' ? t.nav.themeDark : t.nav.themeLight}
          </button>
          <button onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            <Globe className="w-3.5 h-3.5" />
            {lang === 'zh' ? 'English' : '中文'}
          </button>
        </div>
      </div>

      {/* Main Split-Screen Layout */}
      <div className="relative z-10 flex-1 max-w-6xl w-full mx-auto px-6 py-8 grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
        {/* Left: Animated SVG Architecture Showcase */}
        <motion.div
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: 'easeOut' }}
          className="lg:col-span-7 space-y-6"
        >
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight [text-wrap:balance]">
            {t.login.heroTitle}
          </h1>
          <p className="text-sm sm:text-base text-slate-600 dark:text-zinc-400 max-w-xl leading-relaxed">
            {t.login.heroDesc}
          </p>

          {/* Animated SVG Live Architecture Diagram */}
          <div className="kb-card p-5 overflow-hidden">
            <svg viewBox="0 0 600 190" className="w-full h-auto">
              <defs>
                <linearGradient id="beam-ok" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#4F46E5" />
                  <stop offset="100%" stopColor="#06B6D4" />
                </linearGradient>
                <linearGradient id="beam-warn" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#F59E0B" />
                  <stop offset="100%" stopColor="#F43F5E" />
                </linearGradient>
              </defs>

              <path id="p1" d="M 118 95 C 165 95, 165 95, 215 95" fill="none" stroke="url(#beam-ok)" strokeWidth="2" strokeOpacity="0.45" />
              <path id="p2" d="M 345 80 C 395 80, 405 50, 455 50" fill="none" stroke="url(#beam-ok)" strokeWidth="2" strokeOpacity="0.5" />
              <path id="p3" d="M 345 110 C 395 110, 405 140, 455 140" fill="none" stroke="url(#beam-warn)" strokeWidth="2" strokeDasharray="4 4" strokeOpacity="0.6" />

              <circle r="4" fill="#4F46E5">
                <animateMotion dur="2.2s" repeatCount="indefinite" path="M 118 95 C 165 95, 165 95, 215 95" />
              </circle>
              <circle r="4" fill="#06B6D4">
                <animateMotion dur="2.4s" repeatCount="indefinite" path="M 345 80 C 395 80, 405 50, 455 50" />
              </circle>
              <circle r="3.5" fill="#F59E0B">
                <animateMotion dur="2.8s" repeatCount="indefinite" path="M 345 110 C 395 110, 405 140, 455 140" />
              </circle>

              <g transform="translate(12, 63)">
                <rect width="106" height="64" rx="12" className="fill-white dark:fill-zinc-900 stroke-slate-200 dark:stroke-white/15" strokeWidth="1.5" />
                <text x="53" y="28" textAnchor="middle" className="fill-slate-900 dark:fill-zinc-100 text-[10px] font-semibold">{lang === 'zh' ? '编程智能体' : 'Coding Agents'}</text>
                <text x="53" y="45" textAnchor="middle" className="fill-slate-400 dark:fill-zinc-500 text-[8px] font-mono">{lang === 'zh' ? '工具调用' : 'Tool calls'}</text>
              </g>

              <g transform="translate(215, 55)">
                <rect width="130" height="80" rx="14" className="fill-indigo-50/90 dark:fill-indigo-500/15 stroke-indigo-400/70" strokeWidth="1.5" />
                <text x="65" y="30" textAnchor="middle" className="fill-indigo-700 dark:fill-indigo-300 text-[12px] font-bold">KubeBerth</text>
                <text x="65" y="47" textAnchor="middle" className="fill-slate-600 dark:fill-zinc-400 text-[9px] font-mono">{lang === 'zh' ? '权限检查' : 'Permission checks'}</text>
                <text x="65" y="63" textAnchor="middle" className="fill-emerald-600 dark:fill-emerald-400 text-[9px] font-mono">{lang === 'zh' ? '资源审批' : 'Resource approval'}</text>
              </g>

              <g transform="translate(455, 18)">
                <rect width="132" height="62" rx="12" className="fill-white dark:fill-zinc-900 stroke-emerald-400/70" strokeWidth="1.5" />
                <text x="66" y="27" textAnchor="middle" className="fill-slate-900 dark:fill-zinc-100 text-[10px] font-semibold">{lang === 'zh' ? '应用部署' : 'Application Deployment'}</text>
                <text x="66" y="44" textAnchor="middle" className="fill-emerald-600 dark:fill-emerald-400 text-[9px] font-mono">{lang === 'zh' ? '项目空间' : 'Project Spaces'}</text>
              </g>

              <g transform="translate(455, 110)">
                <rect width="132" height="62" rx="12" className="fill-white dark:fill-zinc-900 stroke-amber-400/70" strokeWidth="1.5" />
                <text x="66" y="27" textAnchor="middle" className="fill-slate-900 dark:fill-zinc-100 text-[10px] font-semibold">{lang === 'zh' ? '操作审计' : 'Operation Auditing'}</text>
                <text x="66" y="44" textAnchor="middle" className="fill-amber-600 dark:fill-amber-400 text-[9px] font-mono">{lang === 'zh' ? '变更与审批记录' : 'Changes & approvals'}</text>
              </g>
            </svg>
          </div>

          <div className="flex flex-wrap gap-2 text-xs">
            {[t.login.pill1, t.login.pill2, t.login.pill3, t.login.pill4].map((p) => (
              <span
                key={p}
                className="px-3 py-1.5 rounded-xl bg-white/80 dark:bg-zinc-900/70 border border-slate-200/80 dark:border-white/10 text-slate-600 dark:text-zinc-300 kb-mono text-[11px]"
              >
                {p}
              </span>
            ))}
          </div>
        </motion.div>

        {/* Right: Floating Frosted First-Boot Setup OR Login Card */}
        <motion.div
          initial={{ opacity: 0, y: 20, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.45, delay: 0.08 }}
          className="lg:col-span-5"
        >
          <div className="kb-border-beam">
            <div className="rounded-[15px] bg-white/95 dark:bg-zinc-900/95 backdrop-blur-2xl p-7 space-y-5">
              {isSetup ? (
                <div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-400/30 mb-2">
                    <UserPlus className="w-3.5 h-3.5" />
                    {t.setup.badge}
                  </div>
                  <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{t.setup.title}</h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">{t.setup.desc}</p>
                </div>
              ) : (
                <div>
                  <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{t.login.title}</h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">{t.login.desc}</p>
                </div>
              )}

              {errorText && (
                <div role="alert" className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 rounded-xl p-3">
                  {errorText}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label className="kb-label">{t.login.username}</label>
                  <input required autoFocus value={username} onChange={(e) => setUsername(e.target.value)} className="kb-input" />
                </div>

                {isSetup && (
                  <div>
                    <label className="kb-label">{t.setup.displayName}</label>
                    <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className="kb-input" />
                  </div>
                )}

                <div>
                  <label className="kb-label">{t.login.password}</label>
                  <input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="kb-input" />
                </div>

                {isSetup && (
                  <div>
                    <label className="kb-label">{t.setup.confirmPassword}</label>
                    <input
                      required
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="kb-input"
                    />
                  </div>
                )}

                <button type="submit" disabled={loading || initialized === null} className="kb-btn-primary w-full py-2.5">
                  {loading ? (isSetup ? t.setup.creating : t.login.signingIn) : isSetup ? t.setup.submit : t.login.submit}
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>

              {!isSetup && ssoInfo.enabled && (
                <div className="pt-2">
                  <a
                    href="/api/v1/auth/sso/login"
                    className="kb-btn-secondary w-full py-2.5 flex items-center justify-center gap-2 text-xs font-semibold"
                  >
                    <ShieldCheck className="w-4 h-4 text-indigo-500" />
                    {lang === 'zh'
                      ? `使用 ${ssoInfo.provider.toUpperCase()} 企业统一登录`
                      : `Sign in with ${ssoInfo.provider.toUpperCase()} SSO`}
                  </a>
                </div>
              )}

              {!isSetup && (
                <div className="pt-3 border-t border-slate-200/70 dark:border-white/10 text-center">
                  <button
                    type="button"
                    onClick={() => {
                      if (onGoPortal) onGoPortal();
                      else window.location.hash = '#/portal';
                    }}
                    className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    {t.setup.portalLink}
                  </button>
                </div>
              )}
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
