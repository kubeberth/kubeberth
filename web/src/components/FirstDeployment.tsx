import { useEffect, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Container,
  ExternalLink,
  GitBranch,
  Globe,
  Layers,
  Rocket,
  Server,
  Sparkles,
  Users,
} from 'lucide-react';
import { Cluster, KubeconfigToken, RegistryConfig, Space, SpaceTemplate, Team, TokenSummary } from '../api';
import { isProduction } from './ProductionReview';
import { StageArt } from './StageArt';
import { guideURL } from './SetupGuide';
import {
  buildOnboardVerifyStorageKey,
  computeOnboardProgress,
  GatewayHealthState,
  OnboardEnvRow,
  OnboardStep,
} from './onboardState';

const ONBOARD_COLLAPSE_PREFIX = 'kb_onboard_collapsed_v2:';

interface Props {
  zh: boolean;
  admin: boolean;
  clusters: Cluster[];
  teams: Team[];
  spaces?: Space[];
  tokens?: KubeconfigToken[] | null;
  tokenSummary?: TokenSummary | null;
  registries?: RegistryConfig[] | null;
  gatewayStates?: Record<string, GatewayHealthState>;
  templates?: SpaceTemplate[] | null;
  onGuide: () => void;
}

const STEP_ICONS = new Map<OnboardStep['id'], LucideIcon>([
  ['connect-cluster', Server],
  ['prepare-env', Container],
  ['team-space', Users],
  ['invite-pack', Sparkles],
  ['first-deploy', Rocket],
]);

const ENV_ICONS = new Map<OnboardEnvRow['id'], LucideIcon>([
  ['gateway', Globe],
  ['registry', Container],
  ['git', GitBranch],
]);

function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // ignore storage errors
  }
}

function EnvRows({ rows, zh }: { rows: OnboardEnvRow[]; zh: boolean }) {
  return (
    <div className="kb-env-rows" role="group" aria-label={zh ? '研发环境状态' : 'Development environment status'}>
      {rows.map((row) => {
        const Icon = ENV_ICONS.get(row.id) || Globe;
        const toneClass =
          row.tone === 'good'
            ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            : row.tone === 'attention'
              ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
              : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300';
        return (
          <div key={row.id} className="kb-env-row">
            <div className="kb-env-main">
              <Icon size={14} />
              <strong>{row.name}</strong>
              <span className="kb-env-purpose">{row.purpose}</span>
            </div>
            <div className="kb-env-right">
              <span className={`px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap ${toneClass}`}>
                {row.statusLabel}
              </span>
              {row.href && row.actionLabel && (
                <a href={row.href} className="kb-text-link text-xs whitespace-nowrap inline-flex items-center gap-0.5">
                  {row.actionLabel}
                  <ChevronRight size={13} />
                </a>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function FirstDeployment({
  zh,
  admin,
  clusters,
  teams,
  spaces = [],
  tokens = null,
  tokenSummary,
  registries = null,
  gatewayStates = {},
  onGuide,
}: Props) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const { steps, envRows } = computeOnboardProgress({
    zh,
    admin,
    clusters,
    teams,
    spaces,
    tokens,
    tokenSummary,
    registries,
    gatewayStates,
    verifiedDeploy: false,
  });

  const next = steps.findIndex((i) => !i.done && !i.optional);
  const nextIdx = next >= 0 ? next : steps.findIndex((i) => !i.done);
  const nextStep = nextIdx >= 0 ? steps[nextIdx] : steps[steps.length - 1];

  const connectedCluster = clusters.find((c) => c.status === 'connected') || clusters[0];
  const gwState: GatewayHealthState = !connectedCluster
    ? 'unconfigured'
    : !connectedCluster.poolConfig?.gatewayPlugin || connectedCluster.poolConfig.gatewayPlugin === 'none'
      ? 'unconfigured'
      : gatewayStates[connectedCluster.id] || 'unknown';
  const gwHref = connectedCluster
    ? `#/clusters/components?cluster=${encodeURIComponent(connectedCluster.id)}`
    : '#/clusters';
  const gwReady = gwState === 'ok';

  return (
    <section className="kb-sheet kb-new-user">
      <div className="kb-start-intro">
        <div>
          <span className="kb-line">
            <Sparkles size={16} />
            {text('首次使用引导', 'Getting started')}
          </span>
          <h2>{text('按 5 步完成首次部署与验证', 'Complete your first deployment in 5 steps')}</h2>
          <p>
            {text(
              'KubeBerth 默认不会在新建集群中静默安装网关，以免改动你的网络。请先按访问方式二选一：',
              'KubeBerth does not silently install a gateway on new clusters to avoid changing your network. Pick your access path:'
            )}
          </p>
        </div>
        <StageArt stage="dev" />
      </div>

      <div
        className="grid grid-cols-1 sm:grid-cols-2 gap-2"
        role="group"
        aria-label={text('选择访问方式', 'Choose access path')}
      >
        <a
          href="#/spaces"
          className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-900/50 hover:border-indigo-300 dark:hover:border-indigo-500/40 px-3 py-2.5 flex items-center justify-between gap-2 transition-colors min-w-0"
        >
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <Layers size={14} className="text-slate-500 shrink-0" />
              <span>{text('只在集群内运行', 'Cluster-internal only')}</span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
              {text('无需网关，直接建空间开始使用', 'No gateway required — create a space directly')}
            </p>
          </div>
          <ChevronRight size={15} className="text-slate-400 shrink-0" />
        </a>

        {admin ? (
          <a
            href={gwHref}
            className={`rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 transition-colors min-w-0 ${
              gwReady
                ? 'border-emerald-200/80 dark:border-emerald-500/30 bg-emerald-50/50 dark:bg-emerald-500/10 hover:border-emerald-300'
                : 'border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-900/50 hover:border-indigo-300 dark:hover:border-indigo-500/40'
            }`}
          >
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                <Globe size={14} className={gwReady ? 'text-emerald-600 dark:text-emerald-400 shrink-0' : 'text-indigo-500 shrink-0'} />
                <span>{text('需要域名访问', 'Need domain access')}</span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
                {gwReady
                  ? text('已检测到就绪网关（外部可达性请另核 DNS/端口）', 'Ready gateway detected (verify external DNS/ports separately)')
                  : text('不会自动安装，点击去安装或接入可用网关', 'Not auto-installed — install or connect an available gateway')}
              </p>
            </div>
            <ChevronRight size={15} className="text-slate-400 shrink-0" />
          </a>
        ) : (
          <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-900/50 px-3 py-2.5 min-w-0">
            <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <Globe size={14} className={gwReady ? 'text-emerald-600 dark:text-emerald-400 shrink-0' : 'text-indigo-500 shrink-0'} />
              <span>{text('需要域名访问', 'Need domain access')}</span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
              {gwReady
                ? text('已检测到就绪网关（外部可达性请另核）', 'Ready gateway detected (verify external access separately)')
                : text('请联系平台管理员安装或接入可用网关', 'Ask a platform admin to install or connect a gateway')}
            </p>
          </div>
        )}
      </div>

      <EnvRows rows={envRows} zh={zh} />
      <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed">
        {text(
          '镜像仓库由平台统一登记、项目空间按需选择；Git 指向各项目自己的仓库。两者均按使用场景决定是否配置。',
          'Registries are registered at platform level and selected per space; Git points to each project repo. Both are optional depending on your scenario.'
        )}
      </p>

      <ol>
        {steps.map((step, index) => {
          const Icon = STEP_ICONS.get(step.id) || Server;
          const content = (
            <>
              <span className="kb-step-icon">{step.done ? <Check size={16} /> : <Icon size={16} />}</span>
              <div>
                <strong>
                  {text(`第 ${index + 1} 步 · ${step.label}`, `Step ${index + 1} · ${step.label}`)}
                </strong>
                <p>{step.info}</p>
              </div>
              {step.stateLabel && !step.done && (
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] whitespace-nowrap shrink-0">
                  {step.stateLabel}
                </span>
              )}
              {index === nextIdx && !step.done && (
                <span className="kb-step-next">{text('下一步', 'Next')}</span>
              )}
              {step.href && <ChevronRight size={17} />}
            </>
          );
          return (
            <li key={step.id} data-ready={step.done}>
              {step.href ? <a href={step.href}>{content}</a> : <div>{content}</div>}
            </li>
          );
        })}
      </ol>

      <div className="kb-start-footer">
        {nextStep?.href ? (
          <a href={nextStep.href} className="kb-btn-primary">
            {text(`继续：${nextStep.label}`, `Continue: ${nextStep.label}`)}
            <ArrowRight size={15} />
          </a>
        ) : (
          <button className="kb-btn-primary" onClick={onGuide}>
            {text('查看新手指南', 'Open guide')}
            <ArrowRight size={15} />
          </button>
        )}
        <a href="#/teams/invites" className="kb-text-link">
          {text('或生成邀请链接', 'Or invite teammates')}
          <ArrowRight size={14} />
        </a>
        <button className="kb-text-link" onClick={onGuide}>
          {text('展开图文步骤', 'Step-by-step drawer')}
        </button>
      </div>
    </section>
  );
}

export function OnboardContinuationCard({
  zh,
  admin,
  clusters,
  teams,
  spaces,
  tokens,
  tokenSummary,
  registries,
  gatewayStates,
  userScope = '',
  selectedClusterId = 'all',
  isExistingEnv = false,
}: {
  zh: boolean;
  admin: boolean;
  clusters: Cluster[];
  teams: Team[];
  spaces: Space[];
  tokens?: KubeconfigToken[] | null;
  tokenSummary?: TokenSummary | null;
  registries?: RegistryConfig[] | null;
  gatewayStates: Record<string, GatewayHealthState>;
  userScope?: string;
  selectedClusterId?: string;
  isExistingEnv?: boolean;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const safeUserScope = userScope.trim();
  const hasUserScope = safeUserScope.length > 0;
  const primarySpace = spaces[0];
  const spaceScope = primarySpace
    ? `${primarySpace.id}:${primarySpace.namespace || ''}`
    : '';
  const verifyKey =
    hasUserScope && primarySpace
      ? buildOnboardVerifyStorageKey(
          safeUserScope,
          selectedClusterId || primarySpace.clusterId,
          spaceScope
        )
      : '';
  const collapseKey = hasUserScope
    ? `${ONBOARD_COLLAPSE_PREFIX}${encodeURIComponent(safeUserScope)}:${encodeURIComponent(selectedClusterId || 'all')}`
    : '';

  const readVerified = (key: string): boolean => Boolean(key && readStorage(key) === '1');
  const readCollapsed = (key: string): boolean => {
    if (!key) return isExistingEnv;
    const saved = readStorage(key);
    if (saved === '1') return true;
    if (saved === '0') return false;
    return isExistingEnv;
  };

  // Key state by current scope so switching users, clusters, spaces, or namespaces
  // never leaks stale state even for a single render frame.
  const [verifiedState, setVerifiedState] = useState<{ key: string; value: boolean }>(() => ({
    key: verifyKey,
    value: readVerified(verifyKey),
  }));
  const [collapsedState, setCollapsedState] = useState<{ key: string; value: boolean }>(() => ({
    key: collapseKey,
    value: readCollapsed(collapseKey),
  }));

  const verified = verifiedState.key === verifyKey ? verifiedState.value : readVerified(verifyKey);
  const collapsed = collapsedState.key === collapseKey ? collapsedState.value : readCollapsed(collapseKey);

  useEffect(() => {
    setVerifiedState({ key: verifyKey, value: readVerified(verifyKey) });
  }, [verifyKey]);

  useEffect(() => {
    setCollapsedState({ key: collapseKey, value: readCollapsed(collapseKey) });
  }, [collapseKey, isExistingEnv]);

  const { steps, envRows, allDone } = computeOnboardProgress({
    zh,
    admin,
    clusters,
    teams,
    spaces,
    tokens,
    tokenSummary,
    registries,
    gatewayStates,
    verifiedDeploy: Boolean(hasUserScope && primarySpace && verified),
  });

  const pendingSteps = steps.filter((s) => s.id === 'invite-pack' || s.id === 'first-deploy');
  const toggleCollapse = (next: boolean) => {
    setCollapsedState({ key: collapseKey, value: next });
    if (collapseKey) {
      writeStorage(collapseKey, next ? '1' : '0');
    }
  };

  const toggleVerify = () => {
    if (!verifyKey || !primarySpace) return;
    const next = !verified;
    setVerifiedState({ key: verifyKey, value: next });
    writeStorage(verifyKey, next ? '1' : '0');
  };

  if (collapsed || allDone) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl border border-slate-200/80 dark:border-white/10 bg-white/70 dark:bg-zinc-900/50 text-xs">
        <span className="text-slate-600 dark:text-zinc-300">
          {allDone
            ? text('首次部署引导已完成（第 5 步为管理员本人确认）。', 'First deployment checklist completed (step 5 confirmed by admin).')
            : text('引导清单已折叠（第 4–5 步：签发授权与验证访问）', 'Onboarding checklist collapsed (steps 4–5: grants & access check)')}
        </span>
        <button
          type="button"
          onClick={() => toggleCollapse(false)}
          className="kb-text-link inline-flex items-center gap-1 whitespace-nowrap"
        >
          <ChevronDown size={13} />
          {allDone ? text('重新打开引导', 'Reopen checklist') : text('展开引导', 'Show checklist')}
        </button>
      </div>
    );
  }

  return (
    <section className="kb-card p-4 space-y-3" aria-label={text('继续完成首次部署', 'Continue onboarding')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
          <Sparkles size={14} className="text-indigo-500" />
          {text('继续完成首次部署（第 4–5 步）', 'Continue first deployment (Steps 4–5)')}
        </div>
        <button
          type="button"
          onClick={() => toggleCollapse(true)}
          className="text-xs text-slate-500 hover:text-slate-800 dark:text-zinc-400 dark:hover:text-zinc-100 cursor-pointer"
        >
          {text('折叠', 'Collapse')}
        </button>
      </div>

      <EnvRows rows={envRows} zh={zh} />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        {pendingSteps.map((step, i) => {
          const stepNumber = i + 4;
          const isDeployStep = step.id === 'first-deploy';
          return (
            <div
              key={step.id}
              className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/50 px-3 py-2.5 flex flex-col justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                  <span>{text(`第 ${stepNumber} 步 · ${step.label}`, `Step ${stepNumber} · ${step.label}`)}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                      step.done
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {step.stateLabel || (step.done ? text('已完成', 'Done') : text('待完成', 'Pending'))}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-relaxed">{step.info}</p>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <a href={step.href} className="kb-text-link text-xs inline-flex items-center gap-0.5">
                  {isDeployStep ? text('查看空间', 'Open space') : text('去签发', 'Issue grant')}
                  <ChevronRight size={13} />
                </a>
                {isDeployStep && admin && primarySpace && (
                  <button
                    type="button"
                    disabled={!verifyKey}
                    onClick={toggleVerify}
                    className="kb-btn-secondary py-1 px-2 text-[11px] disabled:opacity-50 disabled:cursor-not-allowed"
                    title={text('管理员本人确认（非自动探测）', 'Confirmed by admin (not auto-probed)')}
                  >
                    {verified ? text('取消确认', 'Undo') : text('我已验证访问', 'I verified access')}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function SpacesWithoutTracks({
  zh,
  spaces,
  onGuide,
}: {
  zh: boolean;
  spaces: Space[];
  onGuide: () => void;
  admin: boolean;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const hasProduction = spaces.some(isProduction);
  const title = !spaces.length
    ? text('当前集群还没有项目空间', 'No spaces in this cluster')
    : hasProduction
      ? text('查看受保护的生产空间与开发空间', 'Review your spaces')
      : text('开发空间已就绪，让 AI 部署应用', 'Dev space ready — deploy your first app with AI');
  const list = [...spaces]
    .sort(
      (a, b) =>
        Number(isProduction(b)) - Number(isProduction(a)) || (b.createdAt || '').localeCompare(a.createdAt || '')
    )
    .slice(0, 4);
  return (
    <section className="kb-sheet kb-new-user">
      <div className="kb-start-intro">
        <div>
          <span className="kb-line">
            <Layers size={16} />
            {text('项目空间', 'Project spaces')}
          </span>
          <h2>{title}</h2>
          <p>
            {!spaces.length
              ? text('在「项目空间」新建开发或测试空间，再通过邀请链接或成员授权分发实名 AI 接入包。', 'Create a dev or test space in Spaces, then share a space-bound invite link or issue member grants.')
              : text(
                  '点进下方空间可查看运行状态、实时拓扑或为成员签发授权；应用验证通过后，去「版本发布」推进测试与生产上线。',
                  'Open a space below to inspect live workloads, view topology, or issue member grants. Once verified in dev, create a Release Track to promote to test and production.'
                )}
          </p>
        </div>
        <StageArt stage={hasProduction ? 'prod' : 'dev'} />
      </div>
      {list.length > 0 && (
        <ol>
          {list.map((sp) => (
            <li key={sp.id}>
              <a href={'#/spaces/' + encodeURIComponent(sp.id)}>
                <span className="kb-step-icon">
                  <Layers size={16} />
                </span>
                <div>
                  <strong>{sp.name}</strong>
                  <p>{[sp.clusterName, sp.namespace].filter(Boolean).join(' · ')}</p>
                </div>
                <span>
                  {isProduction(sp)
                    ? text('生产保护', 'Protected')
                    : sp.sleeping
                      ? text('已暂停', 'Suspended')
                      : text('进入空间', 'Open space')}
                </span>
                <ChevronRight size={17} />
              </a>
            </li>
          ))}
        </ol>
      )}
      <div className="kb-start-footer">
        {spaces.length === 0 ? (
          <a href="#/spaces" className="kb-btn-primary">
            {text('去「项目空间」新建空间', 'Create a space in Spaces')}
            <ArrowRight size={15} />
          </a>
        ) : (
          <>
            <a href="#/releases" className="kb-btn-secondary">
              {text('配置版本发布', 'Set up Releases')}
              <ArrowRight size={14} />
            </a>
            <a href="#/spaces" className="kb-text-link">
              {text('查看全部项目空间', 'View all spaces')}
              <ArrowRight size={14} />
            </a>
          </>
        )}
        <button className="kb-text-link" onClick={onGuide}>
          {text('新手指南', 'Guide')}
          <BookOpen size={15} />
        </button>
      </div>
    </section>
  );
}

export function MemberChecklist({ zh }: { zh: boolean }) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const steps = [
    {
      label: text('1. 发放或获取项目空间 AI 接入包', '1. Issue or receive a space AI Access Pack'),
      desc: text(
        '建好项目空间并配妥团队 AI 能力包后，生成绑定空间的邀请链接或手动签发授权；成员可在「我的工作空间」获取含团队 Skill、MCP 配置与受限 kubeconfig 的接入包。',
        'After creating a space and configuring the team AI Kit, share a space-bound invite link or issue a grant; members open My Workspace to get their scoped kubeconfig, MCP config, and team Skills.'
      ),
      href: '#/teams/invites',
      internal: true,
    },
    {
      label: text('2. 把接入包私下配进 Cursor / Claude Code / Codex', '2. Connect Cursor, Claude Code or Codex'),
      desc: text(
        '在代码库外的本机私有目录安装接入包或本地 MCP 配置（切勿把凭据发到聊天里），先让 AI 自查目标空间与护栏限制。',
        'Install the pack or MCP config privately outside your repo (never paste credentials into chat), then ask the agent to check its granted space and guardrails first.'
      ),
      href: guideURL(zh, 'ai-workflow'),
      internal: false,
    },
    {
      label: text('3. 让 AI 部署应用，回到后台看护栏与审计', '3. Deploy with AI & verify guardrails'),
      desc: text(
        'AI 正常部署应用会直接放行；如果试图越权创建大磁盘或暴露公网，会被拦截并返回 403，引导 AI 通过 OpenAPI/MCP 提交申请后进入「审批中心」。',
        'Normal dev deployments proceed smoothly; risky storage or public exposure writes are blocked (403) and instructed to submit a request via OpenAPI/MCP before appearing in Approvals.'
      ),
      href: guideURL(zh, 'first-deployment#deploy'),
      internal: false,
    },
  ];
  return (
    <aside className="kb-sheet kb-member-check">
      <div className="kb-sheet-head">
        <h2>{text('AI 编程助手怎么连进来？', 'How do AI agents connect?')}</h2>
        <Sparkles size={18} className="text-indigo-500" />
      </div>
      <ol>
        {steps.map((step, i) => (
          <li key={step.label}>
            <span>{i + 1}</span>
            <div>
              {step.internal ? (
                <a className="kb-text-link" href={step.href}>
                  {step.label}
                  <ArrowRight size={13} />
                </a>
              ) : (
                <a className="kb-text-link" href={step.href} target="_blank" rel="noopener noreferrer">
                  {step.label}
                  <ExternalLink size={13} />
                </a>
              )}
              <p>{step.desc}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="kb-audit-tip">
        <strong>{text('想查看普通成员看到的门户视角？', 'Want to preview the member workspace?')}</strong>
        <p>
          {text(
            '管理员也可随时切换到「我的工作空间」，以成员视角查看已分配的项目空间、待验收预览版本与团队 Skill / MCP 能力包。',
            'Admins can switch to My Workspace anytime to preview assigned spaces, releases awaiting verification, and team Skills & MCPs from a member perspective.'
          )}
        </p>
        <a className="kb-text-link" href="#/portal">
          {text('进入我的工作空间', 'Open My Workspace')}
          <ArrowRight size={14} />
        </a>
      </div>
    </aside>
  );
}
