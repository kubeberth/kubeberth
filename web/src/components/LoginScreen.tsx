import React, { useEffect, useState } from 'react';
import { guideURL } from './SetupGuide';
import { ArrowRight, BookOpen, Globe, Moon, ShieldCheck, Sparkles, Sun, UserPlus } from 'lucide-react';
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
  const [err, setErr] = useState<'' | 'auth' | 'network' | 'unavailable' | 'setup' | 'short' | 'mismatch' | 'sso'>('');
  const [ssoErrText, setSsoErrText] = useState('');
  const errorText = err === 'sso' ? ssoErrText : err === 'auth' ? t.login.errFailed : err === 'network' ? t.login.errNetwork : err === 'unavailable' ? t.login.errUnavailable : err === 'setup' ? t.login.errSetup : err === 'short' ? t.setup.errShort : err === 'mismatch' ? t.setup.errMismatch : '';
  const [loading, setLoading] = useState(false);
  const [statusUnknown,setStatusUnknown]=useState(false);

  useEffect(() => {
    const hash = window.location.hash || '';
    const qIdx = hash.indexOf('?');
    if (qIdx >= 0) {
      const code = new URLSearchParams(hash.slice(qIdx + 1)).get('sso_error');
      if (code) {
        const zh = lang === 'zh';
        const map: Record<string, string> = {
          sso_disabled: zh ? '企业单点登录（SSO）未启用。' : 'SSO is not enabled.',
          invalid_state: zh ? 'SSO 登录状态已失效，请重新点击登录。' : 'SSO state expired. Please try again.',
          sso_exchange_failed: zh ? 'SSO 授权校验失败，请检查回调地址、App ID 与 Secret。' : 'SSO token exchange failed. Check callback URL and credentials.',
          user_not_provisioned: zh ? '当前账号尚未开通，请联系平台管理员添加或开启自动建号。' : 'Account not provisioned. Contact your administrator.',
          account_disabled: zh ? '该账号已停用，请联系管理员。' : 'This account has been disabled.',
          login_disabled: zh ? '该账号未开启登录权限，请联系管理员。' : 'Login is disabled for this account.',
          create_member_failed: zh ? '自动创建成员失败，请联系管理员。' : 'Failed to provision account.',
          session_failed: zh ? '创建登录会话失败，请重试。' : 'Failed to create session. Please retry.',
        };
        setSsoErrText(map[code] || (zh ? `SSO 登录失败：${code}` : `SSO login failed: ${code}`));
        setErr('sso');
      }
    }
  }, [lang]);

  useEffect(() => {
    let active=true;
    api.authStatus().then(res=>{
      if(!active)return;
      setInitialized(res.initialized);
      setSsoInfo({enabled:!!res.ssoEnabled,provider:res.ssoProvider||''});
    }).catch(()=>{
      if(active) {setStatusUnknown(true);setInitialized(true);}
    });
    return ()=>{active=false};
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
    <div className="min-h-screen kb-login relative overflow-hidden flex flex-col">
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
          <button aria-label={theme === 'light' ? t.nav.themeDark : t.nav.themeLight} onClick={toggleTheme} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            {theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5 text-amber-400" />}
            <span className="hidden sm:inline">{theme === 'light' ? t.nav.themeDark : t.nav.themeLight}</span>
          </button>
          <button onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            <Globe className="w-3.5 h-3.5" />
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
        </div>
      </div>

      {/* Main Split-Screen Layout */}
      <div className="relative z-10 flex-1 max-w-6xl w-full mx-auto px-6 py-8 grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
        <section className="kb-login-pitch lg:col-span-7">
          <h1>{t.login.heroTitle}</h1>
          <p>{t.login.heroDesc}</p>
          <img alt="" src={new URL('../berth.svg',import.meta.url).href} />
        </section>

        {/* Sign in or initialize the platform */}
        <div className="lg:col-span-5">
          <div className="kb-login-panel">
            <div className="rounded-[16px] p-7 space-y-5">
              {statusUnknown && <div role="alert" className="kb-setup-error">
                {lang==='zh'?'未能读取初始化状态。已有账号可继续登录，首次使用请先刷新。':'Setup status is unavailable. Existing users may sign in. Retry before first use.'}
                <button type="button" className="kb-text-link" onClick={()=>window.location.reload()}>{t.common.refresh}</button>
              </div>}
              {isSetup ? (
                <div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-400/30 mb-2">
                    <UserPlus className="w-3.5 h-3.5" />
                    {t.setup.badge}
                  </div>
                  <h2 className="text-lg font-bold text-slate-900 dark:text-white">{t.setup.title}</h2>
                  <p className="text-xs text-slate-600 dark:text-zinc-300 mt-1 leading-relaxed">{t.setup.desc}</p>
                </div>
              ) : (
                <div>
                  <h2 className="text-lg font-bold text-slate-900 dark:text-white">{t.login.title}</h2>
                  <p className="text-xs text-slate-600 dark:text-zinc-300 mt-1 leading-relaxed">{t.login.desc}</p>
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
                  <input required autoFocus value={username} onChange={(e) => setUsername(e.target.value)} className="kb-input" placeholder="admin" />
                </div>

                {isSetup && (
                  <div>
                    <label className="kb-label">{t.setup.displayName}</label>
                    <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className="kb-input" placeholder={lang === 'zh' ? '例如：张明（平台管理员）' : 'e.g. Platform Admin'} />
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label className="kb-label">{t.login.password}</label>
                    {isSetup && (
                      <span className="text-xs text-slate-500 dark:text-zinc-400 mb-1.5">
                        {lang === 'zh' ? '至少 6 位，建议字母+数字' : 'At least 6 characters'}
                      </span>
                    )}
                  </div>
                  <input
                    required
                    minLength={isSetup ? 6 : undefined}
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={isSetup ? (lang === 'zh' ? '请输入至少 6 位登录密码' : 'Enter at least 6 characters') : (lang === 'zh' ? '请输入登录密码' : 'Enter password')}
                    className="kb-input"
                  />
                </div>

                {isSetup && (
                  <div>
                    <label className="kb-label">{t.setup.confirmPassword}</label>
                    <input
                      required
                      minLength={6}
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder={lang === 'zh' ? '请再次输入上面的密码' : 'Re-enter your password'}
                      className="kb-input"
                    />
                    {confirmPassword && password !== confirmPassword && (
                      <p className="text-xs text-rose-600 dark:text-rose-400 mt-1">{t.setup.errMismatch}</p>
                    )}
                  </div>
                )}

                <button type="submit" disabled={loading || initialized === null} className="kb-btn-primary w-full py-2.5 text-sm font-semibold">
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
                <div className="pt-3 border-t border-slate-200/80 dark:border-white/10 space-y-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (onGoPortal) onGoPortal();
                      else window.location.hash = '#/portal';
                    }}
                    className="kb-btn-secondary w-full py-2 text-xs font-medium text-indigo-700 dark:text-indigo-300"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-cyan-500" />
                    {lang === 'zh' ? '我是团队成员：进入「我的工作空间」' : t.setup.portalLink}
                  </button>
                </div>
              )}
              <a className="kb-text-link" target="_blank" rel="noopener noreferrer" href={guideURL(lang==='zh')}>
                <BookOpen size={16}/>{lang==='zh'?'新手上手文档（外链）':'First deployment guide'}
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
