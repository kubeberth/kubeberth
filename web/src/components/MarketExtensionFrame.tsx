import { useCallback, useEffect, useState } from 'react';
import { CircleAlert, Puzzle, RefreshCw, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n';
import { market, MarketInstall } from '../market';

interface Props {
  install: MarketInstall;
  pageIdx: number;
  heightClass?: string;
}

export function MarketExtensionFrame({ install, pageIdx, heightClass = 'h-[680px]' }: Props) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const page = install.pages?.[pageIdx];
  const [iframeUrl, setIframeUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);

  const loadToken = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await market.issueUIToken(install.id, pageIdx);
      setIframeUrl(res.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setIframeUrl('');
    } finally {
      setLoading(false);
    }
  }, [install.id, pageIdx]);

  useEffect(() => {
    loadToken();
  }, [loadToken, reloadNonce]);

  if (!page) {
    return (
      <div className="kb-card p-5 text-sm text-amber-700 dark:text-amber-300" role="alert">
        {zh ? '该扩展页面声明已失效，请检查应用安装状态。' : 'This extension page binding is no longer available.'}
      </div>
    );
  }

  return (
    <div className="kb-card p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Puzzle className="w-4 h-4 text-indigo-500 shrink-0" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
              {page.title} · {install.displayName}
            </h2>
            <span className="px-2 py-0.5 text-[11px] kb-mono rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
              {install.namespace}/{page.service}:{page.port}{page.path}
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            {zh
              ? `沙箱隔离运行 · 经 KubeBerth 鉴权反代至集群内 Service（插件无法获取管理员凭据）`
              : `Sandboxed extension · Proxied through KubeBerth RBAC without exposing admin credentials`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a href="#/plugins" className="kb-btn-secondary py-1 px-2.5 text-xs">
            {zh ? '管理插件' : 'Manage'}
          </a>
          <button
            type="button"
            disabled={loading}
            onClick={() => setReloadNonce((n) => n + 1)}
            className="kb-btn-secondary py-1 px-2.5 text-xs"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {zh ? '刷新' : 'Reload'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2" role="alert">
          <CircleAlert className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!error && loading && (
        <div className="py-12 text-center text-xs text-slate-400 dark:text-zinc-500">
          {zh ? '正在建立安全扩展代理会话…' : 'Establishing sandboxed extension session…'}
        </div>
      )}

      {!error && !loading && iframeUrl && (
        <iframe
          key={iframeUrl + ':' + reloadNonce}
          title={`${install.displayName} - ${page.title}`}
          src={iframeUrl}
          sandbox="allow-scripts allow-forms allow-downloads"
          referrerPolicy="no-referrer"
          className={`w-full ${heightClass} border border-slate-200 dark:border-white/10 rounded-xl bg-white dark:bg-zinc-950`}
        />
      )}
    </div>
  );
}
