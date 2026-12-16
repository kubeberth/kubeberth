import React, { useState } from 'react';
import { motion } from 'framer-motion';
import { ArrowRight, Globe, Moon, ShieldCheck, Sparkles, Sun } from 'lucide-react';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { api, Identity } from '../api';

interface Props {
  onSuccess: (user: Identity, token: string) => void;
}

export const LoginScreen: React.FC<Props> = ({ onSuccess }) => {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErr('');
    try {
      const res = await api.login(username, password);
      localStorage.setItem('kb_token', res.token);
      onSuccess(res.user, res.token);
    } catch (e: any) {
      setErr(e.message || t.login.errFailed);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen kb-canvas-bg relative overflow-hidden flex flex-col">
      {/* Subtle top-right theme + language bar */}
      <div className="relative z-20 flex items-center justify-between px-6 py-4">
        <div className="flex items-center gap-2.5">
          <img
            src="/logo.jpg"
            alt="KubeBerth"
            className="w-9 h-9 rounded-xl object-cover shadow-md shadow-indigo-500/20 border border-indigo-400/25"
          />
          <div className="flex items-center gap-2">
            <span className="font-bold text-base text-slate-900 dark:text-white tracking-tight">{t.brand.name}</span>
            <span className="px-2 py-0.5 text-[11px] kb-mono font-medium rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-400/25">
              {t.brand.version}
            </span>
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
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-medium bg-white/80 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-indigo-700 dark:text-indigo-300">
            <Sparkles className="w-3.5 h-3.5" />
            AI-Native Kubernetes Governance Engine
          </div>

          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight">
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

              {/* Connecting Bezier Paths */}
              <path id="p1" d="M 118 95 C 165 95, 165 95, 215 95" fill="none" stroke="url(#beam-ok)" strokeWidth="2" strokeOpacity="0.45" />
              <path id="p2" d="M 345 80 C 395 80, 405 50, 455 50" fill="none" stroke="url(#beam-ok)" strokeWidth="2" strokeOpacity="0.5" />
              <path id="p3" d="M 345 110 C 395 110, 405 140, 455 140" fill="none" stroke="url(#beam-warn)" strokeWidth="2" strokeDasharray="4 4" strokeOpacity="0.6" />

              {/* Animated Light Particles */}
              <circle r="4" fill="#4F46E5">
                <animateMotion dur="2.2s" repeatCount="indefinite" path="M 118 95 C 165 95, 165 95, 215 95" />
              </circle>
              <circle r="4" fill="#06B6D4">
                <animateMotion dur="2.4s" repeatCount="indefinite" path="M 345 80 C 395 80, 405 50, 455 50" />
              </circle>
              <circle r="3.5" fill="#F59E0B">
                <animateMotion dur="2.8s" repeatCount="indefinite" path="M 345 110 C 395 110, 405 140, 455 140" />
              </circle>

              {/* Node 1: AI Agent */}
              <g transform="translate(12, 63)">
                <rect width="106" height="64" rx="12" className="fill-white dark:fill-zinc-900 stroke-slate-200 dark:stroke-white/15" strokeWidth="1.5" />
                <text x="53" y="28" textAnchor="middle" className="fill-slate-900 dark:fill-zinc-100 text-[11px] font-semibold">AI Agent</text>
                <text x="53" y="45" textAnchor="middle" className="fill-slate-400 dark:fill-zinc-500 text-[9px] font-mono">Cursor · Claude</text>
              </g>

              {/* Node 2: KubeBerth Shield */}
              <g transform="translate(215, 55)">
                <rect width="130" height="80" rx="14" className="fill-indigo-50/90 dark:fill-indigo-500/15 stroke-indigo-400/70" strokeWidth="1.5" />
                <text x="65" y="30" textAnchor="middle" className="fill-indigo-700 dark:fill-indigo-300 text-[12px] font-bold">KubeBerth Proxy</text>
                <text x="65" y="47" textAnchor="middle" className="fill-slate-600 dark:fill-zinc-400 text-[9px] font-mono">Guardrails · Vault</text>
                <text x="65" y="63" textAnchor="middle" className="fill-emerald-600 dark:fill-emerald-400 text-[9px] font-mono">🟢 / 🟡 / 🔴 Policy</text>
              </g>

              {/* Node 3A: Gateway API + Space */}
              <g transform="translate(455, 18)">
                <rect width="132" height="62" rx="12" className="fill-white dark:fill-zinc-900 stroke-emerald-400/70" strokeWidth="1.5" />
                <text x="66" y="27" textAnchor="middle" className="fill-slate-900 dark:fill-zinc-100 text-[11px] font-semibold">Gateway API</text>
                <text x="66" y="44" textAnchor="middle" className="fill-emerald-600 dark:fill-emerald-400 text-[9px] font-mono">HTTPRoute · Space</text>
              </g>

              {/* Node 3B: OpenAPI Approval */}
              <g transform="translate(455, 110)">
                <rect width="132" height="62" rx="12" className="fill-white dark:fill-zinc-900 stroke-amber-400/70" strokeWidth="1.5" />
                <text x="66" y="27" textAnchor="middle" className="fill-slate-900 dark:fill-zinc-100 text-[11px] font-semibold">OpenAPI / Approval</text>
                <text x="66" y="44" textAnchor="middle" className="fill-amber-600 dark:fill-amber-400 text-[9px] font-mono">PVC · TCP · Build</text>
              </g>
            </svg>
          </div>

          <div className="flex flex-wrap gap-2 text-xs">
            {[t.login.pill1, t.login.pill2, t.login.pill3].map((p) => (
              <span
                key={p}
                className="px-3 py-1.5 rounded-xl bg-white/80 dark:bg-zinc-900/70 border border-slate-200/80 dark:border-white/10 text-slate-600 dark:text-zinc-300 kb-mono text-[11px]"
              >
                {p}
              </span>
            ))}
          </div>
        </motion.div>

        {/* Right: Floating Frosted Login Card */}
        <motion.div
          initial={{ opacity: 0, y: 20, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.45, delay: 0.08 }}
          className="lg:col-span-5"
        >
          <div className="kb-border-beam">
            <div className="rounded-[15px] bg-white/95 dark:bg-zinc-900/95 backdrop-blur-2xl p-7 space-y-5">
              <div>
                <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{t.login.title}</h2>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">{t.login.desc}</p>
              </div>

              {err && (
                <div className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 rounded-xl p-3">
                  {err}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label className="kb-label">{t.login.username}</label>
                  <input required autoFocus value={username} onChange={(e) => setUsername(e.target.value)} className="kb-input" />
                </div>
                <div>
                  <label className="kb-label">{t.login.password}</label>
                  <input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="kb-input" />
                </div>
                <button type="submit" disabled={loading} className="kb-btn-primary w-full py-2.5">
                  {loading ? t.login.signingIn : t.login.submit}
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
