import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Bell,
  CheckSquare,
  ChevronDown,
  Command,
  Database,
  Globe,
  Layers,
  LayoutDashboard,
  LogOut,
  Moon,
  Puzzle,
  Rocket,
  Server,
  Sun,
  Users,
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
import { SpacesView } from './components/SpacesView';
import { ReleasesView } from './components/ReleasesView';
import { PortalView } from './components/PortalView';
import { ApprovalsView } from './components/ApprovalsView';
import { ResourcePoolsView } from './components/ResourcePoolsView';
import { ClustersView } from './components/ClustersView';
import { TeamsAccessView } from './components/TeamsAccessView';
import { PluginsView } from './components/PluginsView';
import { CommandPalette } from './components/ui/Primitives';

const VALID_TABS = new Set(['overview', 'spaces', 'releases', 'approvals', 'pools', 'clusters', 'teams', 'plugins', 'portal']);

function parseHashRoute(): { tab: string; spaceId?: string; inviteCode?: string } {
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
    return { tab: parts[0] };
  }
  return { tab: 'overview' };
}

function Shell() {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [user, setUser] = useState<Identity | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const initRoute = useMemo(() => parseHashRoute(), []);
  const [activeTab, setActiveTabState] = useState<string>(initRoute.tab);
  const [inviteCode, setInviteCode] = useState<string | undefined>(initRoute.inviteCode);
  const [selectedClusterId, setSelectedClusterId] = useState<string>('');
  const [preselectSpaceForPack, setPreselectSpaceForPack] = useState<string | undefined>(undefined);
  const [jumpSpaceId, setJumpSpaceId] = useState<string | undefined>(initRoute.spaceId);
  const [morePluginsOpen, setMorePluginsOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);

  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [registries, setRegistries] = useState<RegistryConfig[]>([]);
  const [pendingRequests, setPendingRequests] = useState<ResourceRequest[]>([]);

  const setActiveTab = (tab: string) => {
    setActiveTabState(tab);
    const nextHash = `#/${tab}`;
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  };

  useEffect(() => {
    const onHash = () => {
      const r = parseHashRoute();
      setActiveTabState(r.tab);
      if (r.spaceId) setJumpSpaceId(r.spaceId);
      if (r.inviteCode) setInviteCode(r.inviteCode);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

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
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await api.me();
        setUser(res.user);
        await loadGlobal();
      } catch {
        setUser(null);
      } finally {
        setAuthChecked(true);
      }
    })();
  }, []);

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
      ]
    : [{ id: 'teams', label: t.nav.teams, icon: Users }];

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
      <aside className="w-60 shrink-0 bg-white/85 dark:bg-zinc-950/85 backdrop-blur-xl border-r border-slate-200/80 dark:border-white/10 flex flex-col justify-between">
        <div className="flex flex-col min-h-0 flex-1">
          {/* Brand Header with Custom Logo */}
          <div className="h-14 px-4 border-b border-slate-200/80 dark:border-white/10 flex items-center gap-2.5 shrink-0">
            <img
              src="/logo.jpg"
              alt="KubeBerth"
              className="w-8 h-8 rounded-xl object-cover shrink-0 shadow-sm border border-indigo-400/25"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-bold text-sm text-slate-900 dark:text-white tracking-tight truncate">
                  {t.brand.name}
                </span>
                <span className="px-1.5 py-0.2 text-[10px] kb-mono font-medium rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/20">
                  {t.brand.version}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">{t.brand.subtitle}</div>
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

        {/* Bottom Admin Profile */}
        <div className="p-3 border-t border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-800 dark:text-zinc-100 truncate">
              {user.displayName || user.username}
            </div>
            <div className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500 truncate">
              @{user.username} · {user.role}
            </div>
          </div>
          <button
            onClick={handleLogout}
            title={t.nav.logout}
            aria-label={t.nav.logout}
            className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* Right Main Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Frosted Utility Header */}
        <header className="h-14 bg-white/80 dark:bg-zinc-950/80 backdrop-blur-xl border-b border-slate-200/80 dark:border-white/10 px-6 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                {t.common.cluster}:
              </span>
              <select
                value={selectedClusterId}
                onChange={(e) => setSelectedClusterId(e.target.value)}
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
            </div>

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
              onClick={() => setActiveTab('approvals')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap cursor-pointer ${
                pendingRequests.length > 0
                  ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-200/90 dark:border-amber-400/25 hover:bg-amber-100/80'
                  : 'bg-white/80 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200/80 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-zinc-800'
              }`}
            >
              <Bell className="w-3.5 h-3.5" />
              {t.nav.pendingBadge}: {pendingRequests.length}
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

        {/* Scrollable Content Canvas */}
        <main className="flex-1 overflow-y-auto p-6">
          <div className="max-w-7xl mx-auto">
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
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                teams={teams}
                plugins={plugins}
                registries={registries}
                initialSpaceId={jumpSpaceId}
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
                spaces={spaces}
                teams={teams}
                onNavigate={setActiveTab}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'approvals' && (
              <ApprovalsView
                selectedClusterId={selectedClusterId}
                clusters={clusters}
                plugins={plugins}
                onRefreshGlobal={loadGlobal}
              />
            )}
            {activeTab === 'pools' && (
              <ResourcePoolsView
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
            {activeGlobalPlugin && (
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
            )}
          </div>
        </main>
      </div>

      {/* Linear/Raycast ⌘K Command Palette */}
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        spaces={spaces}
        pendingRequests={pendingRequests}
        onNavigate={(tab) => setActiveTab(tab)}
        onSelectSpace={(spaceId) => {
          setJumpSpaceId(spaceId);
          setActiveTab('spaces');
          window.location.hash = `#/spaces/${spaceId}`;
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
