import React, { useEffect, useMemo, useState } from 'react';
import { SetupGuide } from './components/SetupGuide';
import {
  Box,
  Menu,
  BookOpen,
  CheckSquare,
  ChevronDown,
  Container,
  Search,
  FileSpreadsheet,
  Globe,
  Info,
  KeyRound,
  Layers,
  LayoutDashboard,
  LogOut,
  Moon,
  Puzzle,
  Rocket,
  Server,
  Settings,
  Sparkles,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { api, Cluster, Identity, Member, Plugin, RegistryConfig, ResourceRequest, Space, Team } from './api';
import { market, MarketInstall } from './market';
import { MarketExtensionFrame } from './components/MarketExtensionFrame';
import { ClusterWorkspaceTabs } from './components/ClusterWorkspaceTabs';
import './clusterNav.css';
import { I18nProvider, useI18n } from './i18n';
import { formatRoleLabel } from './roles';
import { ThemeProvider, useTheme } from './theme';
import { LoginScreen } from './components/LoginScreen';
import { OverviewView } from './components/OverviewView';
import { PortalView } from './components/PortalView';
import { hasConsoleAccess } from './components/workbench';
import { CommandPalette } from './components/ui/Primitives';
import { isChunkLoadError, loadChunkWithReload } from './chunkRecovery';

const lazyView = <T extends React.ComponentType<any>>(loader: () => Promise<{ default: T }>) =>
  React.lazy(() => loadChunkWithReload(loader));

const SpacesView = lazyView(() => import('./components/SpacesView').then((m) => ({ default: m.SpacesView })));
const ReleasesView = lazyView(() =>
  import('./components/ReleasesView').then((m) => ({ default: m.ReleasesView }))
);
const ApprovalsView = lazyView(() =>
  import('./components/ApprovalsView').then((m) => ({ default: m.ApprovalsView }))
);
const ResourcePoolsView = lazyView(() =>
  import('./components/ResourcePoolsView').then((m) => ({ default: m.ResourcePoolsView }))
);
const ClustersView = lazyView(() =>
  import('./components/ClustersView').then((m) => ({ default: m.ClustersView }))
);
const TeamsAccessView = lazyView(() =>
  import('./components/TeamsAccessView').then((m) => ({ default: m.TeamsAccessView }))
);
const PluginsView = lazyView(() => import('./components/PluginsView').then((m) => ({ default: m.PluginsView })));
const MarketView = lazyView(() => import('./components/MarketView').then((m) => ({ default: m.MarketView })));
const HelmDeliveryView = lazyView(() =>
  import('./components/HelmDeliveryView').then((m) => ({ default: m.HelmDeliveryView }))
);
const AuditView = lazyView(() => import('./components/AuditView').then((m) => ({ default: m.AuditView })));
const PlatformVersionView = lazyView(() =>
  import('./components/PlatformVersionView').then((m) => ({ default: m.PlatformVersionView }))
);

class ViewBoundary extends React.Component<
  { zh: boolean; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[KubeBerth ViewBoundary]', error, info.componentStack);
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const isChunk = isChunkLoadError(error);
    return (
      <section className="kb-card p-5 space-y-3" role="alert">
        <p className="text-sm font-medium text-slate-900 dark:text-zinc-100">
          {isChunk
            ? this.props.zh
              ? '控制台版本已更新或资源连接中断，未能加载此页面模块，请刷新页面获取最新版本。'
              : 'Console assets failed to load after an upgrade or network interruption. Reload to fetch the latest version.'
            : this.props.zh
              ? '当前页面渲染出现异常，可先尝试重试或刷新页面。'
              : 'This page encountered an unexpected error. Try retrying or reloading the page.'}
        </p>
        {!isChunk && error.message && (
          <p className="text-xs kb-mono text-slate-500 dark:text-zinc-400 break-all">{error.message}</p>
        )}
        <div className="flex items-center gap-2">
          {!isChunk && (
            <button
              className="kb-btn-secondary"
              onClick={() => this.setState({ error: null })}
            >
              {this.props.zh ? '重试' : 'Retry'}
            </button>
          )}
          <button className="kb-btn-secondary" onClick={() => window.location.reload()}>
            {this.props.zh ? '刷新页面' : 'Reload page'}
          </button>
        </div>
      </section>
    );
  }
}

const VALID_TABS = new Set([
  'overview',
  'spaces',
  'releases',
  'approvals',
  'pools',
  'clusters',
  'teams',
  'plugins',
  'market',
  'audit',
  'settings',
  'portal',
]);

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseHashRoute(): {
  tab: string;
  spaceId?: string;
  inviteCode?: string;
  panel?: string;
  query?: URLSearchParams;
} {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw) return { tab: 'overview' };
  const [pathPart, queryPart] = raw.split('?');
  const params = new URLSearchParams(queryPart || '');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts[0] === 'portal') {
    return { tab: 'portal', inviteCode: params.get('invite') || undefined };
  }
  if (parts[0] === 'spaces' && parts[1] === 'templates') {
    return { tab: 'spaces', query: params };
  }
  if (parts[0] === 'spaces' && parts[1]) {
    return { tab: 'spaces', spaceId: safeDecode(parts[1]), query: params };
  }
  // Legacy #/production links redirect seamlessly into unified SpacesView.
  if (parts[0] === 'production' && parts[1]) {
    return { tab: 'spaces', spaceId: safeDecode(parts[1]), query: params };
  }
  if (parts[0] === 'production') {
    const nextParams = new URLSearchParams(params);
    nextParams.set('env', '__prod__');
    return { tab: 'spaces', query: nextParams };
  }
  if (parts[0] === 'teams' && parts[1] === 'templates') {
    return { tab: 'spaces' };
  }
  // Historical dashboard links carried a cluster on the plugins route.
  if (parts[0] === 'plugins' && params.has('cluster')) {
    return { tab: 'clusters', panel: 'components', query: params };
  }
  if (parts[0] === 'market') {
    return { tab: 'plugins', query: params };
  }
  if (VALID_TABS.has(parts[0]) || parts[0]?.startsWith('plugin:') || parts[0]?.startsWith('market-ext:')) {
    return { tab: parts[0], panel: parts[1], query: params };
  }
  return { tab: 'overview' };
}

function clusterEnvironment(env: string, zh: boolean) {
  const labels: Record<string, string> = zh
    ? { dev: '开发', development: '开发', test: '测试', staging: '预发布', prod: '生产', production: '生产' }
    : { dev: 'Development', test: 'Test', staging: 'Staging', prod: 'Production' };
  return labels[env?.toLowerCase()] || env || (zh ? '未指定' : 'Unspecified');
}

function Shell() {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [user, setUser] = useState<Identity | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [serverVersion, setServerVersion] = useState('');
  const [mode, setMode] = useState('control');

  const initRoute = useMemo(() => parseHashRoute(), []);
  const [route, setRoute] = useState(initRoute);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [globalError, setGlobalError] = useState(false);
  const [globalLoaded, setGlobalLoaded] = useState(false);
  const [activeTab, setActiveTabState] = useState<string>(initRoute.tab);
  const [inviteCode, setInviteCode] = useState<string | undefined>(initRoute.inviteCode);
  const [selectedClusterId, setSelectedClusterId] = useState<string>('');
  const [preselectSpaceForPack, setPreselectSpaceForPack] = useState<string | undefined>(undefined);
  const [jumpSpaceId, setJumpSpaceId] = useState<string | undefined>(initRoute.spaceId);
  const [morePluginsOpen, setMorePluginsOpen] = useState(false);
  const [platformSettingsOpen, setPlatformSettingsOpen] = useState(
    () =>
      initRoute.tab === 'plugins' ||
      initRoute.tab === 'settings' ||
      (initRoute.tab === 'pools' && initRoute.panel === 'registries')
  );
  const [cmdOpen, setCmdOpen] = useState(false);
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [showGuideDrawer, setShowGuideDrawer] = useState(false);
  const [pwdForm, setPwdForm] = useState({ current: '', next: '', confirm: '' });
  const [pwdMsg, setPwdMsg] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);

  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const memberNames = useMemo(() => {
    const map: Record<string, string> = {};
    const isZh = lang === 'zh';
    for (const m of members) {
      if (!m.username) continue;
      let dn = (m.displayName || '').trim();
      if (isZh && dn === 'Platform Admin') dn = '平台管理员';
      if (!isZh && dn === '平台管理员') dn = 'Platform Admin';
      map[m.username] = dn || m.username;
    }
    if (!map.admin) {
      map.admin = isZh ? '平台管理员' : 'Platform Admin';
    }
    return map;
  }, [members, lang]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [marketInstalls, setMarketInstalls] = useState<MarketInstall[]>([]);
  const [registries, setRegistries] = useState<RegistryConfig[]>([]);
  const [pendingRequests, setPendingRequests] = useState<ResourceRequest[]>([]);

  // Drill-down links carry the actual space, including when the release
  // track was opened from a different cluster scope.
  useEffect(() => {
    const target = route.spaceId || route.query?.get('space');
    const space = spaces.find((sp) => sp.id === target);
    if (space) setSelectedClusterId(space.clusterId);
  }, [route, spaces]);

  const setActiveTab = (tab: string) => {
    setMobileMenu(false);
    setActiveTabState(tab.split(/[/?]/)[0]);
    const nextHash = `#/${tab}`;
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  };

  useEffect(() => {
    const onHash = () => {
      const r = parseHashRoute();
      setRoute(r);
      setMobileMenu(false);
      setActiveTabState(r.tab);
      setJumpSpaceId(r.spaceId);
      setInviteCode(r.inviteCode);
      if (
        r.tab === 'plugins' ||
        r.tab === 'settings' ||
        (r.tab === 'pools' && r.panel === 'registries')
      ) {
        setPlatformSettingsOpen(true);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .health()
      .then((res) => {
        if (!cancelled) {
          setServerVersion(res.version);
          setMode(res.mode);
        }
      })
      .catch(() => {
        // Keep the title unversioned while the service is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.title = `KubeBerth${serverVersion ? ` ${serverVersion}` : ''} · ${t.brand.subtitle}`;
  }, [serverVersion, t.brand.subtitle]);

  const lastGlobalLoadedAt = React.useRef(0);
  const loadGlobal = React.useCallback(async () => {
    try {
      const [cl, tm, sp, pl, rg, rq, mi, mb] = await Promise.all([
        api.listClusters(),
        api.listTeams(),
        api.listSpaces(),
        api.listPlugins(),
        api.listRegistries(),
        api.listRequests({ status: 'pending' }),
        market.listInstalls({ enabledOnly: true }).catch(() => ({ items: [] })),
        api.listMembers().catch(() => ({ items: [] })),
      ]);
      setClusters(cl.items || []);
      setTeams(tm.items || []);
      setSpaces(sp.items || []);
      setPlugins(pl.items || []);
      setMarketInstalls(mi.items || []);
      setRegistries(rg.items || []);
      setPendingRequests(rq.items || []);
      setMembers(mb.items || []);
      setGlobalError(false);
      lastGlobalLoadedAt.current = Date.now();
    } catch {
      setGlobalError(true);
    } finally {
      setGlobalLoaded(true);
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await api.me();
        setMode(res.mode);
        setUser(res.user);
        setServerVersion(res.version);
        if (hasConsoleAccess(res.user)) await loadGlobal();
      } catch {
        setUser(null);
      } finally {
        setAuthChecked(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (!user) return;
    if (!hasConsoleAccess(user)) return;
    // Avoid re-downloading all 8 global datasets on every sidebar tab click when fresh;
    // mutations still trigger explicit onRefreshGlobal() and logout resets lastGlobalLoadedAt.
    if (!lastGlobalLoadedAt.current || Date.now() - lastGlobalLoadedAt.current > 60_000) {
      loadGlobal();
    }
  }, [activeTab]);

  useEffect(() => {
    if (!user) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenu(false);
      if (document.querySelector('dialog[open]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [user]);

  const resetConsoleCache = () => {
    lastGlobalLoadedAt.current = 0;
    setGlobalError(false);
    setGlobalLoaded(false);
    setClusters([]);
    setTeams([]);
    setMembers([]);
    setSpaces([]);
    setPlugins([]);
    setMarketInstalls([]);
    setRegistries([]);
    setPendingRequests([]);
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    localStorage.removeItem('kb_token');
    resetConsoleCache();
    setUser(null);
  };

  const globalPlugins = useMemo(
    () => plugins.filter((p) => p.enabled && (p.displayTier === 'global' || p.uiSlots?.includes('sidebar'))),
    [plugins]
  );
  const sidebarMarketExtensions = useMemo(() => {
    const out: { key: string; label: string; install: MarketInstall; pageIdx: number }[] = [];
    for (const inst of marketInstalls) {
      if (!inst.extensionEnabled || !inst.pages) continue;
      inst.pages.forEach((p, idx) => {
        if (p.slot === 'sidebar') {
          out.push({
            key: `market-ext:${inst.id}:${idx}`,
            label: p.title || inst.displayName,
            install: inst,
            pageIdx: idx,
          });
        }
      });
    }
    return out;
  }, [marketInstalls]);
  const pinnedGlobalPlugins = globalPlugins.slice(0, 4);
  const overflowGlobalPlugins = globalPlugins.slice(4);

  if (!authChecked) {
    return (
      <div className="h-screen flex items-center justify-center kb-canvas-bg text-slate-400 dark:text-zinc-500 text-sm">
        {t.common.loading}
      </div>
    );
  }

  // Standalone Employee Self-Service Portal (#/portal or non-console member role)
  if (activeTab === 'portal' || (user && !hasConsoleAccess(user))) {
    const requestedSpaceId = activeTab === 'spaces' ? route.spaceId : undefined;
    const requestedTrackId = activeTab === 'releases' ? (route.query?.get('track') || undefined) : undefined;
    return (
      <PortalView
        inviteCodeFromUrl={inviteCode}
        requestedRoute={
          activeTab !== 'portal'
            ? { tab: activeTab, spaceId: requestedSpaceId, trackId: requestedTrackId }
            : undefined
        }
        onLogout={() => {
          resetConsoleCache();
          setInviteCode(undefined);
          setUser(null);
          setActiveTab('overview');
        }}
        onAuthChange={(u) => setUser(u)}
        onBackToConsole={() => {
          setInviteCode(undefined);
          setActiveTab('overview');
        }}
      />
    );
  }

  if (!user) {
    return (
      <LoginScreen
        version={serverVersion}
        onSuccess={async (u) => {
          setGlobalError(false);
          setUser(u);
          if (hasConsoleAccess(u)) {
            if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
              setActiveTab('overview');
            }
            await loadGlobal();
          }
        }}
        onGoPortal={() => setActiveTab('portal')}
      />
    );
  }

  const isGlobalAdmin = user.role === 'admin' || user.role === 'ops';
  const managedTeamIds = isGlobalAdmin
    ? teams.map((tm) => tm.id)
    : user.memberships && user.memberships.length > 0
      ? user.memberships.filter((m) => m.role === 'lead').map((m) => m.teamId)
      : user.role === 'lead' && user.teamId
        ? [user.teamId]
        : [];
  const managedTeams = isGlobalAdmin ? teams : teams.filter((tm) => managedTeamIds.includes(tm.id));

  const zh = lang === 'zh';

  type NavItem = {
    id: string;
    target?: string;
    label: string;
    icon: typeof Box;
    badge?: number;
    count?: number;
    isActive?: boolean;
    accent?: 'sparkle';
  };

  // Closed-Loop Command Deck Navigation: Command -> Delivery Loop -> AI & Governance -> Infrastructure
  const coreNav: NavItem[] = [
    { id: 'overview', label: t.nav.overview, icon: LayoutDashboard, isActive: activeTab === 'overview' },
    { id: 'spaces', label: t.nav.spaces, icon: Layers, count: spaces.length, isActive: activeTab === 'spaces' },
    { id: 'releases', label: t.nav.releases, icon: Rocket, isActive: activeTab === 'releases' },
    { id: 'approvals', label: t.nav.approvals, icon: CheckSquare, badge: pendingRequests.length, isActive: activeTab === 'approvals' },
  ];

  const isRegistriesPage = activeTab === 'pools' && route.panel === 'registries';
  const isClusterResourcePage = activeTab === 'pools' && !isRegistriesPage;
  const activeClusterResourceTab: 'usage' | 'storage' | 'routes' =
    route.panel === 'storage' || route.panel === 'routes' ? route.panel : 'usage';

  const infraNav: NavItem[] = [
    {
      id: 'teams',
      target: 'teams',
      label: t.nav.teams,
      icon: Users,
      count: managedTeams.length,
      isActive: activeTab === 'teams',
    },
    ...(isGlobalAdmin
      ? [
          {
            id: 'clusters',
            label: t.nav.clusters,
            icon: Server,
            count: clusters.length,
            isActive: activeTab === 'clusters' || isClusterResourcePage,
          },
          { id: 'audit', label: zh ? '操作审计' : 'Audit Log', icon: FileSpreadsheet, isActive: activeTab === 'audit' },
        ]
      : []),
  ];

  const allNavItems = [...coreNav, ...infraNav];

  const activeGlobalPlugin = activeTab.startsWith('plugin:')
    ? globalPlugins.find((p) => `plugin:${p.id}` === activeTab)
    : null;
  const activeMarketExtension = activeTab.startsWith('market-ext:')
    ? sidebarMarketExtensions.find((item) => item.key === activeTab)
    : null;

  const navGroup = (title: string, items: NavItem[], loopTrack = false) => (
    <section aria-label={title} className={loopTrack ? 'kb-nav-loop' : undefined}>
      <h2>{title}</h2>
      {items.map(({ id, target, label, icon: Icon, badge, count, isActive, accent }) => {
        const current = isActive !== undefined ? isActive : activeTab === id;
        return (
          <button
            key={id}
            onClick={() => setActiveTab(target || id)}
            aria-current={current ? 'page' : undefined}
            data-accent={accent}
            title={label}
          >
            <Icon size={17} />
            <span>{label}</span>
            {!!badge ? (
              <b>{badge}</b>
            ) : count !== undefined && count > 0 ? (
              <em className="kb-nav-count">{count}</em>
            ) : null}
          </button>
        );
      })}
    </section>
  );

  const componentPage = activeTab === 'clusters' && route.tab === 'clusters' && route.panel === 'components';
  const componentIds = componentPage ? route.query?.getAll('cluster') : undefined;
  const explicitComponentId = componentIds && componentIds.length > 0 ? (componentIds.length === 1 ? componentIds[0] : '__invalid__') : '';
  const componentId = explicitComponentId || (componentPage ? (selectedClusterId || clusters[0]?.id || '') : '');
  const componentCluster = componentId && componentId !== '__invalid__' ? clusters.find(c => c.id === componentId) : undefined;
  const componentMissing = componentPage && !!explicitComponentId && !componentCluster;
  const inClusterWorkspace = activeTab === 'clusters' || isClusterResourcePage;
  const acrossClusters =
    !componentPage && ['teams', 'clusters', 'releases', 'market', 'plugins', 'settings'].includes(activeTab) ||
    isRegistriesPage;
  const roleLabel = formatRoleLabel(user.role, zh);
  const extensions = [
    ...(morePluginsOpen ? globalPlugins : pinnedGlobalPlugins).map((p) => ({
      id: 'plugin:' + p.id,
      label: p.displayName,
      icon: Puzzle,
    })),
    ...sidebarMarketExtensions.map((m) => ({
      id: m.key,
      label: m.label,
      icon: Puzzle,
    })),
  ];
  const displayName =
    !zh && user.displayName === '平台管理员' ? 'Platform Admin' : user.displayName || user.username;
  const currentCluster = componentPage ? componentCluster : clusters.find((c) => c.id === selectedClusterId) || clusters[0];

  return (
    <div className="kb-shell flex overflow-hidden text-slate-900 dark:text-zinc-100">
      {mobileMenu && (
        <button
          className="fixed inset-0 bg-slate-950/40 z-10 md:hidden"
          aria-label={zh ? '关闭导航' : 'Close navigation'}
          onClick={() => setMobileMenu(false)}
        />
      )}
      <aside className={'kb-sidebar ' + (mobileMenu ? 'fixed inset-y-0 left-0 flex' : 'hidden md:flex')}>
        <a className="kb-logo" href="#/overview" onClick={() => setMobileMenu(false)}>
          <img src="/logo.jpg" alt="" width={32} height={32} />
          <strong>{t.brand.name}</strong>
          {serverVersion && <small title={serverVersion}>{serverVersion}</small>}
        </a>
        <nav aria-label={zh ? '主导航' : 'Main navigation'}>
          {navGroup(t.nav.coreSection, coreNav)}
          {navGroup(t.nav.infraSection, infraNav)}
          {extensions.length > 0 && navGroup(t.nav.extensionsSection, extensions)}
          {overflowGlobalPlugins.length > 0 && (
            <button onClick={() => setMorePluginsOpen((v) => !v)} aria-expanded={morePluginsOpen}>
              <ChevronDown size={16} />
              <span>
                {morePluginsOpen
                  ? zh
                    ? '收起'
                    : 'Show less'
                  : t.nav.moreExtensions + ' (' + overflowGlobalPlugins.length + ')'}
              </span>
            </button>
          )}
        </nav>
        {isGlobalAdmin && (
          <div className="kb-settings-accordion" data-open={platformSettingsOpen ? 'true' : 'false'}>
            <button
              type="button"
              className="kb-settings-trigger"
              aria-expanded={platformSettingsOpen}
              onClick={() => setPlatformSettingsOpen((v) => !v)}
            >
              <span className="kb-settings-trigger-left">
                <Settings size={16} />
                <span>{t.nav.platformSettings}</span>
              </span>
              <ChevronDown size={14} className="kb-settings-chev" />
            </button>
            {platformSettingsOpen && (
              <div className="kb-settings-items" role="group" aria-label={t.nav.platformSettings}>
                <button
                  type="button"
                  aria-current={activeTab === 'plugins' && !componentPage ? 'page' : undefined}
                  onClick={() => setActiveTab('plugins')}
                >
                  <Puzzle size={15} />
                  <span>{t.nav.extensions}</span>
                </button>
                <button
                  type="button"
                  aria-current={isRegistriesPage ? 'page' : undefined}
                  onClick={() => setActiveTab('pools/registries')}
                >
                  <Container size={15} />
                  <span>{t.nav.registries}</span>
                </button>
                <button
                  type="button"
                  aria-current={activeTab === 'settings' ? 'page' : undefined}
                  onClick={() => setActiveTab('settings/version')}
                >
                  <Info size={15} />
                  <span>{t.nav.version}</span>
                </button>
              </div>
            )}
          </div>
        )}
        <div className="px-3 pb-1.5 pt-1">
          <button
            type="button"
            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer"
            onClick={() => setActiveTab('portal')}
            title={zh ? '以本人账号进入我的工作空间（非模拟其他成员）' : 'Open My Workspace as your own account'}
          >
            <Sparkles size={13} className="text-indigo-300 shrink-0" />
            <span>{zh ? '我的工作空间' : t.nav.portal}</span>
          </button>
        </div>
        <footer>
          <span className="kb-avatar" aria-hidden="true">
            {(displayName || user.username).slice(0, 1).toUpperCase()}
          </span>
          <div title={displayName + ' · @' + user.username}>
            <strong>{displayName}</strong>
            <span>{displayName === roleLabel ? `@${user.username}` : `${roleLabel} · @${user.username}`}</span>
          </div>
          <button
            type="button"
            aria-label={zh ? '修改密码' : 'Change password'}
            title={zh ? '修改密码' : 'Change password'}
            onClick={() => {
              setPwdForm({ current: '', next: '', confirm: '' });
              setPwdMsg('');
              setShowPwdModal(true);
            }}
          >
            <KeyRound size={15} />
          </button>
          <button onClick={handleLogout} title={t.nav.logout} aria-label={t.nav.logout}>
            <LogOut size={15} />
          </button>
        </footer>
      </aside>

      <div className="flex-1 flex flex-col min-w-0 overflow-x-hidden">
        <header className="kb-topbar">
          <div className="kb-scope">
            <button
              type="button"
              className="md:!hidden"
              aria-expanded={mobileMenu}
              aria-label={zh ? '显示导航' : 'Open navigation'}
              onClick={() => setMobileMenu(true)}
            >
              <Menu size={19} />
            </button>
            <div className="kb-cluster-pill">
              <span
                className={
                  'kb-cluster-dot ' +
                  (clusters.length === 0 ? 'is-off' : 'is-on')
                }
                aria-hidden="true"
              />
              <Server size={14} className="hidden sm:block shrink-0 opacity-75" />
              {!acrossClusters && (clusters.length > 1 || componentMissing) ? (
                <select
                  aria-label={t.common.cluster}
                  value={componentPage ? componentId : selectedClusterId}
                  onChange={(e) => {
                    setSelectedClusterId(e.target.value);
                    setActiveTab(componentPage ? 'clusters/components?cluster=' + encodeURIComponent(e.target.value) : activeTab);
                  }}
                >
                  {!componentPage && (
                    <option value="">
                      {t.nav.allClusters} ({clusters.length})
                    </option>
                  )}
                  {componentMissing && (
                    <option value={componentId} disabled>
                      {zh ? '目标集群不可用' : 'Cluster unavailable'}
                    </option>
                  )}
                  {clusters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {clusterEnvironment(c.env, zh)}
                    </option>
                  ))}
                </select>
              ) : (
                <span title={acrossClusters
                  ? (zh ? '此页面默认展示平台下全部集群的数据' : 'This page shows data across all clusters')
                  : currentCluster
                    ? (zh ? `当前展示集群「${currentCluster.name}」的数据` : `Showing data for cluster ${currentCluster.name}`)
                    : (zh ? '尚未接入任何集群，请先前往集群管理接入' : 'No clusters connected yet')}
                >
                  {clusters.length === 1 && currentCluster
                    ? currentCluster.name
                    : acrossClusters
                      ? zh ? '全部集群' : 'All clusters'
                      : currentCluster?.name || (zh ? '未接入集群' : 'No cluster')}
                </span>
              )}
              {!componentMissing && clusters.length === 1 && currentCluster?.env && (
                <small>{clusterEnvironment(currentCluster.env, zh)}</small>
              )}
            </div>
            <span className="kb-scope-crumb hidden lg:inline-flex">
              <i aria-hidden="true">/</i>
              <span>
                {allNavItems.find((n) => n.isActive)?.label ||
                  (componentPage
                    ? (zh ? '集群管理 / 集群组件' : 'Clusters / Components')
                    : isRegistriesPage
                      ? (zh ? '平台设置 / 仓库连接' : 'Platform Settings / Repositories')
                      : activeTab === 'settings'
                        ? (zh ? '平台设置 / 版本与升级' : 'Platform Settings / Version & Upgrade')
                        : activeTab === 'plugins'
                        ? (zh ? '平台设置 / 扩展' : 'Platform Settings / Extensions')
                        : activeGlobalPlugin?.displayName || '')}
              </span>
            </span>
          </div>
          <div className="kb-top-actions">
            <button className="kb-find" aria-label={t.nav.cmdTrigger} onClick={() => setCmdOpen(true)}>
              <Search size={16} />
              <span>{t.nav.cmdTrigger}</span>
              <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
            </button>
            <button className="kb-help" onClick={() => setShowGuideDrawer(true)}>
              <BookOpen size={17} />
              <span>{zh ? '首次使用指南' : 'Getting started'}</span>
            </button>
            <button
              onClick={toggleTheme}
              aria-label={theme === 'light' ? t.nav.themeDark : t.nav.themeLight}
              title={theme === 'light' ? t.nav.themeDark : t.nav.themeLight}
            >
              {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
            </button>
            <button onClick={() => setLang(zh ? 'en' : 'zh')} aria-label={zh ? 'Switch to English' : '切换到中文'}>
              <Globe size={16} />
              {zh ? 'EN' : '中文'}
            </button>
          </div>
        </header>

        <main key={activeTab} data-view={activeTab} className="kb-content flex-1 overflow-y-auto overflow-x-hidden">
          <div className="w-full min-w-0 max-w-[1680px] mx-auto">
            {globalError && (
              <div role="alert" className="kb-card mb-4 p-4 text-sm text-rose-700 dark:text-rose-300">
                {lang === 'zh' ? '部分平台数据加载失败，显示的内容可能已过期。' : 'Some console data may be stale.'}{' '}
                <button className="underline" onClick={loadGlobal}>
                  {t.common.refresh}
                </button>
              </div>
            )}
            <ViewBoundary key={activeTab} zh={lang === 'zh'}>
              <React.Suspense
                fallback={
                  <p role="status" className="p-5 text-sm">
                    {t.common.loading}
                  </p>
                }
              >
                {activeTab === 'overview' && (
                  <OverviewView
                    selectedClusterId={selectedClusterId}
                    clusters={clusters}
                    spaces={spaces}
                    pendingRequests={pendingRequests}
                    memberNames={memberNames}
                    admin={isGlobalAdmin}
                    currentTeamId={user.teamId}
                    currentUserKey={user.id?.trim() || user.username?.trim() || ''}
                    loading={!globalLoaded}
                    dataError={globalError}
                    teams={managedTeams}
                    onGuide={() => setShowGuideDrawer(true)}
                    onGoIssuePack={(spaceId) => {
                      setPreselectSpaceForPack(spaceId);
                      setActiveTab('teams');
                    }}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {activeTab === 'spaces' && (
                  <SpacesView
                    canExecute={isGlobalAdmin}
                    selectedClusterId={selectedClusterId}
                    clusters={clusters}
                    teams={managedTeams}
                    allSpaces={spaces}
                    memberNames={memberNames}
                    plugins={plugins}
                    marketInstalls={marketInstalls}
                    registries={registries}
                    initialSpaceId={jumpSpaceId}
                    routeSpaceId={route.spaceId}
                    initialEnvFilter={route.tab === 'spaces' ? (route.query?.get('env') || '') : ''}
                    initialView={route.tab === 'spaces' ? (route.query?.get('view') || undefined) : undefined}
                    onClearInitialSpace={() => setJumpSpaceId(undefined)}
                    onGoIssuePack={(spaceId) => {
                      setPreselectSpaceForPack(spaceId);
                      setActiveTab('teams');
                    }}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {activeTab === 'releases' && (
                  <ReleasesView
                    initialTrack={route.query?.get('track') || undefined}
                    canExecute={isGlobalAdmin}
                    spaces={spaces}
                    teams={managedTeams}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {activeTab === 'approvals' && (
                  <ApprovalsView
                    key={route.panel + ':' + route.query?.toString()}
                    spaces={spaces}
                    canExecute={isGlobalAdmin}
                    currentUsername={user?.username || ''}
                    initialHistory={route.panel === 'history'}
                    initialQuery={route.query?.get('q') || ''}
                    selectedClusterId={selectedClusterId}
                    memberNames={memberNames}
                    clusters={clusters}
                    plugins={plugins}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {inClusterWorkspace && isGlobalAdmin && (
                  <ClusterWorkspaceTabs
                    active={
                      componentPage
                        ? 'components'
                        : isClusterResourcePage
                          ? activeClusterResourceTab
                          : 'overview'
                    }
                    clusterId={componentCluster?.id || selectedClusterId || clusters[0]?.id}
                    onNavigate={setActiveTab}
                  />
                )}
                {activeTab === 'pools' && isGlobalAdmin && (
                  <ResourcePoolsView
                    embedded={!isRegistriesPage}
                    initialTab={isRegistriesPage ? 'registries' : activeClusterResourceTab}
                    initialRepoTab={route.query?.get('section') === 'source' ? 'source' : 'registries'}
                    teams={teams}
                    initialSpaceId={route.query?.get('space') || undefined}
                    initialResource={route.query?.get('resource') || undefined}
                    teamNames={Object.fromEntries(teams.map((tm) => [
                      tm.id,
                      zh && tm.name === 'Default Team' ? '默认团队' : !zh && tm.name === '默认团队' ? 'Default Team' : tm.name,
                    ]))}
                    ownerNames={Object.fromEntries(
                      spaces
                        .filter((s) => s.ownerMemberId && s.ownerUsername)
                        .map((s) => [s.ownerMemberId!, memberNames[s.ownerUsername!] || s.ownerUsername!])
                    )}
                    selectedClusterId={selectedClusterId}
                    clusters={clusters}
                    registries={registries}
                    onNavigate={setActiveTab}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {activeTab === 'clusters' && !componentPage && isGlobalAdmin && (
                  <ClustersView clusters={clusters} plugins={plugins} onRefreshGlobal={loadGlobal} />
                )}
                {activeTab === 'teams' && (
                  <TeamsAccessView
                    initialTab={
                      route.panel === 'teams' ||
                      route.panel === 'members' ||
                      route.panel === 'invites' ||
                      route.panel === 'access' ||
                      route.panel === 'aikit' ||
                      route.panel === 'settings'
                        ? route.panel
                        : undefined
                    }
                    initialAikitTeamId={route.panel === 'aikit' ? (route.query?.get('team') || undefined) : undefined}
                    isGlobalAdmin={isGlobalAdmin}
                    currentTeamId={user.teamId}
                    managedTeamIds={managedTeamIds}
                    registries={registries}
                    preselectedSpaceId={preselectSpaceForPack}
                    onClearPreselect={() => setPreselectSpaceForPack(undefined)}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {componentMissing && isGlobalAdmin && (
                  <p className="kb-card p-5" role="alert">
                    {zh ? '未找到指定集群，请核对目标和权限。' : 'Cluster unavailable. Check the target and your permissions.'}{' '}
                    <a className="kb-text-link" href="#/clusters">{t.nav.clusters}</a>
                  </p>
                )}
                {componentPage && componentCluster && isGlobalAdmin && (
                  <PluginsView
                    key={'cluster:' + componentId}
                    cluster={componentCluster}
                    plugins={plugins}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {activeTab === 'plugins' && !componentPage && isGlobalAdmin && (
                  <MarketView
                    user={user}
                    teams={teams}
                    spaces={spaces}
                    plugins={plugins}
                    selectedClusterId={selectedClusterId}
                    onRefreshGlobal={loadGlobal}
                  />
                )}
                {activeTab === 'settings' && isGlobalAdmin && (
                  <PlatformVersionView version={serverVersion} mode={mode} />
                )}
                {(['plugins', 'clusters', 'pools', 'audit', 'settings'].includes(activeTab) && !isGlobalAdmin) && (
                  <p className="kb-card p-5" role="alert">
                    {activeTab === 'audit'
                      ? (zh ? '全局操作审计仅限平台管理员与运维查看；团队负责人可在「项目空间」与「审批中心」查看本团队变更记录。' : 'Global audit logs are restricted to Platform Admins and Ops. Team leads can view team activity inside Project Spaces and Approvals.')
                      : (zh ? '当前访问范围不支持此页面。' : 'This page is unavailable in your current scope.')}
                  </p>
                )}
                {activeTab === 'audit' && isGlobalAdmin && (
                  <AuditView
                    initialEvent={route.query?.get('event') || undefined}
                    key={route.query?.toString()}
                    selectedClusterId={selectedClusterId}
                    memberNames={memberNames}
                    initialSpaces={spaces}
                    initialMembers={members}
                    initialSpaceId={route.query?.get('space') || undefined}
                    initialDenied={route.query?.get('denied') === '1'}
                    initialHours={route.query?.get('hours') || undefined}
                  />
                )}
                {activeMarketExtension && (
                  <MarketExtensionFrame
                    install={activeMarketExtension.install}
                    pageIdx={activeMarketExtension.pageIdx}
                  />
                )}
                {activeGlobalPlugin &&
                  (activeGlobalPlugin.endpoint === 'builtin://helm-delivery' ||
                  activeGlobalPlugin.name === 'helm-delivery' ? (
                    <HelmDeliveryView spaces={spaces} />
                  ) : activeGlobalPlugin.endpoint.startsWith('builtin://') ? (
                    <div className="kb-card p-6 space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <h1 className="text-lg font-semibold text-slate-900 dark:text-white">
                            {activeGlobalPlugin.displayName}
                          </h1>
                          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                            {activeGlobalPlugin.description}
                          </p>
                        </div>
                        <span className="px-2 py-0.5 text-xs rounded-lg bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono">
                          {activeGlobalPlugin.endpoint}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-zinc-300">
                        {lang === 'zh'
                          ? '该内置能力插件已激活并集成到各项目空间工作台与 AI SKILL.md 中。'
                          : 'This built-in capability plugin is active and integrated into Space Workbenches and AI SKILL.md.'}
                      </p>
                    </div>
                  ) : (
                    <div className="kb-card p-5 space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <h1 className="text-lg font-semibold text-slate-900 dark:text-white">
                            {activeGlobalPlugin.displayName}
                          </h1>
                          <p className="text-xs text-slate-500 dark:text-zinc-400">
                            {activeGlobalPlugin.description || activeGlobalPlugin.endpoint}
                          </p>
                        </div>
                        <span className="px-2 py-0.5 text-xs rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono">
                          {activeGlobalPlugin.type}
                        </span>
                      </div>
                      <iframe
                        title={activeGlobalPlugin.displayName}
                        src={activeGlobalPlugin.endpoint}
                        sandbox="allow-scripts allow-forms allow-downloads"
                        referrerPolicy="no-referrer"
                        className="w-full h-[640px] border border-slate-200 dark:border-white/10 rounded-xl bg-slate-50 dark:bg-zinc-950"
                      />
                    </div>
                  ))}
              </React.Suspense>
            </ViewBoundary>
          </div>
        </main>
      </div>

      {showGuideDrawer && (
        <SetupGuide admin={isGlobalAdmin} onClose={() => setShowGuideDrawer(false)} onNavigate={setActiveTab} />
      )}

      {/* Change Password Modal (v1.0) */}
      {showPwdModal && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (pwdForm.next.length < 6) {
                setPwdMsg(lang === 'zh' ? '新密码至少 6 位' : 'New password must be at least 6 characters');
                return;
              }
              if (pwdForm.next !== pwdForm.confirm) {
                setPwdMsg(lang === 'zh' ? '两次新密码不一致' : 'Passwords do not match');
                return;
              }
              setPwdSaving(true);
              setPwdMsg('');
              try {
                await api.changePassword(pwdForm.current, pwdForm.next);
                setShowPwdModal(false);
                alert(lang === 'zh' ? '密码修改成功！' : 'Password updated successfully!');
              } catch (err: any) {
                setPwdMsg(err.message);
              } finally {
                setPwdSaving(false);
              }
            }}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-sm p-5 space-y-3.5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {lang === 'zh' ? '修改账号密码' : 'Change Account Password'}
              </h3>
              <button
                type="button"
                onClick={() => setShowPwdModal(false)}
                className="p-1 text-slate-400 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {pwdMsg && (
              <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{pwdMsg}</div>
            )}
            <div>
              <label className="kb-label">{lang === 'zh' ? '当前密码' : 'Current Password'}</label>
              <input
                required
                type="password"
                value={pwdForm.current}
                onChange={(e) => setPwdForm({ ...pwdForm, current: e.target.value })}
                className="kb-input"
              />
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? '新密码 (≥6位)' : 'New Password (min 6 chars)'}</label>
              <input
                required
                type="password"
                value={pwdForm.next}
                onChange={(e) => setPwdForm({ ...pwdForm, next: e.target.value })}
                className="kb-input"
              />
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? '确认新密码' : 'Confirm New Password'}</label>
              <input
                required
                type="password"
                value={pwdForm.confirm}
                onChange={(e) => setPwdForm({ ...pwdForm, confirm: e.target.value })}
                className="kb-input"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowPwdModal(false)} className="kb-btn-secondary">
                {t.common.cancel}
              </button>
              <button type="submit" disabled={pwdSaving} className="kb-btn-primary">
                {t.common.save}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Linear/Raycast ⌘K Command Palette */}
      <CommandPalette
        open={cmdOpen}
        globalAdmin={isGlobalAdmin}
        onClose={() => setCmdOpen(false)}
        spaces={spaces}
        pendingRequests={pendingRequests}
        onNavigate={(tab) => setActiveTab(tab)}
        onSelectSpace={(spaceId) => {
          setJumpSpaceId(spaceId);
          setActiveTab('spaces/' + spaceId);
        }}
      />
    </div>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <I18nProvider>
        <Shell />
      </I18nProvider>
    </ThemeProvider>
  );
}
