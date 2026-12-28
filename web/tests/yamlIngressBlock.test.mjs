import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const testsDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(testsDir, '../src');

function loadResourceYamlHelpers() {
  const fullPath = resolve(srcDir, 'components/ResourceYamlModal.tsx');
  const source = readFileSync(fullPath, 'utf8');
  const start = source.indexOf('export function isUnsupportedIngressKind');
  const end = source.indexOf('interface KVRow');
  assert.ok(start > 0 && end > start, 'Ingress guard helpers and CREATE_TEMPLATES must be exported from ResourceYamlModal.tsx');
  const snippet = source.slice(start, end);
  const transpiled = ts.transpileModule(snippet, {
    fileName: 'ResourceYamlHelpers.ts',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const fn = new Function('module', 'exports', transpiled);
  fn(mod, mod.exports);
  return mod.exports;
}

const helpers = loadResourceYamlHelpers();

test('CREATE_TEMPLATES excludes Ingress, IngressClass, and raw bypass route templates while keeping Deployment, Service, and NetworkPolicy', () => {
  const kinds = helpers.CREATE_TEMPLATES.map((t) => t.kind);
  assert.ok(!kinds.includes('Ingress'), 'Ingress template must be removed');
  assert.ok(!kinds.includes('IngressClass'), 'IngressClass template must not exist');
  assert.ok(!kinds.includes('HTTPRoute'), 'Must not add raw HTTPRoute template that bypasses approval');
  assert.ok(!kinds.includes('TCPRoute'), 'Must not add raw TCPRoute template that bypasses approval');
  assert.ok(kinds.includes('Deployment'));
  assert.ok(kinds.includes('Service'));
  assert.ok(kinds.includes('NetworkPolicy'));
  assert.ok(kinds.includes('ConfigMap'));
});

test('detectUnsupportedIngressInYaml blocks kind Ingress and IngressClass (quoted, unquoted, multi-doc)', () => {
  assert.equal(
    helpers.detectUnsupportedIngressInYaml(`apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: demo\n`),
    'Ingress'
  );
  assert.equal(
    helpers.detectUnsupportedIngressInYaml(`apiVersion: networking.k8s.io/v1\nkind: "Ingress"\nmetadata:\n  name: demo\n`),
    'Ingress'
  );
  assert.equal(
    helpers.detectUnsupportedIngressInYaml(`apiVersion: networking.k8s.io/v1\nkind: 'IngressClass'\nmetadata:\n  name: nginx\n`),
    'IngressClass'
  );
  assert.equal(
    helpers.detectUnsupportedIngressInYaml(`apiVersion: v1\nkind: Service\nmetadata:\n  name: web\n---\napiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: web-ing\n`),
    'Ingress'
  );
});

test('detectUnsupportedIngressInYaml allows NetworkPolicy ingress direction, Deployment, Service, and HTTPRoute', () => {
  const netPol = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-same-namespace
spec:
  podSelector: {}
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector: {}
`;
  assert.equal(helpers.detectUnsupportedIngressInYaml(netPol), null);
  assert.equal(helpers.detectUnsupportedIngressInYaml(`apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\n`), null);
  assert.equal(helpers.detectUnsupportedIngressInYaml(`apiVersion: v1\nkind: Service\nmetadata:\n  name: app\n`), null);
  assert.equal(helpers.detectUnsupportedIngressInYaml(`apiVersion: gateway.networking.k8s.io/v1\nkind: HTTPRoute\nmetadata:\n  name: app\n`), null);
});

test('unsupportedIngressErrorMessage points to Network & Access / route requests and Gateway API HTTPRoute in ZH and EN', () => {
  const zhMsg = helpers.unsupportedIngressErrorMessage('Ingress', true);
  assert.match(zhMsg, /不支持/);
  assert.match(zhMsg, /网络与访问/);
  assert.match(zhMsg, /HTTPRoute/);

  const enMsg = helpers.unsupportedIngressErrorMessage('IngressClass', false);
  assert.match(enMsg, /IngressClass/);
  assert.match(enMsg, /not supported/i);
  assert.match(enMsg, /Network & Access/);
  assert.match(enMsg, /HTTPRoute/);
});

test('ResourceYamlModal, SpacesView, and i18n remove Ingress creation/edit paths and misleading copy while keeping NetworkPolicy ingress and HTTPRoute', () => {
  const modalSrc = readFileSync(resolve(srcDir, 'components/ResourceYamlModal.tsx'), 'utf8');
  assert.doesNotMatch(modalSrc, /Ingress · 域名路由/);
  assert.doesNotMatch(modalSrc, /case 'Ingress':/);
  assert.match(modalSrc, /isLegacyUnsupportedIngress/);
  assert.match(modalSrc, /detectUnsupportedIngressInYaml/);
  // NetworkPolicy ingress direction must remain intact
  assert.match(modalSrc, /policyTypes:\s*\n\s*- Ingress/);
  assert.match(modalSrc, /\n\s+ingress:/);

  const spacesSrc = readFileSync(resolve(srcDir, 'components/SpacesView.tsx'), 'utf8');
  assert.doesNotMatch(spacesSrc, /HTTPRoute \/ TCPRoute \/ Ingress/);
  assert.doesNotMatch(spacesSrc, /\['HTTPRoute', 'TCPRoute', 'Ingress'/);
  assert.match(spacesSrc, /\['HTTPRoute', 'TCPRoute', 'NetworkPolicy'\]\.includes\(n\.kind\)/);
  assert.doesNotMatch(spacesSrc, /拦截未审批的 Ingress/);
  assert.doesNotMatch(spacesSrc, /Block unapproved Ingress/);

  const enSrc = readFileSync(resolve(srcDir, 'i18n/en.ts'), 'utf8');
  assert.doesNotMatch(enSrc, /guardExposure:.*Ingress/);
  assert.match(enSrc, /guardExposure:.*HTTPRoute \/ TCPRoute \/ NodePort/);
});
