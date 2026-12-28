import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useMotionTemplate, useMotionValue, useSpring } from 'framer-motion';
import {
  ArrowRight,
  Check,
  CheckSquare,
  Command,
  Copy,
  Database,
  Download,
  Globe,
  KeyRound,
  Layers,
  LayoutDashboard,
  Moon,
  Puzzle,
  Rocket,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { IssueTokenResponse, ResourceRequest, Space } from '../../api';
import { copyToClipboard, downloadBase64File, downloadTextFile, formatTime } from '../../utils';
import { useI18n } from '../../i18n';
import { useTheme } from '../../theme';

/* -------------------------------------------------------------------------- */
/* 1. Mouse Spotlight Hover Card (Vercel / Linear radial light follow)        */
/* -------------------------------------------------------------------------- */
export const SpotlightCard: React.FC<{
  children: React.ReactNode;
  className?: string;
  onClick?: () => void;
}> = ({ children, className = '', onClick }) => {
  const mouseX = useMotionValue(-200);
  const mouseY = useMotionValue(-200);

  function handleMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    mouseX.set(e.clientX - rect.left);
    mouseY.set(e.clientY - rect.top);
  }

  function handleMouseLeave() {
    mouseX.set(-200);
    mouseY.set(-200);
  }

  const spotlight = useMotionTemplate`radial-gradient(280px circle at ${mouseX}px ${mouseY}px, rgba(79, 70, 229, 0.11), transparent 75%)`;

  return (
    <div
      onClick={onClick}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      className={`group relative overflow-hidden kb-card transition-all duration-200 hover:border-indigo-300/80 dark:hover:border-indigo-400/30 ${
        onClick ? 'cursor-pointer' : ''
      } ${className}`}
    >
      <motion.div
        className="pointer-events-none absolute -inset-px rounded-2xl opacity-0 transition-opacity duration-300 group-hover:opacity-100"
        style={{ background: spotlight }}
      />
      <div className="relative z-10 h-full">{children}</div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 2. Border Beam Card (1px luminous light cruising the border)               */
/* -------------------------------------------------------------------------- */
export const BorderBeamCard: React.FC<{
  children: React.ReactNode;
  variant?: 'indigo' | 'amber';
  className?: string;
}> = ({ children, variant = 'indigo', className = '' }) => {
  return (
    <div className={`kb-border-beam ${variant === 'amber' ? 'kb-border-beam-amber' : ''} ${className}`}>
      <div className="h-full w-full rounded-[15px] bg-white/95 dark:bg-zinc-950/95 backdrop-blur-xl">{children}</div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 3. Number Ticker (Spring numeric roll-up)                                  */
/* -------------------------------------------------------------------------- */
export const NumberTicker: React.FC<{ value: number; className?: string }> = ({ value, className = '' }) => {
  const mv = useMotionValue(0);
  const spring = useSpring(mv, { stiffness: 120, damping: 20 });
  const [display, setDisplay] = useState(value);

  useEffect(() => {
    mv.set(value);
  }, [value, mv]);

  useEffect(() => {
    return spring.on('change', (latest) => {
      setDisplay(Math.round(latest));
    });
  }, [spring]);

  return <span className={`tabular-nums ${className}`}>{display}</span>;
};

/* -------------------------------------------------------------------------- */
/* 4. Minimal Gradient SVG Sparkline                                          */
/* -------------------------------------------------------------------------- */
export const MiniSparkline: React.FC<{ points: number[]; color?: string }> = ({
  points,
  color = '#4F46E5',
}) => {
  if (!points || points.length < 2) return null;
  const w = 110;
  const h = 30;
  const max = Math.max(...points, 1);
  const min = Math.min(...points, 0);
  const span = Math.max(max - min, 1);
  const coords = points.map((v, i) => {
    const x = (i / Math.max(points.length - 1, 1)) * w;
    const y = h - 3 - ((v - min) / span) * (h - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = `M ${coords.join(' L ')}`;
  const area = `${line} L ${w},${h} L 0,${h} Z`;
  const gradId = `sp-${color.replace('#', '')}`;

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="overflow-visible">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradId})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
};

/* -------------------------------------------------------------------------- */
/* 5. Linear / Raycast Global Command Palette (⌘K / Ctrl+K)                   */
/* -------------------------------------------------------------------------- */
export const CommandPalette: React.FC<{
  open: boolean;
  onClose: () => void;
  spaces: Space[];
  pendingRequests: ResourceRequest[];
  globalAdmin: boolean;
  onNavigate: (tab: string) => void;
  onSelectSpace: (spaceId: string) => void;
}> = ({ open, onClose, spaces, pendingRequests, globalAdmin, onNavigate, onSelectSpace }) => {
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list: Array<{ id: string; group: string; title: string; subtitle?: string; icon: React.ReactNode; action: () => void }> = [];

    const navs = [
      { id: 'nav-overview', group: t.nav.coreSection, title: t.nav.overview, tab: 'overview', icon: <LayoutDashboard className="w-4 h-4 text-indigo-500" /> },
      { id: 'nav-portal', group: t.nav.coreSection, title: `${t.nav.portal} (${lang === 'zh' ? '申请空间 / 获取接入包' : 'Developer Portal'})`, tab: 'portal', icon: <Sparkles className="w-4 h-4 text-cyan-500" /> },
      { id: 'nav-spaces', group: t.nav.coreSection, title: t.nav.spaces, tab: 'spaces', icon: <Layers className="w-4 h-4 text-indigo-500" /> },
      { id: 'nav-releases', group: t.nav.coreSection, title: t.nav.releases, tab: 'releases', icon: <Rocket className="w-4 h-4 text-rose-500" /> },
      { id: 'nav-approvals', group: t.nav.coreSection, title: `${t.nav.approvals} (${pendingRequests.length})`, tab: 'approvals', icon: <CheckSquare className="w-4 h-4 text-amber-500" /> },
      { id: 'nav-teams', group: t.nav.infraSection, title: t.nav.teams, tab: 'teams', icon: <Users className="w-4 h-4 text-indigo-500" /> },
      { id: 'nav-clusters', group: t.nav.infraSection, title: t.nav.clusters, tab: 'clusters', icon: <Server className="w-4 h-4 text-emerald-500" /> },
      { id: 'nav-usage', group: t.nav.clusters, title: lang === 'zh' ? '用量与配额' : 'Usage & Quotas', tab: 'pools/usage', icon: <Database className="w-4 h-4 text-cyan-500" /> },
      { id: 'nav-storage', group: t.nav.clusters, title: lang === 'zh' ? '存储卷' : 'Storage', tab: 'pools/storage', icon: <Database className="w-4 h-4 text-cyan-500" /> },
      { id: 'nav-routes', group: t.nav.clusters, title: lang === 'zh' ? '访问入口' : 'Routes', tab: 'pools/routes', icon: <Globe className="w-4 h-4 text-indigo-500" /> },
      { id: 'nav-plugins', group: t.nav.platformSettings, title: t.nav.extensions, tab: 'plugins', icon: <Puzzle className="w-4 h-4 text-violet-500" /> },
      { id: 'nav-registries', group: t.nav.platformSettings, title: t.nav.registries, tab: 'pools/registries', icon: <Database className="w-4 h-4 text-indigo-500" /> },
      { id: 'nav-version', group: t.nav.platformSettings, title: t.nav.version, tab: 'settings/version', icon: <ShieldCheck className="w-4 h-4 text-slate-500" /> },
      { id: 'nav-audit', group: t.nav.infraSection, title: lang === 'zh' ? '操作审计' : 'Audit log', tab: 'audit', icon: <ShieldCheck className="w-4 h-4 text-slate-500" /> },
    ];
    for (const n of navs) {
      if (!globalAdmin && ['plugins', 'clusters', 'pools/usage', 'pools/storage', 'pools/routes', 'pools/registries', 'settings/version', 'audit'].includes(n.tab)) continue;
      list.push({
        id: n.id,
        group: n.group,
        title: n.title,
        icon: n.icon,
        action: () => {
          onNavigate(n.tab);
          onClose();
        },
      });
    }

    for (const sp of spaces) {
      list.push({
        id: `sp-${sp.id}`,
        group: t.nav.spaces,
        title: sp.name,
        subtitle: `ns/${sp.namespace} · ${sp.clusterName || sp.clusterId}`,
        icon: <Layers className="w-4 h-4 text-indigo-500" />,
        action: () => {
          onSelectSpace(sp.id);
          onClose();
        },
      });
    }

    for (const r of pendingRequests.slice(0, 6)) {
      list.push({
        id: `rq-${r.id}`,
        group: t.approvals.tabPending,
        title: `${r.id} · ${lang==='zh' ? ({production_change:'生产变更',release_prod:'生产发布',storage:'存储卷',route:'访问入口',quota:'资源配额',nodeport:'端口'}[r.type] || r.type):r.type} (${r.spaceName || r.namespace})`,
        subtitle: `@${r.username}: ${r.reason}`,
        icon: <CheckSquare className="w-4 h-4 text-amber-500" />,
        action: () => {
          onNavigate('approvals?q='+encodeURIComponent(r.id));
          onClose();
        },
      });
    }

    list.push({
      id: 'act-theme',
      group: lang === 'zh' ? '偏好设置' : 'Preferences',
      title: theme === 'light' ? t.nav.themeDark : t.nav.themeLight,
      icon: theme === 'light' ? <Moon className="w-4 h-4 text-indigo-500" /> : <Sun className="w-4 h-4 text-amber-400" />,
      action: () => {
        toggleTheme();
        onClose();
      },
    });
    list.push({
      id: 'act-lang',
      group: lang === 'zh' ? '偏好设置' : 'Preferences',
      title: lang === 'zh' ? '切换到英文' : '切换为中文界面',
      icon: <Globe className="w-4 h-4 text-cyan-500" />,
      action: () => {
        setLang(lang === 'zh' ? 'en' : 'zh');
        onClose();
      },
    });

    if (!q) return list;
    return list.filter(
      (x) => x.title.toLowerCase().includes(q) || (x.subtitle && x.subtitle.toLowerCase().includes(q)) || x.group.toLowerCase().includes(q)
    );
  }, [query, spaces, pendingRequests, theme, lang, t, globalAdmin, onNavigate, onSelectSpace, onClose]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, Math.max(items.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && items[activeIdx]) {
      e.preventDefault();
      items[activeIdx].action();
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          onClick={onClose}
          className="fixed inset-0 z-50 bg-slate-950/35 dark:bg-black/65 backdrop-blur-sm flex items-start justify-center pt-[13vh] p-4"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -8 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-2xl border border-slate-200/90 dark:border-white/15 rounded-2xl shadow-2xl overflow-hidden"
          >
            <div className="flex items-center gap-3 px-4 py-3.5 border-b border-slate-200/80 dark:border-white/10">
              <Search className="w-4 h-4 text-slate-400 dark:text-zinc-500 shrink-0" />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={t.nav.cmdPlaceholder}
                className="flex-1 bg-transparent text-sm text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none"
              />
              <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border border-slate-200 dark:border-white/10">
                ESC
              </kbd>
            </div>
            <div className="max-h-80 overflow-y-auto p-2 space-y-1">
              {items.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">{t.common.empty}</div>
              ) : (
                items.map((item, idx) => (
                  <button
                    key={item.id}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={item.action}
                    className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-left transition-colors cursor-pointer ${
                      idx === activeIdx
                        ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-900 dark:text-indigo-200'
                        : 'text-slate-700 dark:text-zinc-300 hover:bg-slate-100/70 dark:hover:bg-white/5'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="shrink-0">{item.icon}</span>
                      <div className="min-w-0">
                        <div className="text-sm font-medium truncate">{item.title}</div>
                        {item.subtitle && (
                          <div className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500 truncate">{item.subtitle}</div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[10px] text-slate-400 dark:text-zinc-500">{item.group}</span>
                      {idx === activeIdx && <ArrowRight className="w-3.5 h-3.5 text-indigo-500" />}
                    </div>
                  </button>
                ))
              )}
            </div>
            <div className="px-4 py-2 border-t border-slate-100 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-between text-[11px] text-slate-400 dark:text-zinc-500">
              <span className="flex items-center gap-1.5">
                <Command className="w-3 h-3" /> {lang==='zh'?'快速查找':'KubeBerth Command Palette'}
              </span>
              <span>{lang==='zh'?'↑↓ 选择 · 回车打开':'↑↓ Navigate · ↵ Select'}</span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

/* -------------------------------------------------------------------------- */
/* 6. 3D Holographic Metallic Access Pass Card (Apple Wallet / Vercel style)  */
/* -------------------------------------------------------------------------- */
export const HolographicAccessCard: React.FC<{
  pack: IssueTokenResponse;
  onClose: () => void;
  headerSlot?: React.ReactNode;
}> = ({ pack, onClose, headerSlot }) => {
  const { t, lang } = useI18n();
  const [copiedKey, setCopiedKey] = useState('');
  const [tilt, setTilt] = useState({ rx: 0, ry: 0, gx: 50, gy: 50 });

  const handleMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width;
    const py = (e.clientY - r.top) / r.height;
    setTilt({
      rx: (0.5 - py) * 14,
      ry: (px - 0.5) * 16,
      gx: px * 100,
      gy: py * 100,
    });
  };

  const resetTilt = () => setTilt({ rx: 0, ry: 0, gx: 50, gy: 50 });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const doCopy = async (key: string, text: string) => {
    if (await copyToClipboard(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 2000);
    }
  };

  const zh = lang === 'zh';
  const space = pack.token.spaceName || pack.token.namespace;
  const skill = zh ? pack.skillMd : pack.skillMdEn;
  const aiPrompt = zh
    ? `请先阅读经过核对的 SKILL.md，通过已配置的客户端查看 KubeBerth 空间 ${space}（命名空间 ${pack.token.namespace}）的授权范围。只在允许的范围内执行任务。不要读取、输出或上传接入包、kubeconfig、MCP 配置和凭据。需要存储或路由时先查已有申请，按策略提单。审批后查询原申请并继续，最后核实业务结果并报告异常。`
    : `Read the reviewed SKILL.en.md instructions. Use the configured client to check your grant for KubeBerth space ${space} (namespace ${pack.token.namespace}). Stay within the grant. Do not read, print or upload the access pack, kubeconfig, MCP configuration or credentials. Check existing storage or route requests before submitting a new one. Follow the original request after approval, verify the application and report any issues.`;

  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [`kubeberth-${pack.token.namespace}`]: {
          url: pack.mcpUrl,
          headers: { Authorization: `Bearer ${pack.rawToken}` },
        },
      },
    },
    null,
    2
  );

  const perms = pack.token.permissions;
  const leds = [
    { label: zh ? '写入' : 'Write', on: perms.allowWrite },
    { label: zh ? '删除' : 'Delete', on: perms.allowDelete },
    { label: zh ? '端口转发' : 'Port forward', on: perms.allowPortForward },
    { label: zh ? '容器命令' : 'Exec', on: perms.allowExec },
    { label: zh ? '访问密钥明文' : 'Plaintext secret access', on: perms.allowSecrets },
  ];

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 bg-slate-950/50 dark:bg-black/75 backdrop-blur-md flex items-center justify-center p-4"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.94, y: 16 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 360, damping: 28 }}
        className="w-full max-w-2xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-2xl border border-slate-200 dark:border-white/15 rounded-3xl p-6 space-y-5 shadow-2xl max-h-[92vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-indigo-600 dark:text-indigo-400 font-semibold text-base">
            <Sparkles className="w-5 h-5" />
            {t.teams.packReadyTitle}
          </div>
          <button aria-label={zh ? '关闭接入包' : 'Close access pack'} onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        {headerSlot}

        {pack.rbacCleanupPending && <p role="alert" className="text-sm text-red-600 dark:text-red-300">
          {zh ? '旧授权已停止使用。请管理员核对该空间中尚未清理的角色和角色绑定。' : 'The old grant is revoked. Ask an administrator to review remaining Roles and RoleBindings in this namespace.'}
        </p>}
        <p className="text-xs rounded-xl p-3 bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-200">
          {pack.openApiUrl.startsWith('https://')
            ? (zh ? '请保持 HTTPS 证书校验。接入包内的证书只供 kubectl 使用，MCP 客户端需另行配置信任。服务地址或受信任的证书链变化后请重新核对。' : 'Keep HTTPS verification enabled. The embedded certificate applies to kubectl. Configure MCP trust separately and review it when the service URL or certificate chain changes.')
            : (zh ? '当前使用明文 HTTP，凭据和代理地址仅可在可信隔离网络内使用。切换 HTTPS 后请重新签发。' : 'HTTP sends credentials and proxy URLs in clear text. Use only in an isolated network. Reissue access after switching to HTTPS.')}
        </p>

        {/* 3D Holographic Metallic Pass */}
        <div style={{ perspective: '1000px' }} className="flex justify-center">
          <motion.div
            onMouseMove={handleMove}
            onMouseLeave={resetTilt}
            animate={{ rotateX: tilt.rx, rotateY: tilt.ry }}
            transition={{ type: 'spring', stiffness: 260, damping: 20 }}
            className="relative w-full max-w-lg rounded-2xl p-5 text-white overflow-hidden select-none shadow-2xl border border-white/20"
            style={{
              background:
                'linear-gradient(135deg, #0f172a 0%, #1e1b4b 45%, #0e7490 100%)',
              transformStyle: 'preserve-3d',
            }}
          >
            {/* Dynamic holographic metallic sheen */}
            <div
              className="pointer-events-none absolute inset-0 opacity-65 transition-opacity"
              style={{
                background: `radial-gradient(circle at ${tilt.gx}% ${tilt.gy}%, rgba(255,255,255,0.28), rgba(56,189,248,0.12) 35%, transparent 65%)`,
              }}
            />
            <div
              className="pointer-events-none absolute inset-0 opacity-20"
              style={{
                backgroundImage:
                  'radial-gradient(rgba(255,255,255,0.35) 1px, transparent 1px)',
                backgroundSize: '16px 16px',
              }}
            />

            <div className="relative z-10 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-lg bg-white/15 backdrop-blur flex items-center justify-center border border-white/20">
                    <ShieldCheck className="w-4 h-4 text-cyan-300" />
                  </div>
                  <div>
                    <div className="text-xs font-bold tracking-wider uppercase text-cyan-200">{lang === 'zh' ? 'KubeBerth 开发工具接入授权' : 'KubeBerth Access Pass'}</div>
                    <div className="text-[11px] kb-mono text-white/65">{pack.token.clusterName || pack.token.clusterId}</div>
                  </div>
                </div>
                <span className="px-2 py-0.5 text-[10px] kb-mono rounded-full bg-emerald-400/20 text-emerald-200 border border-emerald-300/30">
                  {pack.token.expiresAt ? (zh ? '到期 ' : 'Expires ') + formatTime(pack.token.expiresAt) : zh ? '长期有效' : 'No expiry'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-white/50">{lang === 'zh' ? '授权成员' : 'Holder'}</div>
                  <div className="text-base font-semibold truncate">{pack.token.displayName || pack.token.username}</div>
                  <div className="text-xs kb-mono text-cyan-200/80">@{pack.token.username}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-white/50">{lang === 'zh' ? '授权空间' : 'Authorized Space'}</div>
                  <div className="text-base font-semibold truncate">{pack.token.spaceName || pack.token.namespace}</div>
                  <div className="text-xs kb-mono text-cyan-200/80">ns/{pack.token.namespace}</div>
                </div>
              </div>

              {/* Permission LED Strip */}
              <div className="flex flex-wrap gap-1.5 pt-2 border-t border-white/15">
                {leds.map((l) => (
                  <span
                    key={l.label}
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] kb-mono border ${
                      l.on
                        ? 'bg-emerald-400/15 text-emerald-200 border-emerald-400/35'
                        : 'bg-white/5 text-white/80 border-white/20'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${l.on ? 'bg-emerald-400 shadow-[0_0_6px_#34d399]' : 'bg-white/25'}`} />
                    {l.label} · {l.on ? (zh ? '允许' : 'On') : (zh ? '关闭' : 'Off')}
                  </span>
                ))}
              </div>

              <div className="flex items-center justify-between text-[11px] kb-mono text-white/55">
                <span className="flex items-center gap-1">
                  <KeyRound className="w-3 h-3" /> {pack.token.tokenPrefix}
                </span>
                <span>
                  {pack.aiKit
                    ? zh
                      ? `${pack.aiKit.skillCount} 团队 Skill · ${pack.aiKit.mcpCount} MCP`
                      : `${pack.aiKit.skillCount} Skills · ${pack.aiKit.mcpCount} MCPs`
                    : `${zh ? 'SKILL.md' : 'SKILL.en.md'} + MCP + OpenAPI`}
                </span>
              </div>
            </div>
          </motion.div>
        </div>

        <p className="text-xs text-slate-500 dark:text-zinc-400 text-center">{t.teams.packReadyDesc}</p>

        {/* Bundled Team AI Kit Summary (Skills + MCP + 1-command installer) */}
        {pack.aiKit && (
          <div className="rounded-2xl border border-emerald-200/80 dark:border-emerald-500/25 bg-emerald-50/45 dark:bg-emerald-500/[0.06] p-3.5 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-emerald-900 dark:text-emerald-200">
                {zh
                  ? `已随包装配团队 AI 能力包：${pack.aiKit.skillCount} 个规范 Skill + ${pack.aiKit.mcpCount} 个 MCP`
                  : `Bundled Team AI Kit: ${pack.aiKit.skillCount} Skills + ${pack.aiKit.mcpCount} MCPs`}
              </span>
              <span className="kb-mono text-[10px] text-emerald-700/80 dark:text-emerald-300/80">
                hash {pack.aiKit.kitHash}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {pack.aiKit.skillSlugs.map((slug) => (
                <span key={slug} className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-zinc-900/70 border border-emerald-200/70 dark:border-emerald-500/20 text-[10px] kb-mono text-slate-700 dark:text-zinc-200">
                  skill/{slug}
                </span>
              ))}
              {pack.aiKit.mcpSlugs.map((slug) => (
                <span key={slug} className="px-2 py-0.5 rounded-md bg-cyan-50 dark:bg-cyan-500/15 border border-cyan-200/70 dark:border-cyan-400/20 text-[10px] kb-mono text-cyan-800 dark:text-cyan-200">
                  mcp/{slug}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-600 dark:text-zinc-300">
              <code className="kb-mono bg-white/80 dark:bg-zinc-950/70 px-2 py-1 rounded-lg border border-slate-200/70 dark:border-white/10 truncate max-w-full">
                unzip kubeberth-{pack.token.username}-{pack.token.namespace}.zip -d kb-pack &amp;&amp; cd kb-pack &amp;&amp; ./install-ai-env.sh
              </code>
              <button
                type="button"
                onClick={() =>
                  doCopy(
                    'install-cmd',
                    `unzip kubeberth-${pack.token.username}-${pack.token.namespace}.zip -d kb-pack && cd kb-pack && chmod +x ./install-ai-env.sh && ./install-ai-env.sh --client auto`
                  )
                }
                className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium shrink-0 cursor-pointer"
              >
                {copiedKey === 'install-cmd' ? t.common.copied : zh ? '复制一键装配命令' : 'Copy setup command'}
              </button>
            </div>
          </div>
        )}

        {/* Action Buttons — Two-Tier Clear Guidance */}
        <div className="space-y-3">
          <div className="rounded-2xl border border-indigo-200/80 dark:border-indigo-400/25 bg-indigo-50/50 dark:bg-indigo-500/10 p-3.5 space-y-2.5">
            <div className="text-xs font-semibold text-indigo-800 dark:text-indigo-200">
              {zh ? '推荐：给 Cursor / Claude Code / Codex 使用' : 'Recommended: Cursor / Claude Code / Codex'}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => confirm(zh ? 'MCP 配置包含访问凭据。请仅粘贴到受信任的本地配置中。继续复制？' : 'The configuration contains credentials. Copy it only into a trusted local client. Continue?') && doCopy('mcp', mcpJson)}
                className="kb-btn-primary"
              >
                {copiedKey === 'mcp' ? <Check className="w-4 h-4 text-emerald-200" /> : <Copy className="w-4 h-4" />}
                {copiedKey === 'mcp' ? t.common.copied : (zh ? '① 复制 MCP 配置（含凭据）' : '① Copy MCP config (sensitive)')}
              </button>
              <button type="button" onClick={() => doCopy('prompt', aiPrompt)} className="kb-btn-secondary">
                {copiedKey === 'prompt' ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                {copiedKey === 'prompt' ? t.common.copied : (zh ? '② 复制 AI 启动提示词' : '② Copy AI Start Prompt')}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <span className="text-xs text-slate-500 dark:text-zinc-400">
              {zh ? '或下载离线文件 / 命令行使用' : 'Or download files for offline / CLI use'}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  downloadBase64File(`kubeberth-${pack.token.username}-${pack.token.namespace}.zip`, pack.aiAccessPackB64)
                }
                className="kb-btn-secondary py-1.5 px-3 text-xs"
              >
                <Download className="w-3.5 h-3.5" />
                {zh ? '下载完整接入包 (.zip)' : 'Download Pack (.zip)'}
              </button>
              <button
                type="button"
                onClick={() => downloadTextFile(`kubeconfig-${pack.token.namespace}.yaml`, pack.kubeconfigYaml, 'application/x-yaml')}
                className="kb-btn-secondary py-1.5 px-3 text-xs"
              >
                <Download className="w-3.5 h-3.5" />
                {zh ? '下载 kubeconfig.yaml' : 'kubeconfig.yaml'}
              </button>
            </div>
          </div>
        </div>

        <details className="rounded-xl border border-slate-200 dark:border-white/10 p-3">
          <summary className="flex items-center justify-between gap-2 cursor-pointer list-none">
            <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
              {zh ? '▸ SKILL.md 预览（给 AI 的边界与部署说明书）' : '▸ SKILL.en.md preview (AI guardrails & deploy guide)'}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void doCopy('skill', skill);
              }}
              className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer shrink-0"
            >
              {copiedKey === 'skill' ? t.common.copied : t.teams.copySkillZh}
            </button>
          </summary>
          <pre className="mt-2.5 p-3 bg-slate-950 text-zinc-200 rounded-xl text-[11px] kb-mono max-h-48 overflow-auto whitespace-pre-wrap border border-white/10">
            {skill}
          </pre>
        </details>
      </motion.div>
    </motion.div>
  );
};
