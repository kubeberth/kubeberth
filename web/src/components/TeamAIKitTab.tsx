import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FolderTree,
  Globe,
  KeyRound,
  Layers,
  Link2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  AIMCPServer,
  AISkill,
  api,
  EnvKeySpec,
  IssueTokenResponse,
  Team,
  TeamAIKitDetail,
  TeamAIKitPreview,
} from '../api';
import { useI18n } from '../i18n';
import { copyToClipboard, downloadBase64File, downloadTextFile, formatTime } from '../utils';

export interface SanitizedMcpTemplate {
  includeBuiltinMcp: boolean;
  servers: Record<string, Record<string, any>>;
  externalSlugs: string[];
  requiredEnvVars: string[];
  blockedBuiltinCredentialLeak: boolean;
  templateJson: string;
}

export interface AccessPackMcpBundle extends SanitizedMcpTemplate {
  hasBuiltinCredential: boolean;
  totalMcpCount: number;
  resolvedJson: string;
}

const BUILTIN_TOKEN_REF_RE = /\$\{\s*KB_TOKEN\s*\}|\$KB_TOKEN\b/gi;
const ENV_PLACEHOLDER_RE = /\$\{\s*([A-Z][A-Z0-9_]{1,63})\s*\}/g;

function externalTokenPlaceholder(slug: string): string {
  const safe = slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `\${EXTERNAL_${safe || 'MCP'}_TOKEN}`;
}

function sanitizeExternalValue(
  val: unknown,
  rawToken: string,
  replacement: string,
  state: { blocked: boolean; envVars: Set<string> }
): any {
  if (typeof val === 'string') {
    let next = val;
    if (rawToken && next.includes(rawToken)) {
      next = next.split(rawToken).join(replacement);
      state.blocked = true;
    }
    if (/\$\{\s*KB_TOKEN\s*\}|\$KB_TOKEN\b/i.test(next)) {
      next = next.replace(BUILTIN_TOKEN_REF_RE, replacement);
      state.blocked = true;
    }
    for (const match of next.matchAll(ENV_PLACEHOLDER_RE)) {
      const varName = match[1]?.trim();
      if (varName && varName.toUpperCase() !== 'KB_TOKEN' && varName.toUpperCase() !== 'KB_BASE_URL') {
        state.envVars.add(varName);
      }
    }
    return next;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeExternalValue(item, rawToken, replacement, state));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = sanitizeExternalValue(v, rawToken, replacement, state);
    }
    return out;
  }
  return val;
}

export function sanitizeMcpTemplateJson(
  rawTemplateJson: string | undefined,
  includeBuiltinOverride?: boolean,
  fallbackMcpUrl?: string,
  forbiddenRawToken = '',
  allowedMcpSlugs?: string[]
): SanitizedMcpTemplate {
  let rawServers: Record<string, any> = {};
  let parsedOk = false;
  if (rawTemplateJson && rawTemplateJson.trim()) {
    try {
      const parsed = JSON.parse(rawTemplateJson);
      if (parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        rawServers = parsed.mcpServers as Record<string, any>;
        parsedOk = true;
      }
    } catch {
      parsedOk = false;
    }
  }

  const includeBuiltinMcp =
    typeof includeBuiltinOverride === 'boolean'
      ? includeBuiltinOverride
      : parsedOk
        ? Object.prototype.hasOwnProperty.call(rawServers, 'kubeberth')
        : true;

  const servers: Record<string, Record<string, any>> = {};
  if (includeBuiltinMcp) {
    const rawBuiltin = rawServers.kubeberth && typeof rawServers.kubeberth === 'object' ? rawServers.kubeberth : null;
    const builtinUrl =
      (fallbackMcpUrl || '').trim() ||
      (typeof rawBuiltin?.url === 'string' && rawBuiltin.url.trim() ? rawBuiltin.url.trim() : '${KB_BASE_URL}/mcp');
    servers.kubeberth = {
      type: 'http',
      url: builtinUrl,
      headers: {
        Authorization: 'Bearer ${KB_TOKEN}',
      },
      _meta:
        rawBuiltin?._meta && typeof rawBuiltin._meta === 'object'
          ? { ...rawBuiltin._meta, managedBy: 'kubeberth' }
          : {
              managedBy: 'kubeberth',
              note: 'KubeBerth built-in governed MCP (scoped to space RBAC & guardrails)',
            },
    };
  }

  const allowSet = Array.isArray(allowedMcpSlugs) ? new Set(allowedMcpSlugs.filter((s) => s !== 'kubeberth')) : null;
  const state = { blocked: false, envVars: new Set<string>() };
  const externalSlugs: string[] = [];

  for (const [slug, rawEntry] of Object.entries(rawServers)) {
    if (slug === 'kubeberth' || !rawEntry || typeof rawEntry !== 'object') continue;
    if (allowSet && !allowSet.has(slug)) continue;
    const replacement = externalTokenPlaceholder(slug);
    const cleaned = sanitizeExternalValue(rawEntry, forbiddenRawToken, replacement, state) as Record<string, any>;
    cleaned._meta =
      cleaned._meta && typeof cleaned._meta === 'object'
        ? { ...cleaned._meta, managedBy: 'external' }
        : {
            managedBy: 'external',
            name: slug,
            note: 'External MCP cataloged by team; authentication and permissions are enforced by the target MCP server.',
          };
    servers[slug] = cleaned;
    externalSlugs.push(slug);
  }

  return {
    includeBuiltinMcp,
    servers,
    externalSlugs,
    requiredEnvVars: Array.from(state.envVars),
    blockedBuiltinCredentialLeak: state.blocked,
    templateJson: JSON.stringify({ mcpServers: servers }, null, 2),
  };
}

export function buildAccessPackMcpBundle(
  pack: Pick<IssueTokenResponse, 'rawToken' | 'mcpUrl' | 'aiKit' | 'mcpTemplateJson'>
): AccessPackMcpBundle {
  const builtinUrl = (pack.mcpUrl || '').trim();
  const rawToken = (pack.rawToken || '').trim();
  const sanitized = sanitizeMcpTemplateJson(
    pack.mcpTemplateJson,
    pack.aiKit?.includeBuiltinMcp,
    builtinUrl,
    rawToken,
    pack.aiKit?.mcpSlugs
  );

  const resolvedServers: Record<string, Record<string, any>> = {};
  const hasBuiltinCredential = Boolean(sanitized.includeBuiltinMcp && builtinUrl && rawToken);

  if (sanitized.includeBuiltinMcp) {
    const tplBuiltin = sanitized.servers.kubeberth;
    // Security invariant: rawToken is ONLY ever bound to the platform's own pack.mcpUrl, never to any external server or untrusted template URL.
    resolvedServers.kubeberth = {
      ...tplBuiltin,
      type: 'http',
      url: builtinUrl || tplBuiltin?.url || '${KB_BASE_URL}/mcp',
      headers: {
        Authorization: hasBuiltinCredential ? `Bearer ${rawToken}` : 'Bearer ${KB_TOKEN}',
      },
    };
  }

  for (const slug of sanitized.externalSlugs) {
    // External entries are deep-cloned from the credential-free sanitized template; built-in rawToken can NEVER enter here.
    resolvedServers[slug] = JSON.parse(JSON.stringify(sanitized.servers[slug]));
  }

  return {
    ...sanitized,
    hasBuiltinCredential,
    totalMcpCount: Object.keys(sanitized.servers).length,
    resolvedJson: JSON.stringify({ mcpServers: resolvedServers }, null, 2),
  };
}

export const AccessPackIssuedModal: React.FC<{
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

  const doCopy = async (key: string, val: string) => {
    if (await copyToClipboard(val)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 2000);
    }
  };

  const zh = lang === 'zh';
  const space = pack.token.spaceName || pack.token.namespace;
  const skill = zh ? pack.skillMd : pack.skillMdEn;
  const mcpBundle = useMemo(() => buildAccessPackMcpBundle(pack), [pack]);
  const aiPrompt = zh
    ? `请先阅读经过核对的 SKILL.md，通过已配置的客户端查看 KubeBerth 空间 ${space}（命名空间 ${pack.token.namespace}）的授权范围。只在允许的范围内执行任务。不要读取、输出或上传接入包、kubeconfig、MCP 配置和凭据。需要存储或路由时先查已有申请，按策略提单。审批后查询原申请并继续，最后核实业务结果并报告异常。`
    : `Read the reviewed SKILL.en.md instructions. Use the configured client to check your grant for KubeBerth space ${space} (namespace ${pack.token.namespace}). Stay within the grant. Do not read, print or upload the access pack, kubeconfig, MCP configuration or credentials. Check existing storage or route requests before submitting a new one. Follow the original request after approval, verify the application and report any issues.`;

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
          <button
            type="button"
            aria-label={zh ? '关闭接入包' : 'Close access pack'}
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {headerSlot}

        {pack.rbacCleanupPending && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-300">
            {zh
              ? '旧授权已停止使用。请管理员核对该空间中尚未清理的角色和角色绑定。'
              : 'The old grant is revoked. Ask an administrator to review remaining Roles and RoleBindings in this namespace.'}
          </p>
        )}

        <p className="text-xs rounded-xl p-3 bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-200">
          {(pack.openApiUrl || '').startsWith('https://')
            ? zh
              ? '请保持 HTTPS 证书校验。接入包内的证书只供 kubectl 使用，MCP 客户端需另行配置信任。服务地址或受信任的证书链变化后请重新核对。'
              : 'Keep HTTPS verification enabled. The embedded certificate applies to kubectl. Configure MCP trust separately and review it when the service URL or certificate chain changes.'
            : zh
              ? '当前使用明文 HTTP，凭据和代理地址仅可在可信隔离网络内使用。切换 HTTPS 后请重新签发。'
              : 'HTTP sends credentials and proxy URLs in clear text. Use only in an isolated network. Reissue access after switching to HTTPS.'}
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
              background: 'linear-gradient(135deg, #0f172a 0%, #1e1b4b 45%, #0e7490 100%)',
              transformStyle: 'preserve-3d',
            }}
          >
            <div
              className="pointer-events-none absolute inset-0 opacity-65 transition-opacity"
              style={{
                background: `radial-gradient(circle at ${tilt.gx}% ${tilt.gy}%, rgba(255,255,255,0.28), rgba(56,189,248,0.12) 35%, transparent 65%)`,
              }}
            />
            <div
              className="pointer-events-none absolute inset-0 opacity-20"
              style={{
                backgroundImage: 'radial-gradient(rgba(255,255,255,0.35) 1px, transparent 1px)',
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
                    <div className="text-xs font-bold tracking-wider uppercase text-cyan-200">
                      {zh ? 'KubeBerth 开发工具接入授权' : 'KubeBerth Access Pass'}
                    </div>
                    <div className="text-[11px] kb-mono text-white/65">{pack.token.clusterName || pack.token.clusterId}</div>
                  </div>
                </div>
                <span className="px-2 py-0.5 text-[10px] kb-mono rounded-full bg-emerald-400/20 text-emerald-200 border border-emerald-300/30">
                  {pack.token.expiresAt ? (zh ? '到期 ' : 'Expires ') + formatTime(pack.token.expiresAt) : zh ? '长期有效' : 'No expiry'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-white/50">{zh ? '授权成员' : 'Holder'}</div>
                  <div className="text-base font-semibold truncate">{pack.token.displayName || pack.token.username}</div>
                  <div className="text-xs kb-mono text-cyan-200/80">@{pack.token.username}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-white/50">{zh ? '授权空间' : 'Authorized Space'}</div>
                  <div className="text-base font-semibold truncate">{pack.token.spaceName || pack.token.namespace}</div>
                  <div className="text-xs kb-mono text-cyan-200/80">ns/{pack.token.namespace}</div>
                </div>
              </div>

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
                      ? `${pack.aiKit.skillCount} 团队 Skill · ${mcpBundle.totalMcpCount} MCP`
                      : `${pack.aiKit.skillCount} Skills · ${mcpBundle.totalMcpCount} MCPs`
                    : `${zh ? 'SKILL.md' : 'SKILL.en.md'} + MCP + OpenAPI`}
                </span>
              </div>
            </div>
          </motion.div>
        </div>

        <p className="text-xs text-slate-500 dark:text-zinc-400 text-center">{t.teams.packReadyDesc}</p>

        {/* Bundled Team AI Kit Summary */}
        {pack.aiKit && (
          <div className="rounded-2xl border border-emerald-200/80 dark:border-emerald-500/25 bg-emerald-50/45 dark:bg-emerald-500/[0.06] p-3.5 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-emerald-900 dark:text-emerald-200">
                {zh
                  ? `已随包装配团队 AI 能力包：${pack.aiKit.skillCount} 个规范 Skill + ${mcpBundle.totalMcpCount} 个 MCP`
                  : `Bundled Team AI Kit: ${pack.aiKit.skillCount} Skills + ${mcpBundle.totalMcpCount} MCPs`}
              </span>
              <span className="kb-mono text-[10px] text-emerald-700/80 dark:text-emerald-300/80">
                hash {pack.aiKit.kitHash}
              </span>
            </div>
            {(pack.aiKit.skillSlugs.length > 0 || mcpBundle.includeBuiltinMcp || mcpBundle.externalSlugs.length > 0) ? (
              <div className="flex flex-wrap gap-1.5">
                {pack.aiKit.skillSlugs.map((slug) => (
                  <span
                    key={slug}
                    className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-zinc-900/70 border border-emerald-200/70 dark:border-emerald-500/20 text-[10px] kb-mono text-slate-700 dark:text-zinc-200"
                  >
                    skill/{slug}
                  </span>
                ))}
                {mcpBundle.includeBuiltinMcp && (
                  <span className="px-2 py-0.5 rounded-md bg-cyan-50 dark:bg-cyan-500/15 border border-cyan-200/70 dark:border-cyan-400/20 text-[10px] kb-mono text-cyan-800 dark:text-cyan-200">
                    mcp/kubeberth
                  </span>
                )}
                {mcpBundle.externalSlugs.map((slug) => (
                  <span
                    key={slug}
                    className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 border border-slate-200/80 dark:border-white/10 text-[10px] kb-mono text-slate-700 dark:text-zinc-200"
                  >
                    mcp/{slug}
                  </span>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-slate-600 dark:text-zinc-300">
                {zh
                  ? '当前团队为零配置状态（0 规范 Skill · 内置与外部 MCP 均未启用），接入包仅包含空间 kubeconfig.yaml 与运行时 SKILL.md。'
                  : 'Zero-config team bundle (0 team Skills · 0 MCPs enabled); pack includes space kubeconfig.yaml and runtime SKILL.en.md only.'}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-600 dark:text-zinc-300">
              <code className="kb-mono bg-white/80 dark:bg-zinc-950/70 px-2 py-1 rounded-lg border border-slate-200/70 dark:border-white/10 truncate max-w-full">
                unzip kubeberth-{pack.token.username}-{pack.token.namespace}.zip -d kb-pack &amp;&amp; cd kb-pack &amp;&amp; ./install-ai-env.sh
              </code>
              <button
                type="button"
                onClick={() =>
                  void doCopy(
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

        {/* MCP Copy & Download Section — Strictly Aligned with Downloaded ZIP & Team Switches */}
        <div className="space-y-3">
          <div className="rounded-2xl border border-indigo-200/80 dark:border-indigo-400/25 bg-indigo-50/50 dark:bg-indigo-500/10 p-3.5 space-y-2.5">
            <div className="text-xs font-semibold text-indigo-800 dark:text-indigo-200">
              {zh ? '推荐：给 Cursor / Claude Code / Codex 使用' : 'Recommended: Cursor / Claude Code / Codex'}
            </div>

            {mcpBundle.blockedBuiltinCredentialLeak && (
              <div className="rounded-xl bg-amber-50 dark:bg-amber-500/15 border border-amber-200/80 dark:border-amber-400/30 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  {zh
                    ? '安全隔离保护：检测到外部 MCP 模板曾引用内置变量，已自动替换为独立外部环境变量占位，严禁向外部服务传播平台内置凭据。'
                    : 'Credential isolation active: stripped built-in token reference from external MCP entry so built-in credentials never propagate to external services.'}
                </span>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              {mcpBundle.totalMcpCount > 0 && mcpBundle.hasBuiltinCredential ? (
                <button
                  type="button"
                  onClick={() =>
                    confirm(
                      zh
                        ? '内置 KubeBerth MCP 配置包含当前空间访问凭据（外部 MCP 仅保留环境变量占位，不会注入内置凭据）。请仅粘贴到受信任的本机客户端。继续复制？'
                        : 'Built-in KubeBerth MCP carries your space credential (external MCPs keep env placeholders only). Copy only into a trusted local client. Continue?'
                    ) && void doCopy('mcp', mcpBundle.resolvedJson)
                  }
                  className="kb-btn-primary"
                >
                  {copiedKey === 'mcp' ? <Check className="w-4 h-4 text-emerald-200" /> : <Copy className="w-4 h-4" />}
                  {copiedKey === 'mcp'
                    ? t.common.copied
                    : mcpBundle.externalSlugs.length > 0
                      ? zh
                        ? '① 复制完整 MCP 配置（仅内置项含凭据）'
                        : '① Copy full MCP config (built-in cred only)'
                      : zh
                        ? '① 复制 MCP 配置（含内置凭据）'
                        : '① Copy MCP config (sensitive)'}
                </button>
              ) : mcpBundle.externalSlugs.length > 0 ? (
                <button
                  type="button"
                  onClick={() => void doCopy('mcp-ext-only', mcpBundle.templateJson)}
                  className="kb-btn-primary"
                >
                  {copiedKey === 'mcp-ext-only' ? <Check className="w-4 h-4 text-emerald-200" /> : <Copy className="w-4 h-4" />}
                  {copiedKey === 'mcp-ext-only'
                    ? t.common.copied
                    : zh
                      ? '① 复制团队外部 MCP 模板（不含内置 MCP）'
                      : '① Copy external MCP template (built-in off)'}
                </button>
              ) : null}

              <button type="button" onClick={() => void doCopy('prompt', aiPrompt)} className="kb-btn-secondary">
                {copiedKey === 'prompt' ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                {copiedKey === 'prompt'
                  ? t.common.copied
                  : mcpBundle.totalMcpCount > 0
                    ? zh
                      ? '② 复制 AI 启动提示词'
                      : '② Copy AI Start Prompt'
                    : zh
                      ? '复制 AI 启动提示词'
                      : 'Copy AI Start Prompt'}
              </button>

              {mcpBundle.includeBuiltinMcp && (
                <button
                  type="button"
                  onClick={() => void doCopy('mcp-tpl-clean', mcpBundle.templateJson)}
                  className="kb-btn-secondary text-xs"
                >
                  {copiedKey === 'mcp-tpl-clean' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <FileCode2 className="w-3.5 h-3.5" />}
                  {copiedKey === 'mcp-tpl-clean'
                    ? t.common.copied
                    : zh
                      ? '复制零明文 MCP 模板'
                      : 'Copy credential-free template'}
                </button>
              )}
            </div>

            <p className="text-[11px] text-slate-600 dark:text-zinc-300 leading-relaxed">
              {mcpBundle.totalMcpCount === 0
                ? zh
                  ? '当前团队已关闭内置 KubeBerth MCP 且未绑定任何外部 MCP（与下载包内 mcp/mcp.template.json 一致，无 MCP 服务项）。请使用下方下载的完整接入包 (.zip) 或 kubeconfig.yaml 配合 SKILL.md 访问空间。'
                  : 'Built-in KubeBerth MCP is disabled for this team and no external MCPs are bound (matches mcp/mcp.template.json). Download the ZIP pack or kubeconfig.yaml + SKILL.en.md below.'
                : mcpBundle.includeBuiltinMcp && mcpBundle.externalSlugs.length > 0
                  ? zh
                    ? `复制内容与包内 mcp/mcp.template.json 服务清单一致（含内置 kubeberth 与外部 ${mcpBundle.externalSlugs.join('、')}）。内置凭据仅注入平台受控 /mcp 端点；外部服务保持环境变量占位${mcpBundle.requiredEnvVars.length > 0 ? `（${mcpBundle.requiredEnvVars.map((v) => `\${${v}}`).join('、')}）` : ''}，绝不向外部传播内置凭据。`
                    : `Matches mcp/mcp.template.json (built-in kubeberth + external ${mcpBundle.externalSlugs.join(', ')}). Built-in credential applies solely to KubeBerth /mcp; external servers keep env placeholders.`
                  : mcpBundle.includeBuiltinMcp
                    ? zh
                      ? '当前团队已启用内置 KubeBerth MCP（未绑定外部 MCP），复制结构与下载包内 mcp/mcp.template.json 一致。若配合 install-ai-env.sh 使用，可复制零明文 MCP 模板。'
                      : 'Built-in KubeBerth MCP is enabled (no external MCPs bound), matching mcp/mcp.template.json inside the ZIP pack.'
                    : zh
                      ? `当前团队已关闭内置 KubeBerth MCP 随包下发；上方仅复制团队绑定的外部 MCP 占位模板（${mcpBundle.externalSlugs.join('、')}），不含平台内置凭据。空间访问凭据请通过下方「下载完整接入包 (.zip)」或「下载 kubeconfig.yaml」安全获取。`
                      : `Built-in KubeBerth MCP is disabled for this team. Copies external MCP templates (${mcpBundle.externalSlugs.join(', ')}) only without built-in credentials; download the ZIP pack or kubeconfig.yaml below for cluster access.`}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <span className="text-xs text-slate-500 dark:text-zinc-400">
              {zh ? '或下载离线完整包 / 独立凭据文件' : 'Or download full bundle / standalone kubeconfig'}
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
                onClick={() =>
                  downloadTextFile(`kubeconfig-${pack.token.namespace}.yaml`, pack.kubeconfigYaml, 'application/x-yaml')
                }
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
              {zh
                ? '▸ mcp/mcp.template.json 预览（零明文凭据 · 与下载包内一致）'
                : '▸ mcp/mcp.template.json preview (credential-free · matches ZIP)'}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void doCopy('mcp-tpl-preview', mcpBundle.templateJson);
              }}
              className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer shrink-0"
            >
              {copiedKey === 'mcp-tpl-preview' ? t.common.copied : zh ? '复制模板' : 'Copy template'}
            </button>
          </summary>
          <pre className="mt-2.5 p-3 bg-slate-950 text-zinc-200 rounded-xl text-[11px] kb-mono max-h-48 overflow-auto whitespace-pre-wrap border border-white/10">
            {mcpBundle.templateJson}
          </pre>
        </details>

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

interface Props {
  teams: Team[];
  managedTeamIds: string[];
  isGlobalAdmin: boolean;
  initialTeamId?: string;
  hideTeamSelector?: boolean;
  onKitChanged?: () => void;
}

const CATEGORIES = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'container', zh: '容器与构建', en: 'Container & Build' },
  { id: 'k8s', zh: 'K8s 与稳定性', en: 'K8s & Reliability' },
  { id: 'backend', zh: '后端规范', en: 'Backend' },
  { id: 'frontend', zh: '前端工程', en: 'Frontend' },
  { id: 'security', zh: '安全与数据', en: 'Security & Data' },
  { id: 'custom', zh: '团队自定义', en: 'Custom' },
] as const;

export const TeamAIKitTab: React.FC<Props> = ({
  teams,
  managedTeamIds,
  isGlobalAdmin,
  initialTeamId,
  hideTeamSelector = false,
  onKitChanged,
}) => {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const text = (cn: string, en: string) => (zh ? cn : en);

  const manageableTeams = useMemo(
    () => (isGlobalAdmin ? teams : teams.filter((tm) => managedTeamIds.includes(tm.id))),
    [teams, managedTeamIds, isGlobalAdmin]
  );

  const [selectedTeamId, setSelectedTeamId] = useState<string>(() => {
    if (initialTeamId && teams.some((tm) => tm.id === initialTeamId)) return initialTeamId;
    return manageableTeams[0]?.id || teams[0]?.id || '';
  });

  const lastInitialTeamRef = React.useRef<string | undefined>(initialTeamId);
  useEffect(() => {
    if (initialTeamId && initialTeamId !== lastInitialTeamRef.current && teams.some((tm) => tm.id === initialTeamId)) {
      lastInitialTeamRef.current = initialTeamId;
      setSelectedTeamId(initialTeamId);
      return;
    }
    if ((!selectedTeamId || !teams.some((tm) => tm.id === selectedTeamId)) && (manageableTeams[0]?.id || teams[0]?.id)) {
      const next = (initialTeamId && teams.some((tm) => tm.id === initialTeamId))
        ? initialTeamId
        : (manageableTeams[0]?.id || teams[0]?.id || '');
      lastInitialTeamRef.current = initialTeamId;
      setSelectedTeamId(next);
    }
  }, [initialTeamId, teams, manageableTeams, selectedTeamId]);

  const [subTab, setSubTab] = useState<'skills' | 'mcps'>('skills');
  const [catFilter, setCatFilter] = useState<string>('all');
  const [query, setQuery] = useState('');

  const [skills, setSkills] = useState<AISkill[]>([]);
  const [mcps, setMcps] = useState<AIMCPServer[]>([]);
  const [kit, setKit] = useState<TeamAIKitDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; msg: string } | null>(null);

  // Preview modals
  const [inspectSkill, setInspectSkill] = useState<AISkill | null>(null);
  const [packPreview, setPackPreview] = useState<TeamAIKitPreview | null>(null);
  const [copiedKey, setCopiedKey] = useState('');

  // Custom instructions modal
  const [showInstrModal, setShowInstrModal] = useState(false);
  const [instrDraft, setInstrDraft] = useState('');

  // Create / Edit Skill modal
  const [showSkillModal, setShowSkillModal] = useState(false);
  const [editSkillId, setEditSkillId] = useState<string | null>(null);
  const [skillForm, setSkillForm] = useState({
    slug: '',
    name: '',
    description: '',
    category: 'custom',
    version: '1.0.0',
    scope: 'team' as 'global' | 'team',
    teamId: '',
    sourceType: 'manual' as 'manual' | 'url',
    sourceUrl: '',
    tags: '',
    content: '',
  });
  const [importUrl, setImportUrl] = useState('');
  const [importing, setImporting] = useState(false);
  const [modalErr, setModalErr] = useState('');

  // Create / Edit MCP modal
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [editMcpId, setEditMcpId] = useState<string | null>(null);
  const [mcpForm, setMcpForm] = useState<{
    slug: string;
    name: string;
    description: string;
    scope: 'global' | 'team';
    teamId: string;
    transport: 'http' | 'sse' | 'stdio';
    url: string;
    command: string;
    argsText: string;
    authMode: 'none' | 'kubeberth_token' | 'env_bearer' | 'env_headers';
    envKeys: EnvKeySpec[];
    headersText: string;
  }>({
    slug: '',
    name: '',
    description: '',
    scope: 'team',
    teamId: '',
    transport: 'http',
    url: '',
    command: '',
    argsText: '',
    authMode: 'env_bearer',
    envKeys: [],
    headersText: '',
  });

  const activeTeam = teams.find((tm) => tm.id === selectedTeamId);
  const canEditSelectedTeam = Boolean(
    activeTeam && (isGlobalAdmin || managedTeamIds.includes(activeTeam.id))
  );

  const teamLabel = (tm?: Team | null) => {
    if (!tm) return '—';
    if (zh && (tm.name === 'Default Team' || tm.id === 'default')) return '默认团队';
    if (!zh && (tm.name === '默认团队' || tm.id === 'default')) return 'Default Team';
    return tm.name || tm.id;
  };

  const loadAll = async (tid = selectedTeamId) => {
    if (!tid) {
      setLoading(false);
      setLoadError(null);
      setKit(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setKit(null);
    setPackPreview(null);
    try {
      const [skRes, mcpRes, kitRes] = await Promise.all([
        api.listAISkills(),
        api.listAIMCPServers(),
        api.getTeamAIKit(tid),
      ]);
      setSkills(skRes.items || []);
      setMcps(mcpRes.items || []);
      setKit(kitRes);
    } catch (e: any) {
      setSkills([]);
      setMcps([]);
      setKit(null);
      setLoadError(e?.message || text('加载团队 AI 能力包配置失败', 'Failed to load team AI Kit'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll(selectedTeamId);
  }, [selectedTeamId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (packPreview) setPackPreview(null);
      else if (inspectSkill) setInspectSkill(null);
      else if (showInstrModal) setShowInstrModal(false);
      else if (showSkillModal) setShowSkillModal(false);
      else if (showMcpModal) setShowMcpModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [packPreview, inspectSkill, showInstrModal, showSkillModal, showMcpModal]);

  const boundSkillSet = useMemo(() => new Set(kit?.skillIds || []), [kit]);
  const boundMcpSet = useMemo(() => new Set(kit?.mcpIds || []), [kit]);

  const persistKit = async (next: {
    skillIds: string[];
    mcpIds: string[];
    includeBuiltinMcp: boolean;
    customInstructions?: string;
  }, successText: string) => {
    if (!selectedTeamId || !canEditSelectedTeam) return;
    setSaving(true);
    setBanner(null);
    try {
      const updated = await api.saveTeamAIKit(selectedTeamId, next);
      setKit(updated);
      setBanner({ ok: true, msg: successText });
      onKitChanged?.();
    } catch (e: any) {
      setBanner({ ok: false, msg: e?.message || text('保存团队装配失败', 'Failed to save team AI kit') });
    } finally {
      setSaving(false);
    }
  };

  const toggleSkillBinding = (sk: AISkill) => {
    if (!kit || !canEditSelectedTeam) return;
    const exists = boundSkillSet.has(sk.id);
    const nextSkillIds = exists
      ? kit.skillIds.filter((id) => id !== sk.id)
      : [...kit.skillIds, sk.id];
    void persistKit(
      {
        skillIds: nextSkillIds,
        mcpIds: kit.mcpIds,
        includeBuiltinMcp: kit.includeBuiltinMcp,
        customInstructions: kit.customInstructions,
      },
      exists
        ? text(`已从「${teamLabel(activeTeam)}」随包移除 ${sk.name}`, `Removed ${sk.name} from bundle`)
        : text(`已将 ${sk.name} 加入「${teamLabel(activeTeam)}」随包下发`, `Added ${sk.name} to team bundle`)
    );
  };

  const toggleMcpBinding = (srv: AIMCPServer) => {
    if (!kit || !canEditSelectedTeam) return;
    const exists = boundMcpSet.has(srv.id);
    const nextMcpIds = exists
      ? kit.mcpIds.filter((id) => id !== srv.id)
      : [...kit.mcpIds, srv.id];
    void persistKit(
      {
        skillIds: kit.skillIds,
        mcpIds: nextMcpIds,
        includeBuiltinMcp: kit.includeBuiltinMcp,
        customInstructions: kit.customInstructions,
      },
      exists
        ? text(`已从随包移除 MCP ${srv.name}`, `Removed MCP ${srv.name} from bundle`)
        : text(`已将 MCP ${srv.name} 加入随包下发`, `Added MCP ${srv.name} to team bundle`)
    );
  };

  const toggleBuiltinMcp = () => {
    if (!kit || !canEditSelectedTeam) return;
    const next = !kit.includeBuiltinMcp;
    void persistKit(
      {
        skillIds: kit.skillIds,
        mcpIds: kit.mcpIds,
        includeBuiltinMcp: next,
        customInstructions: kit.customInstructions,
      },
      next
        ? text('已开启内置 KubeBerth 受控 MCP 随包下发', 'Enabled built-in KubeBerth MCP in bundle')
        : text('已关闭内置 KubeBerth MCP 随包下发', 'Disabled built-in KubeBerth MCP in bundle')
    );
  };

  const openCreateSkill = (cloneFrom?: AISkill) => {
    setModalErr('');
    setImportUrl('');
    setEditSkillId(null);
    setSkillForm({
      slug: cloneFrom ? `${cloneFrom.slug}-team` : '',
      name: cloneFrom ? `${cloneFrom.name}${zh ? '（团队版）' : ' (Team)'}` : '',
      description: cloneFrom?.description || '',
      category: cloneFrom?.category || 'custom',
      version: '1.0.0',
      scope: isGlobalAdmin && !cloneFrom ? 'global' : 'team',
      teamId: selectedTeamId,
      sourceType: 'manual',
      sourceUrl: '',
      tags: (cloneFrom?.tags || []).join(', '),
      content:
        cloneFrom?.content ||
        `---\nname: my-team-skill\ndescription: Concise description of when AI should apply this skill.\n---\n\n# 规范标题\n\n1. 编写明确、可执行的规则条款。\n`,
    });
    setShowSkillModal(true);
  };

  const openEditSkill = (sk: AISkill) => {
    setModalErr('');
    setImportUrl('');
    setEditSkillId(sk.id);
    setSkillForm({
      slug: sk.slug,
      name: sk.name,
      description: sk.description,
      category: sk.category,
      version: sk.version,
      scope: sk.scope === 'global' ? 'global' : 'team',
      teamId: sk.teamId || selectedTeamId,
      sourceType: sk.sourceType === 'url' ? 'url' : 'manual',
      sourceUrl: sk.sourceUrl || '',
      tags: (sk.tags || []).join(', '),
      content: sk.content,
    });
    setShowSkillModal(true);
  };

  const handleImportSkillFromURL = async () => {
    if (!importUrl.trim()) return;
    setImporting(true);
    setModalErr('');
    try {
      const res = await api.importAISkillURL(importUrl.trim());
      setSkillForm((f) => ({
        ...f,
        slug: res.slug || f.slug,
        name: res.name || f.name,
        description: res.description || f.description,
        content: res.content,
        sourceType: 'url',
        sourceUrl: res.url,
      }));
    } catch (e: any) {
      setModalErr(e?.message || text('远程拉取 Skill 失败', 'Failed to fetch skill URL'));
    } finally {
      setImporting(false);
    }
  };

  const handleUploadMdFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const raw = await file.text();
    const baseName = file.name.replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    setSkillForm((f) => ({
      ...f,
      slug: f.slug || (baseName === 'skill' ? '' : baseName),
      content: raw,
    }));
  };

  const handleSubmitSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setModalErr('');
    try {
      const tags = skillForm.tags
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (editSkillId) {
        await api.updateAISkill(editSkillId, {
          name: skillForm.name,
          description: skillForm.description,
          category: skillForm.category,
          version: skillForm.version,
          content: skillForm.content,
          tags,
        });
        setBanner({ ok: true, msg: text('Skill 已更新', 'Skill updated') });
      } else {
        const created = await api.createAISkill({
          slug: skillForm.slug,
          name: skillForm.name,
          description: skillForm.description,
          category: skillForm.category,
          version: skillForm.version,
          scope: skillForm.scope,
          teamId: skillForm.scope === 'team' ? skillForm.teamId || selectedTeamId : undefined,
          sourceType: skillForm.sourceType,
          sourceUrl: skillForm.sourceUrl || undefined,
          content: skillForm.content,
          tags,
        });
        // Auto-bind newly created team skill for smoother UX
        if (kit && canEditSelectedTeam && (!created.teamId || created.teamId === selectedTeamId)) {
          await api.saveTeamAIKit(selectedTeamId, {
            skillIds: Array.from(new Set([...kit.skillIds, created.id])),
            mcpIds: kit.mcpIds,
            includeBuiltinMcp: kit.includeBuiltinMcp,
            customInstructions: kit.customInstructions,
          });
          onKitChanged?.();
        }
        setBanner({ ok: true, msg: text(`已创建 Skill「${created.name}」并自动绑定到当前团队`, `Created skill ${created.name}`) });
      }
      setShowSkillModal(false);
      await loadAll();
    } catch (err: any) {
      setModalErr(err?.message || text('保存 Skill 失败', 'Failed to save skill'));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSkill = async (sk: AISkill) => {
    if (!confirm(text(`确认删除 Skill「${sk.name}」？`, `Delete skill "${sk.name}"?`))) return;
    try {
      await api.deleteAISkill(sk.id);
      setBanner({ ok: true, msg: text(`已删除 Skill「${sk.name}」`, `Deleted skill ${sk.name}`) });
      await loadAll();
      onKitChanged?.();
    } catch (err: any) {
      setBanner({ ok: false, msg: err?.message || text('删除失败', 'Delete failed') });
    }
  };

  const openCreateMcp = () => {
    setModalErr('');
    setEditMcpId(null);
    setMcpForm({
      slug: '',
      name: '',
      description: '',
      scope: isGlobalAdmin ? 'global' : 'team',
      teamId: selectedTeamId,
      transport: 'http',
      url: '',
      command: '',
      argsText: '',
      authMode: 'env_bearer',
      envKeys: [{ name: 'MCP_API_TOKEN', description: text('在目标平台申请的个人只读 Token', 'Personal read-only token from target service'), required: true }],
      headersText: '',
    });
    setShowMcpModal(true);
  };

  const openEditMcp = (srv: AIMCPServer) => {
    setModalErr('');
    setEditMcpId(srv.id);
    setMcpForm({
      slug: srv.slug,
      name: srv.name,
      description: srv.description,
      scope: srv.scope,
      teamId: srv.teamId || selectedTeamId,
      transport: srv.transport,
      url: srv.url || '',
      command: srv.command || '',
      argsText: (srv.args || []).join('\n'),
      authMode: srv.authMode,
      envKeys: srv.envKeys ? [...srv.envKeys] : [],
      headersText: Object.entries(srv.headersTemplate || {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n'),
    });
    setShowMcpModal(true);
  };

  const handleSubmitMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setModalErr('');
    try {
      const args = mcpForm.argsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const headersTemplate: Record<string, string> = {};
      for (const line of mcpForm.headersText.split('\n')) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k && v) headersTemplate[k] = v;
        }
      }
      const envKeys = mcpForm.envKeys
        .map((ek) => ({ ...ek, name: ek.name.trim().toUpperCase(), description: (ek.description || '').trim() }))
        .filter((ek) => ek.name);

      if (
        mcpForm.authMode === 'kubeberth_token' ||
        envKeys.some((ek) => ek.name === 'KB_TOKEN') ||
        /\$\{\s*KB_TOKEN\s*\}|\$KB_TOKEN\b/i.test(`${mcpForm.url}\n${mcpForm.argsText}\n${mcpForm.headersText}`)
      ) {
        setModalErr(
          text(
            '安全限制：外部 MCP 服务禁止复用或传播内置 KubeBerth 凭据（${KB_TOKEN}），请声明独立的目标服务端环境变量（如 ${MCP_API_TOKEN}）。',
            'Security policy: External MCP servers must not reuse or propagate built-in KubeBerth credentials (${KB_TOKEN}). Declare a dedicated target-service env variable instead.'
          )
        );
        setSaving(false);
        return;
      }

      if (editMcpId) {
        await api.updateAIMCPServer(editMcpId, {
          name: mcpForm.name,
          description: mcpForm.description,
          transport: mcpForm.transport,
          url: mcpForm.transport === 'stdio' ? '' : mcpForm.url,
          command: mcpForm.transport === 'stdio' ? mcpForm.command : '',
          args: mcpForm.transport === 'stdio' ? args : [],
          authMode: mcpForm.authMode,
          envKeys,
          headersTemplate,
        });
        setBanner({ ok: true, msg: text('MCP 服务配置已更新', 'MCP server updated') });
      } else {
        const created = await api.createAIMCPServer({
          slug: mcpForm.slug,
          name: mcpForm.name,
          description: mcpForm.description,
          scope: mcpForm.scope,
          teamId: mcpForm.scope === 'team' ? mcpForm.teamId || selectedTeamId : undefined,
          transport: mcpForm.transport,
          url: mcpForm.transport === 'stdio' ? undefined : mcpForm.url,
          command: mcpForm.transport === 'stdio' ? mcpForm.command : undefined,
          args: mcpForm.transport === 'stdio' ? args : undefined,
          authMode: mcpForm.authMode,
          envKeys,
          headersTemplate,
        });
        if (kit && canEditSelectedTeam && (!created.teamId || created.teamId === selectedTeamId)) {
          await api.saveTeamAIKit(selectedTeamId, {
            skillIds: kit.skillIds,
            mcpIds: Array.from(new Set([...kit.mcpIds, created.id])),
            includeBuiltinMcp: kit.includeBuiltinMcp,
            customInstructions: kit.customInstructions,
          });
          onKitChanged?.();
        }
        setBanner({ ok: true, msg: text(`已登记 MCP「${created.name}」并加入当前团队随包清单`, `Registered MCP ${created.name}`) });
      }
      setShowMcpModal(false);
      await loadAll();
    } catch (err: any) {
      setModalErr(err?.message || text('保存 MCP 失败', 'Failed to save MCP'));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteMcp = async (srv: AIMCPServer) => {
    if (!confirm(text(`确认删除外部 MCP「${srv.name}」？`, `Delete MCP server "${srv.name}"?`))) return;
    try {
      await api.deleteAIMCPServer(srv.id);
      setBanner({ ok: true, msg: text(`已删除 MCP「${srv.name}」`, `Deleted MCP ${srv.name}`) });
      await loadAll();
      onKitChanged?.();
    } catch (err: any) {
      setBanner({ ok: false, msg: err?.message || text('删除失败', 'Delete failed') });
    }
  };

  const openPackPreview = async () => {
    if (!selectedTeamId) return;
    try {
      const p = await api.previewTeamAIKit(selectedTeamId);
      setPackPreview(p);
    } catch (e: any) {
      setBanner({ ok: false, msg: e?.message || text('预览失败', 'Preview failed') });
    }
  };

  const visibleSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((sk) => {
      if (sk.scope === 'team' && sk.teamId !== selectedTeamId) return false;
      if (catFilter !== 'all' && sk.category !== catFilter) return false;
      if (!q) return true;
      return (
        sk.name.toLowerCase().includes(q) ||
        sk.slug.toLowerCase().includes(q) ||
        sk.description.toLowerCase().includes(q) ||
        (sk.tags || []).some((tg) => tg.toLowerCase().includes(q))
      );
    });
  }, [skills, selectedTeamId, catFilter, query]);

  const visibleMcps = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mcps.filter((srv) => {
      if (srv.scope === 'team' && srv.teamId !== selectedTeamId) return false;
      if (!q) return true;
      return (
        srv.name.toLowerCase().includes(q) ||
        srv.slug.toLowerCase().includes(q) ||
        srv.description.toLowerCase().includes(q)
      );
    });
  }, [mcps, selectedTeamId, query]);

  const canMutateSkill = (sk: AISkill) => {
    if (sk.scope === 'builtin') return false;
    if (sk.scope === 'global') return isGlobalAdmin;
    return isGlobalAdmin || (!!sk.teamId && managedTeamIds.includes(sk.teamId));
  };

  const canMutateMcp = (srv: AIMCPServer) => {
    if (srv.scope === 'global') return isGlobalAdmin;
    return isGlobalAdmin || (!!srv.teamId && managedTeamIds.includes(srv.teamId));
  };

  const scopeBadge = (scope: string) => {
    if (scope === 'builtin') {
      return {
        label: text('官方内置', 'Built-in'),
        cls: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/20',
      };
    }
    if (scope === 'global') {
      return {
        label: text('企业公共', 'Enterprise'),
        cls: 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/70 dark:border-cyan-400/20',
      };
    }
    return {
      label: text('团队私有', 'Team'),
      cls: 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200/70 dark:border-emerald-400/20',
    };
  };

  const catLabel = (cat: string) => {
    const found = CATEGORIES.find((c) => c.id === cat);
    return found ? (zh ? found.zh : found.en) : cat;
  };

  const doCopy = async (key: string, val: string) => {
    if (await copyToClipboard(val)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1800);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Team AI Kit Strip */}
      <section className="kb-card p-4 space-y-3">
        <div className="flex flex-wrap lg:flex-nowrap items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0 flex-1">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 grid place-items-center shrink-0 mt-0.5">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  {hideTeamSelector && activeTeam
                    ? text(`「${teamLabel(activeTeam)}」AI 能力包（随接入包自动下发）`, `"${teamLabel(activeTeam)}" AI Bundle`)
                    : text('团队 AI 能力包（随接入包自动下发）', 'Team AI Workspace Bundle')}
                </h2>
                {kit && (
                  <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-[11px] kb-mono text-slate-600 dark:text-zinc-300">
                    hash {kit.kitHash}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                {hideTeamSelector && activeTeam
                  ? text(
                      `以下勾选的研发规范 Skill 与受控 MCP 将在为「${teamLabel(activeTeam)}」生成邀请链接、签发 AI 接入包或运行 kubeberth sync 时自动同步到成员本地 IDE。`,
                      `Skills and MCPs enabled below are automatically bundled into "${teamLabel(activeTeam)}" invite links, AI Access Packs, and kubeberth sync.`
                    )
                  : text(
                      '为团队统一配置研发规范 Skill 与受控 MCP；成员通过邀请链接或管理员签发领取 AI 接入包、或运行 kubeberth sync 时自动同步到 Cursor / Claude Code / Codex / Antigravity，规则与凭据严格分离。',
                      'Curate team Skills and MCP servers once. Developers receive them automatically via invite links, issued AI Access Packs, or kubeberth sync — with rules strictly separated from private credentials.'
                    )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            {!hideTeamSelector && (
              <select
                aria-label={text('选择配置团队', 'Select team')}
                value={selectedTeamId}
                onChange={(e) => setSelectedTeamId(e.target.value)}
                className="kb-input !w-auto !py-1.5 text-xs font-medium min-w-[148px]"
              >
                {teams.map((tm) => (
                  <option key={tm.id} value={tm.id}>
                    {teamLabel(tm)}
                  </option>
                ))}
              </select>
            )}
            {canEditSelectedTeam && (
              <button
                type="button"
                disabled={loading || Boolean(loadError) || !kit}
                onClick={() => {
                  setInstrDraft(kit?.customInstructions || '');
                  setShowInstrModal(true);
                }}
                className="kb-btn-secondary py-1.5 px-3 text-xs disabled:opacity-50"
              >
                <Pencil className="w-3.5 h-3.5" />
                {text('团队补充约定', 'Team instructions')}
              </button>
            )}
            <button
              type="button"
              disabled={loading || Boolean(loadError) || !kit}
              onClick={openPackPreview}
              className="kb-btn-secondary py-1.5 px-3 text-xs disabled:opacity-50"
            >
              <FolderTree className="w-3.5 h-3.5" />
              {text('预览接入包', 'Preview bundle')}
            </button>
          </div>
        </div>

        {/* Live Assembly Summary Bar — Strictly separates loading, read-failure, zero-config, and normal values */}
        <div className="rounded-xl bg-slate-50/90 dark:bg-white/[0.03] border border-slate-200/70 dark:border-white/10 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="font-medium text-slate-800 dark:text-zinc-100">
              {teamLabel(activeTeam)}
            </span>
            {loading ? (
              <span className="text-slate-500 dark:text-zinc-400">
                {text('正在读取团队 AI 能力包配置…', 'Loading team AI kit configuration…')}
              </span>
            ) : loadError || !kit ? (
              <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-300 font-medium">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {text('能力包配置读取失败（当前绑定状态未知）', 'AI Kit unavailable (bound status unknown)')}
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1 text-indigo-700 dark:text-indigo-300 font-medium">
                  <BookOpen className="w-3.5 h-3.5" />
                  {text(
                    `已绑 ${kit.summary.skillCount} 个规范 Skill（+1 空间运行时 Skill）`,
                    `${kit.summary.skillCount} Skills (+1 space runtime)`
                  )}
                </span>
                <span className="text-slate-300 dark:text-zinc-700">·</span>
                <span className="inline-flex items-center gap-1 text-cyan-700 dark:text-cyan-300 font-medium">
                  <Plug className="w-3.5 h-3.5" />
                  {kit.summary.mcpCount === 0
                    ? text('0 个随包 MCP（未启用内置与外部 MCP）', '0 bundled MCPs (built-in & external off)')
                    : text(
                        `${kit.summary.mcpCount} 个 MCP${kit.includeBuiltinMcp ? '（含内置 KubeBerth）' : '（仅外部 MCP · 不含内置）'}`,
                        `${kit.summary.mcpCount} MCPs${kit.includeBuiltinMcp ? ' (incl. built-in)' : ' (external only)'}`
                      )}
                </span>
                {kit.customInstructions && (
                  <>
                    <span className="text-slate-300 dark:text-zinc-700">·</span>
                    <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                      {text('已配置团队补充约定', 'Custom instructions set')}
                    </span>
                  </>
                )}
              </>
            )}
          </div>
          {loadError ? (
            <button
              type="button"
              onClick={() => void loadAll(selectedTeamId)}
              className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              {text('重试读取', 'Retry')}
            </button>
          ) : !canEditSelectedTeam ? (
            <span className="text-[11px] text-slate-400 dark:text-zinc-500">
              {text('当前团队仅只读查看', 'Read-only for this team')}
            </span>
          ) : null}
        </div>

        {banner && (
          <div
            role={banner.ok ? 'status' : 'alert'}
            className={`text-xs rounded-xl px-3 py-2 border flex items-center justify-between gap-2 ${
              banner.ok
                ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/25'
                : 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/25'
            }`}
          >
            <span>{banner.msg}</span>
            <button type="button" onClick={() => setBanner(null)} className="opacity-70 hover:opacity-100 cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </section>

      {/* Sub-tabs + Search + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center rounded-xl bg-slate-100 dark:bg-zinc-800/90 p-1 text-xs">
          <button
            type="button"
            onClick={() => setSubTab('skills')}
            className={`px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
              subTab === 'skills'
                ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-sm'
                : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700 dark:hover:text-zinc-200'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            {text('Skill 规范库', 'Skill Library')}
            {!loading && !loadError && kit ? ` (${visibleSkills.length})` : ''}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('mcps')}
            className={`px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
              subTab === 'mcps'
                ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-sm'
                : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700 dark:hover:text-zinc-200'
            }`}
          >
            <Plug className="w-3.5 h-3.5" />
            {text('MCP 目录', 'MCP Catalog')}
            {!loading && !loadError && kit ? ` (${visibleMcps.length + 1})` : ''}
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={subTab === 'skills' ? text('搜索 Skill 名称 / 标签…', 'Search skills…') : text('搜索 MCP 服务…', 'Search MCPs…')}
              className="kb-input !pl-8 !py-1.5 text-xs w-52"
            />
          </div>
          {subTab === 'skills' && (isGlobalAdmin || canEditSelectedTeam) && (
            <button type="button" onClick={() => openCreateSkill()} className="kb-btn-primary py-1.5 px-3 text-xs">
              <Plus className="w-3.5 h-3.5" />
              {text('新建 / 导入 Skill', 'New / Import Skill')}
            </button>
          )}
          {subTab === 'mcps' && (isGlobalAdmin || canEditSelectedTeam) && (
            <button type="button" onClick={openCreateMcp} className="kb-btn-primary py-1.5 px-3 text-xs">
              <Plus className="w-3.5 h-3.5" />
              {text('登记外部 MCP', 'Register MCP')}
            </button>
          )}
        </div>
      </div>

      {/* ================= SUB-TAB 1: SKILL MARKET ================= */}
      {subTab === 'skills' && (
        <div className="space-y-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCatFilter(c.id)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors cursor-pointer ${
                  catFilter === c.id
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700'
                }`}
              >
                {zh ? c.zh : c.en}
              </button>
            ))}
          </div>

          {loading ? (
            <div className="kb-card p-8 text-center text-xs text-slate-500">
              {text('加载团队 AI 能力包配置…', 'Loading team AI kit…')}
            </div>
          ) : loadError || !kit ? (
            <div
              role="alert"
              className="kb-card p-6 border-amber-200/80 dark:border-amber-500/30 bg-amber-50/40 dark:bg-amber-500/[0.06] space-y-2.5 text-xs"
            >
              <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                {text('未能读取团队 AI 能力包与 Skill 规范库', 'Unable to load Team AI Kit and Skill catalog')}
              </div>
              <p className="text-amber-800/90 dark:text-amber-200/90 leading-relaxed">
                {loadError || text('能力包接口暂不可用。', 'AI Kit endpoint is currently unavailable.')}{' '}
                {text(
                  '为防止误判，当前未展示默认或空白统计，请核实服务状态后重新加载。',
                  'Default or empty counts are suppressed to prevent misleading status. Retry when the service recovers.'
                )}
              </p>
              <div>
                <button
                  type="button"
                  onClick={() => void loadAll(selectedTeamId)}
                  className="kb-btn-secondary py-1.5 px-3 text-xs"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {text('重新加载', 'Retry')}
                </button>
              </div>
            </div>
          ) : visibleSkills.length === 0 ? (
            <div className="kb-card p-8 text-center text-xs text-slate-500">
              {text('当前筛选条件下未找到匹配的规范 Skill。', 'No matching skills for this filter.')}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {visibleSkills.map((sk) => {
                const bound = boundSkillSet.has(sk.id);
                const sb = scopeBadge(sk.scope);
                const editable = canMutateSkill(sk);
                return (
                  <article
                    key={sk.id}
                    className={`kb-card p-4 flex flex-col justify-between gap-3 transition-colors ${
                      bound ? 'border-indigo-300/90 dark:border-indigo-500/40 bg-indigo-50/[0.18] dark:bg-indigo-500/[0.04]' : ''
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className={`px-1.5 py-0.5 rounded-md border text-[10px] font-medium ${sb.cls}`}>
                              {sb.label}
                            </span>
                            <span className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 text-[10px]">
                              {catLabel(sk.category)}
                            </span>
                            <span className="text-[10px] kb-mono text-slate-400">v{sk.version}</span>
                          </div>
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-white mt-1.5 leading-snug">
                            {sk.name}
                          </h3>
                          <div className="text-[11px] kb-mono text-slate-400 dark:text-zinc-500 truncate">
                            skills/{sk.slug}/SKILL.md
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={!canEditSelectedTeam || saving}
                          onClick={() => toggleSkillBinding(sk)}
                          title={bound ? text('点击取消随包下发', 'Click to remove from bundle') : text('点击加入随包下发', 'Click to bundle for this team')}
                          className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer disabled:opacity-50 ${
                            bound
                              ? 'bg-indigo-600 text-white border-indigo-600 hover:bg-indigo-700'
                              : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/15 hover:border-indigo-400 hover:text-indigo-600'
                          }`}
                        >
                          {bound ? text('✓ 已随包', '✓ Bundled') : text('+ 随包下发', '+ Bundle')}
                        </button>
                      </div>

                      <p className="text-xs text-slate-600 dark:text-zinc-300 leading-relaxed line-clamp-2">
                        {sk.description}
                      </p>

                      {sk.tags && sk.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {sk.tags.slice(0, 4).map((tg) => (
                            <span key={tg} className="px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-zinc-800/80 text-[10px] text-slate-500 dark:text-zinc-400 kb-mono">
                              #{tg}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="pt-2.5 border-t border-slate-100 dark:border-white/10 flex items-center justify-between gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setInspectSkill(sk)}
                        className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        {text('查看内容', 'Inspect')}
                      </button>
                      <div className="flex items-center gap-2">
                        {canEditSelectedTeam && (
                          <button
                            type="button"
                            onClick={() => openCreateSkill(sk)}
                            className="text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                            title={text('克隆为本团队自定义版', 'Clone as team custom skill')}
                          >
                            {text('克隆', 'Clone')}
                          </button>
                        )}
                        {editable && (
                          <>
                            <button
                              type="button"
                              onClick={() => openEditSkill(sk)}
                              className="text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                            >
                              {text('编辑', 'Edit')}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteSkill(sk)}
                              className="text-slate-400 hover:text-rose-500 cursor-pointer"
                              aria-label={text('删除 Skill', 'Delete skill')}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ================= SUB-TAB 2: MCP CATALOG ================= */}
      {subTab === 'mcps' && (
        <div className="space-y-3">
          {loading ? (
            <div className="kb-card p-8 text-center text-xs text-slate-500">
              {text('加载 MCP 目录配置…', 'Loading MCP catalog…')}
            </div>
          ) : loadError || !kit ? (
            <div
              role="alert"
              className="kb-card p-6 border-amber-200/80 dark:border-amber-500/30 bg-amber-50/40 dark:bg-amber-500/[0.06] space-y-2.5 text-xs"
            >
              <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                {text('未能读取团队 MCP 装配状态', 'Unable to load Team MCP configuration')}
              </div>
              <p className="text-amber-800/90 dark:text-amber-200/90 leading-relaxed">
                {loadError || text('能力包接口暂不可用。', 'AI Kit endpoint is currently unavailable.')}
              </p>
              <div>
                <button
                  type="button"
                  onClick={() => void loadAll(selectedTeamId)}
                  className="kb-btn-secondary py-1.5 px-3 text-xs"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {text('重新加载', 'Retry')}
                </button>
              </div>
            </div>
          ) : (
            <>
          {/* Pinned Built-in KubeBerth Governed MCP */}
          <div className="kb-card p-4 border-emerald-200/80 dark:border-emerald-500/25 bg-emerald-50/30 dark:bg-emerald-500/[0.04] flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1 min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="text-sm font-semibold text-slate-900 dark:text-white">
                  KubeBerth {text('内置受控 MCP', 'Built-in Governed MCP')}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-emerald-100/80 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                  {text('平台受控 · 11 个工具 · 空间 RBAC & 护栏', 'Platform Governed · 11 Tools · Space RBAC')}
                </span>
                <span className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400">
                  Streamable HTTP · /mcp
                </span>
              </div>
              <p className="text-xs text-slate-600 dark:text-zinc-300">
                {text(
                  '复用当前项目空间授权 Token，提供空间上下文、一键诊断、密钥盲引查询、存储/路由申请、源码构建与交付体检。所有调用均写入操作审计。',
                  'Reuses the space Bearer token for space context, diagnostics, blind secret listing, storage/route requests, source builds, and readiness checks — all audited.'
                )}
              </p>
            </div>
            <button
              type="button"
              disabled={!canEditSelectedTeam || saving}
              onClick={toggleBuiltinMcp}
              className={`px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer disabled:opacity-50 ${
                kit?.includeBuiltinMcp
                  ? 'bg-emerald-600 text-white border-emerald-600'
                  : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/15'
              }`}
            >
              {kit?.includeBuiltinMcp ? text('✓ 默认随包启用', '✓ Enabled in pack') : text('已关闭（点击开启）', 'Disabled (enable)')}
            </button>
          </div>

          <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02] px-3.5 py-2 text-[11px] text-slate-500 dark:text-zinc-400">
            {text(
              '安全边界说明：下方团队/企业登记的外部 MCP 仅由 KubeBerth 统一分发配置模板（零明文密钥，敏感头强制使用 ${ENV_VAR} 占位），其权限控制由目标 MCP 服务端独立负责。',
              'Security scope: External MCPs below distribute credential-free templates only (${ENV_VAR} placeholders enforced); actual auth & authorization are enforced by each target MCP server.'
            )}
          </div>

          {visibleMcps.length === 0 ? (
            <div className="kb-card p-8 text-center space-y-2">
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {text(
                  '暂未登记外部 MCP 服务。你可以登记团队常用的只读日志（Loki）、监控（Grafana）、数据库只读 Schema 或企业 Wiki MCP，随接入包统一下发给开发。',
                  'No external MCP servers registered yet. Add your team’s read-only log, metrics, DB schema, or wiki MCPs to bundle them into every access pack.'
                )}
              </p>
              {(isGlobalAdmin || canEditSelectedTeam) && (
                <button type="button" onClick={openCreateMcp} className="kb-btn-secondary py-1.5 px-3 text-xs">
                  <Plus className="w-3.5 h-3.5" />
                  {text('登记第一个外部 MCP', 'Register first external MCP')}
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {visibleMcps.map((srv) => {
                const bound = boundMcpSet.has(srv.id);
                const sb = scopeBadge(srv.scope);
                const editable = canMutateMcp(srv);
                return (
                  <article
                    key={srv.id}
                    className={`kb-card p-4 space-y-2.5 ${
                      bound ? 'border-indigo-300/90 dark:border-indigo-500/40 bg-indigo-50/[0.18] dark:bg-indigo-500/[0.04]' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className={`px-1.5 py-0.5 rounded-md border text-[10px] font-medium ${sb.cls}`}>
                            {sb.label}
                          </span>
                          <span className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[10px] kb-mono uppercase">
                            {srv.transport}
                          </span>
                          <span className="px-1.5 py-0.5 rounded-md bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]">
                            {text('外部 MCP', 'External')}
                          </span>
                        </div>
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-white mt-1.5">
                          {srv.name} <span className="text-xs font-normal kb-mono text-slate-400">({srv.slug})</span>
                        </h3>
                      </div>
                      <button
                        type="button"
                        disabled={!canEditSelectedTeam || saving}
                        onClick={() => toggleMcpBinding(srv)}
                        className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium border cursor-pointer disabled:opacity-50 ${
                          bound
                            ? 'bg-indigo-600 text-white border-indigo-600 hover:bg-indigo-700'
                            : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/15 hover:border-indigo-400 hover:text-indigo-600'
                        }`}
                      >
                        {bound ? text('✓ 已随包', '✓ Bundled') : text('+ 随包下发', '+ Bundle')}
                      </button>
                    </div>

                    {srv.description && (
                      <p className="text-xs text-slate-600 dark:text-zinc-300">{srv.description}</p>
                    )}

                    <div className="rounded-lg bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-white/10 px-2.5 py-1.5 text-[11px] kb-mono text-slate-600 dark:text-zinc-300 truncate">
                      {srv.transport === 'stdio'
                        ? `$ ${srv.command} ${(srv.args || []).join(' ')}`
                        : srv.url}
                    </div>

                    {srv.envKeys && srv.envKeys.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="text-slate-400">{text('需本机环境变量：', 'Requires env:')}</span>
                        {srv.envKeys.map((ek) => (
                          <span
                            key={ek.name}
                            title={ek.description}
                            className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 kb-mono text-[10px]"
                          >
                            ${'{' + ek.name + '}'}
                          </span>
                        ))}
                      </div>
                    )}

                    {editable && (
                      <div className="pt-2 border-t border-slate-100 dark:border-white/10 flex justify-end gap-3 text-xs">
                        <button
                          type="button"
                          onClick={() => openEditMcp(srv)}
                          className="text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                        >
                          {text('编辑', 'Edit')}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteMcp(srv)}
                          className="text-slate-400 hover:text-rose-500 cursor-pointer"
                        >
                          {text('删除', 'Delete')}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
            </>
          )}
        </div>
      )}

      {/* ================= INSPECT SKILL MODAL ================= */}
      {inspectSkill && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setInspectSkill(null)}
        >
          <div
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-2xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate">{inspectSkill.name}</h3>
                <div className="text-[11px] kb-mono text-slate-400">
                  skills/{inspectSkill.slug}/SKILL.md · v{inspectSkill.version}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void doCopy('skill-inspect', inspectSkill.content)}
                  className="kb-btn-secondary py-1 px-2.5 text-xs"
                >
                  {copiedKey === 'skill-inspect' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'skill-inspect' ? text('已复制', 'Copied') : text('复制正文', 'Copy')}
                </button>
                <button type="button" onClick={() => setInspectSkill(null)} className="p-1 text-slate-400 cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <pre className="p-5 overflow-auto text-xs kb-mono bg-slate-950 text-zinc-200 whitespace-pre-wrap leading-relaxed flex-1">
              {inspectSkill.content}
            </pre>
          </div>
        </div>
      )}

      {/* ================= PREVIEW BUNDLE MODAL ================= */}
      {packPreview && (() => {
        const previewSanitized = sanitizeMcpTemplateJson(
          packPreview.mcpTemplateJson,
          packPreview.summary.includeBuiltinMcp,
          undefined,
          '',
          packPreview.summary.mcpSlugs
        );
        return (
          <div
            className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setPackPreview(null)}
          >
            <div
              className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-2xl max-h-[88vh] overflow-y-auto p-5 space-y-4 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                    {text('随包结构预览', 'AI Workspace Bundle Preview')} · {teamLabel(activeTeam)}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 kb-mono">
                    hash: {packPreview.kitHash} · {packPreview.summary.skillCount} Skills · {Object.keys(previewSanitized.servers).length} MCPs
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={text('关闭预览', 'Close preview')}
                  onClick={() => setPackPreview(null)}
                  className="p-1 text-slate-400 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span
                  className={`px-2 py-0.5 rounded-md font-medium border ${
                    previewSanitized.includeBuiltinMcp
                      ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200/80 dark:border-emerald-400/25'
                      : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border-slate-200/80 dark:border-white/10'
                  }`}
                >
                  {previewSanitized.includeBuiltinMcp
                    ? text('内置 KubeBerth MCP：已随包启用', 'Built-in KubeBerth MCP: Enabled')
                    : text('内置 KubeBerth MCP：已关闭', 'Built-in KubeBerth MCP: Disabled')}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 border border-slate-200/80 dark:border-white/10 kb-mono">
                  {previewSanitized.externalSlugs.length > 0
                    ? text(`外部 MCP：${previewSanitized.externalSlugs.join(', ')}`, `External MCPs: ${previewSanitized.externalSlugs.join(', ')}`)
                    : text('外部 MCP：0', 'External MCPs: 0')}
                </span>
              </div>

              <div className="rounded-xl bg-indigo-50/60 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-400/20 p-3 text-[11px] text-slate-700 dark:text-zinc-200 leading-relaxed">
                {text(
                  '契约一致性说明：下方 mcp/mcp.template.json 与成员实际下载的「完整空间接入包 (.zip)」、「门户纯规则同步包 (.zip)」及签发弹窗中的「复制 MCP 配置」保持相同的内置开关与外部服务清单；内置凭据仅用于平台受控 /mcp，绝不写入外部服务。',
                  'Contract consistency: mcp/mcp.template.json below matches the downloaded Space Access Pack (.zip), Portal Rules Sync Pack (.zip), and the Copy MCP Config action — honoring the built-in switch and external servers while isolating built-in credentials strictly to /mcp.'
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-slate-700 dark:text-zinc-200">
                  {text('ZIP 接入包内文件清单（仅空间授权包内 kubeconfig.yaml 含凭据）', 'Files inside ZIP pack (only space-grant kubeconfig.yaml carries credentials)')}
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-white/10 p-3 space-y-1 text-xs kb-mono text-slate-700 dark:text-zinc-300">
                  {packPreview.files.map((f) => (
                    <div key={f} className="flex items-center gap-2">
                      <FileCode2 className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                      <span>{f}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700 dark:text-zinc-200">
                    mcp/mcp.template.json {text('（零明文密钥模板）', '(credential-free template)')}
                  </span>
                  <button
                    type="button"
                    onClick={() => void doCopy('mcp-tpl', previewSanitized.templateJson)}
                    className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    {copiedKey === 'mcp-tpl' ? text('已复制', 'Copied') : text('复制模板', 'Copy template')}
                  </button>
                </div>
                <pre className="p-3.5 rounded-xl bg-slate-950 text-zinc-200 text-[11px] kb-mono overflow-auto max-h-60 border border-white/10">
                  {previewSanitized.templateJson}
                </pre>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ================= TEAM CUSTOM INSTRUCTIONS MODAL ================= */}
      {showInstrModal && kit && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowInstrModal(false)}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await persistKit(
                {
                  skillIds: kit.skillIds,
                  mcpIds: kit.mcpIds,
                  includeBuiltinMcp: kit.includeBuiltinMcp,
                  customInstructions: instrDraft,
                },
                text('团队补充约定已保存，后续下发的空间 SKILL.md 将自动包含', 'Team instructions saved')
              );
              setShowInstrModal(false);
            }}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-3.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {text('团队补充约定', 'Team Custom Instructions')} · {teamLabel(activeTeam)}
              </h3>
              <button type="button" onClick={() => setShowInstrModal(false)} className="p-1 text-slate-400 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {text(
                '这些约定会自动注入到本团队所有空间的 SKILL.md 中（例如：镜像仓命名规则、必带业务标签、禁止使用的依赖等）。严禁在此填写密钥或密码。',
                'Appended into every space SKILL.md issued for this team. Never put secrets or credentials here.'
              )}
            </p>
            <textarea
              rows={6}
              value={instrDraft}
              onChange={(e) => setInstrDraft(e.target.value)}
              placeholder={text(
                '- 所有后端服务必须暴露 /healthz 与 /readyz\n- 业务镜像统一推送到 harbor.internal/shop/*\n- 禁止在应用里硬编码下游 IP，统一走 Kubernetes Service DNS',
                '- Expose /healthz and /readyz on all HTTP services\n- Push images to team registry only'
              )}
              className="kb-input kb-mono text-xs leading-relaxed"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowInstrModal(false)} className="kb-btn-secondary">
                {text('取消', 'Cancel')}
              </button>
              <button type="submit" disabled={saving} className="kb-btn-primary">
                {text('保存约定', 'Save')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ================= CREATE / EDIT SKILL MODAL ================= */}
      {showSkillModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowSkillModal(false)}
        >
          <form
            onSubmit={handleSubmitSkill}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-2xl max-h-[90vh] overflow-y-auto p-5 space-y-3.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {editSkillId ? text('编辑 Skill', 'Edit Skill') : text('新建 / 导入 Skill', 'Create or Import Skill')}
              </h3>
              <button type="button" onClick={() => setShowSkillModal(false)} className="p-1 text-slate-400 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalErr && (
              <div role="alert" className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 rounded-xl p-2.5">
                {modalErr}
              </div>
            )}

            {/* Quick import from HTTPS / GitHub URL or local .md */}
            {!editSkillId && (
              <div className="rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1.5">
                    <Link2 className="w-3.5 h-3.5 text-indigo-500" />
                    {text('快速导入：粘贴 HTTPS / GitHub SKILL.md 链接，或上传本地 .md', 'Quick import from HTTPS/GitHub URL or local .md')}
                  </span>
                  <label className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer inline-flex items-center gap-1">
                    <Upload className="w-3 h-3" />
                    {text('上传 .md', 'Upload .md')}
                    <input type="file" accept=".md,.markdown,.txt" onChange={handleUploadMdFile} className="hidden" />
                  </label>
                </div>
                <div className="flex gap-2">
                  <input
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                    placeholder="https://github.com/org/repo/blob/main/skills/my-skill/SKILL.md"
                    className="kb-input !py-1.5 text-xs kb-mono flex-1"
                  />
                  <button
                    type="button"
                    disabled={importing || !importUrl.trim()}
                    onClick={handleImportSkillFromURL}
                    className="kb-btn-secondary py-1.5 px-3 text-xs shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${importing ? 'animate-spin' : ''}`} />
                    {importing ? text('拉取中…', 'Fetching…') : text('拉取快照', 'Fetch')}
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{text('Skill 标识 (slug)', 'Slug')} *</label>
                <input
                  required
                  disabled={!!editSkillId}
                  value={skillForm.slug}
                  onChange={(e) => setSkillForm({ ...skillForm, slug: e.target.value })}
                  placeholder="go-service-conventions"
                  className="kb-input kb-mono text-xs disabled:opacity-60"
                />
              </div>
              <div>
                <label className="kb-label">{text('显示名称', 'Display Name')} *</label>
                <input
                  required
                  value={skillForm.name}
                  onChange={(e) => setSkillForm({ ...skillForm, name: e.target.value })}
                  placeholder={text('如：Go 微服务开发规范', 'e.g. Go Microservice Standards')}
                  className="kb-input text-xs"
                />
              </div>
              <div>
                <label className="kb-label">{text('分类', 'Category')}</label>
                <select
                  value={skillForm.category}
                  onChange={(e) => setSkillForm({ ...skillForm, category: e.target.value })}
                  className="kb-input text-xs"
                >
                  {CATEGORIES.filter((c) => c.id !== 'all').map((c) => (
                    <option key={c.id} value={c.id}>
                      {zh ? c.zh : c.en}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="kb-label">{text('版本', 'Version')}</label>
                  <input
                    value={skillForm.version}
                    onChange={(e) => setSkillForm({ ...skillForm, version: e.target.value })}
                    className="kb-input kb-mono text-xs"
                  />
                </div>
                {!editSkillId && (
                  <div>
                    <label className="kb-label">{text('可见范围', 'Scope')}</label>
                    <select
                      value={skillForm.scope}
                      disabled={!isGlobalAdmin}
                      onChange={(e) => setSkillForm({ ...skillForm, scope: e.target.value as 'global' | 'team' })}
                      className="kb-input text-xs disabled:opacity-60"
                    >
                      {isGlobalAdmin && <option value="global">{text('企业公共', 'Enterprise')}</option>}
                      <option value="team">{text('当前团队私有', 'Current team')}</option>
                    </select>
                  </div>
                )}
              </div>
              <div className="sm:col-span-2">
                <label className="kb-label">{text('适用说明', 'Description')}</label>
                <input
                  value={skillForm.description}
                  onChange={(e) => setSkillForm({ ...skillForm, description: e.target.value })}
                  placeholder={text('一句话说明何时触发及核心规范要点', 'Concise summary of what this skill enforces')}
                  className="kb-input text-xs"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="kb-label">{text('标签（逗号分隔）', 'Tags (comma-separated)')}</label>
                <input
                  value={skillForm.tags}
                  onChange={(e) => setSkillForm({ ...skillForm, tags: e.target.value })}
                  placeholder="go, api, idempotency"
                  className="kb-input kb-mono text-xs"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="kb-label">SKILL.md {text('正文内容', 'Markdown Content')} *</label>
                <textarea
                  required
                  rows={10}
                  value={skillForm.content}
                  onChange={(e) => setSkillForm({ ...skillForm, content: e.target.value })}
                  className="kb-input kb-mono text-xs leading-relaxed"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
              <button type="button" onClick={() => setShowSkillModal(false)} className="kb-btn-secondary">
                {text('取消', 'Cancel')}
              </button>
              <button type="submit" disabled={saving} className="kb-btn-primary">
                {editSkillId ? text('保存更新', 'Save changes') : text('创建并入库', 'Create Skill')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ================= CREATE / EDIT MCP MODAL ================= */}
      {showMcpModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowMcpModal(false)}
        >
          <form
            onSubmit={handleSubmitMcp}
            className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl max-h-[90vh] overflow-y-auto p-5 space-y-3.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {editMcpId ? text('编辑外部 MCP', 'Edit External MCP') : text('登记外部 MCP 服务', 'Register External MCP Server')}
              </h3>
              <button type="button" onClick={() => setShowMcpModal(false)} className="p-1 text-slate-400 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalErr && (
              <div role="alert" className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/25 rounded-xl p-2.5">
                {modalErr}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{text('MCP 标识 (slug)', 'Slug')} *</label>
                <input
                  required
                  disabled={!!editMcpId}
                  value={mcpForm.slug}
                  onChange={(e) => setMcpForm({ ...mcpForm, slug: e.target.value })}
                  placeholder="loki-logs"
                  className="kb-input kb-mono text-xs disabled:opacity-60"
                />
              </div>
              <div>
                <label className="kb-label">{text('显示名称', 'Display Name')} *</label>
                <input
                  required
                  value={mcpForm.name}
                  onChange={(e) => setMcpForm({ ...mcpForm, name: e.target.value })}
                  placeholder={text('如：Loki 只读日志 MCP', 'e.g. Loki Read-only Logs')}
                  className="kb-input text-xs"
                />
              </div>
              <div>
                <label className="kb-label">{text('传输协议', 'Transport')}</label>
                <select
                  value={mcpForm.transport}
                  onChange={(e) => setMcpForm({ ...mcpForm, transport: e.target.value as 'http' | 'sse' | 'stdio' })}
                  className="kb-input text-xs"
                >
                  <option value="http">Streamable HTTP</option>
                  <option value="sse">SSE</option>
                  <option value="stdio">{text('本地命令 (Stdio)', 'Local Stdio')}</option>
                </select>
              </div>
              {!editMcpId && (
                <div>
                  <label className="kb-label">{text('可见范围', 'Scope')}</label>
                  <select
                    value={mcpForm.scope}
                    disabled={!isGlobalAdmin}
                    onChange={(e) => setMcpForm({ ...mcpForm, scope: e.target.value as 'global' | 'team' })}
                    className="kb-input text-xs disabled:opacity-60"
                  >
                    {isGlobalAdmin && <option value="global">{text('企业公共', 'Enterprise')}</option>}
                    <option value="team">{text('当前团队私有', 'Current team')}</option>
                  </select>
                </div>
              )}

              {mcpForm.transport === 'stdio' ? (
                <>
                  <div className="sm:col-span-2">
                    <label className="kb-label">{text('启动命令', 'Command')} *</label>
                    <input
                      required
                      value={mcpForm.command}
                      onChange={(e) => setMcpForm({ ...mcpForm, command: e.target.value })}
                      placeholder="npx"
                      className="kb-input kb-mono text-xs"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="kb-label">{text('参数（每行一个）', 'Args (one per line)')}</label>
                    <textarea
                      rows={3}
                      value={mcpForm.argsText}
                      onChange={(e) => setMcpForm({ ...mcpForm, argsText: e.target.value })}
                      placeholder={'-y\n@modelcontextprotocol/server-postgres'}
                      className="kb-input kb-mono text-xs"
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="sm:col-span-2">
                    <label className="kb-label">MCP URL *</label>
                    <input
                      required
                      value={mcpForm.url}
                      onChange={(e) => setMcpForm({ ...mcpForm, url: e.target.value })}
                      placeholder="https://mcp.internal.example.com/loki"
                      className="kb-input kb-mono text-xs"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="kb-label">{text('鉴权模板（绝不填明文密钥，外部服务禁止复用内置凭据）', 'Auth template (no plaintext secrets; built-in credential isolated)')}</label>
                    <select
                      value={mcpForm.authMode}
                      onChange={(e) => setMcpForm({ ...mcpForm, authMode: e.target.value as any })}
                      className="kb-input text-xs"
                    >
                      <option value="env_bearer">{text('环境变量 Bearer Token（自动生成 Bearer ${VAR}）', 'Env Bearer Token (Bearer ${VAR})')}</option>
                      {mcpForm.authMode === 'kubeberth_token' && (
                        <option value="kubeberth_token" disabled>
                          {text('已弃用：外部服务不可复用内置凭据（请改为独立环境变量）', 'Deprecated: external MCP cannot reuse built-in token')}
                        </option>
                      )}
                      <option value="env_headers">{text('自定义占位符 Header', 'Custom placeholder headers')}</option>
                      <option value="none">{text('无需鉴权（内网只读）', 'No auth')}</option>
                    </select>
                  </div>
                  {mcpForm.authMode === 'env_headers' && (
                    <div className="sm:col-span-2">
                      <label className="kb-label">{text('Header 模板（每行 Key: ${ENV_VAR}）', 'Headers (Key: ${ENV_VAR})')}</label>
                      <textarea
                        rows={2}
                        value={mcpForm.headersText}
                        onChange={(e) => setMcpForm({ ...mcpForm, headersText: e.target.value })}
                        placeholder="X-API-Key: ${INTERNAL_API_KEY}"
                        className="kb-input kb-mono text-xs"
                      />
                    </div>
                  )}
                </>
              )}

              <div className="sm:col-span-2">
                <label className="kb-label">{text('用途说明', 'Description')}</label>
                <input
                  value={mcpForm.description}
                  onChange={(e) => setMcpForm({ ...mcpForm, description: e.target.value })}
                  placeholder={text('向开发者说明这个 MCP 用来查什么', 'Explain what developers use this MCP for')}
                  className="kb-input text-xs"
                />
              </div>

              <div className="sm:col-span-2 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="kb-label !mb-0">{text('需要开发者本机配置的环境变量（仅声明变量名）', 'Required developer env vars (names only)')}</label>
                  <button
                    type="button"
                    onClick={() => setMcpForm((f) => ({ ...f, envKeys: [...f.envKeys, { name: '', description: '', required: true }] }))}
                    className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    + {text('添加变量', 'Add env key')}
                  </button>
                </div>
                {mcpForm.envKeys.map((ek, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <input
                      value={ek.name}
                      onChange={(e) => {
                        const next = [...mcpForm.envKeys];
                        next[idx] = { ...next[idx], name: e.target.value };
                        setMcpForm({ ...mcpForm, envKeys: next });
                      }}
                      placeholder="LOKI_TOKEN"
                      className="kb-input kb-mono text-xs col-span-4 !py-1.5"
                    />
                    <input
                      value={ek.description || ''}
                      onChange={(e) => {
                        const next = [...mcpForm.envKeys];
                        next[idx] = { ...next[idx], description: e.target.value };
                        setMcpForm({ ...mcpForm, envKeys: next });
                      }}
                      placeholder={text('获取方式说明', 'How to obtain')}
                      className="kb-input text-xs col-span-7 !py-1.5"
                    />
                    <button
                      type="button"
                      onClick={() => setMcpForm((f) => ({ ...f, envKeys: f.envKeys.filter((_, i) => i !== idx) }))}
                      className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer col-span-1 justify-self-center"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
              <button type="button" onClick={() => setShowMcpModal(false)} className="kb-btn-secondary">
                {text('取消', 'Cancel')}
              </button>
              <button type="submit" disabled={saving} className="kb-btn-primary">
                {editMcpId ? text('保存配置', 'Save') : text('登记 MCP', 'Register MCP')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
