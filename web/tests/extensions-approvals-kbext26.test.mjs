import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const compDir = dirname(fileURLToPath(new URL('../src/components/PluginsView.tsx', import.meta.url)));
const nodeRequire = createRequire(import.meta.url);
const readComp = (name) => readFileSync(resolve(compDir, name), 'utf8');

function loadCompModule(name, cache = new Map()) {
  const fullPath = name.startsWith('/') ? name : resolve(compDir, name);
  if (cache.has(fullPath)) return cache.get(fullPath).exports;
  const source = readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  cache.set(fullPath, mod);
  const localRequire = (spec) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const target = resolve(dirname(fullPath), spec.endsWith('.ts') || spec.endsWith('.tsx') ? spec : `${spec}.ts`);
      return loadCompModule(target, cache);
    }
    return nodeRequire(spec);
  };
  new Function('require', 'module', 'exports', transpiled)(localRequire, mod, mod.exports);
  return mod.exports;
}

test('MarketView implements minimalist 2-tab Extensions (Installed default, Discover), More menu, no marketing cards, no approval-notifier duplication', () => {
  const src = readComp('MarketView.tsx');

  // Default tab is installed, two main tabs: Installed & Discover
  assert.match(src, /useState<Section>\('installed'\)/, 'MarketView must default to installed tab');
  assert.match(src, /t\('已安装', 'Installed'\)/, 'Must render Installed tab label');
  assert.match(src, /t\('发现', 'Discover'\)/, 'Must render Discover tab label');
  assert.match(src, /onClick=\{\(\) => setSection\('discover'\)\}/, 'Empty installed state must link to Discover');

  // Secondary entries consolidated under More menu
  assert.match(src, /aria-haspopup="menu"/, 'Header must expose More dropdown menu');
  assert.match(src, /t\('配置插件源', 'Plugin Sources'\)/);
  assert.match(src, /t\('上传离线包 \(\.tgz\)', 'Upload Local \.tgz'\)/);
  assert.match(src, /t\('注册外部集成', 'Register Integration'\)/);

  // Built-in / marketing cards removed
  assert.doesNotMatch(src, /白盒 Helm 交付引擎/, 'Marketing card White-Box Helm Engine must be removed');
  assert.doesNotMatch(src, /Kaniko 集群内源码构建/, 'Marketing card Kaniko Builder must be removed');
  assert.doesNotMatch(src, /团队 Skill & MCP 接入包/, 'Marketing card Team Skill & MCP Kit must be removed');
  assert.doesNotMatch(src, /飞书 \/ 钉钉 \/ 企微审批推送/, 'Marketing card IM Approval Webhooks must be removed');

  // Single-row desktop toolbar & graceful sourceLabel fallback (no "本地库 · undefined")
  assert.match(src, /flex flex-col sm:flex-row sm:items-center gap-2/, 'Toolbar must be single-row on desktop and stacked on mobile');
  assert.match(src, /sm:!w-44 shrink-0/, 'Source filter select must have fixed compact width on desktop');
  assert.match(src, /owner \? `\$\{t\('本地库', 'Local'\)\} · \$\{owner\}` : t\('本地库', 'Local'\)/, 'Local sourceLabel must degrade gracefully when teamId is missing');
  assert.match(src, /p\.type !== 'approval-notifier'/, 'MarketView must filter out approval-notifier plugins');
  assert.doesNotMatch(src, /<option value="approval-notifier">/, 'RegisterIntegrationModal must not offer approval-notifier type');
  assert.match(src, /#\/approvals\?tab=notifiers/, 'RegisterIntegrationModal must point approval bots to #/approvals?tab=notifiers');
});

test('PluginsView fixes 375px header wrapping, separates Available Components from Default Gateway, and removes duplicate approval-notifier registration type', () => {
  const src = readComp('PluginsView.tsx');

  assert.match(src, /flex flex-wrap items-center gap-2 w-full sm:w-auto max-w-full/, 'Header action bar must wrap cleanly on 375px');
  assert.match(src, /pl\.type !== 'approval-notifier'/, 'Non-cluster plugin list must exclude approval-notifier');
  assert.doesNotMatch(src, /<option value="approval-notifier">/, 'PluginsView modal must not offer approval-notifier type');
  assert.match(src, /#\/approvals\?tab=notifiers/, 'PluginsView modal must link approval bots to #/approvals?tab=notifiers');

  // KB13Gateway: guided gateway workflow with Zot separated into trial section and real state behavior
  assert.match(src, /deriveGatewaySetupStep/, 'Cluster mode must use deriveGatewaySetupStep for single next-step state');
  assert.match(src, /partitionClusterCatalog/, 'Cluster mode must separate gateway controllers from Zot trial section');
  assert.match(src, /registryTrials/, 'Cluster mode must render Zot in a dedicated trial section');
  assert.match(src, /source:\s*installTarget\.builtin\s*\?\s*'builtin'\s*:\s*undefined/, 'Built-in install must send source=builtin');
  assert.match(src, /平台设置 → 镜像仓库/, 'Must clarify registries are managed under Platform Settings → Registries');
  assert.doesNotMatch(src, /第一步|第二步|Step 1|Step 2|插件源设置|插件中心/, 'Must remove Step 1/Step 2 and legacy Plugin Center/Source wording');

  const flow = loadCompModule('gatewaySetupFlow.ts');
  const baseAdapter = {
    id: 'gateway-api',
    name: 'Kubernetes Gateway API (Standard)',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: false,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: false,
    apiDetected: false,
    controllerReady: false,
    entrypointReady: false,
    active: false,
    acceptedClasses: [],
    readyGateways: [],
  };
  const readyStep = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [
      baseAdapter,
      { ...baseAdapter, id: 'traefik', name: 'Traefik', detected: true, apiDetected: true, controllerReady: true, entrypointReady: true, active: true, acceptedClasses: ['kubeberth-traefik'], readyGateways: ['kubeberth-system/kubeberth-gateway'] },
    ],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(readyStep.id, 'ready');
  assert.match(readyStep.title, /默认网关已就绪/);

  const detectedStep = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [
      baseAdapter,
      { ...baseAdapter, id: 'traefik', name: 'Traefik', detected: true, apiDetected: true, controllerReady: true, acceptedClasses: ['kubeberth-traefik'] },
    ],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(detectedStep.id, 'controller-ready-need-select');
  assert.match(detectedStep.summary, /无需重复安装/);

  const missingStep = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [baseAdapter],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(missingStep.id, 'not-installed');
  assert.match(missingStep.title, /尚未配置可用网关/);
});

test('ApprovalsView supports #/approvals?tab=notifiers, mobile visible actions, and accurate post-approval wording', () => {
  const src = readComp('ApprovalsView.tsx');

  assert.match(src, /parseApprovalHashTab/, 'ApprovalsView must parse tab query param from hash');
  assert.match(src, /tabParam === 'notifiers' && canExecute/, 'Must activate notifiers tab for #/approvals?tab=notifiers');
  assert.match(src, /window\.matchMedia\('\(max-width: 767px\)'\)/, 'Must use matchMedia for single-branch mobile/desktop render');
  assert.match(src, /\{isMobile \? \(/, 'Must render only one branch (mobile cards OR desktop table) to avoid duplicate DOM');
  assert.doesNotMatch(src, /window\.history\.replaceState/, 'Tab switching must not overwrite approval filter URLs');
  assert.match(src, /生产发布申请已批准，变更已下发/, 'Prod approval notice must state approved & dispatched, not live');
  assert.doesNotMatch(src, /setNotice\([^)]*已上线/, 'Approval success notice must never claim prod is already live');
});
