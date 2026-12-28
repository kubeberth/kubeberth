import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, Boxes, Building2, Check, ChevronDown, ChevronRight, CircleAlert, Download, ExternalLink, Eye,
  FileArchive, FolderOpen, Globe, Layers3, Package, Plus, Power, Puzzle, RefreshCw, Rocket, Search,
  Settings, SquareStack, Trash2, Upload, Users, X,
} from 'lucide-react';
import { api, Identity, Plugin, Space, Team } from '../api';
import { useI18n } from '../i18n';
import {
  market, MarketInstall, MarketPreview, MarketSource, MarketStatus, MarketVersion,
  RemoteCatalogItem, Transition, Visibility,
} from '../market';
import { formatBytes, formatTime } from '../utils';
import { isProduction } from './ProductionReview';
import './MarketView.css';

type MarketSourceView = MarketSource & {
  available?: boolean;
  status?: string;
  legacyEnabled?: boolean;
};

const isUnpublishedSource = (src: MarketSourceView) =>
  src.available === false || src.status === 'unpublished';

const isActiveSource = (src: MarketSourceView) =>
  src.enabled && !isUnpublishedSource(src);

interface Props {
  user: Identity;
  teams: Team[];
  spaces: Space[];
  plugins?: Plugin[];
  selectedClusterId: string;
  onRefreshGlobal?: () => void;
}

type Text = (zh: string, en: string) => string;
function useText(): Text {
  const { lang } = useI18n();
  return (zh, en) => lang === 'zh' ? zh : en;
}

const statuses = (t: Text) => ({
  draft: t('草稿', 'Draft'),
  pending: t('待审核', 'Pending review'),
  published: t('已上架', 'Published'),
  rejected: t('已驳回', 'Rejected'),
  withdrawn: t('已下架', 'Withdrawn'),
});

const actionLabels = (t: Text) => ({
  submit: t('提交审核', 'Submit for review'),
  publish: t('上架', 'Publish'),
  reject: t('驳回', 'Reject'),
  withdraw: t('下架', 'Withdraw'),
});

const teamName = (teams: Team[], id?: string) => (id ? teams.find(team => team.id === id)?.name || id : '');
const visibilityLabel = (scope: Visibility, t: Text) =>
  scope === 'team' ? t('团队可见', 'Team only') : t('企业可见', 'Enterprise');

function isSelectableSpace(s: Space) {
  if (isProduction(s) || s.frozen || s.sleeping) return false;
  if (s.ttlExpiresAt && Date.parse(s.ttlExpiresAt) <= Date.now()) return false;
  return true;
}

function spaceOptions(spaces: Space[], t: Text) {
  return spaces.map(s => {
    const reason = isProduction(s) ? t('生产保护', 'Protected') : s.frozen ? t('已冻结', 'Frozen')
      : s.sleeping ? t('休眠中', 'Sleeping') : s.ttlExpiresAt && Date.parse(s.ttlExpiresAt) <= Date.now() ? t('已过期', 'Expired') : '';
    return <option key={s.id} value={s.id} disabled={!!reason}>
      {[s.name, s.clusterName || s.clusterId, s.namespace, reason].filter(Boolean).join(' · ')}
    </option>;
  });
}

const errorMessage = (err: unknown) => err instanceof Error ? err.message : String(err);

function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <p className={'mk-notice' + (error ? ' mk-error' : '')} role={error ? 'alert' : 'status'}>
      {error ? <CircleAlert size={16} /> : <Check size={16} />} {children}
    </p>
  );
}

function Modal({ title, close, busy, children }: {
  title: string; close: () => void; busy: boolean; children: ReactNode;
}) {
  const t = useText();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog className="mk-modal" ref={ref} aria-labelledby="mk-dialog-title"
      onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
      <header>
        <h2 id="mk-dialog-title">{title}</h2>
        <button type="button" aria-label={t('关闭', 'Close')} className="mk-icon" disabled={busy} onClick={close}><X size={19} /></button>
      </header>
      <div className="mk-body">{children}</div>
    </dialog>
  );
}

type Section = 'installed' | 'discover' | 'drafts';
type Panel = 'details' | 'preview' | 'install';

type StoreEntry =
  | { kind: 'local'; key: string; name: string; displayName: string; description: string; sourceId: 'local'; sourceLabel: string; versions: MarketVersion[]; hasExtension: boolean }
  | { kind: 'remote'; key: string; name: string; displayName: string; description: string; sourceId: string; sourceLabel: string; trust: string; versions: RemoteCatalogItem[] };

type Overlay =
  | 'sources'
  | 'upload'
  | 'register-integration'
  | { version: MarketVersion; panel: Panel }
  | { remoteInstall: RemoteCatalogItem; versions: RemoteCatalogItem[] };

export function MarketView({ user, teams, spaces, plugins = [], selectedClusterId, onRefreshGlobal }: Props) {
  const t = useText();
  const [section, setSection] = useState<Section>('installed');
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [versions, setVersions] = useState<MarketVersion[]>([]);
  const [installs, setInstalls] = useState<MarketInstall[]>([]);
  const [sources, setSources] = useState<MarketSourceView[]>([]);
  const [remoteItems, setRemoteItems] = useState<RemoteCatalogItem[]>([]);
  const [remoteErrors, setRemoteErrors] = useState<Record<string, string>>({});
  const [allowSelfPublish, setAllowSelfPublish] = useState(false);

  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [overlay, setOverlay] = useState<Overlay>();
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState('');
  const request = useRef<AbortController>();

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  const loadAll = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setRemoteLoading(true);
    setLoadError('');
    try {
      const [verRes, instRes, srcRes] = await Promise.all([
        market.list(controller.signal),
        market.listInstalls().catch(() => ({ items: [] })),
        market.listSources().catch(() => ({ items: [] })),
      ]);
      const nextSources = (srcRes.items || []) as MarketSourceView[];
      if (!controller.signal.aborted) {
        setVersions(verRes.items || []);
        setAllowSelfPublish(!!verRes.allowSelfPublish);
        setInstalls(instRes.items || []);
        setSources(nextSources);
        setLoading(false);
      }
      if (!nextSources.some(isActiveSource)) {
        if (!controller.signal.aborted) {
          setRemoteItems([]);
          setRemoteErrors({});
          setRemoteLoading(false);
        }
        return;
      }
      // Fetch remote external plugin sources asynchronously so slow/unreachable repos never block the UI.
      market
        .remoteCatalog()
        .then((catRes) => {
          if (!controller.signal.aborted) {
            setRemoteItems(catRes.items || []);
            setRemoteErrors(catRes.errors || {});
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteItems([]);
            setRemoteErrors({});
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setRemoteLoading(false);
        });
    } catch (err) {
      if (!controller.signal.aborted) {
        setLoadError(errorMessage(err));
        setLoading(false);
        setRemoteLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    loadAll();
    return () => request.current?.abort();
  }, [loadAll]);

  const admin = ['admin', 'ops'].includes(user.role);
  const canCreate = admin || (user.role === 'lead' && !!user.teamId);
  const myTeams = teams.filter(team => admin || team.id === user.teamId);
  const mySpaces = spaces.filter(s => admin || s.teamId === user.teamId)
    .sort((a, b) => Number(b.clusterId === selectedClusterId) - Number(a.clusterId === selectedClusterId));
  const states = statuses(t);
  const enabledSources = sources.filter(isActiveSource);
  const failedSources = enabledSources.filter(s => !!remoteErrors[s.id]);

  // Unified App Store catalog: merges published local apps + all enabled external Helm sources!
  const storeEntries = useMemo<StoreEntry[]>(() => {
    const list: StoreEntry[] = [];
    const localGroups = new Map<string, MarketVersion[]>();
    for (const v of versions) {
      if (v.status !== 'published') continue;
      const k = JSON.stringify([v.teamId, v.name]);
      if (!localGroups.has(k)) localGroups.set(k, []);
      localGroups.get(k)!.push(v);
    }
    for (const [k, items] of localGroups) {
      items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const head = items[0];
      const owner = teamName(teams, head.teamId);
      list.push({
        kind: 'local',
        key: 'local:' + k,
        name: head.name,
        displayName: head.extension?.spec?.displayName || head.name,
        description: head.description || head.name,
        sourceId: 'local',
        sourceLabel: owner ? `${t('本地库', 'Local')} · ${owner}` : t('本地库', 'Local'),
        versions: items,
        hasExtension: !!head.extension?.spec?.pages?.length,
      });
    }

    const remoteGroups = new Map<string, RemoteCatalogItem[]>();
    for (const it of remoteItems) {
      const k = `${it.sourceId}:${it.name}`;
      if (!remoteGroups.has(k)) remoteGroups.set(k, []);
      remoteGroups.get(k)!.push(it);
    }
    for (const [k, items] of remoteGroups) {
      const head = items[0];
      list.push({
        kind: 'remote',
        key: 'remote:' + k,
        name: head.name,
        displayName: head.annotations?.['kubeberth.io/display-name'] || head.name,
        description: head.description || head.name,
        sourceId: head.sourceId,
        sourceLabel: head.sourceName || t('外部源', 'External source'),
        trust: head.trust,
        versions: items,
      });
    }
    return list;
  }, [versions, remoteItems, teams, t]);

  const draftVersions = useMemo(
    () => versions.filter(v => v.status !== 'published').sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [versions]
  );

  const q = query.trim().toLowerCase();
  const visibleStore = storeEntries.filter(e =>
    (!sourceFilter || e.sourceId === sourceFilter) &&
    [e.name, e.displayName, e.description, e.sourceLabel].join(' ').toLowerCase().includes(q)
  );
  const visibleInstalls = installs.filter(it =>
    [it.displayName, it.chartName, it.releaseName, it.namespace, it.sourceName || ''].join(' ').toLowerCase().includes(q)
  );
  const visibleDrafts = draftVersions.filter(v =>
    [v.name, v.version, v.description, v.createdBy, teamName(teams, v.teamId)].join(' ').toLowerCase().includes(q)
  );

  const close = () => setOverlay(undefined);

  const onInstalled = (inst: MarketInstall) => {
    close();
    setSection('installed');
    setInstalls(prev => [inst, ...prev.filter(x => x.id !== inst.id)]);
    const mountHint = inst.extensionEnabled
      ? t('，插件页面已自动挂载到侧边栏/空间标签页', ', extension UI slots mounted automatically')
      : '';
    setMessage(`${inst.displayName} (${inst.releaseName}) · ${t('已安装到', 'Installed to')} ${inst.namespace}${mountHint}`);
    loadAll();
    onRefreshGlobal?.();
  };

  const onVersionSaved = (item: MarketVersion) => {
    close();
    setSection(item.status === 'published' ? 'discover' : 'drafts');
    setVersions(prev => [item, ...prev.filter(v => v.id !== item.id)]);
    setMessage([item.name, item.version, states[item.status]].join(' · '));
    loadAll();
  };

  const toggleExtensionUI = async (inst: MarketInstall) => {
    setBusyId(inst.id);
    try {
      const updated = await market.updateInstall(inst.id, { extensionEnabled: !inst.extensionEnabled });
      setInstalls(prev => prev.map(x => x.id === updated.id ? updated : x));
      setMessage(updated.extensionEnabled
        ? t(`已启用 ${updated.displayName} 的扩展页面。`, `Enabled extension UI for ${updated.displayName}.`)
        : t(`已停用 ${updated.displayName} 的扩展页面（容器保持运行）。`, `Disabled extension UI for ${updated.displayName}.`));
      onRefreshGlobal?.();
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusyId('');
    }
  };

  const uninstallApp = async (inst: MarketInstall) => {
    if (!window.confirm(t(`确定卸载 ${inst.displayName}（Release: ${inst.releaseName}）？这将移除集群工作负载并撤回已挂载的页面。`,
      `Uninstall ${inst.displayName} (release ${inst.releaseName})? This removes workloads and UI slots.`))) return;
    setBusyId(inst.id);
    try {
      const res = await market.deleteInstall(inst.id);
      setInstalls(prev => prev.filter(x => x.id !== inst.id));
      setMessage(res.helmWarning
        ? t(`已删除记录（Helm 提示：${res.helmWarning}）`, `Removed record (Helm warning: ${res.helmWarning})`)
        : t(`已卸载 ${inst.displayName} (${inst.releaseName})。`, `Uninstalled ${inst.displayName} (${inst.releaseName}).`));
      onRefreshGlobal?.();
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusyId('');
    }
  };

  const platformIntegrations = useMemo(
    () => plugins.filter(p => p.config?.installMode !== 'k8s-manifest' && p.type !== 'approval-notifier'),
    [plugins]
  );
  const visibleIntegrations = platformIntegrations.filter(p =>
    [p.displayName, p.name, p.type, p.description, p.endpoint].join(' ').toLowerCase().includes(q)
  );
  const installedTotal = installs.length + platformIntegrations.length;
  const searchHint = t('搜索扩展或外部集成', 'Search extensions or integrations');
  const hasLocalApps = versions.some(v => v.status === 'published');

  const integrationScopeLabel = (tier?: string) => {
    if (tier === 'global') return t('平台全局', 'Platform');
    if (tier === 'space') return t('项目空间', 'Space');
    return t('后台集成', 'Background');
  };

  return (
    <div className="kb-market min-w-0 max-w-full">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t('扩展', 'Extensions')}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {t('管理已安装的平台扩展与外部集成，或从发现目录按需安装。', 'Manage installed extensions and external integrations, or install from Discover.')}
          </p>
        </div>
        <div ref={moreRef} className="relative flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="kb-btn-secondary"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(v => !v)}
          >
            {t('更多', 'More')}
            <ChevronDown size={15} className={`transition-transform ${moreOpen ? 'rotate-180' : ''}`} />
          </button>
          {moreOpen && (
            <div
              role="menu"
              className="absolute right-0 top-full mt-1.5 min-w-[184px] max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-zinc-900 shadow-lg p-1.5 z-40 space-y-0.5"
            >
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10 rounded-lg cursor-pointer"
                onClick={() => { setMoreOpen(false); setOverlay('sources'); }}
              >
                <span className="inline-flex items-center gap-2">
                  <Settings size={14} className="text-slate-400" />
                  {t('配置插件源', 'Plugin Sources')}
                </span>
                {enabledSources.length > 0 && <span className="mk-count">{enabledSources.length}</span>}
              </button>
              {canCreate && (
                <button
                  type="button"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs font-medium text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10 rounded-lg cursor-pointer"
                  onClick={() => { setMoreOpen(false); setOverlay('upload'); }}
                >
                  <Upload size={14} className="text-slate-400" />
                  {t('上传离线包 (.tgz)', 'Upload Local .tgz')}
                </button>
              )}
              {admin && (
                <button
                  type="button"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs font-medium text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10 rounded-lg cursor-pointer"
                  onClick={() => { setMoreOpen(false); setOverlay('register-integration'); }}
                >
                  <Puzzle size={14} className="text-slate-400" />
                  {t('注册外部集成', 'Register Integration')}
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Minimalist 2-tab Extensions navigation: Installed (default) & Discover */}
      <div className="kb-section-tabs" role="tablist">
        <button role="tab" aria-selected={section === 'installed'} aria-pressed={section === 'installed'} onClick={() => { setSection('installed'); setMessage(''); }}>
          {t('已安装', 'Installed')}
          <span className="mk-count">{installedTotal}</span>
        </button>
        <button role="tab" aria-selected={section === 'discover'} aria-pressed={section === 'discover'} onClick={() => { setSection('discover'); setMessage(''); }}>
          {t('发现', 'Discover')}
          {storeEntries.length > 0 && <span className="mk-count">{storeEntries.length}</span>}
        </button>
        {draftVersions.length > 0 && (
          <button role="tab" aria-selected={section === 'drafts'} aria-pressed={section === 'drafts'} onClick={() => { setSection('drafts'); setMessage(''); }}>
            {t('草稿', 'Drafts')}
            <span className="mk-count">{draftVersions.length}</span>
          </button>
        )}
      </div>

      {message && <Notice>{message}</Notice>}

      {section === 'discover' && failedSources.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/90 dark:bg-zinc-900/70 px-3.5 py-2.5 text-xs text-slate-600 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-2">
          <span>
            {t(`当前网络下有 ${failedSources.length} 个在线插件源未连通（${failedSources.map(s => s.name).join('、')}）— 可重试、配置插件源或通过「更多」上传离线 .tgz 包。`,
              `${failedSources.length} online plugin source(s) unreachable (${failedSources.map(s => s.name).join(', ')}). You can retry, manage sources, or upload a local .tgz via More.`)}
          </span>
          <div className="flex items-center gap-3 shrink-0">
            <button className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer" onClick={() => loadAll()}>
              {t('重试同步', 'Retry')}
            </button>
            <button className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer" onClick={() => setOverlay('sources')}>
              {t('管理插件源', 'Manage sources')}
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <label className="mk-search w-full sm:w-auto sm:flex-1 sm:max-w-[440px]">
          <Search size={17} />
          <input type="search" className="kb-input" aria-label={searchHint} placeholder={searchHint}
            value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        {section === 'discover' && (hasLocalApps || enabledSources.length > 0) && (
          <select className="kb-input w-full sm:!w-44 shrink-0" aria-label={t('按来源筛选', 'Filter by source')} value={sourceFilter}
            onChange={e => setSourceFilter(e.target.value)}>
            <option value="">{t('全部来源', 'All sources')}</option>
            {hasLocalApps && <option value="local">{t('本地库', 'Local library')}</option>}
            {enabledSources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        )}
        <button className="kb-btn-secondary shrink-0 sm:ml-auto self-start sm:self-auto" disabled={loading} onClick={() => loadAll()} aria-label={t('刷新', 'Refresh')}>
          <RefreshCw size={16} className={loading ? 'motion-safe:animate-spin' : ''} />
          <span>{t('刷新', 'Refresh')}</span>
        </button>
      </div>

      {loadError && <Notice error>{t('无法读取扩展数据，请刷新重试。', 'Could not load extensions data.')} {loadError}</Notice>}

      {/* Tab 1 (Default): Installed Extensions & Non-notification External Integrations */}
      {section === 'installed' && !loadError && (
        installedTotal === 0 ? (
          <div className="kb-card mk-empty">
            <span className="mk-symbol"><Boxes /></span>
            <h2>{loading ? t('正在加载已安装扩展…', 'Loading installed extensions…') : t('暂无已安装扩展', 'No extensions installed yet')}</h2>
            {!loading && (
              <>
                <p className="max-w-md mx-auto">
                  {t('可从「发现」目录按需安装平台扩展，或通过右上角「更多」配置插件源、上传离线 .tgz 包与注册外部集成。',
                    'Browse Discover to install extensions, or use More above to configure sources, upload a local .tgz, or register an external integration.')}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button type="button" className="kb-btn-primary" onClick={() => setSection('discover')}>
                    {t('去发现扩展', 'Browse Discover')}
                    <ArrowRight size={15} />
                  </button>
                  {canCreate && (
                    <button type="button" className="kb-btn-secondary" onClick={() => setOverlay('upload')}>
                      <Upload size={15} />
                      {t('上传离线包 (.tgz)', 'Upload Local .tgz')}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        ) : visibleInstalls.length === 0 && visibleIntegrations.length === 0 ? (
          <div className="kb-card mk-empty">
            <span className="mk-symbol"><Search /></span>
            <h2>{t('未找到匹配的已安装扩展', 'No matching installed extensions')}</h2>
            <button type="button" className="mk-link" onClick={() => setQuery('')}>
              {t('清除搜索', 'Clear search')}
            </button>
          </div>
        ) : (
          <section className="kb-card divide-y divide-slate-100 dark:divide-white/5 overflow-hidden" aria-label={t('已安装扩展', 'Installed extensions')}>
            {visibleInstalls.map(inst => {
              const sidebarIdx = (inst.pages || []).findIndex(p => p.slot === 'sidebar');
              const spaceTabCount = (inst.pages || []).filter(p => p.slot === 'space-tab').length;
              const hasPages = (inst.pages?.length || 0) > 0;
              const scopeText = sidebarIdx >= 0
                ? t('侧边栏', 'Sidebar')
                : spaceTabCount > 0
                  ? t(`${spaceTabCount} 个空间页签`, `${spaceTabCount} space tab(s)`)
                  : `ns/${inst.namespace}`;
              return (
                <article
                  key={inst.id}
                  className="px-4 py-3.5 grid grid-cols-1 md:grid-cols-[minmax(0,1.8fr)_120px_110px_auto] items-center gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="text-sm font-semibold text-slate-900 dark:text-white truncate">{inst.displayName}</strong>
                      <code className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">v{inst.chartVersion}</code>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                      {inst.releaseName} · ns/{inst.namespace}{inst.sourceName ? ` · ${inst.sourceName}` : ''} · {formatTime(inst.updatedAt)}
                    </p>
                  </div>
                  <div className="text-xs text-slate-600 dark:text-zinc-300">
                    <span className="md:hidden text-slate-400 dark:text-zinc-500 mr-1.5">{t('范围', 'Scope')}:</span>
                    {scopeText}
                  </div>
                  <div>
                    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${inst.extensionEnabled || !hasPages ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-500 dark:text-zinc-400'}`}>
                      <span className={`w-2 h-2 rounded-full ${inst.extensionEnabled || !hasPages ? 'bg-emerald-500' : 'bg-slate-400'}`} />
                      {hasPages
                        ? inst.extensionEnabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')
                        : t('运行中', 'Running')}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center md:justify-end gap-1.5 pt-2 md:pt-0 border-t md:border-t-0 border-slate-100 dark:border-white/5">
                    {inst.extensionEnabled && sidebarIdx >= 0 && (
                      <a href={`#/market-ext:${inst.id}:${sidebarIdx}`} className="kb-btn-primary py-1 px-2.5 text-xs">
                        <ExternalLink size={13} /> {t('打开', 'Open')}
                      </a>
                    )}
                    {inst.extensionEnabled && spaceTabCount > 0 && (
                      <a href={`#/spaces/${inst.spaceId}`} className="kb-btn-secondary py-1 px-2.5 text-xs">
                        <FolderOpen size={13} /> {t('进入空间', 'Space')}
                      </a>
                    )}
                    {hasPages && (
                      <button
                        type="button"
                        disabled={busyId === inst.id}
                        className="kb-btn-secondary py-1 px-2.5 text-xs"
                        onClick={() => toggleExtensionUI(inst)}
                      >
                        <Power size={13} /> {inst.extensionEnabled ? t('停用', 'Disable') : t('启用', 'Enable')}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyId === inst.id}
                      className="kb-btn-danger py-1 px-2.5 text-xs"
                      onClick={() => uninstallApp(inst)}
                    >
                      <Trash2 size={13} /> {t('卸载', 'Uninstall')}
                    </button>
                  </div>
                </article>
              );
            })}

            {visibleIntegrations.map(pl => (
              <article
                key={pl.id}
                className="px-4 py-3.5 grid grid-cols-1 md:grid-cols-[minmax(0,1.8fr)_120px_110px_auto] items-center gap-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-sm font-semibold text-slate-900 dark:text-white truncate">{pl.displayName}</strong>
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] kb-mono">{pl.type}</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 truncate">{pl.description || pl.endpoint}</p>
                </div>
                <div className="text-xs text-slate-600 dark:text-zinc-300">
                  <span className="md:hidden text-slate-400 dark:text-zinc-500 mr-1.5">{t('范围', 'Scope')}:</span>
                  {integrationScopeLabel(pl.displayTier)}
                </div>
                <div>
                  <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${pl.enabled ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-500 dark:text-zinc-400'}`}>
                    <span className={`w-2 h-2 rounded-full ${pl.enabled ? 'bg-emerald-500' : 'bg-slate-400'}`} />
                    {pl.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')}
                  </span>
                </div>
                <div className="flex flex-wrap items-center md:justify-end gap-1.5 pt-2 md:pt-0 border-t md:border-t-0 border-slate-100 dark:border-white/5">
                  {pl.enabled && (pl.displayTier === 'global' || pl.uiSlots?.includes('sidebar')) && (
                    <a href={`#/plugin:${pl.id}`} className="kb-btn-primary py-1 px-2.5 text-xs">
                      <ExternalLink size={13} /> {t('打开', 'Open')}
                    </a>
                  )}
                  <button
                    type="button"
                    className="kb-btn-secondary py-1 px-2.5 text-xs"
                    onClick={async () => {
                      try {
                        await api.updatePlugin(pl.id, { enabled: !pl.enabled });
                        onRefreshGlobal?.();
                      } catch (err) {
                        setMessage(errorMessage(err));
                      }
                    }}
                  >
                    {pl.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}
                  </button>
                  <button
                    type="button"
                    aria-label={t(`移除 ${pl.displayName}`, `Remove ${pl.displayName}`)}
                    className="kb-btn-danger py-1 px-2.5 text-xs"
                    onClick={async () => {
                      if (!window.confirm(t(`确定移除集成 ${pl.displayName}？`, `Remove integration ${pl.displayName}?`))) return;
                      try {
                        await api.deletePlugin(pl.id);
                        onRefreshGlobal?.();
                      } catch (err) {
                        setMessage(errorMessage(err));
                      }
                    }}
                  >
                    <Trash2 size={13} /> {t('移除', 'Remove')}
                  </button>
                </div>
              </article>
            ))}
          </section>
        )
      )}

      {/* Tab 2: Discover Extensions Catalog */}
      {section === 'discover' && !loadError && (
        visibleStore.length === 0 ? (
          <div className="kb-card mk-empty">
            <span className="mk-symbol">{query || sourceFilter ? <Search /> : <Boxes />}</span>
            <h2>
              {loading
                ? t('正在加载扩展目录…', 'Loading extension catalog…')
                : query || sourceFilter
                  ? t('未找到匹配的扩展', 'No matching extensions')
                  : t('暂无可发现的扩展', 'No extensions available to discover')}
            </h2>
            {!loading && remoteLoading && (
              <p className="text-xs text-indigo-600 dark:text-indigo-400">
                {t('正在后台同步外部插件源（超时将自动跳过）…', 'Syncing external plugin sources in the background…')}
              </p>
            )}
            {!loading && (query || sourceFilter ? (
              <button className="mk-link" onClick={() => { setQuery(''); setSourceFilter(''); }}>
                {t('清除筛选', 'Clear filters')}
              </button>
            ) : (
              <div className="space-y-3">
                <p className="max-w-lg mx-auto">
                  {t('可配置标准 Helm index.yaml 仓库，或上传离线 .tgz 扩展包进行安装。',
                    'Configure a Helm index.yaml repository or upload a local .tgz chart to install.')}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button type="button" className="kb-btn-secondary" onClick={() => setOverlay('sources')}>
                    <Settings size={14} /> {t('配置插件源', 'Plugin Sources')}
                  </button>
                  {canCreate && (
                    <button type="button" className="kb-btn-primary" onClick={() => setOverlay('upload')}>
                      <Upload size={14} /> {t('上传离线包 (.tgz)', 'Upload Local .tgz')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <section className="mk-grid" aria-label={t('可发现扩展列表', 'Discover extensions')}>
            {visibleStore.map(entry =>
              entry.kind === 'local' ? (
                <LocalAppCard
                  key={entry.key}
                  entry={entry}
                  open={(v, panel) => setOverlay({ version: v, panel })}
                />
              ) : (
                <RemoteAppCard
                  key={entry.key}
                  entry={entry}
                  onInstall={(chosen) => setOverlay({ remoteInstall: chosen, versions: entry.versions })}
                />
              )
            )}
          </section>
        )
      )}

      {/* Optional secondary tab: Drafts & Team Review (only shown when non-empty) */}
      {section === 'drafts' && (
        <section className="kb-card mk-rows" aria-label={t('待审核与草稿', 'Drafts and review')}>
          {visibleDrafts.map(v => (
            <article key={v.id} className="mk-row">
              <div>
                <button className="mk-name" onClick={() => setOverlay({ version: v, panel: 'details' })}>
                  {v.name} <span>{v.version}</span>
                </button>
                <p>{teamName(teams, v.teamId)} · {visibilityLabel(v.visibility, t)} · {v.createdBy}</p>
              </div>
              <div>
                <span className={'mk-status ' + v.status}>{states[v.status]}</span>
                <p>{formatTime(v.updatedAt)}</p>
              </div>
              <button className="mk-link" onClick={() => setOverlay({ version: v, panel: 'details' })}>
                {v.allowedActions?.includes('publish') ? t('审核 / 上架', 'Review / Publish') : t('查看', 'View')}
                <ChevronRight size={16} />
              </button>
            </article>
          ))}
        </section>
      )}

      {/* Modal: Sources & Settings */}
      {overlay === 'sources' && (
        <SourcesModal
          admin={admin}
          sources={sources}
          remoteErrors={remoteErrors}
          allowSelfPublish={allowSelfPublish}
          close={close}
          onChanged={loadAll}
        />
      )}

      {/* Modal: Upload / Direct Install / Package */}
      {overlay === 'upload' && (
        <UploadModal
          teams={myTeams}
          spaces={mySpaces}
          close={close}
          onInstalled={onInstalled}
          onSavedDraft={onVersionSaved}
        />
      )}

      {/* Modal: Register Platform Webhook / External Service Integration */}
      {overlay === 'register-integration' && (
        <RegisterIntegrationModal
          close={close}
          onCreated={() => {
            close();
            setSection('installed');
            setMessage(t('已注册外部集成。', 'Integration registered.'));
            onRefreshGlobal?.();
          }}
        />
      )}

      {/* Modal: 1-Click Install from External Helm Source */}
      {overlay && typeof overlay === 'object' && 'remoteInstall' in overlay && (
        <RemoteInstallModal
          initial={overlay.remoteInstall}
          versions={overlay.versions}
          spaces={mySpaces}
          close={close}
          onInstalled={onInstalled}
        />
      )}

      {/* Modal: Local Chart Details / Preview / Install */}
      {overlay && typeof overlay === 'object' && 'version' in overlay && (
        <VersionDialog
          key={overlay.version.id}
          item={overlay.version}
          panel={overlay.panel}
          team={teamName(teams, overlay.version.teamId)}
          spaces={mySpaces}
          close={close}
          saved={onVersionSaved}
          installed={onInstalled}
          refresh={loadAll}
        />
      )}
    </div>
  );
}

function RegisterIntegrationModal({ close, onCreated }: { close: () => void; onCreated: () => void }) {
  const t = useText();
  const [name, setName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [type, setType] = useState('ui-page');
  const [displayTier, setDisplayTier] = useState('global');
  const [endpoint, setEndpoint] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const uiSlots = displayTier === 'global' ? ['sidebar'] : displayTier === 'space' ? ['space-tab'] : [];
      await api.createPlugin({ name: name.trim(), displayName: displayName.trim(), type, displayTier, endpoint: endpoint.trim(), description: description.trim(), uiSlots, enabled: true });
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('注册外部集成', 'Register External Integration')} close={close} busy={busy}>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="mk-stack">
          <p className="mk-muted">
            {t('将外部服务页面、代理钩子或流水线能力挂载到 KubeBerth；审批通知机器人请前往',
              'Link an external UI page, proxy guardrail, or pipeline service. Manage approval bots in ')}{' '}
            <a href="#/approvals?tab=notifiers" onClick={close} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
              {t('审批中心 → 通知渠道', 'Approvals → Notification Channels')}
            </a>
            {t(' 统一管理。', '.')}
          </p>
          <div className="mk-cols">
            <label>
              <span className="kb-label">{t('标识 ID', 'Plugin ID')}</span>
              <input required className="kb-input kb-mono" value={name} onChange={e => setName(e.target.value)} placeholder="external-dashboard" />
            </label>
            <label>
              <span className="kb-label">{t('显示名称', 'Display name')}</span>
              <input required className="kb-input" value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder={t('外部监控面板', 'External Dashboard')} />
            </label>
          </div>
          <div className="mk-cols">
            <label>
              <span className="kb-label">{t('类型', 'Type')}</span>
              <select className="kb-input" value={type} onChange={e => setType(e.target.value)}>
                <option value="ui-page">{t('外部扩展页面', 'External UI Page')}</option>
                <option value="proxy-guardrail">{t('代理拦截钩子', 'Proxy Guardrail')}</option>
                <option value="pipeline-provider">{t('外部流水线', 'Pipeline Service')}</option>
              </select>
            </label>
            <label>
              <span className="kb-label">{t('展示位置', 'Placement')}</span>
              <select className="kb-input" value={displayTier} onChange={e => setDisplayTier(e.target.value)}>
                <option value="global">{t('左侧导航全局页', 'Sidebar page')}</option>
                <option value="space">{t('项目空间标签页', 'Space tab')}</option>
                <option value="infrastructure">{t('后台能力（无页面）', 'Background (no page)')}</option>
              </select>
            </label>
          </div>
          <label>
            <span className="kb-label">{t('服务 URL', 'Endpoint URL')}</span>
            <input required className="kb-input kb-mono text-xs" value={endpoint} onChange={e => setEndpoint(e.target.value)} placeholder="https://service.example.internal/..." />
          </label>
          <label>
            <span className="kb-label">{t('说明（选填）', 'Description (optional)')}</span>
            <input className="kb-input" value={description} onChange={e => setDescription(e.target.value)} />
          </label>
          {error && <Notice error>{error}</Notice>}
          <div className="mk-actions">
            <button type="button" className="kb-btn-secondary" onClick={close}>{t('取消', 'Cancel')}</button>
            <button type="submit" className="kb-btn-primary" disabled={!name.trim() || !displayName.trim() || !endpoint.trim()}>
              {busy ? t('保存中…', 'Saving…') : t('保存并启用', 'Save & Enable')}
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function LocalAppCard({ entry, open }: {
  entry: Extract<StoreEntry, { kind: 'local' }>;
  open: (item: MarketVersion, panel: Panel) => void;
}) {
  const t = useText();
  const [chosen, setChosen] = useState('');
  const item = entry.versions.find(v => v.id === chosen) || entry.versions[0];
  return (
    <article className="kb-card mk-app">
      <div className="flex items-center gap-3">
        <span className={'mk-symbol' + (entry.hasExtension ? ' extension' : '')}>
          {entry.hasExtension ? <SquareStack /> : <Package />}
        </span>
        <div className="min-w-0">
          <button className="mk-name" onClick={() => open(item, 'details')}>{entry.displayName}</button>
          <p>{entry.sourceLabel}</p>
        </div>
      </div>
      <p className="line-clamp-3">{entry.description}</p>
      <div className="mk-bar">
        {entry.versions.length === 1 ? <code>v{item.version}</code> : (
          <select className="kb-input" value={item.id} onChange={e => setChosen(e.target.value)}
            aria-label={item.name + ' ' + t('版本', 'version')}>
            {entry.versions.map(v => <option key={v.id} value={v.id}>v{v.version}</option>)}
          </select>
        )}
        <span>{entry.hasExtension ? t('含扩展页面', 'UI Extension') : 'Helm Chart'}</span>
      </div>
      <footer className="mk-bar">
        <button className="mk-link" onClick={() => open(item, 'details')}>
          {t('详情', 'Details')} <ArrowRight size={15} />
        </button>
        <div className="mk-actions">
          <button className="kb-btn-primary py-1.5 px-3 text-xs" onClick={() => open(item, 'install')}>
            <Rocket size={14} /> {t('安装', 'Install')}
          </button>
        </div>
      </footer>
    </article>
  );
}

function RemoteAppCard({ entry, onInstall }: {
  entry: Extract<StoreEntry, { kind: 'remote' }>;
  onInstall: (item: RemoteCatalogItem) => void;
}) {
  const t = useText();
  const [ver, setVer] = useState(entry.versions[0]?.version || '');
  const chosen = entry.versions.find(v => v.version === ver) || entry.versions[0];
  return (
    <article className="kb-card mk-app">
      <div className="flex items-center gap-3">
        <span className="mk-symbol"><Globe /></span>
        <div className="min-w-0">
          <strong className="mk-name">{entry.displayName}</strong>
          <p>{entry.sourceLabel}</p>
        </div>
      </div>
      <p className="line-clamp-3">{entry.description}</p>
      <div className="mk-bar">
        {entry.versions.length === 1 ? <code>v{chosen.version}</code> : (
          <select className="kb-input" value={chosen.version} onChange={e => setVer(e.target.value)}
            aria-label={entry.name + ' ' + t('版本', 'version')}>
            {entry.versions.map(v => <option key={v.version} value={v.version}>v{v.version}</option>)}
          </select>
        )}
        <span>{entry.trust === 'official' ? t('官方源', 'Official') : t('外部 Helm 源', 'Helm Repo')}</span>
      </div>
      <footer className="mk-bar">
        <span className="text-xs text-slate-400 kb-mono">{chosen.digest ? `SHA-256 · ${chosen.digest.slice(0, 8)}` : 'Helm'}</span>
        <button className="kb-btn-primary py-1.5 px-3 text-xs" onClick={() => onInstall(chosen)}>
          <Rocket size={14} /> {t('安装', 'Install')}
        </button>
      </footer>
    </article>
  );
}

function RemoteInstallModal({ initial, versions, spaces, close, onInstalled }: {
  initial: RemoteCatalogItem;
  versions: RemoteCatalogItem[];
  spaces: Space[];
  close: () => void;
  onInstalled: (inst: MarketInstall) => void;
}) {
  const t = useText();
  const [version, setVersion] = useState(initial.version);
  const [spaceId, setSpaceId] = useState(spaces.find(isSelectableSpace)?.id || '');
  const [release, setRelease] = useState(initial.name.slice(0, 53).replace(/-+$/, ''));
  const [valuesYaml, setValuesYaml] = useState('');
  const [enableExtension, setEnableExtension] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const selected = versions.find(v => v.version === version) || initial;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await market.installFromSource(selected.sourceId, {
        name: selected.name,
        version: selected.version,
        spaceId,
        releaseName: release.trim(),
        valuesYaml: valuesYaml.trim() || undefined,
        enableExtension,
      });
      onInstalled(res.install);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`${t('安装应用', 'Install')} · ${selected.annotations?.['kubeberth.io/display-name'] || selected.name}`} close={close} busy={busy}>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="mk-stack">
          <p className="mk-muted">
            {t('来源：', 'Source: ')}<strong>{selected.sourceName}</strong>
            {selected.digest ? t('（安装时自动下载并校验 SHA-256 与安全规范）', ' (downloads, verifies SHA-256, and installs in one step)') : ''}
          </p>
          {versions.length > 1 && (
            <label>
              <span className="kb-label">{t('版本', 'Version')}</span>
              <select className="kb-input" value={version} onChange={e => setVersion(e.target.value)}>
                {versions.map(v => <option key={v.version} value={v.version}>v{v.version}</option>)}
              </select>
            </label>
          )}
          <label>
            <span className="kb-label">{t('安装到哪个项目空间', 'Target space')}</span>
            <select required className="kb-input" value={spaceId} onChange={e => setSpaceId(e.target.value)}>
              <option value="">{spaces.length ? t('选择项目空间', 'Select a space') : t('暂无可用空间，请先在「项目空间」创建一个', 'No spaces available — create one first')}</option>
              {spaceOptions(spaces, t)}
            </select>
          </label>
          <label>
            <span className="kb-label">{t('实例名称（Release）', 'Release name')}</span>
            <input required className="kb-input kb-mono" maxLength={53} value={release} onChange={e => setRelease(e.target.value)} />
          </label>
          <details className="text-xs">
            <summary className="cursor-pointer text-slate-600 dark:text-zinc-400 font-medium">
              {t('自定义配置（values.yaml，选填）', 'Custom values.yaml (optional)')}
            </summary>
            <textarea className="kb-input kb-mono text-xs mt-2" rows={4} value={valuesYaml}
              onChange={e => setValuesYaml(e.target.value)} placeholder="replicaCount: 1" />
          </details>
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" checked={enableExtension} onChange={e => setEnableExtension(e.target.checked)} />
            <span>{t('若包含插件页面（kubeberth.yaml），安装后立即挂载到侧边栏 / 空间标签页', 'Mount declared plugin UI slots immediately if present')}</span>
          </label>
          {error && <Notice error>{error}</Notice>}
          <div className="mk-actions">
            <button type="button" className="kb-btn-secondary" onClick={close}>{t('取消', 'Cancel')}</button>
            <button type="submit" className="kb-btn-primary" disabled={!spaceId || !release.trim()}>
              <Rocket size={15} /> {busy ? t('正在下载并安装…', 'Installing…') : t('立即安装', 'Install Now')}
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function SourcesModal({ admin, sources, remoteErrors, allowSelfPublish, close, onChanged }: {
  admin: boolean;
  sources: MarketSourceView[];
  remoteErrors: Record<string, string>;
  allowSelfPublish: boolean;
  close: () => void;
  onChanged: () => void;
}) {
  const t = useText();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const addSource = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await market.createSource({ name: name.trim(), url: url.trim(), trust: 'community', region: 'custom', authToken: authToken.trim() || undefined, enabled: true });
      setName('');
      setUrl('');
      setAuthToken('');
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const activeOrCustomSources = sources.filter(s => !isUnpublishedSource(s));
  const unpublishedSources = sources.filter(isUnpublishedSource);
  const legacyUnpublishedSources = unpublishedSources.filter(s => !!s.legacyEnabled);
  const collapsedUnpublishedSources = unpublishedSources.filter(s => !s.legacyEnabled);

  const renderSourceRow = (src: MarketSourceView) => {
    const unpublished = isUnpublishedSource(src);
    const active = isActiveSource(src);
    return (
      <div key={src.id} className="py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 flex-wrap">
            <strong className="text-sm text-slate-900 dark:text-white">{src.name}</strong>
            {unpublished ? (
              <span className="px-2 py-0.5 rounded text-[11px] bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">
                {t('暂未发布', 'Not published')}
              </span>
            ) : (
              <>
                <span className={'px-2 py-0.5 rounded text-[10px] ' + (src.trust === 'official' ? 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300' : 'bg-slate-100 dark:bg-zinc-800 text-slate-500')}>
                  {src.trust === 'official' ? t('官方源', 'Official') : src.trust === 'private' ? t('私有源', 'Private') : t('社区源', 'Community')}
                </span>
                <span className={'px-2 py-0.5 rounded text-[11px] ' + (active ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-slate-100 dark:bg-zinc-800 text-slate-500')}>
                  {active ? t('已启用', 'Enabled') : t('未启用', 'Disabled')}
                </span>
              </>
            )}
          </div>
          {!unpublished && src.description && (
            <div className="text-slate-600 dark:text-zinc-300">{src.description}</div>
          )}
          <div className="kb-mono text-slate-500 dark:text-zinc-400 break-all">{src.url}</div>
          {unpublished && src.legacyEnabled && (
            <div className="text-amber-600 dark:text-amber-400">
              {t('历史已启用，已自动暂停请求。', 'Previously enabled; requests paused automatically.')}
            </div>
          )}
          {active && remoteErrors[src.id] && (
            <div className="text-amber-600 dark:text-amber-400">{t('同步失败：', 'Sync error: ')}{remoteErrors[src.id]}</div>
          )}
        </div>
        {admin && (
          <div className="flex items-center gap-2">
            {unpublished ? (
              src.legacyEnabled && (
                <button
                  type="button"
                  disabled={busy}
                  className="kb-btn-secondary py-1 px-2.5 text-xs"
                  onClick={async () => {
                    setBusy(true);
                    try {
                      setError('');
                      await market.updateSource(src.id, { enabled: false });
                      onChanged();
                    } catch (err) {
                      setError(errorMessage(err));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {t('停用', 'Disable')}
                </button>
              )
            ) : (
              <button
                type="button"
                disabled={busy}
                className="kb-btn-secondary py-1 px-2.5 text-xs"
                onClick={async () => {
                  setBusy(true);
                  try {
                    setError('');
                    await market.updateSource(src.id, { enabled: !src.enabled });
                    onChanged();
                  } catch (err) {
                    setError(errorMessage(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {src.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}
              </button>
            )}
            {!src.builtin && (
              <button
                type="button"
                disabled={busy}
                className="kb-btn-danger py-1 px-2 text-xs"
                onClick={async () => {
                  setBusy(true);
                  try {
                    setError('');
                    await market.deleteSource(src.id);
                    onChanged();
                  } catch (err) {
                    setError(errorMessage(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <Modal title={t('插件源设置', 'Plugin Sources')} close={close} busy={busy}>
      <div className="mk-stack">
        <p className="mk-muted">
          {t('添加任意标准 Helm 仓库地址（例如开发者发布的 GitHub Pages 或内网仓库），保存后该源里的插件会直接出现在「扩展插件」列表中。',
            'Subscribe to any standard Helm repository URL (e.g. GitHub Pages or internal repo). Enabled sources appear directly in Extension Catalog.')}
        </p>

        {admin && (
          <form onSubmit={addSource} className="rounded-xl border border-slate-200 dark:border-white/10 p-3.5 space-y-3 bg-slate-50/60 dark:bg-zinc-950/40">
            <div className="text-xs font-semibold text-slate-800 dark:text-zinc-200">{t('添加新 Helm 插件源', 'Add Helm Repository')}</div>
            <div className="mk-cols">
              <label>
                <span className="kb-label">{t('名称', 'Name')}</span>
                <input required className="kb-input" value={name} onChange={e => setName(e.target.value)} placeholder="My Plugins" />
              </label>
              <label>
                <span className="kb-label">{t('仓库 URL（根目录或 index.yaml）', 'Repo URL')}</span>
                <input required className="kb-input kb-mono text-xs" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://author.github.io/plugins" />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <input type="password" className="kb-input kb-mono text-xs flex-1 min-w-[180px]" value={authToken}
                onChange={e => setAuthToken(e.target.value)} placeholder={t('私有源 Token（公开源留空）', 'Optional Bearer token')} />
              <button type="submit" className="kb-btn-primary py-1.5 px-3 text-xs" disabled={busy || !name.trim() || !url.trim()}>
                <Plus size={14} /> {busy ? t('添加中…', 'Adding…') : t('添加并启用', 'Add & Enable')}
              </button>
            </div>
            {error && <Notice error>{error}</Notice>}
          </form>
        )}

        {(activeOrCustomSources.length > 0 || legacyUnpublishedSources.length > 0) && (
          <div className="divide-y divide-slate-100 dark:divide-white/10">
            {activeOrCustomSources.map(renderSourceRow)}
            {legacyUnpublishedSources.map(renderSourceRow)}
          </div>
        )}

        {unpublishedSources.length > 0 && (
          <div className="space-y-2 text-xs">
            <p className="text-slate-600 dark:text-zinc-400">
              {t('官方 Helm 源尚未发布 charts/index.yaml，已停止请求；可使用私有/自建 Helm 源或上传离线 .tgz 包。',
                'Official Helm sources have not published charts/index.yaml and are paused. Use a custom/private Helm repo or upload a local .tgz.')}
            </p>
            {collapsedUnpublishedSources.length > 0 && (
              <details className="rounded-lg border border-slate-200 dark:border-white/10 px-3 py-2">
                <summary className="cursor-pointer font-medium text-slate-600 dark:text-zinc-300 select-none">
                  {t(`不可用的官方源（${collapsedUnpublishedSources.length}）`,
                    `Unavailable official sources (${collapsedUnpublishedSources.length})`)}
                </summary>
                <div className="mt-1 divide-y divide-slate-100 dark:divide-white/10">
                  {collapsedUnpublishedSources.map(renderSourceRow)}
                </div>
              </details>
            )}
          </div>
        )}

        {admin && (
          <div className="pt-2 border-t border-slate-100 dark:border-white/10">
            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={allowSelfPublish}
                onChange={async () => {
                  await market.updateSettings(!allowSelfPublish);
                  onChanged();
                }}
              />
              <span>{t('本地共享库允许单管理员直接上架（关闭则需第二位管理员审核）', 'Allow single-admin direct publish for local shared library')}</span>
            </label>
          </div>
        )}
      </div>
    </Modal>
  );
}

function UploadModal({ teams, spaces, close, onInstalled, onSavedDraft }: {
  teams: Team[];
  spaces: Space[];
  close: () => void;
  onInstalled: (inst: MarketInstall) => void;
  onSavedDraft: (v: MarketVersion) => void;
}) {
  const t = useText();
  const [mode, setMode] = useState<'direct' | 'library' | 'capture'>('direct');
  const [file, setFile] = useState<File>();
  const [spaceId, setSpaceId] = useState(spaces.find(isSelectableSpace)?.id || '');
  const [release, setRelease] = useState('');
  const [enableExtension, setEnableExtension] = useState(true);
  const [teamId, setTeamId] = useState(teams.length === 1 ? teams[0].id : '');
  const [visibility, setVisibility] = useState<Visibility>('enterprise');
  const [chartName, setChartName] = useState('');
  const [chartVersion, setChartVersion] = useState('0.1.0');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const pickFile = (f?: File) => {
    setFile(f);
    if (f && !release) {
      const base = f.name.replace(/-\d+\.\d+\.\d+.*$/, '').replace(/\.tgz$/i, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
      setRelease(base.slice(0, 53) || 'my-app');
    }
    setError(f && f.size > 16 * 1024 * 1024 ? t('文件过大，请上传不超过 16 MiB 的包。', 'The package exceeds 16 MiB.') : '');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (mode === 'direct' && file) {
        const res = await market.installUpload({ chart: file, spaceId, releaseName: release.trim(), enableExtension });
        onInstalled(res.install);
      } else if (mode === 'library' && file) {
        onSavedDraft(await market.upload(file, teamId, visibility));
      } else if (mode === 'capture') {
        onSavedDraft(await market.capture(spaceId, chartName.trim(), chartVersion.trim(), visibility));
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('上传本地包 / 打包应用', 'Upload or Package App')} close={close} busy={busy}>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="mk-stack">
          <div className="mk-choice">
            <button type="button" aria-pressed={mode === 'direct'} onClick={() => { setMode('direct'); setError(''); }}>
              <Rocket size={16} /> {t('上传直接安装', 'Upload & Install')}
            </button>
            <button type="button" aria-pressed={mode === 'library'} onClick={() => { setMode('library'); setError(''); }}>
              <Upload size={16} /> {t('存入本地库', 'Save to Library')}
            </button>
            <button type="button" aria-pressed={mode === 'capture'} onClick={() => { setMode('capture'); setError(''); }}>
              <FolderOpen size={16} /> {t('从空间打包', 'Package Space')}
            </button>
          </div>

          {mode === 'direct' && (
            <>
              <label className="mk-file">
                <FileArchive size={24} />
                <strong>{t('选择本地 Helm Chart / 插件包 (.tgz)', 'Choose Helm Chart / Plugin (.tgz)')}</strong>
                <input className="sr-only" type="file" required accept=".tgz" onChange={e => pickFile(e.target.files?.[0])} />
                {file && <span>{file.name}</span>}
                <span>{t('上传后自动校验并安装到目标空间，带 kubeberth.yaml 时自动挂载插件页面。', 'Validates and installs directly into the selected space.')}</span>
              </label>
              <label>
                <span className="kb-label">{t('安装到项目空间', 'Target space')}</span>
                <select required className="kb-input" value={spaceId} onChange={e => setSpaceId(e.target.value)}>
                  <option value="">{spaces.length ? t('选择项目空间', 'Select a space') : t('暂无可用空间', 'No spaces available')}</option>
                  {spaceOptions(spaces, t)}
                </select>
              </label>
              <label>
                <span className="kb-label">{t('实例名称（Release）', 'Release name')}</span>
                <input required className="kb-input kb-mono" maxLength={53} value={release} onChange={e => setRelease(e.target.value)} placeholder="hello-ext" />
              </label>
              <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={enableExtension} onChange={e => setEnableExtension(e.target.checked)} />
                <span>{t('若包含插件页面，安装后立即挂载到侧边栏 / 空间标签页', 'Mount declared plugin UI slots immediately')}</span>
              </label>
            </>
          )}

          {mode === 'library' && (
            <>
              <label>
                <span className="kb-label">{t('归属团队', 'Owning team')}</span>
                <select required className="kb-input" value={teamId} onChange={e => setTeamId(e.target.value)}>
                  <option value="">{t('选择团队', 'Select a team')}</option>
                  {teams.map(tm => <option key={tm.id} value={tm.id}>{tm.name}</option>)}
                </select>
              </label>
              <label className="mk-file">
                <FileArchive size={24} />
                <strong>{t('选择 Helm Chart 包 (.tgz)', 'Choose a Helm chart (.tgz)')}</strong>
                <input className="sr-only" type="file" required accept=".tgz" onChange={e => pickFile(e.target.files?.[0])} />
                {file && <span>{file.name}</span>}
                <span>{t('存入本平台私有库，方便团队内多个空间反复安装。', 'Stores in your local library for reuse across spaces.')}</span>
              </label>
              <div className="mk-choice">
                <button type="button" aria-pressed={visibility === 'team'} onClick={() => setVisibility('team')}>
                  <Users size={16} /> {visibilityLabel('team', t)}
                </button>
                <button type="button" aria-pressed={visibility === 'enterprise'} onClick={() => setVisibility('enterprise')}>
                  <Building2 size={16} /> {visibilityLabel('enterprise', t)}
                </button>
              </div>
            </>
          )}

          {mode === 'capture' && (
            <>
              <label>
                <span className="kb-label">{t('来源项目空间', 'Source space')}</span>
                <select required className="kb-input" value={spaceId} onChange={e => {
                  const id = e.target.value;
                  setSpaceId(id);
                  const sp = spaces.find(s => s.id === id);
                  if (sp && !chartName) setChartName(sp.namespace);
                }}>
                  <option value="">{t('选择项目空间', 'Select a space')}</option>
                  {spaceOptions(spaces, t)}
                </select>
              </label>
              <div className="mk-cols">
                <label>
                  <span className="kb-label">{t('应用名称', 'Chart name')}</span>
                  <input required className="kb-input" maxLength={63} value={chartName} onChange={e => setChartName(e.target.value)} placeholder="my-app" />
                </label>
                <label>
                  <span className="kb-label">{t('版本号', 'Version')}</span>
                  <input required className="kb-input" maxLength={128} value={chartVersion} onChange={e => setChartVersion(e.target.value)} placeholder="0.1.0" />
                </label>
              </div>
              <p className="mk-muted">{t('将当前空间里的 Deployment 和内部 Service 打包成标准 Helm Chart 草稿，供其他空间复用。',
                'Packages Deployments and internal Services from this space into a reusable Helm chart draft.')}</p>
            </>
          )}

          {error && <Notice error>{error}</Notice>}
          <div className="mk-actions">
            <button type="button" className="kb-btn-secondary" onClick={close}>{t('取消', 'Cancel')}</button>
            <button type="submit" className="kb-btn-primary"
              disabled={mode === 'direct' ? !file || !spaceId || !release.trim() : mode === 'library' ? !file || !teamId : !spaceId || !chartName.trim() || !chartVersion.trim()}>
              {busy ? t('处理中…', 'Working…') : mode === 'direct' ? t('立即安装', 'Install Now') : t('保存', 'Save')}
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function Values({ title, items }: { title: string; items?: string[] | null }) {
  const t = useText();
  return (
    <section className="mk-values">
      <h3>{title} <span>{items?.length || 0}</span></h3>
      {items?.length ? <ul>{items.map((value, i) => <li key={i}><code>{value}</code></li>)}</ul> :
        <p className="mk-muted">{t('无', 'None')}</p>}
    </section>
  );
}

function VersionDialog({ item, panel, spaces, team, saved, installed, close, refresh }: {
  item: MarketVersion; panel: Panel; spaces: Space[]; team: string;
  saved: (v: MarketVersion) => void; installed: (inst: MarketInstall) => void;
  close: () => void; refresh: () => void;
}) {
  const t = useText();
  const [activePanel, setActivePanel] = useState<Panel>(panel);
  const [action, setAction] = useState<Transition>();
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const allowed = item.allowedActions || [];
  const labels = actionLabels(t);
  const ext = item.extension?.spec;

  const operation = async (work: () => Promise<void>) => {
    if (busy || stale) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (err) {
      const code = (err as { status?: number })?.status;
      if (code === 409 || code === 404 || code === 403) {
        setStale(true);
        refresh();
      }
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`${item.name} · v${item.version}`} close={close} busy={busy}>
      <div className="mk-stack">
        {item.status === 'published' && (
          <div className="kb-section-tabs">
            <button disabled={busy} aria-pressed={activePanel === 'details'} onClick={() => setActivePanel('details')}>{t('详情', 'Details')}</button>
            {allowed.includes('preview') && <button disabled={busy} aria-pressed={activePanel === 'preview'} onClick={() => setActivePanel('preview')}>{t('预览', 'Preview')}</button>}
            {allowed.includes('install') && <button disabled={busy} aria-pressed={activePanel === 'install'} onClick={() => setActivePanel('install')}>{t('安装', 'Install')}</button>}
          </div>
        )}
        {activePanel === 'preview' ? (
          <Preview item={item} spaces={spaces} busy={busy || stale} request={operation} clearError={() => setError('')} />
        ) : activePanel === 'install' ? (
          <InstallPanel item={item} spaces={spaces} busy={busy || stale} request={operation} installed={installed} clearError={() => setError('')} />
        ) : (
          <>
            <div className="mk-bar">
              <span className={'mk-status ' + item.status}>{statuses(t)[item.status]}</span>
              <span className="mk-muted">{team} · {visibilityLabel(item.visibility, t)}</span>
            </div>
            {item.description && <p>{item.description}</p>}
            <dl className="mk-meta">
              <dt>{t('大小', 'Size')}</dt><dd>{item.archiveSize < 1024 ? item.archiveSize + ' B' : formatBytes(item.archiveSize) + 'B'}</dd>
              <dt>{t('上传者', 'Author')}</dt><dd>{item.createdBy} · {formatTime(item.createdAt)}</dd>
              {item.reviewedBy && <><dt>{t('审核人', 'Reviewer')}</dt><dd>{item.reviewedBy}</dd></>}
              {item.reviewNote && <><dt>{t('备注', 'Note')}</dt><dd className="whitespace-pre-wrap">{item.reviewNote}</dd></>}
              <dt>SHA-256</dt><dd><code>{item.sha256}</code></dd>
            </dl>
            {item.resources && item.resources.length > 0 && <Values title={t('包含资源', 'Resources')} items={item.resources} />}
            <Values title={t('依赖镜像', 'Images')} items={item.images} />
            {ext && (
              <section className="mk-extension">
                <h3><Layers3 size={17} /> {t('扩展页面声明', 'UI Extension')} · {ext.displayName}</h3>
                <dl className="mk-meta">
                  {ext.pages?.map((page, index) => (
                    <div key={index} className="contents">
                      <dt>{page.slot === 'sidebar' ? t('侧边栏', 'Sidebar') : t('空间标签页', 'Space tab')}</dt>
                      <dd>{page.title} · <code>{page.service}:{page.port}{page.path}</code></dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            {action ? (
              <form className="mk-stack mk-confirm" onSubmit={e => {
                e.preventDefault();
                operation(async () => saved(await market.transition(item, action, note.trim())));
              }}>
                {action !== 'submit' && (
                  <label>
                    <span className="kb-label">{action === 'reject' ? t('驳回原因（必填）', 'Reason (required)') : t('备注（选填）', 'Note (optional)')}</span>
                    <textarea autoFocus className="kb-input" rows={2} maxLength={500} required={action === 'reject'} value={note} onChange={e => setNote(e.target.value)} />
                  </label>
                )}
                <div className="mk-actions">
                  <button type="button" className="kb-btn-secondary" onClick={() => setAction(undefined)}>{t('取消', 'Cancel')}</button>
                  <button type="submit" className={action === 'reject' || action === 'withdraw' ? 'kb-btn-danger' : 'kb-btn-primary'}>
                    {t('确认', 'Confirm')} · {labels[action]}
                  </button>
                </div>
              </form>
            ) : (
              <div className="mk-actions">
                {allowed.includes('download') && (
                  <button className="kb-btn-secondary mr-auto" onClick={() => operation(() => market.download(item))}>
                    <Download size={15} /> {t('下载 .tgz', 'Download')}
                  </button>
                )}
                {(['withdraw', 'reject', 'submit', 'publish'] as Transition[]).filter(a => allowed.includes(a)).map(a => (
                  <button key={a} className={a === 'withdraw' || a === 'reject' ? 'kb-btn-danger' : 'kb-btn-primary'} onClick={() => { setAction(a); setNote(''); }}>
                    {labels[a]}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        {error && <Notice error>{error}</Notice>}
      </div>
    </Modal>
  );
}

function InstallPanel({ item, spaces, busy, request, installed, clearError }: {
  item: MarketVersion; spaces: Space[]; busy: boolean;
  request: (work: () => Promise<void>) => Promise<void>;
  installed: (inst: MarketInstall) => void;
  clearError: () => void;
}) {
  const t = useText();
  const targets = spaces.filter(s => item.visibility === 'enterprise' || s.teamId === item.teamId);
  const [spaceId, setSpaceId] = useState(targets.find(isSelectableSpace)?.id || '');
  const [release, setRelease] = useState(item.name.slice(0, 53).replace(/-+$/, ''));
  const [valuesYaml, setValuesYaml] = useState('');
  const hasExt = !!item.extension?.spec?.pages?.length;
  const [enableExtension, setEnableExtension] = useState(hasExt);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    clearError();
    request(async () => {
      const res = await market.install(item.id, {
        spaceId, releaseName: release.trim(), valuesYaml: valuesYaml.trim() || undefined, enableExtension: hasExt && enableExtension,
      });
      installed(res.install);
    });
  };

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="mk-stack">
        <label>
          <span className="kb-label">{t('安装到项目空间', 'Target space')}</span>
          <select required className="kb-input" value={spaceId} onChange={e => setSpaceId(e.target.value)}>
            <option value="">{targets.length ? t('选择项目空间', 'Select a space') : t('暂无可用空间', 'No spaces available')}</option>
            {spaceOptions(targets, t)}
          </select>
        </label>
        <label>
          <span className="kb-label">{t('实例名称（Release）', 'Release name')}</span>
          <input required className="kb-input kb-mono" maxLength={53} value={release} onChange={e => setRelease(e.target.value)} />
        </label>
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-600 dark:text-zinc-400 font-medium">{t('自定义 values.yaml（选填）', 'Custom values.yaml (optional)')}</summary>
          <textarea className="kb-input kb-mono text-xs mt-2" rows={4} value={valuesYaml} onChange={e => setValuesYaml(e.target.value)} />
        </details>
        {hasExt && (
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" checked={enableExtension} onChange={e => setEnableExtension(e.target.checked)} />
            <span>{t('安装后立即挂载插件页面', 'Mount declared plugin UI slots immediately')}</span>
          </label>
        )}
        <div className="mk-actions">
          <button className="kb-btn-primary" type="submit" disabled={!spaceId || !release.trim()}>
            <Rocket size={16} /> {busy ? t('正在安装…', 'Installing…') : t('立即安装', 'Install Now')}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function Preview({ item, spaces, busy, request, clearError }: {
  item: MarketVersion; spaces: Space[]; busy: boolean;
  request: (work: () => Promise<void>) => Promise<void>; clearError: () => void;
}) {
  const t = useText();
  const targets = spaces.filter(s => item.visibility === 'enterprise' || s.teamId === item.teamId);
  const [spaceId, setSpaceId] = useState(targets.find(isSelectableSpace)?.id || '');
  const [release, setRelease] = useState(item.name.slice(0, 53).replace(/-+$/, ''));
  const [result, setResult] = useState<MarketPreview>();
  const clear = () => { setResult(undefined); clearError(); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    clear();
    request(async () => {
      const data = await market.preview(item.id, spaceId, release.trim());
      if (data.sha256 !== item.sha256) {
        throw new Error(t('预览包与所选版本摘要不一致，请刷新重试。', 'Preview digest mismatch.'));
      }
      setResult(data);
    });
  };
  return (
    <>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="mk-stack">
          <label>
            <span className="kb-label">{t('目标空间', 'Target space')}</span>
            <select required className="kb-input" value={spaceId} onChange={e => { setSpaceId(e.target.value); clear(); }}>
              <option value="">{t('选择项目空间', 'Select a space')}</option>
              {spaceOptions(targets, t)}
            </select>
          </label>
          <label>
            <span className="kb-label">{t('实例名称', 'Release name')}</span>
            <input required className="kb-input" maxLength={53} value={release} onChange={e => { setRelease(e.target.value); clear(); }} />
          </label>
          <div className="mk-actions">
            <button className="kb-btn-secondary" type="submit" disabled={!spaceId || !release.trim()}>
              <Eye size={16} /> {busy ? t('渲染中…', 'Rendering…') : t('生成本地预览', 'Preview resources')}
            </button>
          </div>
        </fieldset>
      </form>
      {result && (
        <>
          <Notice>{t('预览完成，未向集群写入任何资源。', 'Preview generated without writing to the cluster.')}</Notice>
          <Values title={t('渲染资源', 'Rendered resources')} items={result.resources} />
          <Values title={t('依赖镜像', 'Images')} items={result.images} />
        </>
      )}
    </>
  );
}
