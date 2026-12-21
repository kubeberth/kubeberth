import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight, Boxes, Building2, Check, ChevronRight, CircleAlert, Download, ExternalLink, Eye,
  FileArchive, FolderOpen, Globe, Layers3, Package, Plus, Power, RefreshCw, Rocket, Search,
  SquareStack, Trash2, Upload, Users, X,
} from 'lucide-react';
import type { Identity, Space, Team } from '../api';
import { useI18n } from '../i18n';
import {
  market, MarketInstall, MarketPreview, MarketSource, MarketStatus, MarketVersion,
  RemoteCatalogItem, Transition, Visibility,
} from '../market';
import { formatBytes, formatTime } from '../utils';
import { isProduction } from './ProductionReview';
import './MarketView.css';

interface Props {
  user: Identity;
  teams: Team[];
  spaces: Space[];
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
  publish: t('审核上架', 'Approve and publish'),
  reject: t('驳回', 'Reject'),
  withdraw: t('下架', 'Withdraw'),
});

const teamName = (teams: Team[], id: string) => teams.find(team => team.id === id)?.name || id;
const source = (item: MarketVersion, spaces: Space[], t: Text) => item.sourceSpaceId
  ? t('项目空间', 'Space') + ' · ' + (spaces.find(space => space.id === item.sourceSpaceId)?.name || item.sourceSpaceId)
  : item.authorId ? t('上传 / 导入的 Chart', 'Uploaded / Imported Chart') : t('市场存档', 'Market archive');
const visibilityLabel = (scope: Visibility, t: Text) =>
  scope === 'team' ? t('团队可见', 'Team only') : t('企业可见', 'Enterprise');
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

type Section = 'discover' | 'installed' | 'sources' | 'publishing';
type Panel = 'details' | 'preview' | 'install';
type Overlay =
  | 'create'
  | 'add-source'
  | { version: MarketVersion; panel: Panel }
  | { importRemote: RemoteCatalogItem };

export function MarketView({ user, teams, spaces, selectedClusterId, onRefreshGlobal }: Props) {
  const t = useText();
  const [section, setSection] = useState<Section>('discover');
  const [versions, setVersions] = useState<MarketVersion[]>([]);
  const [installs, setInstalls] = useState<MarketInstall[]>([]);
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [remoteItems, setRemoteItems] = useState<RemoteCatalogItem[]>([]);
  const [remoteErrors, setRemoteErrors] = useState<Record<string, string>>({});
  const [allowSelfPublish, setAllowSelfPublish] = useState(false);

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<MarketStatus | ''>('');
  const [scope, setScope] = useState<Visibility | ''>('');
  const [loading, setLoading] = useState(true);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [overlay, setOverlay] = useState<Overlay>();
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState('');
  const request = useRef<AbortController>();

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const [verRes, instRes] = await Promise.all([
        market.list(controller.signal),
        market.listInstalls().catch(() => ({ items: [] })),
      ]);
      if (!controller.signal.aborted) {
        setVersions(verRes.items || []);
        setAllowSelfPublish(!!verRes.allowSelfPublish);
        setInstalls(instRes.items || []);
      }
    } catch (err) {
      if (!controller.signal.aborted) setLoadError(errorMessage(err));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  const loadSources = useCallback(async () => {
    setSourcesLoading(true);
    try {
      const [srcRes, catRes] = await Promise.all([
        market.listSources(),
        market.remoteCatalog().catch(() => ({ items: [], errors: {} })),
      ]);
      setSources(srcRes.items || []);
      setRemoteItems(catRes.items || []);
      setRemoteErrors(catRes.errors || {});
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setSourcesLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);

  useEffect(() => {
    if (section === 'sources') {
      loadSources();
    }
  }, [section, loadSources]);

  const admin = ['admin', 'ops'].includes(user.role);
  const canCreate = admin || (user.role === 'lead' && !!user.teamId);
  const myTeams = teams.filter(team => admin || team.id === user.teamId);
  const mySpaces = spaces.filter(s => admin || s.teamId === user.teamId)
    .sort((a, b) => Number(b.clusterId === selectedClusterId) - Number(a.clusterId === selectedClusterId));
  const states = statuses(t);
  const q = query.trim().toLowerCase();
  const visible = versions
    .filter(v => section === 'publishing' ? (!filter || v.status === filter) : v.status === 'published' && (!scope || v.visibility === scope))
    .filter(v => [v.name, v.version, v.description, v.extension?.spec?.displayName, teamName(teams, v.teamId), v.createdBy]
      .join(' ').toLowerCase().includes(q))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  // An application can have several published versions. Never group across publishers.
  const apps = new Map<string, MarketVersion[]>();
  if (section === 'discover') {
    for (const item of visible) {
      const key = JSON.stringify([item.teamId, item.name]);
      if (!apps.has(key)) apps.set(key, []);
      apps.get(key)!.push(item);
    }
  }
  const filteredRemote = remoteItems.filter(it =>
    [it.name, it.version, it.description, it.sourceName].join(' ').toLowerCase().includes(q)
  );
  const filteredInstalls = installs.filter(it =>
    [it.displayName, it.chartName, it.releaseName, it.namespace, it.installedBy].join(' ').toLowerCase().includes(q)
  );

  const reviewCount = versions.filter(v => v.status === 'pending' && v.allowedActions?.includes('publish')).length;
  const resetFilters = () => { setQuery(''); setFilter(''); setScope(''); };
  const switchSection = (next: Section) => { setSection(next); resetFilters(); setMessage(''); };
  const open = (version: MarketVersion, panel: Panel = 'details') => setOverlay({ version, panel });
  const close = () => setOverlay(undefined);
  const saved = (item: MarketVersion) => {
    switchSection(item.status === 'published' ? 'discover' : 'publishing');
    close();
    setVersions(prev => [item, ...prev.filter(v => v.id !== item.id)]);
    setMessage([item.name, item.version, states[item.status]].join(' · '));
    load();
  };
  const installed = (inst: MarketInstall) => {
    switchSection('installed');
    close();
    setInstalls(prev => [inst, ...prev.filter(x => x.id !== inst.id)]);
    setMessage(`${inst.displayName} (${inst.releaseName}) · ${t('已部署至', 'Installed to')} ${inst.namespace}`);
    load();
    onRefreshGlobal?.();
  };

  const toggleSelfPublish = async () => {
    try {
      const res = await market.updateSettings(!allowSelfPublish);
      setAllowSelfPublish(res.allowSelfPublish);
      setMessage(res.allowSelfPublish
        ? t('已开启个人/单管理员直发模式：管理员上传或导入后可直接上架。', 'Solo direct-publish enabled: admins can publish their own packages in 1 click.')
        : t('已切回双人审核模式：提交后需由其他管理员或运维审核上架。', 'Dual-reviewer governance enabled: submissions require another admin/operator to publish.'));
      load();
    } catch (err) {
      setMessage(errorMessage(err));
    }
  };

  const toggleExtensionUI = async (inst: MarketInstall) => {
    setBusyId(inst.id);
    try {
      const updated = await market.updateInstall(inst.id, { extensionEnabled: !inst.extensionEnabled });
      setInstalls(prev => prev.map(x => x.id === updated.id ? updated : x));
      setMessage(updated.extensionEnabled
        ? t(`已启用 ${updated.displayName} 的扩展页面入口。`, `Enabled extension UI slots for ${updated.displayName}.`)
        : t(`已停用 ${updated.displayName} 的扩展页面入口（应用容器继续运行）。`, `Disabled extension UI slots for ${updated.displayName} (workloads keep running).`));
      onRefreshGlobal?.();
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusyId('');
    }
  };

  const uninstallApp = async (inst: MarketInstall) => {
    if (!window.confirm(t(`确定卸载 ${inst.displayName}（Release: ${inst.releaseName}）？这将移除集群内工作负载并撤回其扩展页面。`,
      `Uninstall ${inst.displayName} (release ${inst.releaseName})? This removes cluster workloads and revokes UI slots.`))) return;
    setBusyId(inst.id);
    try {
      const res = await market.deleteInstall(inst.id);
      setInstalls(prev => prev.filter(x => x.id !== inst.id));
      setMessage(res.helmWarning
        ? t(`已删除安装记录（Helm 卸载提示：${res.helmWarning}）`, `Removed install record (Helm warning: ${res.helmWarning})`)
        : t(`已卸载 ${inst.displayName} (${inst.releaseName})。`, `Uninstalled ${inst.displayName} (${inst.releaseName}).`));
      onRefreshGlobal?.();
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusyId('');
    }
  };

  const filtered = !!(q || filter || scope);
  const searchHint = t('搜索应用、插件、源或版本', 'Search apps, plugins, sources or versions');

  return (
    <div className="kb-market">
      <header className="mk-bar">
        <div>
          <h1 className="font-bold">{t('应用与插件市场', 'App & Plugin Market')}</h1>
          <p>{t('产品底座与插件彻底解耦：支持本地上传 Helm Chart、订阅任意第三方 Helm 源，并安全挂载插件自定义页面。',
            'Decoupled app & plugin ecosystem: upload local Helm charts, subscribe to any decentralized Helm repo, and mount sandboxed plugin UIs.')}</p>
        </div>
        <div className="mk-actions">
          {admin && section === 'sources' && (
            <button className="kb-btn-secondary" onClick={() => setOverlay('add-source')}>
              <Globe size={16} /> {t('添加外部源', 'Add Helm Source')}
            </button>
          )}
          {canCreate && <button className="kb-btn-primary" onClick={() => setOverlay('create')}>
            <Plus size={17} /> {t('上传 / 制作应用', 'Upload / Package App')}
          </button>}
        </div>
      </header>

      <div className="kb-section-tabs">
        <button aria-pressed={section === 'discover'} onClick={() => switchSection('discover')}>
          {t('发现应用', 'Discover')}
        </button>
        <button aria-pressed={section === 'installed'} onClick={() => switchSection('installed')}>
          {t('我的应用', 'Installed')}
          {installs.length > 0 && <span className="mk-count">{installs.length}</span>}
        </button>
        <button aria-pressed={section === 'sources'} onClick={() => switchSection('sources')}>
          {t('外部源', 'External Sources')}
        </button>
        <button aria-pressed={section === 'publishing'} onClick={() => switchSection('publishing')}>
          {t('发布管理', 'Publishing')}
          {!!reviewCount && <span className="mk-count">{reviewCount} {t('待审核', 'to review')}</span>}
        </button>
      </div>

      {section === 'publishing' && (
        <div className="mk-bar">
          <div className="mk-flow">
            <span>{t('上传 / 从空间打包', 'Upload / Capture')}</span><ChevronRight size={14} />
            <span>{allowSelfPublish ? t('单管理员一键上架', 'Direct admin publish') : t('作者提交 → 其他管理员审核', 'Submit → Second reviewer')}</span><ChevronRight size={14} />
            <span>{t('部署与扩展挂载', 'Install & Mount UI')}</span>
          </div>
          {admin && (
            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
              <input type="checkbox" checked={allowSelfPublish} onChange={toggleSelfPublish} />
              <span>{t('个人 / 单管理员直发模式（无需第二位审核人）', 'Solo / single-admin direct publish (no second reviewer)')}</span>
            </label>
          )}
        </div>
      )}

      {message && <Notice>{message}</Notice>}

      <div className="mk-tools">
        <label className="mk-search">
          <Search size={17} />
          <input type="search" className="kb-input" aria-label={searchHint} placeholder={searchHint}
            value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        {section === 'publishing' && (
          <select className="kb-input" aria-label={t('审核状态', 'Review status')} value={filter}
            onChange={e => setFilter(e.target.value as MarketStatus | '')}>
            <option value="">{t('全部状态', 'All statuses')}</option>
            {Object.entries(states).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        )}
        {section === 'discover' && (
          <select className="kb-input" aria-label={t('可见范围', 'Visibility')} value={scope}
            onChange={e => setScope(e.target.value as Visibility | '')}>
            <option value="">{t('全部范围', 'All scopes')}</option>
            <option value="team">{visibilityLabel('team', t)}</option>
            <option value="enterprise">{visibilityLabel('enterprise', t)}</option>
          </select>
        )}
        <button
          className="kb-btn-secondary"
          disabled={loading || sourcesLoading}
          onClick={() => section === 'sources' ? loadSources() : load()}
          aria-label={t('刷新市场', 'Refresh marketplace')}
        >
          <RefreshCw size={16} className={(loading || sourcesLoading) ? 'motion-safe:animate-spin' : ''} />
          <span className="hidden sm:inline">{t('刷新', 'Refresh')}</span>
        </button>
      </div>

      {loadError && <Notice error>{t('无法读取市场版本，请刷新重试。', 'Could not load versions. Refresh to retry.')} {loadError}</Notice>}

      {/* Tab 1: Discover local published apps */}
      {section === 'discover' && !loadError && (
        apps.size === 0 ? (
          <div className="kb-card mk-empty">
            <span className="mk-symbol">{filtered ? <Search /> : <Boxes />}</span>
            <h2>{loading ? t('正在读取市场…', 'Loading marketplace…') : filtered ? t('未找到匹配的版本', 'No matching versions') : t('还没有可见的上架应用', 'No published apps yet')}</h2>
            {!loading && (filtered ? <button className="mk-link" onClick={resetFilters}>{t('清除筛选', 'Clear filters')}</button> :
              <p>{t('你可以直接上传本地 Helm Chart (.tgz)、从项目空间打包，或前往「外部源」订阅任意开发者维护的 Helm 仓库（零平台存储成本）。',
                'Upload a local Helm chart (.tgz), package an existing space, or subscribe to any external Helm repo under External Sources.')}</p>)}
          </div>
        ) : (
          <section className="mk-grid" aria-label={t('已上架应用', 'Published apps')}>
            {Array.from(apps, ([key, items]) => (
              <AppCard key={key} items={items} team={teamName(teams, items[0].teamId)} open={open} />
            ))}
          </section>
        )
      )}

      {/* Tab 2: Installed Apps & Mounted Extension UI Slots */}
      {section === 'installed' && (
        filteredInstalls.length === 0 ? (
          <div className="kb-card mk-empty">
            <span className="mk-symbol"><Rocket /></span>
            <h2>{t('暂无已安装的市场应用', 'No installed market apps yet')}</h2>
            <p>{t('从「发现应用」选择一个已上架的应用部署到项目空间；包含 kubeberth.yaml 声明的扩展可在此一键启用侧边栏或空间标签页。',
              'Install a published app into a space from Discover. Apps with kubeberth.yaml can enable sidebar or space-tab UI slots here.')}</p>
          </div>
        ) : (
          <section className="kb-card mk-rows" aria-label={t('已安装应用', 'Installed apps')}>
            {filteredInstalls.map(inst => {
              const sidebarIdx = (inst.pages || []).findIndex(p => p.slot === 'sidebar');
              const spaceTabCount = (inst.pages || []).filter(p => p.slot === 'space-tab').length;
              const hasPages = (inst.pages?.length || 0) > 0;
              return (
                <article key={inst.id} className="mk-row">
                  <div>
                    <strong>{inst.displayName} <code>v{inst.chartVersion}</code></strong>
                    <p>Release <code>{inst.releaseName}</code> · ns/<code>{inst.namespace}</code> · {teamName(teams, inst.teamId)}</p>
                  </div>
                  <div>
                    <span className={'mk-status ' + (inst.extensionEnabled ? 'published' : 'draft')}>
                      {hasPages
                        ? inst.extensionEnabled ? t('扩展页面已挂载', 'UI Slots Active') : t('扩展页面未启用', 'UI Slots Disabled')
                        : t('标准应用', 'Standard App')}
                    </span>
                    <p>
                      {sidebarIdx >= 0 && <span>{t('侧边栏入口', 'Sidebar')} · </span>}
                      {spaceTabCount > 0 && <span>{t(`${spaceTabCount} 个空间标签页`, `${spaceTabCount} space tab(s)`)} · </span>}
                      {inst.installedBy}
                    </p>
                  </div>
                  <div className="mk-actions">
                    {inst.extensionEnabled && sidebarIdx >= 0 && (
                      <a href={`#/market-ext:${inst.id}:${sidebarIdx}`} className="kb-btn-secondary py-1 px-2.5 text-xs">
                        <ExternalLink size={14} /> {t('打开页面', 'Open UI')}
                      </a>
                    )}
                    {inst.extensionEnabled && spaceTabCount > 0 && (
                      <a href={`#/spaces/${inst.spaceId}`} className="kb-btn-secondary py-1 px-2.5 text-xs">
                        <FolderOpen size={14} /> {t('进入空间', 'Open Space')}
                      </a>
                    )}
                    {hasPages && (
                      <button
                        disabled={busyId === inst.id}
                        className="kb-btn-secondary py-1 px-2.5 text-xs"
                        onClick={() => toggleExtensionUI(inst)}
                      >
                        <Power size={14} /> {inst.extensionEnabled ? t('停用扩展', 'Disable UI') : t('启用扩展', 'Enable UI')}
                      </button>
                    )}
                    <button
                      disabled={busyId === inst.id}
                      className="kb-btn-danger py-1 px-2.5 text-xs"
                      onClick={() => uninstallApp(inst)}
                    >
                      <Trash2 size={14} /> {t('卸载', 'Uninstall')}
                    </button>
                  </div>
                </article>
              );
            })}
          </section>
        )
      )}

      {/* Tab 3: Decentralized External Helm Sources ($0 Central Storage) */}
      {section === 'sources' && (
        <div className="mk-stack">
          <section className="kb-card p-5 space-y-3">
            <div className="mk-bar">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <Globe size={16} className="text-indigo-500" />
                  {t('已订阅的 Helm 应用源（去中心化托管）', 'Subscribed Helm Repositories (Decentralized)')}
                </h2>
                <p className="mk-muted">{t('插件作者将 Chart 发布到自己的 GitHub Pages / CNB / Helm 仓库即可被订阅，平台无需出钱集中存储第三方大文件。',
                  'Plugin authors host their own Helm index.yaml on GitHub Pages, CNB, or any HTTP server — zero central storage cost.')}</p>
              </div>
              {admin && (
                <button className="kb-btn-primary py-1.5 px-3 text-xs" onClick={() => setOverlay('add-source')}>
                  <Plus size={15} /> {t('添加第三方源', 'Add Repo URL')}
                </button>
              )}
            </div>
            <div className="divide-y divide-slate-100 dark:divide-white/5">
              {sources.map(src => (
                <div key={src.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <strong className="text-sm text-slate-900 dark:text-white">{src.name}</strong>
                      <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono">{src.trust}</span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 kb-mono">{src.region}</span>
                      {remoteErrors[src.id] && (
                        <span className="px-2 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">
                          {t('拉取失败', 'Fetch error')}
                        </span>
                      )}
                    </div>
                    <div className="kb-mono text-slate-500 dark:text-zinc-400 break-all">{src.url}</div>
                    {remoteErrors[src.id] && <div className="text-amber-600 dark:text-amber-400">{remoteErrors[src.id]}</div>}
                  </div>
                  {admin && (
                    <div className="flex items-center gap-2">
                      <button
                        className="kb-btn-secondary py-1 px-2.5 text-xs"
                        onClick={async () => {
                          await market.updateSource(src.id, { enabled: !src.enabled });
                          loadSources();
                        }}
                      >
                        {src.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}
                      </button>
                      {!src.builtin && (
                        <button
                          className="kb-btn-danger py-1 px-2.5 text-xs"
                          onClick={async () => {
                            await market.deleteSource(src.id);
                            loadSources();
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          {filteredRemote.length === 0 ? (
            <div className="kb-card mk-empty">
              <span className="mk-symbol"><Globe /></span>
              <h2>{sourcesLoading ? t('正在同步外部源索引…', 'Syncing external Helm repositories…') : t('外部源暂无可用应用条目', 'No charts fetched from enabled sources')}</h2>
              <p>{t('可点击上方「添加第三方源」填入任意标准 Helm index.yaml 地址（如 https://author.github.io/my-plugins/index.yaml），或直接上传本地 .tgz。',
                'Add any standard Helm index.yaml URL above (e.g. GitHub Pages) or upload a local .tgz chart.')}</p>
            </div>
          ) : (
            <section className="mk-grid" aria-label={t('外部源应用', 'External repository charts')}>
              {filteredRemote.map(it => (
                <article key={`${it.sourceId}:${it.name}:${it.version}`} className="kb-card mk-app">
                  <div className="flex items-center gap-3">
                    <span className="mk-symbol"><Globe /></span>
                    <div className="min-w-0">
                      <strong className="mk-name">{it.annotations?.['kubeberth.io/display-name'] || it.name}</strong>
                      <p>{it.sourceName} · <code>v{it.version}</code></p>
                    </div>
                  </div>
                  <p className="line-clamp-3">{it.description || it.name}</p>
                  <footer className="mk-bar">
                    <span className="kb-mono text-xs">{it.trust}</span>
                    {canCreate && (
                      <button className="kb-btn-primary py-1.5 px-3 text-xs" onClick={() => setOverlay({ importRemote: it })}>
                        <Download size={14} /> {t('导入到本平台', 'Import')}
                      </button>
                    )}
                  </footer>
                </article>
              ))}
            </section>
          )}
        </div>
      )}

      {/* Tab 4: Publishing & Draft Management */}
      {section === 'publishing' && !loadError && (
        visible.length === 0 ? (
          <div className="kb-card mk-empty">
            <span className="mk-symbol">{filtered ? <Search /> : <Boxes />}</span>
            <h2>{loading ? t('正在读取市场…', 'Loading marketplace…') : filtered ? t('未找到匹配的版本', 'No matching versions') : t('还没有发布记录', 'No submissions yet')}</h2>
            {!loading && (filtered ? <button className="mk-link" onClick={resetFilters}>{t('清除筛选', 'Clear filters')}</button> :
              <p>{t('上传 Helm Chart 或从项目空间生成草稿。开启单管理员直发模式可直接上架，团队协作可走双人审核。',
                'Upload a Helm chart or capture a space. Enable solo direct-publish for 1-click listing or use dual review for teams.')}</p>)}
          </div>
        ) : (
          <section className="kb-card mk-rows" aria-label={t('版本列表', 'Versions')}>
            {visible.map(v => (
              <article key={v.id} className="mk-row">
                <div>
                  <button className="mk-name" onClick={() => open(v)}>{v.name} <span>{v.version}</span></button>
                  <p>{teamName(teams, v.teamId)} · {visibilityLabel(v.visibility, t)}</p>
                </div>
                <div>
                  <strong>{v.createdBy}</strong>
                  <p>{source(v, spaces, t)}</p>
                </div>
                <div>
                  <span className={'mk-status ' + v.status}>{states[v.status]}</span>
                  <p>{formatTime(v.updatedAt)}</p>
                </div>
                <button className="mk-link" onClick={() => open(v)}>
                  {v.allowedActions?.includes('publish') ? t('发布 / 审核', 'Publish / Review') :
                    v.allowedActions?.includes('submit') ? t('查看并提交', 'View and submit') : t('详情', 'Details')}
                  <ChevronRight size={16} />
                </button>
              </article>
            ))}
          </section>
        )
      )}

      {overlay === 'create' && (
        <CreateDraft teams={myTeams} spaces={mySpaces} close={close} saved={saved} />
      )}
      {overlay === 'add-source' && (
        <AddSourceDialog close={close} onAdded={() => { close(); loadSources(); }} />
      )}
      {overlay && typeof overlay === 'object' && 'importRemote' in overlay && (
        <ImportRemoteDialog
          item={overlay.importRemote}
          teams={myTeams}
          canAutoPublish={admin && allowSelfPublish}
          close={close}
          saved={saved}
        />
      )}
      {overlay && typeof overlay === 'object' && 'version' in overlay && (
        <VersionDialog
          key={overlay.version.id}
          item={overlay.version}
          panel={overlay.panel}
          team={teamName(teams, overlay.version.teamId)}
          spaces={mySpaces}
          close={close}
          saved={saved}
          installed={installed}
          refresh={load}
        />
      )}
    </div>
  );
}

function AppCard({ items, team, open }: {
  items: MarketVersion[]; team: string; open: (item: MarketVersion, panel?: Panel) => void;
}) {
  const t = useText();
  const [chosen, setChosen] = useState('');
  const item = items.find(v => v.id === chosen) || items[0];
  const ext = item.extension?.spec;
  return (
    <article className="kb-card mk-app">
      <div className="flex items-center gap-3">
        <span className={'mk-symbol' + (ext ? ' extension' : '')}>{ext ? <SquareStack /> : <Package />}</span>
        <div className="min-w-0">
          <button className="mk-name" onClick={() => open(item)}>{ext?.displayName || item.name}</button>
          <p>{team} · {visibilityLabel(item.visibility, t)}</p>
        </div>
      </div>
      <p className="line-clamp-3">{item.description || item.name}</p>
      <div className="mk-bar">
        {items.length === 1 ? <code>{item.version}</code> :
          <select className="kb-input" value={item.id} onChange={e => setChosen(e.target.value)}
            aria-label={item.name + ' ' + t('版本', 'version')}>
            {items.map(v => <option key={v.id} value={v.id}>{v.version}</option>)}
          </select>}
        <span>{ext ? t('含扩展页面', 'UI Extension') : 'Helm Chart'}</span>
      </div>
      <footer className="mk-bar">
        <button className="mk-link" onClick={() => open(item)}>{t('详情', 'Details')} <ArrowRight size={15} /></button>
        <div className="mk-actions">
          {item.allowedActions?.includes('preview') && (
            <button className="kb-btn-secondary py-1 px-2.5 text-xs" onClick={() => open(item, 'preview')}>
              <Eye size={14} /> {t('预览', 'Preview')}
            </button>
          )}
          {item.allowedActions?.includes('install') && (
            <button className="kb-btn-primary py-1 px-2.5 text-xs" onClick={() => open(item, 'install')}>
              <Rocket size={14} /> {t('安装', 'Install')}
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}

function AddSourceDialog({ close, onAdded }: { close: () => void; onAdded: () => void }) {
  const t = useText();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [region, setRegion] = useState('custom');
  const [trust, setTrust] = useState('community');
  const [authToken, setAuthToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await market.createSource({ name: name.trim(), url: url.trim(), region, trust, authToken: authToken.trim() || undefined, enabled: true });
      onAdded();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('添加外部 Helm 应用源', 'Add External Helm Repository')} close={close} busy={busy}>
      <form onSubmit={submit} className="mk-stack">
        <label>
          <span className="kb-label">{t('源名称', 'Source name')}</span>
          <input required className="kb-input" value={name} onChange={e => setName(e.target.value)} placeholder="Alice Community Plugins" />
        </label>
        <label>
          <span className="kb-label">{t('仓库地址（支持直接填根目录或 index.yaml）', 'Helm Repo URL (root or index.yaml)')}</span>
          <input required className="kb-input kb-mono text-xs" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://alice.github.io/kubeberth-plugins" />
        </label>
        <div className="mk-cols">
          <label>
            <span className="kb-label">{t('信任级别', 'Trust level')}</span>
            <select className="kb-input" value={trust} onChange={e => setTrust(e.target.value)}>
              <option value="community">{t('社区 / 第三方', 'Community / 3rd-party')}</option>
              <option value="private">{t('内部私有源', 'Private repo')}</option>
            </select>
          </label>
          <label>
            <span className="kb-label">{t('网络区域', 'Region')}</span>
            <select className="kb-input" value={region} onChange={e => setRegion(e.target.value)}>
              <option value="custom">{t('自定义', 'Custom')}</option>
              <option value="cn">{t('中国大陆', 'China (CN)')}</option>
              <option value="global">{t('海外 / 国际', 'Global')}</option>
            </select>
          </label>
        </div>
        <label>
          <span className="kb-label">{t('访问令牌（私有源选填）', 'Bearer token (optional for private repos)')}</span>
          <input type="password" className="kb-input kb-mono text-xs" value={authToken} onChange={e => setAuthToken(e.target.value)} />
        </label>
        {error && <Notice error>{error}</Notice>}
        <div className="mk-actions">
          <button type="button" className="kb-btn-secondary" onClick={close}>{t('取消', 'Cancel')}</button>
          <button type="submit" className="kb-btn-primary" disabled={busy || !name.trim() || !url.trim()}>
            {busy ? t('保存中…', 'Saving…') : t('保存并订阅', 'Save & Subscribe')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ImportRemoteDialog({ item, teams, canAutoPublish, close, saved }: {
  item: RemoteCatalogItem; teams: Team[]; canAutoPublish: boolean; close: () => void; saved: (v: MarketVersion) => void;
}) {
  const t = useText();
  const [teamId, setTeamId] = useState(teams.length === 1 ? teams[0].id : '');
  const [visibility, setVisibility] = useState<Visibility>('enterprise');
  const [autoPublish, setAutoPublish] = useState(canAutoPublish);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await market.importFromSource(item.sourceId, {
        name: item.name, version: item.version, teamId, visibility, autoPublish: canAutoPublish && autoPublish,
      });
      saved(res);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`${t('导入外部应用', 'Import Chart')} · ${item.name} v${item.version}`} close={close} busy={busy}>
      <form onSubmit={submit} className="mk-stack">
        <p className="mk-muted">{t('平台将从外部源下载 .tgz、核对 SHA-256 摘要并执行安全沙箱解析，仅保存到当前 KubeBerth 实例。',
          'KubeBerth will download the .tgz, verify SHA-256, and inspect it locally before storing in your instance.')}</p>
        <dl className="mk-meta">
          <dt>{t('来源', 'Source')}</dt><dd>{item.sourceName}</dd>
          <dt>URL</dt><dd><code className="break-all">{item.chartUrl}</code></dd>
          {item.digest && <><dt>SHA-256</dt><dd><code>{item.digest}</code></dd></>}
        </dl>
        <label>
          <span className="kb-label">{t('归属团队', 'Owning team')}</span>
          <select required className="kb-input" value={teamId} onChange={e => setTeamId(e.target.value)}>
            <option value="">{t('选择团队', 'Select team')}</option>
            {teams.map(tm => <option key={tm.id} value={tm.id}>{tm.name}</option>)}
          </select>
        </label>
        <div className="mk-choice">
          <button type="button" aria-pressed={visibility === 'team'} onClick={() => setVisibility('team')}>
            <Users size={16} /> {visibilityLabel('team', t)}
          </button>
          <button type="button" aria-pressed={visibility === 'enterprise'} onClick={() => setVisibility('enterprise')}>
            <Building2 size={16} /> {visibilityLabel('enterprise', t)}
          </button>
        </div>
        {canAutoPublish && (
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" checked={autoPublish} onChange={e => setAutoPublish(e.target.checked)} />
            <span>{t('校验通过后直接上架（个人直发模式）', 'Publish immediately after validation (solo mode)')}</span>
          </label>
        )}
        {error && <Notice error>{error}</Notice>}
        <div className="mk-actions">
          <button type="button" className="kb-btn-secondary" onClick={close}>{t('取消', 'Cancel')}</button>
          <button type="submit" className="kb-btn-primary" disabled={busy || !teamId}>
            {busy ? t('正在下载并校验…', 'Downloading & validating…') : t('确认导入', 'Import Chart')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

interface DialogProps {
  spaces: Space[];
  close: () => void;
  saved: (item: MarketVersion) => void;
}

function CreateDraft({ teams, spaces, close, saved }: DialogProps & { teams: Team[] }) {
  const t = useText();
  const [capture, setCapture] = useState(false);
  const [teamId, setTeamId] = useState(teams.length === 1 ? teams[0].id : '');
  const [spaceId, setSpaceId] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('team');
  const [name, setName] = useState('');
  const [version, setVersion] = useState('0.1.0');
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = spaces.find(s => s.id === spaceId);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (capture && selected) saved(await market.capture(selected.id, name.trim(), version.trim(), visibility));
      if (!capture && file) saved(await market.upload(file, teamId, visibility));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const changeSource = (fromSpace: boolean) => {
    if (capture === fromSpace) return;
    setCapture(fromSpace);
    setFile(undefined);
    setError('');
  };
  return (
    <Modal title={t('上传或制作应用包', 'Upload or Package App')} close={close} busy={busy}>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="mk-stack">
          <div className="mk-choice">
            <button type="button" aria-pressed={!capture} onClick={() => changeSource(false)}>
              <Upload size={17} />{t('上传 Chart', 'Upload chart')}
            </button>
            <button type="button" aria-pressed={capture} onClick={() => changeSource(true)}>
              <FolderOpen size={17} />{t('从空间生成', 'From a space')}
            </button>
          </div>
          {capture ? (
            <>
              <label>
                <span className="kb-label">{t('来源空间', 'Source space')}</span>
                <select value={spaceId} required className="kb-input" onChange={e => {
                  const id = e.target.value;
                  setSpaceId(id);
                  const s = spaces.find(sp => sp.id === id);
                  setName(s?.namespace || '');
                }}>
                  <option value="">{spaces.length ? t('选择项目空间', 'Select a space') : t('没有可用空间', 'No spaces available')}</option>
                  {spaceOptions(spaces, t)}
                </select>
              </label>
              {selected && <p className="mk-muted">{t('归属团队', 'Owning team')} · {selected.teamName || teamName(teams, selected.teamId)}</p>}
              <div className="mk-cols">
                <label>
                  <span className="kb-label">{t('应用名称', 'Chart name')}</span>
                  <input className="kb-input" value={name} required maxLength={63} placeholder="team-board"
                    onChange={e => setName(e.target.value)} />
                </label>
                <label>
                  <span className="kb-label">{t('版本号', 'Version')}</span>
                  <input className="kb-input" value={version} required maxLength={128} placeholder="0.1.0"
                    onChange={e => setVersion(e.target.value)} />
                </label>
              </div>
              <p className="mk-muted">{t('仅生成 Deployment 和内部服务草稿，保留镜像地址。复杂扩展请直接上传标准 Helm Chart（可选包含 kubeberth.yaml）。', 'Only Deployments and internal Services are captured. For UI extensions, upload a standard Helm chart with kubeberth.yaml.')}</p>
            </>
          ) : (
            <>
              <label>
                <span className="kb-label">{t('归属团队', 'Owning team')}</span>
                <select className="kb-input" required value={teamId} onChange={e => setTeamId(e.target.value)}>
                  <option value="">{teams.length ? t('选择团队', 'Select a team') : t('没有可用团队', 'No teams available')}</option>
                  {teams.map(team => <option value={team.id} key={team.id}>{team.name}</option>)}
                </select>
              </label>
              <label className="mk-file">
                <FileArchive size={26} />
                <strong>{t('选择 Helm Chart 包', 'Choose a Helm chart')} (.tgz)</strong>
                <input className="sr-only" type="file" required accept=".tgz" onChange={e => {
                  const chart = e.target.files?.[0];
                  setError(chart && chart.size > 16 * 1024 * 1024 ? t('文件过大，请上传不超过 16 MiB 的包。', 'The package exceeds 16 MiB.') : '');
                  setFile(chart);
                }} />
                {file && <span>{file.name}</span>}
                <span>{t('最大 16 MiB。标准 Helm Chart 即可；附带 kubeberth.yaml 即可自动声明侧边栏或空间标签页。', 'Up to 16 MiB. Standard Helm chart; add kubeberth.yaml to declare sidebar or space-tab UI pages.')}</span>
              </label>
            </>
          )}
          <div>
            <span className="kb-label" id="mk-audience">{t('上架后可见范围', 'Audience after publishing')}</span>
            <div className="mk-choice" role="group" aria-labelledby="mk-audience">
              <button type="button" aria-pressed={visibility === 'team'} onClick={() => setVisibility('team')}>
                <Users size={17} /> {visibilityLabel('team', t)}
              </button>
              <button type="button" aria-pressed={visibility === 'enterprise'} onClick={() => setVisibility('enterprise')}>
                <Building2 size={17} /> {visibilityLabel('enterprise', t)}
              </button>
            </div>
          </div>
          {error && <Notice error>{error}</Notice>}
          <div className="mk-actions">
            <button type="button" className="kb-btn-secondary" onClick={close}>{t('取消', 'Cancel')}</button>
            <button className="kb-btn-primary" type="submit"
              disabled={capture ? !selected || !name.trim() || !version.trim() : !file || !teamId || file.size > 16 * 1024 * 1024}>
              {busy ? t('正在校验…', 'Validating…') : t('保存草稿', 'Save draft')}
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
        <p className="mk-muted">{t('未识别到条目', 'No entries detected')}</p>}
    </section>
  );
}

function VersionInfo({ item, spaces, team }: { item: MarketVersion; spaces: Space[]; team: string }) {
  const t = useText();
  const ext = item.extension?.spec;
  return (
    <>
      <div className="mk-bar">
        <span className={'mk-status ' + item.status}>{statuses(t)[item.status]}</span>
        <span className="mk-muted">{team} · {visibilityLabel(item.visibility, t)}</span>
      </div>
      {item.description && <p>{item.description}</p>}
      <dl className="mk-meta">
        <dt>{t('来源', 'Source')}</dt><dd>{source(item, spaces, t)} · {item.archiveSize < 1024 ? item.archiveSize + ' B' : formatBytes(item.archiveSize) + 'B'}</dd>
        <dt>{t('创建人', 'Author')}</dt><dd>{item.createdBy} · {formatTime(item.createdAt)}</dd>
        {item.reviewedBy && <><dt>{t('审核人', 'Reviewer')}</dt><dd>{item.reviewedBy}</dd></>}
        {item.reviewNote && <><dt>{t('审核意见', 'Review note')}</dt><dd className="whitespace-pre-wrap">{item.reviewNote}</dd></>}
        <dt>SHA-256</dt><dd><code>{item.sha256}</code></dd>
      </dl>
      {item.resources && item.resources.length > 0 && (
        <Values title={t('渲染资源（供审核）', 'Rendered resources')} items={item.resources} />
      )}
      <Values title={t('依赖镜像', 'Container images')} items={item.images} />
      {ext && (
        <section className="mk-extension">
          <h3><Layers3 size={17} />{t('扩展声明', 'Extension declaration')} · {ext.displayName}</h3>
          <p className="mk-muted">{t('安装到空间并显式勾选“启用扩展页面”后，才会以沙箱方式挂载到对应菜单或标签页。', 'UI slots stay disabled until installed and explicitly enabled in a sandboxed iframe.')}</p>
          <dl className="mk-meta">
            {ext.pages?.map((page, index) => (
              <div key={index} className="contents">
                <dt>{page.slot === 'sidebar' ? t('侧边栏页面', 'Sidebar page') : t('空间标签页', 'Space tab')}</dt>
                <dd>{page.title} · <code>{page.slot}</code><br /><code>Service {page.service}:{page.port}{page.path}</code></dd>
              </div>
            ))}
            {ext.images?.map(image => <div className="contents" key={image.valuesKey}>
              <dt>{t('镜像字段', 'Image field')}</dt><dd><code>{image.valuesKey} · {image.usage}</code></dd>
            </div>)}
            {ext.readiness && <>
              <dt>{t('就绪检查', 'Readiness')}</dt>
              <dd><code>Deployment {ext.readiness.deployment} · HTTP {ext.readiness.httpPath}</code></dd>
            </>}
            {ext.aiTools && <>
              <dt>{t('AI 工具', 'AI tools')}</dt>
              <dd><code>OpenAPI {ext.aiTools.openapiPath}</code> {ext.aiTools.description}</dd>
            </>}
          </dl>
        </section>
      )}
    </>
  );
}

function VersionDialog({ item, panel, spaces, team, saved, installed, close, refresh }: DialogProps & {
  item: MarketVersion; panel: Panel; team: string; installed: (inst: MarketInstall) => void; refresh: () => void;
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
  const switchPanel = (next: Panel) => { setActivePanel(next); setError(''); setAction(undefined); };
  const selectAction = (next?: Transition) => { setAction(next); setNote(''); setError(''); };
  const confirmText = {
    submit: t('提交前请确认已移除敏感配置。', 'Check that sensitive configuration has been removed.'),
    publish: t('上架后指定范围的用户可在市场中预览和安装此版本。', 'The selected audience will be able to preview and install this version.'),
    reject: t('请说明需要作者修改的内容。', 'Explain what the author needs to change.'),
    withdraw: t('下架后此版本将从发现页移除，已安装实例保持不变。', 'This removes the version from discovery. Installed instances are unchanged.'),
  };
  const alert = error && <Notice error>{stale ? t('请关闭窗口并核对最新状态与权限。', 'Close this dialog and check the latest status and permissions.') : ''} {error}</Notice>;
  return (
    <Modal title={item.name + ' · ' + item.version} close={close} busy={busy}>
      <div className="mk-stack">
        {item.status === 'published' && (
          <div className="kb-section-tabs">
            <button disabled={busy} aria-pressed={activePanel === 'details'} onClick={() => switchPanel('details')}>{t('版本详情', 'Details')}</button>
            {allowed.includes('preview') && (
              <button disabled={busy} aria-pressed={activePanel === 'preview'} onClick={() => switchPanel('preview')}>{t('部署预览', 'Preview')}</button>
            )}
            {allowed.includes('install') && (
              <button disabled={busy} aria-pressed={activePanel === 'install'} onClick={() => switchPanel('install')}>{t('安装到空间', 'Install')}</button>
            )}
          </div>
        )}
        {activePanel === 'preview' ? (
          <Preview item={item} spaces={spaces} busy={busy || stale} request={operation} clearError={() => setError('')} />
        ) : activePanel === 'install' ? (
          <InstallPanel item={item} spaces={spaces} busy={busy || stale} request={operation} installed={installed} clearError={() => setError('')} />
        ) : (
          <>
            <VersionInfo item={item} spaces={spaces} team={team} />
            {item.status === 'pending' && !allowed.includes('publish') &&
              <p className="mk-muted">{t('等待其他管理员或运维审核（个人使用可在「发布管理」顶部开启单管理员直发模式）。',
                'Waiting for another admin/operator to review (enable solo direct-publish in Publishing for single-admin use).')}</p>}
            {action ? (
              <form className="mk-stack mk-confirm" onSubmit={e => {
                e.preventDefault();
                operation(async () => saved(await market.transition(item, action, note.trim())));
              }}>
                <p>{confirmText[action]}</p>
                {action !== 'submit' && <label>
                  <span className="kb-label">{action === 'reject' ? t('驳回原因（必填）', 'Reason for rejection (required)') : t('备注（选填）', 'Note (optional)')}</span>
                  <textarea autoFocus className="kb-input" rows={2} maxLength={500} required={action === 'reject'} value={note}
                    disabled={busy} onChange={e => setNote(e.target.value)} />
                </label>}
                <div className="mk-actions">
                  <button type="button" className="kb-btn-secondary" disabled={busy} onClick={() => selectAction()}>{t('取消', 'Cancel')}</button>
                  <button type="submit" className={action === 'reject' || action === 'withdraw' ? 'kb-btn-danger' : 'kb-btn-primary'}
                    disabled={busy || stale || (action === 'reject' && !note.trim())}>
                    {busy ? t('处理中…', 'Working…') : t('确认', 'Confirm') + ' · ' + labels[action]}
                  </button>
                </div>
              </form>
            ) : (
              <div className="mk-actions">
                {allowed.includes('download') &&
                  <button disabled={busy || stale} className="kb-btn-secondary mr-auto" onClick={() => operation(() => market.download(item))}>
                    <Download size={15} />{t('下载包', 'Download chart')}
                  </button>}
                {(['withdraw', 'reject', 'submit', 'publish'] as Transition[]).filter(a => allowed.includes(a)).map(a => (
                  <button disabled={busy || stale} key={a} className={a === 'withdraw' || a === 'reject' ? 'kb-btn-danger' : 'kb-btn-primary'}
                    onClick={() => selectAction(a)}>{labels[a]}</button>
                ))}
              </div>
            )}
          </>
        )}
        {alert}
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
  const [spaceId, setSpaceId] = useState('');
  const [release, setRelease] = useState(item.name.slice(0, 53).replace(/-+$/, ''));
  const [valuesYaml, setValuesYaml] = useState('');
  const hasExt = !!item.extension?.spec?.pages?.length;
  const [enableExtension, setEnableExtension] = useState(hasExt);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    clearError();
    request(async () => {
      const res = await market.install(item.id, {
        spaceId,
        releaseName: release.trim(),
        valuesYaml: valuesYaml.trim() || undefined,
        enableExtension: hasExt && enableExtension,
      });
      installed(res.install);
    });
  };

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="mk-stack">
        <p className="mk-muted">{t('将通过 Helm v3 把此应用部署到所选项目空间的命名空间中。', 'Deploys this chart into the selected space namespace via Helm v3.')}</p>
        <label>
          <span className="kb-label">{t('目标空间', 'Target space')}</span>
          <select required className="kb-input" value={spaceId} onChange={e => setSpaceId(e.target.value)}>
            <option value="">{targets.length ? t('选择项目空间', 'Select a space') : t('没有可用空间', 'No spaces available')}</option>
            {spaceOptions(targets, t)}
          </select>
        </label>
        <label>
          <span className="kb-label">{t('实例名称（Helm Release）', 'Release name')}</span>
          <input required className="kb-input kb-mono" maxLength={53} value={release} onChange={e => setRelease(e.target.value)} />
        </label>
        <label>
          <span className="kb-label">{t('自定义 values.yaml（选填）', 'Custom values.yaml (optional)')}</span>
          <textarea className="kb-input kb-mono text-xs" rows={4} value={valuesYaml} onChange={e => setValuesYaml(e.target.value)} placeholder="replicaCount: 1" />
        </label>
        {hasExt && (
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" checked={enableExtension} onChange={e => setEnableExtension(e.target.checked)} />
            <span>{t('部署后立即启用插件扩展页面（自动沙箱挂载到侧边栏 / 空间标签页）', 'Enable declared plugin UI slots immediately (sandboxed iframe proxy)')}</span>
          </label>
        )}
        <div className="mk-actions">
          <button className="kb-btn-primary" type="submit" disabled={!spaceId || !release.trim()}>
            <Rocket size={16} />{busy ? t('正在部署…', 'Installing…') : t('确认安装', 'Install Now')}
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
  const [spaceId, setSpaceId] = useState('');
  const [release, setRelease] = useState(item.name.slice(0, 53).replace(/-+$/, ''));
  const [result, setResult] = useState<MarketPreview>();
  const clear = () => { setResult(undefined); clearError(); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    clear();
    request(async () => {
      const data = await market.preview(item.id, spaceId, release.trim());
      if (data.sha256 !== item.sha256) {
        throw new Error(t('预览包与所选版本摘要不一致，请刷新后核对。', 'The preview and version digests differ. Refresh before retrying.'));
      }
      setResult(data);
    });
  };
  return (
    <>
      <p className="mk-muted">{t('使用 Chart 默认值渲染资源，不会写入集群、拉取镜像或启用扩展。', 'Preview chart defaults without writing to the cluster, pulling images or enabling extensions.')}</p>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="mk-stack">
          <label>
            <span className="kb-label">{t('目标空间', 'Target space')}</span>
            <select required className="kb-input" value={spaceId} onChange={e => { setSpaceId(e.target.value); clear(); }}>
              <option value="">{targets.length ? t('选择项目空间', 'Select a space') : t('没有可用空间', 'No spaces available')}</option>
              {spaceOptions(targets, t)}
            </select>
          </label>
          <label>
            <span className="kb-label">{t('实例名称', 'Release name')}</span>
            <input required className="kb-input" maxLength={53} value={release} onChange={e => { setRelease(e.target.value); clear(); }} />
          </label>
          <div className="mk-actions">
            <button className="kb-btn-primary" type="submit" disabled={!spaceId || !release.trim()}>
              <Eye size={16} />{busy ? t('正在渲染…', 'Rendering…') : t('生成预览', 'Generate preview')}
            </button>
          </div>
        </fieldset>
      </form>
      {result && (
        <>
          <Notice>{t('预览已生成，未执行部署。', 'Preview generated. No deployment was performed.')}</Notice>
          <dl className="mk-meta">
            <dt>{t('集群', 'Cluster')}</dt><dd>{result.clusterId}</dd>
            <dt>{t('命名空间', 'Namespace')}</dt><dd>{result.namespace}</dd>
            <dt>{t('实例名称', 'Release')}</dt><dd>{result.releaseName}</dd>
            <dt>SHA-256</dt><dd><code>{result.sha256}</code></dd>
          </dl>
          <Values title={t('渲染资源', 'Rendered resources')} items={result.resources} />
          <Values title={t('依赖镜像', 'Container images')} items={result.images} />
        </>
      )}
    </>
  );
}
