import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Box,
  Menu,
  BookOpen,
  CheckSquare,
  ChevronDown,
  Command,
  Database,
  ExternalLink,
  FileSpreadsheet,
  Globe,
  HelpCircle,
  KeyRound,
  Layers,
  LayoutDashboard,
  LogOut,
  Moon,
  Puzzle,
  Rocket,
  Server,
  Sun,
  Users,
  X,
} from 'lucide-react';
import {
  api,
  Cluster,
  Identity,
  Plugin,
  RegistryConfig,
  ResourceRequest,
  Space,
  Team,
} from './api';
import { I18nProvider, useI18n } from './i18n';
import { ThemeProvider, useTheme } from './theme';
import { LoginScreen } from './components/LoginScreen';
import { OverviewView } from './components/OverviewView';
import { PortalView } from './components/PortalView';
import { CommandPalette } from './components/ui/Primitives';

const SpacesView = React.lazy(() => import('./components/SpacesView').then(m => ({ default: m.SpacesView })));
const ReleasesView = React.lazy(() => import('./components/ReleasesView').then(m => ({ default: m.ReleasesView })));
const ProductionView = React.lazy(() => import('./components/ProductionView').then(m => ({ default: m.ProductionView })));
const ApprovalsView = React.lazy(() => import('./components/ApprovalsView').then(m => ({ default: m.ApprovalsView })));
const ResourcePoolsView = React.lazy(() => import('./components/ResourcePoolsView').then(m => ({ default: m.ResourcePoolsView })));
const ClustersView = React.lazy(() => import('./components/ClustersView').then(m => ({ default: m.ClustersView })));
const TeamsAccessView = React.lazy(() => import('./components/TeamsAccessView').then(m => ({ default: m.TeamsAccessView })));
const PluginsView = React.lazy(() => import('./components/PluginsView').then(m => ({ default: m.PluginsView })));
const HelmDeliveryView = React.lazy(() => import('./components/HelmDeliveryView').then(m => ({ default: m.HelmDeliveryView })));
const AuditView = React.lazy(() => import('./components/AuditView').then(m => ({ default: m.AuditView })));

class ViewBoundary extends React.Component<{zh:boolean;children:React.ReactNode},{failed:boolean}> {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){
    if (!this.state.failed) return this.props.children;
    return <section className="kb-card p-5 space-y-3" role="alert">
      <p>{this.props.zh?'页面加载失败，版本更新后可能需要刷新。':'This page did not load. Reload after an upgrade.'}</p>
      <button className="kb-btn-secondary" onClick={()=>window.location.reload()}>{this.props.zh?'刷新页面':'Reload page'}</button>
    </section>;
  }
}

const VALID_TABS = new Set(['overview', 'production', 'spaces', 'releases', 'approvals', 'pools', 'clusters', 'teams', 'plugins', 'audit', 'portal']);

function parseHashRoute(): { tab: string; spaceId?: string; inviteCode?: string; panel?: string; query?: URLSearchParams } {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw) return { tab: 'overview' };
  const [pathPart, queryPart] = raw.split('?');
  const params = new URLSearchParams(queryPart || '');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts[0] === 'portal') {
    return { tab: 'portal', inviteCode: params.get('invite') || undefined };
  }
  if (parts[0] === 'spaces' && parts[1]) {
    return { tab: 'spaces', spaceId: parts[1] };
  }
  if (VALID_TABS.has(parts[0]) || parts[0]?.startsWith('plugin:')) {
    return { tab: parts[0], panel: parts[1], query: params };
  }
  return { tab: 'overview' };
}

function Shell() {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [user, setUser] = useState<Identity | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [serverVersion, setServerVersion] = useState('');

  const initRoute = useMemo(() => parseHashRoute(), []);
  const [route, setRoute] = useState(initRoute);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [globalError, setGlobalError] = useState(false);
  const [activeTab, setActiveTabState] = useState<string>(initRoute.tab);
  const [inviteCode, setInviteCode] = useState<string | undefined>(initRoute.inviteCode);
  const [selectedClusterId, setSelectedClusterId] = useState<string>('');
  const [preselectSpaceForPack, setPreselectSpaceForPack] = useState<string | undefined>(undefined);
  const [jumpSpaceId, setJumpSpaceId] = useState<string | undefined>(initRoute.spaceId);
  const [morePluginsOpen, setMorePluginsOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [showGuideDrawer, setShowGuideDrawer] = useState(false);
  const [pwdForm, setPwdForm] = useState({ current: '', next: '', confirm: '' });
  const [pwdMsg, setPwdMsg] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);

  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [registries, setRegistries] = useState<RegistryConfig[]>([]);
  const [pendingRequests, setPendingRequests] = useState<ResourceRequest[]>([]);

  // Drill-down links carry the actual space, including when the release
  // track was opened from a different cluster scope.
  useEffect(() => {
    const target = route.tab === 'production' ? route.panel : route.spaceId || route.query?.get('space');
    const space = spaces.find(sp => sp.id === target);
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
      if (r.inviteCode) setInviteCode(r.inviteCode);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.health().then((res) => {
      if (!cancelled) setServerVersion(res.version);
    }).catch(() => {
      // Keep the title unversioned while the service is unavailable.
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    document.title = `KubeBerth${serverVersion ? ` ${serverVersion}` : ''} · ${t.brand.subtitle}`;
  }, [serverVersion, t.brand.subtitle]);

  const loadGlobal = async () => {
    try {
      const [cl, tm, sp, pl, rg, rq] = await Promise.all([
        api.listClusters(),
        api.listTeams(),
        api.listSpaces(),
        api.listPlugins(),
        api.listRegistries(),
        api.listRequests({ status: 'pending' }),
      ]);
      setClusters(cl.items || []);
      setTeams(tm.items || []);
      setSpaces(sp.items || []);
      setPlugins(pl.items || []);
      setRegistries(rg.items || []);
      setPendingRequests(rq.items || []);
      setGlobalError(false);
    } catch {
      setGlobalError(true);
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await api.me();
        setUser(res.user);
        setServerVersion(res.version);
        if (['admin','ops','lead'].includes(res.user.role)) await loadGlobal();
      } catch {
        setUser(null);
      } finally {
        setAuthChecked(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (!user) return;
    if (user.role === 'admin' || user.role === 'ops' || user.role === 'lead') {
      loadGlobal();
    }
  }, [activeTab]);

  useEffect(() => {
    if (!user) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [user]);

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    localStorage.removeItem('kb_token');
    setUser(null);
  };

  const globalPlugins = useMemo(
    () => plugins.filter((p) => p.enabled && (p.displayTier === 'global' || p.uiSlots?.includes('sidebar'))),
    [plugins]
  );
  const pinnedGlobalPlugins = globalPlugins.slice(0, 4);
  const overflowGlobalPlugins = globalPlugins.slice(4);

  if (!authChecked) {
    return (
      <div className="h-screen flex items-center justify-center kb-canvas-bg text-slate-400 dark:text-zinc-500 text-sm">
        {t.common.loading}
      </div>
    );
  }

  // Standalone Employee Self-Service Portal (#/portal or non-admin employee role)
  if (activeTab === 'portal' || (user && user.role !== 'admin' && user.role !== 'ops' && user.role !== 'lead')) {
    return (
      <PortalView
        inviteCodeFromUrl={inviteCode}
        onBackToConsole={() => {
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
          setUser(u);
          if (u.role === 'admin' || u.role === 'ops' || u.role === 'lead') {
            await loadGlobal();
          }
        }}
        onGoPortal={() => setActiveTab('portal')}
      />
    );
  }

  const isGlobalAdmin = user.role === 'admin' || user.role === 'ops';

  // Orthogonal 2-section Navigation: Workspace vs Infrastructure & Governance
  const workspaceNav = [
    { id: 'overview', label: t.nav.overview, icon: LayoutDashboard },
    { id: 'production', label: lang === 'zh' ? '生产应用' : 'Production', icon: Box },
    { id: 'spaces', label: t.nav.spaces, icon: Layers },
    { id: 'releases', label: t.nav.releases, icon: Rocket },
    { id: 'approvals', label: t.nav.approvals, icon: CheckSquare, badge: pendingRequests.length },
  ];

  const infraNav = isGlobalAdmin
    ? [
        { id: 'pools', label: t.nav.pools, icon: Database },
        { id: 'clusters', label: t.nav.clusters, icon: Server },
        { id: 'teams', label: t.nav.teams, icon: Users },
        { id: 'plugins', label: t.nav.plugins, icon: Puzzle },
        { id: 'audit', label: lang === 'zh' ? '操作审计' : 'Audit Log', icon: FileSpreadsheet },
      ]
    : [
        { id: 'teams', label: t.nav.teams, icon: Users },
        { id: 'audit', label: lang === 'zh' ? '操作审计' : 'Audit Log', icon: FileSpreadsheet },
      ];

  const activeGlobalPlugin = activeTab.startsWith('plugin:')
    ? globalPlugins.find((p) => `plugin:${p.id}` === activeTab)
    : null;

  const renderNavItem = (item: { id: string; label: string; icon: any; badge?: number }) => {
    const Icon = item.icon;
    const isActive = activeTab === item.id;
    return (
      <button
        key={item.id}
        onClick={() => setActiveTab(item.id)}
        className={`relative w-full flex items-center justify-between px-3 py-2 text-sm font-medium rounded-xl transition-colors cursor-pointer ${
          isActive
            ? 'text-indigo-700 dark:text-indigo-200'
            : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100 hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
        }`}
      >
        {isActive && (
          <motion.div
            layoutId="sidebar-active-pill"
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            className="absolute inset-0 rounded-xl bg-indigo-50/90 dark:bg-indigo-500/15 border border-indigo-200/70 dark:border-indigo-400/25"
          />
        )}
        <span className="relative z-10 flex items-center gap-2.5 truncate">
          <Icon
            className={`w-4 h-4 shrink-0 ${
              isActive ? 'text-indigo-600 dark:text-indigo-400' : 'text-slate-400 dark:text-zinc-500'
            }`}
          />
          <span className="truncate">{item.label}</span>
        </span>
        {item.badge ? (
          <span className="relative z-10 px-1.5 py-0.5 text-[10px] kb-mono font-semibold rounded-full bg-amber-500 text-white shadow-sm">
            {item.badge}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div className="h-screen overflow-hidden flex kb-canvas-bg text-slate-900 dark:text-zinc-100">
      {/* Left Fixed Frosted Sidebar */}
      {mobileMenu && <button className="fixed inset-0 bg-slate-950/40 z-10 md:hidden" aria-label={lang === 'zh' ? '关闭导航' : 'Close navigation'} onClick={() => setMobileMenu(false)}/>}
      <aside className={`${mobileMenu ? 'fixed inset-y-0 left-0 flex' : 'hidden md:flex'} md:relative z-20 w-60 shrink-0 bg-white/85 dark:bg-zinc-950/85 backdrop-blur-xl border-r border-slate-200/80 dark:border-white/10 flex-col justify-between`}>
        <div className="flex flex-col min-h-0 flex-1">
          {/* Brand Header with Custom Logo */}
          <div className="h-14 px-4 border-b border-slate-200/80 dark:border-white/10 flex items-center gap-2.5 shrink-0">
            <img
              src="/logo.jpg"
              alt="KubeBerth"
              className="w-8 h-8 rounded-xl object-cover shrink-0 shadow-sm border border-indigo-400/25"
            />
            <div className="min-w-0">
              <div className="flex flex-col gap-0.5 items-start">
                <span className="font-bold text-sm text-slate-900 dark:text-white tracking-tight truncate">
                  {t.brand.name}
                </span>
                {serverVersion && <span title={serverVersion} className="min-w-0 max-w-40 truncate shrink-0 px-1.5 py-0.2 text-[10px] kb-mono font-medium rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/20">
                  {serverVersion}
                </span>}
              </div>
            </div>
          </div>

          {/* 2 Orthogonal Navigation Groups + Tier-3 Global Extensions */}
          <nav className="p-3 space-y-5 overflow-y-auto flex-1">
            <div>
              <div className="px-2.5 mb-1.5 text-[10px] font-semibold text-slate-400 dark:text-zinc-500 uppercase tracking-wider">
                {t.nav.coreSection}
              </div>
              <div className="space-y-1">{workspaceNav.map(renderNavItem)}</div>
            </div>

            <div>
              <div className="px-2.5 mb-1.5 text-[10px] font-semibold text-slate-400 dark:text-zinc-500 uppercase tracking-wider">
                {t.nav.infraSection}
              </div>
              <div className="space-y-1">{infraNav.map(renderNavItem)}</div>
            </div>

            {globalPlugins.length > 0 && (
              <div>
                <div className="px-2.5 mb-1.5 text-[10px] font-semibold text-slate-400 dark:text-zinc-500 uppercase tracking-wider">
                  {t.nav.extensionsSection}
                </div>
                <div className="space-y-1">
                  {pinnedGlobalPlugins.map((pl) => {
                    const isActive = activeTab === `plugin:${pl.id}`;
                    return (
                      <button
                        key={pl.id}
                        onClick={() => setActiveTab(`plugin:${pl.id}`)}
                        className={`relative w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-xl transition-colors cursor-pointer ${
                          isActive
                            ? 'text-indigo-700 dark:text-indigo-200 bg-indigo-50/90 dark:bg-indigo-500/15'
                            : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                        }`}
                      >
                        <Puzzle className="w-4 h-4 shrink-0 text-indigo-500" />
                        <span className="truncate">{pl.displayName}</span>
                      </button>
                    );
                  })}
                  {overflowGlobalPlugins.length > 0 && (
                    <div>
                      <button
                        onClick={() => setMorePluginsOpen((v) => !v)}
                        className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-slate-500 dark:text-zinc-400 hover:bg-slate-100/70 dark:hover:bg-white/[0.04] rounded-xl cursor-pointer"
                      >
                        <span>
                          {t.nav.moreExtensions} ({overflowGlobalPlugins.length})
                        </span>
                        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${morePluginsOpen ? 'rotate-180' : ''}`} />
                      </button>
                      {morePluginsOpen && (
                        <div className="pl-3 mt-0.5 space-y-0.5">
                          {overflowGlobalPlugins.map((pl) => (
                            <button
                              key={pl.id}
                              onClick={() => setActiveTab(`plugin:${pl.id}`)}
                              className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                                activeTab === `plugin:${pl.id}`
                                  ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-200'
                                  : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                              }`}
                            >
                              <Puzzle className="w-3.5 h-3.5 text-indigo-400" />
                              <span className="truncate">{pl.displayName}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </nav>
        </div>

        {/* Bottom Admin Profile + Change Password */}
        <div className="p-3 border-t border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-800 dark:text-zinc-100 truncate">
              {lang === 'en' && user.displayName === '平台管理员' ? 'Platform Admin' : user.displayName || user.username}
            </div>
            <div className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500 truncate">
              @{user.username} · {user.role}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => {
                setPwdForm({ current: '', next: '', confirm: '' });
                setPwdMsg('');
                setShowPwdModal(true);
              }}
              title={lang === 'zh' ? '修改密码' : 'Change Password'}
              className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 rounded-lg transition-colors cursor-pointer"
            >
              <KeyRound className="w-4 h-4" />
            </button>
            <button
              onClick={handleLogout}
              title={t.nav.logout}
              aria-label={t.nav.logout}
              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Right Main Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-x-hidden">
        {/* Top Frosted Utility Header (responsive, zero horizontal overflow) */}
        <header className="min-h-14 py-2 bg-white/80 dark:bg-zinc-950/80 backdrop-blur-xl border-b border-slate-200/80 dark:border-white/10 px-4 sm:px-6 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-3 max-w-full">
            <button className="kb-btn-secondary md:!hidden" aria-label={lang === 'zh' ? '显示导航' : 'Open navigation'} onClick={() => setMobileMenu(true)}><Menu size={16}/></button>
            {!['teams','clusters','releases'].includes(activeTab) && clusters.length>1 ? <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                {t.common.cluster}:
              </span>
              <select
                aria-label={t.common.cluster}
                value={selectedClusterId}
                onChange={(e) => { setSelectedClusterId(e.target.value); setActiveTab(activeTab); }}
                className="px-2.5 py-1.5 text-xs font-medium bg-white/90 dark:bg-zinc-900 border border-slate-200 dark:border-white/10 rounded-xl text-slate-800 dark:text-zinc-100 focus:outline-none focus:border-indigo-500"
              >
                <option value="">
                  {t.nav.allClusters} ({clusters.length})
                </option>
                {clusters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.env})
                  </option>
                ))}
              </select>
            </div> : <span className="text-xs text-slate-600 dark:text-zinc-300 max-w-44 truncate">{['teams','clusters','releases'].includes(activeTab) ? (lang==='zh'?'跨集群视图':'Across clusters') : clusters[0]?.name}</span>}

            <button
              onClick={() => setCmdOpen(true)}
              className="hidden sm:inline-flex items-center gap-2 px-3 py-1.5 text-xs text-slate-500 dark:text-zinc-400 bg-slate-100/80 dark:bg-zinc-900/90 hover:bg-slate-200/70 dark:hover:bg-zinc-800 border border-slate-200/80 dark:border-white/10 rounded-xl transition-colors cursor-pointer"
            >
              <Command className="w-3.5 h-3.5 text-indigo-500" />
              <span>{t.nav.cmdTrigger}</span>
              <kbd className="ml-2 px-1.5 py-0.5 text-[10px] kb-mono rounded bg-white dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border border-slate-200 dark:border-white/10">
                ⌘K
              </kbd>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowGuideDrawer(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-indigo-700 dark:text-indigo-300 bg-indigo-50/80 dark:bg-indigo-500/15 border border-indigo-200/80 dark:border-indigo-400/25 hover:bg-indigo-100/80 dark:hover:bg-indigo-500/25 rounded-xl whitespace-nowrap cursor-pointer transition-colors"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              <span>{lang === 'zh' ? '使用指南' : 'Docs'}</span>
            </button>

            <button
              onClick={toggleTheme}
              title={theme === 'light' ? t.nav.themeDark : t.nav.themeLight}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-zinc-200 bg-white/80 dark:bg-zinc-900 border border-slate-200/80 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-xl whitespace-nowrap cursor-pointer transition-colors"
            >
              {theme === 'light' ? (
                <Moon className="w-3.5 h-3.5 text-indigo-500" />
              ) : (
                <Sun className="w-3.5 h-3.5 text-amber-400" />
              )}
              <span className="hidden md:inline">
                {theme === 'light' ? t.nav.themeDark : t.nav.themeLight}
              </span>
            </button>

            <button
              onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-zinc-200 bg-white/80 dark:bg-zinc-900 border border-slate-200/80 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-xl whitespace-nowrap cursor-pointer transition-colors"
            >
              <Globe className="w-3.5 h-3.5 text-cyan-500" />
              {lang === 'zh' ? 'EN' : '中文'}
            </button>
          </div>
        </header>

        {/* Scrollable Content Canvas — crisp full-width adaptive console */}
        <main key={activeTab} className="flex-1 overflow-y-auto overflow-x-hidden p-4 md:p-5">
          <div className="w-full min-w-0 max-w-[1680px] mx-auto">
            {globalError && <div role="alert" className="kb-card mb-4 p-4 text-sm text-rose-700 dark:text-rose-300">{lang==='zh'?'部分平台数据加载失败，显示的内容可能已过期。':'Some console data may be stale.'} <button className="underline" onClick={loadGlobal}>{t.common.refresh}</button></div>}
            <ViewBoundary key={activeTab} zh={lang==='zh'}>
            <React.Suspense fallback={<p role="status" className="p-5 text-sm">{t.common.loading}</p>}>
            {activeTab === 'production' && <ProductionView key={route.panel + ':' + route.query?.toString()} selectedClusterId={selectedClusterId} spaces={spaces} spaceId={route.panel} canExecute={isGlobalAdmin} onRefreshGlobal={loadGlobal} initialView={route.query?.get('view') || undefined}/>}
            {activeTab === 'overview' && (
              <OverviewView
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                spaces={spaces}
                pendingRequests={pendingRequests}
                onNavigate={setActiveTab}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'spaces' && (
              <SpacesView
                canExecute={isGlobalAdmin}
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                teams={teams}
                plugins={plugins}
                registries={registries}
                initialSpaceId={jumpSpaceId}
                routeSpaceId={route.spaceId}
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
                canExecute={isGlobalAdmin}
                spaces={spaces}
                teams={teams}
                onNavigate={setActiveTab}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'approvals' && (
              <ApprovalsView
                key={route.panel + ':' + route.query?.toString()}
                spaces={spaces}
                canExecute={isGlobalAdmin}
                initialHistory={route.panel === 'history'}
                initialQuery={route.query?.get('q') || ''}
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                plugins={plugins}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'pools' && (
              <ResourcePoolsView
                initialTab={route.panel === 'storage' || route.panel === 'routes' || route.panel === 'registries' ? route.panel : 'usage'}
                initialSpaceId={route.query?.get('space') || undefined}
                initialResource={route.query?.get('resource') || undefined}
                teamNames={Object.fromEntries(teams.map(t => [t.id,t.name]))}
                ownerNames={Object.fromEntries(spaces.filter(s=>s.ownerMemberId && s.ownerUsername).map(s=>[s.ownerMemberId!,s.ownerUsername!]))}
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                registries={registries}
                onNavigate={setActiveTab}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'clusters' && (
              <ClustersView
                clusters={clusters}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'teams' && (
              <TeamsAccessView
                initialTab={route.panel === 'templates' ? 'templates' : undefined}
                registries={registries}
                preselectedSpaceId={preselectSpaceForPack}
                onClearPreselect={() => setPreselectSpaceForPack(undefined)}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'plugins' && (
              <PluginsView
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                plugins={plugins}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'audit' && <AuditView key={route.query?.toString()} selectedClusterId={selectedClusterId} initialSpaceId={route.query?.get('space') || undefined} initialDenied={route.query?.get('denied')==='1'}/>}
            {activeGlobalPlugin && (
              activeGlobalPlugin.endpoint === 'builtin://helm-delivery' || activeGlobalPlugin.name === 'helm-delivery' ? (
                <HelmDeliveryView spaces={spaces} />
              ) : activeGlobalPlugin.endpoint.startsWith('builtin://') ? (
                <div className="kb-card p-6 space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <h1 className="text-lg font-semibold text-slate-900 dark:text-white">{activeGlobalPlugin.displayName}</h1>
                      <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{activeGlobalPlugin.description}</p>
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
                    className="w-full h-[640px] border border-slate-200 dark:border-white/10 rounded-xl bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              )
            )}
            </React.Suspense>
            </ViewBoundary>
          </div>
        </main>
      </div>

      {/* Built-in 4-Step Quick-Start Guide Drawer (works offline + links to official docs) */}
      {showGuideDrawer && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex justify-end"
          onClick={() => setShowGuideDrawer(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md h-full bg-white dark:bg-zinc-950 border-l border-slate-200 dark:border-white/10 shadow-2xl p-6 flex flex-col justify-between overflow-y-auto"
          >
            <div className="space-y-5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <BookOpen className="w-5 h-5 text-indigo-500" />
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {lang === 'zh' ? 'KubeBerth 4 步上手速查' : 'KubeBerth 4-Step Quick Guide'}
                  </h3>
                </div>
                <button
                  onClick={() => setShowGuideDrawer(false)}
                  className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
                {lang === 'zh'
                  ? '以下四个步骤介绍集群接入、项目空间、成员接入与应用交付。请根据团队的授权范围和环境配置操作。'
                  : 'These four steps introduce cluster access, project spaces, member access, and application delivery. Follow your team’s permissions and environment configuration.'}
              </p>

              <div className="space-y-3">
                {[
                  {
                    step: '01',
                    title: lang === 'zh' ? '接入集群与启用网关' : 'Connect Cluster & Gateway',
                    desc:
                      lang === 'zh'
                        ? '在「集群管理」导入集群配置，或按引导通过 SSH 初始化 k3s；按需在「插件中心」启用 Envoy Gateway 或导入 Zot 镜像仓。'
                        : 'Import cluster configuration or follow the k3s bootstrap guide in Clusters. Enable Envoy Gateway or import Zot Registry in Plugins as needed.',
                    tab: 'clusters',
                    btn: lang === 'zh' ? '前往集群管理' : 'Open Clusters',
                  },
                  {
                    step: '02',
                    title: lang === 'zh' ? '创建空间模板或项目空间' : 'Create Spaces or Templates',
                    desc:
                      lang === 'zh'
                        ? '在「项目空间」配置配额与密钥引用，或在「团队与权限」设置空间模板和邀请码。'
                        : 'Configure quotas and secret references in Project Spaces, or set up space templates and invite codes in Teams & Access.',
                    tab: 'teams',
                    btn: lang === 'zh' ? '前往团队与权限' : 'Open Teams & Access',
                  },
                  {
                    step: '03',
                    title: lang === 'zh' ? '成员申请开发环境并连接工具' : 'Claim AI Access Pack in Portal',
                    desc:
                      lang === 'zh'
                        ? '成员使用邀请码加入团队，按已授权模板申请项目空间并领取接入配置；也可使用 kubeberth login 完成命令行接入。'
                        : 'Members can join with an invite code, request a space from authorized templates, and obtain access configuration. Use kubeberth login for command-line onboarding.',
                    tab: 'portal',
                    btn: lang === 'zh' ? '打开我的开发环境' : 'Open Employee Portal',
                  },
                  {
                    step: '04',
                    title: lang === 'zh' ? '验收、生产发布与交付' : 'Promote to Prod & Export Helm',
                    desc:
                      lang === 'zh'
                        ? '通过 Dev → Test → Prod 通道推进发布，查看版本快照与审批，按需回滚应用清单或导出 Helm Chart。'
                        : 'Promote releases through Dev → Test → Prod channels, review snapshots and approvals, and roll back application manifests or export a Helm chart as needed.',
                    tab: 'releases',
                    btn: lang === 'zh' ? '前往版本发布' : 'Open Releases',
                  },
                ].map((item) => (
                  <div
                    key={item.step}
                    className="p-3.5 rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-900/70 space-y-2"
                  >
                    <div className="flex items-center gap-2">
                      <span className="px-1.5 py-0.5 text-[10px] kb-mono font-bold rounded bg-indigo-600 text-white">
                        {item.step}
                      </span>
                      <span className="text-sm font-semibold text-slate-900 dark:text-white">{item.title}</span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">{item.desc}</p>
                    <button
                      onClick={() => {
                        setShowGuideDrawer(false);
                        setActiveTab(item.tab);
                      }}
                      className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      {item.btn} →
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="pt-4 mt-4 border-t border-slate-200 dark:border-white/10 flex items-center justify-between gap-2">
              <a
                href="https://kubeberth.github.io"
                target="_blank"
                rel="noreferrer"
                className="kb-btn-primary text-xs py-2 flex-1 justify-center"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                {lang === 'zh' ? '访问官方完整文档站' : 'Open Official Docs'}
              </a>
              <button onClick={() => setShowGuideDrawer(false)} className="kb-btn-secondary text-xs py-2">
                {t.common.close}
              </button>
            </div>
          </div>
        </div>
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
              <button type="button" onClick={() => setShowPwdModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {pwdMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{pwdMsg}</div>}
            <div>
              <label className="kb-label">{lang === 'zh' ? '当前密码' : 'Current Password'}</label>
              <input required type="password" value={pwdForm.current} onChange={(e) => setPwdForm({ ...pwdForm, current: e.target.value })} className="kb-input" />
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? '新密码 (≥6位)' : 'New Password (min 6 chars)'}</label>
              <input required type="password" value={pwdForm.next} onChange={(e) => setPwdForm({ ...pwdForm, next: e.target.value })} className="kb-input" />
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? '确认新密码' : 'Confirm New Password'}</label>
              <input required type="password" value={pwdForm.confirm} onChange={(e) => setPwdForm({ ...pwdForm, confirm: e.target.value })} className="kb-input" />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowPwdModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={pwdSaving} className="kb-btn-primary">{t.common.save}</button>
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
          setActiveTab('spaces/'+spaceId);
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
