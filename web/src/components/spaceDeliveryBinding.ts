import type { RegistryConfig, SourceRepository, Space } from '../api';

export interface CreateDefaultRegistryOpts {
  currentValue?: string;
  manuallySelected?: boolean;
}

export interface SourcePresetOrigin {
  presetId: string;
  teamId: string;
  url: string;
}

export type SpaceRegistryBindingState = 'bound' | 'unbound' | 'stale' | 'load_failed';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_SOURCE_BRANCH_LEN = 255;
const FORBIDDEN_BRANCH_CHARS_RE = /[\\:*?[\]~^'"`;|&$<>@]/;
const OCI_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const OCI_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const OCI_REPO_SEG_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

function hasDecodedControlChar(s: string): boolean {
  try {
    const decoded = decodeURIComponent(s);
    return CONTROL_CHAR_RE.test(decoded);
  } catch {
    return false;
  }
}

/**
 * Resolves the preselected container registry ONLY for new-space creation.
 * - Only considers registries visible to the current user (`visibleRegistries`).
 * - Preselects only when there is a unique `isDefault === true` registry; returns `''`
 *   when none or multiple defaults exist.
 * - Never overrides a manual choice (including an explicit empty skip `''`).
 * - Never applies to existing spaces (edit flows must keep `space.registryId`).
 */
export function resolveDefaultRegistryForCreate(
  visibleRegistries: Pick<RegistryConfig, 'id' | 'isDefault'>[],
  opts?: CreateDefaultRegistryOpts
): string {
  if (opts?.manuallySelected) {
    return opts.currentValue ?? '';
  }
  if (opts?.currentValue && visibleRegistries.some((r) => r?.id === opts.currentValue)) {
    return opts.currentValue;
  }
  const defaults = visibleRegistries.filter((r) => r && r.isDefault === true && Boolean(r.id));
  return defaults.length === 1 ? defaults[0].id : '';
}

/**
 * Classifies a space's container registry binding state so callers never conflate
 * unbound spaces, stale/missing bindings, and registry-list load failures.
 */
export function classifySpaceRegistryBinding(
  registryId: string | undefined,
  registries: Pick<RegistryConfig, 'id'>[],
  registriesLoadFailed = false
): SpaceRegistryBindingState {
  if (registriesLoadFailed) return 'load_failed';
  const id = (registryId || '').trim();
  if (!id) return 'unbound';
  return registries.some((r) => r && r.id === id) ? 'bound' : 'stale';
}

/**
 * Validates an HTTPS Git URL matching backend Go rules:
 * - No ASCII control characters (raw or URL-decoded)
 * - Must be `https://` with non-empty host
 * - No embedded credentials (`user:pass@` / `token@`)
 * - No query string (`?`) or fragment (`#`)
 * Never echoes raw input in returned error messages.
 */
export function validateSourceRepoUrl(rawUrl: string, zh: boolean): string | null {
  if (CONTROL_CHAR_RE.test(rawUrl || '') || hasDecodedControlChar(rawUrl || '')) {
    return zh ? '仓库地址不能包含控制字符或换行。' : 'Repository URL must not contain control characters.';
  }
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return zh ? '请填写 HTTPS Git 仓库地址。' : 'HTTPS Git repository URL is required.';
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return zh ? '仓库地址不能包含查询参数（?）或片段（#）。' : 'Repository URL must not include query parameters (?) or fragments (#).';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return zh ? '请输入合法的 HTTPS Git 地址（例如 https://github.com/org/repo.git）。' : 'Enter a valid HTTPS Git URL (e.g. https://github.com/org/repo.git).';
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return zh ? '仅支持 HTTPS 链接，不允许 HTTP、SSH 或本地路径。' : 'Only HTTPS URLs are allowed (no HTTP, SSH, or local paths).';
  }
  if (parsed.username || parsed.password) {
    return zh ? '禁止在链接中内含账号、密码或访问令牌。' : 'URL must not contain embedded credentials or access tokens.';
  }
  if (parsed.search || parsed.hash) {
    return zh ? '仓库地址不能包含查询参数（?）或片段（#）。' : 'Repository URL must not include query parameters (?) or fragments (#).';
  }
  return null;
}

/**
 * Validates an optional Git branch/ref name matching backend Go `store.ValidateSourceBranch`.
 * Empty input is allowed. Never echoes raw input in error messages.
 */
export function validateSourceRepoBranch(rawBranch: string | undefined, zh: boolean): string | null {
  if (!rawBranch) return null;
  if (CONTROL_CHAR_RE.test(rawBranch)) {
    return zh ? '分支名不能包含控制字符或换行。' : 'Branch name must not contain control characters.';
  }
  const s = rawBranch.trim();
  if (!s) return null;
  const invalidMsg = zh
    ? '分支名格式不合法：不能含空白、控制字符、..、//、@{、特殊符号，也不能以 - / . 开头或以 / . .lock 结尾。'
    : 'Invalid Git branch/ref: cannot contain spaces, control characters, .., //, @{, unsafe symbols, or invalid prefix/suffix.';
  if (s.length > MAX_SOURCE_BRANCH_LEN) return invalidMsg;
  if (/\s/.test(s) || hasDecodedControlChar(s)) return invalidMsg;
  if (
    s.startsWith('-') ||
    s.startsWith('/') ||
    s.startsWith('.') ||
    s.endsWith('/') ||
    s.endsWith('.') ||
    s.endsWith('.lock')
  ) {
    return invalidMsg;
  }
  if (s.includes('..') || s.includes('//') || s.includes('@{') || FORBIDDEN_BRANCH_CHARS_RE.test(s)) {
    return invalidMsg;
  }
  return null;
}

/**
 * Validates a reusable Git source repository entry before submission.
 */
export function validateSourceRepoPresetInput(
  input: { name: string; teamId: string; url: string; branch?: string },
  zh: boolean
): string | null {
  const name = (input.name || '').trim();
  const teamId = (input.teamId || '').trim();
  if (!name) return zh ? '请填写仓库名称。' : 'Repository name is required.';
  if (CONTROL_CHAR_RE.test(input.name || '')) {
    return zh ? '仓库名称不能包含控制字符。' : 'Repository name must not contain control characters.';
  }
  if (!teamId) return zh ? '请选择所属团队。' : 'Team is required.';
  const urlErr = validateSourceRepoUrl(input.url, zh);
  if (urlErr) return urlErr;
  const branchErr = validateSourceRepoBranch(input.branch, zh);
  if (branchErr) return branchErr;
  return null;
}

/**
 * Strictly filters source repository entries to a single team so switching teams never leaks entries.
 */
export function filterSourceReposForTeam(
  repos: SourceRepository[],
  teamId?: string
): SourceRepository[] {
  const tid = (teamId || '').trim();
  if (!tid) return [];
  return (repos || []).filter((r) => r && r.teamId === tid);
}

/**
 * Validates a platform container registry URL (`host[:port][/path]` or `https://host[:port][/path]`).
 * - Allows `http://` only when `insecure` is explicitly checked.
 * - Rejects embedded credentials (`user:pass@`), query strings (`?`), fragments (`#`),
 *   control characters, whitespace, and empty path segments.
 * - Never echoes raw input in error messages.
 */
export function validateRegistryUrlInput(
  rawUrl: string,
  zh: boolean,
  opts?: { insecure?: boolean }
): string | null {
  if (CONTROL_CHAR_RE.test(rawUrl || '') || hasDecodedControlChar(rawUrl || '')) {
    return zh ? '仓库地址不能包含控制字符或换行。' : 'Registry URL must not contain control characters.';
  }
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return zh ? '请填写镜像仓库地址。' : 'Registry URL is required.';
  }
  if (/\s/.test(trimmed)) {
    return zh ? '仓库地址不能包含空白字符。' : 'Registry URL must not contain whitespace.';
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return zh ? '仓库地址不能包含查询参数（?）或片段（#）。' : 'Registry URL must not include query parameters (?) or fragments (#).';
  }
  if (trimmed.includes('@')) {
    return zh ? '请勿在仓库地址中内嵌账号或凭据，请使用下方单独的认证字段。' : 'Do not embed credentials in Registry URL; use the separate username/password fields.';
  }
  const hasScheme = trimmed.includes('://');
  if (hasScheme) {
    if (/^http:\/\//i.test(trimmed)) {
      if (!opts?.insecure) {
        return zh ? '使用 http:// 仓库地址需同时勾选「允许 HTTP 非加密访问」，否则请使用 https:// 或直接填写 host:port。' : 'http:// requires "Allow insecure HTTP"; otherwise use https:// or bare host:port.';
      }
    } else if (!/^https:\/\//i.test(trimmed)) {
      return zh ? '仅支持 host:port/path 或 https:// 地址。' : 'Only host:port/path or https:// URLs are supported.';
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
  } catch {
    return zh ? '请输入合法的镜像仓库地址（例如 registry.example.com 或 https://registry.example.com/org）。' : 'Enter a valid registry URL (e.g. registry.example.com or https://registry.example.com/org).';
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return zh ? '镜像仓库地址格式不合法或包含不允许的凭据/查询参数。' : 'Invalid registry URL or disallowed credentials/query parameters.';
  }
  const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (parsed.pathname.includes('//') || (cleanPath && cleanPath.split('/').some((seg) => !seg))) {
    return zh ? '镜像仓库地址不能包含空路径段。' : 'Registry URL must not contain empty path segments.';
  }
  return null;
}

/**
 * Validates an explicit OCI `targetImage` in the build modal.
 * Empty input is allowed (optional when a registry is bound).
 * Rejects http(s):// schemes, embedded credentials, query/fragment, empty segments, and invalid tags.
 * Never echoes raw input in returned error messages.
 */
export function validateTargetImageInput(rawImage: string, zh: boolean): string | null {
  if (!rawImage || !rawImage.trim()) return null;
  if (CONTROL_CHAR_RE.test(rawImage) || hasDecodedControlChar(rawImage)) {
    return zh ? '目标镜像不能包含控制字符或换行。' : 'Target image must not contain control characters.';
  }
  const s = rawImage.trim();
  if (/\s/.test(s)) {
    return zh ? '目标镜像不能包含空白字符。' : 'Target image must not contain whitespace.';
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) || s.includes('://')) {
    return zh ? '目标镜像不能包含 http:// 或 https:// 协议前缀，请使用 OCI 格式（如 registry.example.com/org/app:v1）。' : 'Target image must not include http(s)://; use OCI format (e.g. registry.example.com/org/app:v1).';
  }
  if (s.includes('?') || s.includes('#')) {
    return zh ? '目标镜像不能包含查询参数（?）或片段（#）。' : 'Target image must not include query parameters (?) or fragments (#).';
  }
  if (s.startsWith('/') || s.endsWith('/') || s.includes('//')) {
    return zh ? '目标镜像不能包含空路径段。' : 'Target image must not contain empty path segments.';
  }

  // Separate optional @digest; reject any @ before the first slash (embedded user@host credentials)
  let nameAndTag = s;
  const atIdx = s.indexOf('@');
  if (atIdx !== -1) {
    const firstSlash = s.indexOf('/');
    if (firstSlash === -1 || atIdx < firstSlash) {
      return zh ? '目标镜像不能包含内嵌账号或凭据，请通过绑定镜像仓库提供认证。' : 'Target image must not contain embedded credentials; bind a registry for authentication.';
    }
    const digest = s.slice(atIdx + 1);
    if (!OCI_DIGEST_RE.test(digest)) {
      return zh ? '目标镜像包含不合法的 @ 凭据或摘要格式。' : 'Target image contains invalid credentials or digest format.';
    }
    nameAndTag = s.slice(0, atIdx);
  }

  const lastSlash = nameAndTag.lastIndexOf('/');
  const colonIdx = nameAndTag.indexOf(':', lastSlash + 1);
  let repoPath = nameAndTag;
  if (colonIdx !== -1) {
    const tag = nameAndTag.slice(colonIdx + 1);
    if (!OCI_TAG_RE.test(tag)) {
      return zh ? '目标镜像标签格式不合法（仅允许字母、数字、下划线、点或短横线，且不能以点或短横线开头）。' : 'Invalid target image tag format.';
    }
    repoPath = nameAndTag.slice(0, colonIdx);
  }

  const segments = repoPath.split('/');
  if (segments.length < 2 || segments.some((seg) => !seg)) {
    return zh ? '目标镜像格式不合法，应包含仓库地址与镜像路径（如 registry.example.com/org/app:v1）。' : 'Target image must include registry host and repository path (e.g. registry.example.com/org/app:v1).';
  }

  // Validate host[:port] first segment
  try {
    const hostCheck = new URL(`https://${segments[0]}`);
    if (!hostCheck.hostname || hostCheck.username || hostCheck.password) {
      return zh ? '目标镜像仓库主机格式不合法。' : 'Invalid registry host in target image.';
    }
  } catch {
    return zh ? '目标镜像仓库主机格式不合法。' : 'Invalid registry host in target image.';
  }

  // Validate repository path segments after host
  for (let i = 1; i < segments.length; i++) {
    if (!OCI_REPO_SEG_RE.test(segments[i])) {
      return zh ? '目标镜像路径段仅允许小写字母、数字及 ._ - 分隔符。' : 'Target image path segments must use lowercase letters, digits, and . _ - separators.';
    }
  }
  return null;
}

/**
 * Applies a selected team Git entry into a space form.
 */
export function applySourceRepoPresetSelection(
  preset: Pick<SourceRepository, 'id' | 'teamId' | 'url' | 'branch'> | undefined,
  current: { sourceRef: string; sourceBranch: string }
): { sourceRef: string; sourceBranch: string; origin: SourcePresetOrigin | null } {
  if (!preset) return { ...current, origin: null };
  const url = (preset.url || '').trim();
  return {
    sourceRef: url,
    sourceBranch: (preset.branch || '').trim(),
    origin: {
      presetId: preset.id,
      teamId: preset.teamId,
      url,
    },
  };
}

/**
 * Handles actively clearing the registered source repository dropdown back to "".
 * - If current inputs came from a selected registered repo (`origin !== null`), clears BOTH
 *   `sourceRef` and `sourceBranch` so they cannot remain and leak into another team.
 * - If current inputs were typed manually (`origin === null`), preserves manual inputs.
 */
export function clearSourceRepoPresetSelection(
  current: { sourceRef: string; sourceBranch: string },
  origin: SourcePresetOrigin | null
): { sourceRef: string; sourceBranch: string; origin: SourcePresetOrigin | null; cleared: boolean } {
  if (origin) {
    return { sourceRef: '', sourceBranch: '', origin: null, cleared: true };
  }
  return { sourceRef: current.sourceRef, sourceBranch: current.sourceBranch, origin: null, cleared: false };
}

/**
 * Handles switching team in the Create Space modal:
 * - If current sourceRef/sourceBranch originated from a previous team's registered entry
 *   (even if the user later edited the branch!), BOTH sourceRef and sourceBranch are cleared
 *   so a cross-team repository is never carried over.
 * - If the user typed sourceRef completely manually (origin === null), manual inputs are preserved.
 */
export function transitionSourceOnTeamChange(
  nextTeamId: string,
  current: { sourceRef: string; sourceBranch: string },
  origin: SourcePresetOrigin | null
): { sourceRef: string; sourceBranch: string; origin: SourcePresetOrigin | null; clearedFromPreset: boolean } {
  const next = (nextTeamId || '').trim();
  if (origin && origin.teamId !== next) {
    return {
      sourceRef: '',
      sourceBranch: '',
      origin: null,
      clearedFromPreset: true,
    };
  }
  return {
    sourceRef: current.sourceRef,
    sourceBranch: current.sourceBranch,
    origin,
    clearedFromPreset: false,
  };
}

/**
 * Submit-time guard for space create/edit:
 * - Rejects any mismatch between a selected team repository entry and the target space team.
 * - Validates non-empty sourceRef & sourceBranch against the same HTTPS/no-query/no-fragment/no-ctrl/branch rules as Go.
 */
export function validateSpaceSourceBeforeSubmit(
  input: {
    targetTeamId: string;
    sourceRef: string;
    sourceBranch?: string;
    origin: SourcePresetOrigin | null;
  },
  zh: boolean
): string | null {
  const targetTeam = (input.targetTeamId || '').trim();
  if (input.origin && targetTeam && input.origin.teamId !== targetTeam) {
    return zh
      ? '所选源码仓库不属于当前团队，请重新选择或清空后再提交。'
      : 'Selected source repository does not belong to the current team. Reselect or clear it before submitting.';
  }
  if ((input.sourceRef || '').trim()) {
    const urlErr = validateSourceRepoUrl(input.sourceRef, zh);
    if (urlErr) return urlErr;
    const branchErr = validateSourceRepoBranch(input.sourceBranch, zh);
    if (branchErr) return branchErr;
  }
  return null;
}

/**
 * Updates build modal gitRef when the user changes gitUrl:
 * - If the user explicitly edited gitRef (`branchManuallyEdited === true`), always respect their input.
 * - If gitUrl changes away from the space's bound repo, reset auto-filled branch to `'main'`
 *   so a bound non-main branch (e.g. `release/v2`) is never carried onto a different repository.
 * - If gitUrl changes back to the space's bound repo, restore the bound branch (or `'main'`).
 */
export function resolveBuildGitRefOnUrlChange(opts: {
  nextUrl: string;
  currentRef: string;
  boundUrl: string;
  boundBranch: string;
  branchManuallyEdited: boolean;
}): string {
  if (opts.branchManuallyEdited) return opts.currentRef;
  const next = (opts.nextUrl || '').trim();
  const bound = (opts.boundUrl || '').trim();
  if (bound && next === bound) {
    return (opts.boundBranch || '').trim() || 'main';
  }
  return 'main';
}

export interface BuildTargetSummary {
  hasTarget: boolean;
  blocked: boolean;
  bindingState: SpaceRegistryBindingState;
  tone: 'ready' | 'warn';
  pushActor: string;
  destination: string;
  detail: string;
}

function normalizeRegistryBase(url: string, namespacePrefix?: string): { host: string; prefix: string } {
  const clean = (url || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const host = clean.toLowerCase();
  const ns = (namespacePrefix || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  return { host, prefix: ns ? `${host}/${ns}` : host };
}

function formatRegistryOciPrefix(url: string, namespacePrefix?: string): string {
  const cleanUrl = (url || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const cleanNs = (namespacePrefix || '').trim().replace(/^\/+|\/+$/g, '');
  return cleanNs ? `${cleanUrl}/${cleanNs}` : cleanUrl;
}

/**
 * Computes a clear, pre-build explanation of who pushes the image and where it goes.
 * - Distinguishes unbound, stale/unavailable binding, and registry-list load failures.
 * - Never claims credential reuse when an explicit `targetImage` points to a different registry,
 *   and blocks explicit targets outside the bound registry or its configured namespacePrefix.
 */
export function resolveBuildTargetSummary(
  space: Pick<Space, 'registryId'> | null | undefined,
  registries: Pick<RegistryConfig, 'id' | 'name' | 'url' | 'namespacePrefix'>[],
  form: { appName: string; targetImage: string },
  zh: boolean,
  opts?: { registriesLoadFailed?: boolean }
): BuildTargetSummary {
  const explicit = (form.targetImage || '').trim();
  const app = (form.appName || '').trim() || (zh ? '<应用名>' : '<app-name>');
  const bindingState = classifySpaceRegistryBinding(space?.registryId, registries, Boolean(opts?.registriesLoadFailed));
  const bound = bindingState === 'bound' ? registries.find((r) => r.id === space?.registryId) : undefined;
  const pushActor = zh ? '集群内 Kaniko 构建任务' : 'In-cluster Kaniko build job';

  if (bindingState === 'load_failed') {
    return {
      hasTarget: Boolean(explicit),
      blocked: false,
      bindingState,
      tone: 'warn',
      pushActor,
      destination: explicit,
      detail: zh
        ? '暂时无法读取镜像仓库列表，无法核对本空间绑定状态；请刷新后重试。'
        : 'Registry list failed to load; cannot verify this space registry binding right now.',
    };
  }

  if (bindingState === 'stale') {
    return {
      hasTarget: false,
      blocked: true,
      bindingState,
      tone: 'warn',
      pushActor,
      destination: '',
      detail: zh
        ? '本空间绑定的镜像仓库已失效或当前不可见，请先在空间设置中重新绑定有效镜像仓库或清空绑定后再构建。'
        : 'The bound container registry is missing or unavailable. Rebind a valid registry or clear it in Space Settings before building.',
    };
  }

  if (explicit) {
    const imgErr = validateTargetImageInput(explicit, zh);
    if (imgErr) {
      return {
        hasTarget: false,
        blocked: true,
        bindingState,
        tone: 'warn',
        pushActor,
        destination: '',
        detail: imgErr,
      };
    }
    if (bound) {
      const { host, prefix } = normalizeRegistryBase(bound.url, bound.namespacePrefix);
      const explicitNorm = explicit.toLowerCase();
      const sameHost = host !== '' && explicitNorm.startsWith(`${host}/`);
      const withinPrefix = prefix !== '' && explicitNorm.startsWith(`${prefix}/`);
      if (!sameHost) {
        return {
          hasTarget: false,
          blocked: true,
          bindingState,
          tone: 'warn',
          pushActor,
          destination: explicit,
          detail: zh
            ? `目标镜像不在本空间已绑定镜像仓库（${prefix}）下，不会复用原仓库凭据，且不允许跨绑定仓库推送。`
            : `Target image is outside the bound registry (${prefix}); credentials will not be reused and cross-registry push is blocked.`,
        };
      }
      if (!withinPrefix) {
        return {
          hasTarget: false,
          blocked: true,
          bindingState,
          tone: 'warn',
          pushActor,
          destination: explicit,
          detail: zh
            ? `目标镜像超出本空间绑定仓库的目录前缀（${prefix}/），不允许跨目录推送。`
            : `Target image is outside the bound registry prefix (${prefix}/); cross-prefix push is blocked.`,
        };
      }
      return {
        hasTarget: true,
        blocked: false,
        bindingState,
        tone: 'ready',
        pushActor,
        destination: explicit,
        detail: zh
          ? `由集群内构建任务拉取源码并推送至 ${explicit}（复用已绑定仓库「${bound.name}」凭据）。`
          : `Built in-cluster and pushed to ${explicit} (reusing credentials from bound registry "${bound.name}").`,
      };
    }
    return {
      hasTarget: true,
      blocked: false,
      bindingState,
      tone: 'ready',
      pushActor,
      destination: explicit,
      detail: zh
        ? `由集群内构建任务拉取源码并推送至 ${explicit}（本空间未绑定镜像仓库，无自动推送凭据）。`
        : `Built in-cluster and pushed to ${explicit} (no registry bound; no push credentials will be injected).`,
    };
  }

  if (bound) {
    const base = formatRegistryOciPrefix(bound.url, bound.namespacePrefix);
    const dest = `${base}/${app}:<tag>`;
    return {
      hasTarget: true,
      blocked: false,
      bindingState,
      tone: 'ready',
      pushActor,
      destination: dest,
      detail: zh
        ? `由集群内构建任务拉取源码，自动推送至本空间绑定的「${bound.name}」（${dest}）。`
        : `Built in-cluster and pushed to space-bound registry "${bound.name}" (${dest}).`,
    };
  }

  return {
    hasTarget: false,
    blocked: false,
    bindingState,
    tone: 'warn',
    pushActor,
    destination: '',
    detail: zh
      ? '本空间尚未绑定镜像仓库。请先在空间设置中绑定镜像仓库，或在下方手动填写完整目标镜像地址。'
      : 'No container registry is bound to this space. Bind one in Space Settings or enter a full target image below.',
  };
}
