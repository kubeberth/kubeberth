// Standard Node (`node --test`) unit and React component integration suite for
// SpacesView, ReleasesView, ReleaseHistory, RolloutMonitorPanel, ApprovalsView, and AuditView.
// Runs entirely in memory using TypeScript transpilation and React 18 createRoot:
// zero Playwright/browser dependency, zero TCP port listening, zero private paths, zero disk writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);
const React = nodeRequire('react');
const { act } = React;
const { createRoot } = nodeRequire('react-dom/client');

const testsDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(testsDir, '../src');

// --- Minimal in-memory DOM for React 18 createRoot + act ---
class MiniEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.key = init.key || '';
    this.defaultPrevented = false;
    this._stopped = false;
    this.target = init.target || null;
    this.currentTarget = null;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopped = true;
  }
}

class MiniNode {
  constructor(nodeType, nodeName, ownerDocument = null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, refNode) {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    let cur = this;
    while (cur) {
      ev.currentTarget = cur;
      const set = cur._listeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn.call(cur, ev);
      }
      if (!ev.bubbles || ev._stopped) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  constructor(text, ownerDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = String(text);
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? '');
  }
}

class MiniComment extends MiniNode {
  constructor(text, ownerDocument) {
    super(8, '#comment', ownerDocument);
    this.nodeValue = String(text);
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? '');
  }
}

class MiniElement extends MiniNode {
  constructor(tagName, ownerDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    const normalizedTag = namespaceURI.includes('svg') ? tagName : String(tagName).toUpperCase();
    super(1, normalizedTag, ownerDocument);
    this.tagName = normalizedTag;
    this.namespaceURI = namespaceURI;
    this._attrs = new Map();
    this.style = {
      setProperty(k, v) {
        this[k] = v;
      },
      removeProperty(k) {
        delete this[k];
      },
    };
    this.value = '';
    this.checked = false;
    this.selected = false;
    this.defaultSelected = false;
    this.disabled = false;
  }
  get options() {
    return this.tagName === 'SELECT' ? this.querySelectorAll('option') : undefined;
  }
  get className() {
    return this._attrs.get('class') || '';
  }
  set className(v) {
    this._attrs.set('class', String(v ?? ''));
  }
  get id() {
    return this._attrs.get('id') || '';
  }
  set id(v) {
    this._attrs.set('id', String(v ?? ''));
  }
  get role() {
    return this._attrs.get('role') || '';
  }
  set role(v) {
    this._attrs.set('role', String(v ?? ''));
  }
  setAttribute(k, v) {
    const val = String(v);
    this._attrs.set(k, val);
    if (k === 'value') this.value = val;
    if (k === 'disabled') this.disabled = true;
  }
  setAttributeNS(_ns, k, v) {
    this.setAttribute(k, v);
  }
  removeAttribute(k) {
    this._attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  getAttribute(k) {
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(k);
  }
  get textContent() {
    let out = '';
    for (const c of this.childNodes) {
      if (c.nodeType === 1 || c.nodeType === 3) out += c.textContent;
    }
    return out;
  }
  set textContent(v) {
    this.childNodes = [];
    const s = String(v ?? '');
    if (s) this.appendChild(new MiniText(s, this.ownerDocument));
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 120, bottom: 32, width: 120, height: 32 };
  }
  scrollIntoView() {}
  querySelectorAll(selector) {
    const results = [];
    const matchSingle = (el, sel) => {
      if (el.nodeType !== 1) return false;
      const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)=["']?([^"'\]]+)["']?\]$/);
      if (attrMatch) return el.getAttribute(attrMatch[1]) === attrMatch[2];
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return el.className.split(/\s+/).includes(cls);
      }
      return el.tagName.toLowerCase() === sel.toLowerCase();
    };
    const parts = selector.trim().split(/\s+/);
    const matchesChain = (el) => {
      if (!matchSingle(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchSingle(cur, parts[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    };
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesChain(child)) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniDocument extends MiniNode {
  constructor() {
    super(9, '#document', null);
    this.ownerDocument = this;
    this.compatMode = 'CSS1Compat';
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = null;
  }
  createElement(tag) {
    if (String(tag).toLowerCase() === 'iframe') return new MiniIFrameElement('iframe', this);
    return new MiniElement(tag, this);
  }
  createElementNS(ns, tag) {
    return new MiniElement(tag, this, ns || 'http://www.w3.org/1999/xhtml');
  }
  createTextNode(text) {
    return new MiniText(text, this);
  }
  createComment(text) {
    return new MiniComment(text, this);
  }
  querySelectorAll(sel) {
    return this.documentElement.querySelectorAll(sel);
  }
  querySelector(sel) {
    return this.documentElement.querySelector(sel);
  }
}

function installDomEnvironment(initialHash = '#/') {
  const doc = new MiniDocument();
  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    clear: () => storageMap.clear(),
  };
  let currentHash = initialHash;
  const winListeners = new Map();
  const win = {
    document: doc,
    localStorage,
    sessionStorage: localStorage,
    navigator: { userAgent: 'node-test', clipboard: { writeText: async () => {} } },
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    SVGElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    Text: MiniText,
    Comment: MiniComment,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    MouseEvent: MiniEvent,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    matchMedia: () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    confirm: () => true,
    alert: () => {},
    scrollTo: () => {},
    URL,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = winListeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn.call(win, ev);
      }
      return true;
    },
    location: {
      origin: 'http://kb.test',
      pathname: '/',
      search: '',
      get hash() {
        return currentHash;
      },
      set hash(next) {
        const normalized = next ? (String(next).startsWith('#') ? String(next) : `#${next}`) : '';
        currentHash = normalized;
        win.dispatchEvent(new MiniEvent('hashchange'));
      },
      get href() {
        return `http://kb.test/${currentHash}`;
      },
    },
    history: {
      replaceState(_s, _t, url) {
        const idx = String(url).indexOf('#');
        currentHash = idx >= 0 ? String(url).slice(idx) : '';
      },
      pushState(_s, _t, url) {
        const idx = String(url).indexOf('#');
        currentHash = idx >= 0 ? String(url).slice(idx) : '';
      },
    },
  };
  doc.defaultView = win;

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.localStorage = localStorage;
  globalThis.sessionStorage = localStorage;
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true });
  globalThis.Node = MiniNode;
  globalThis.Element = MiniElement;
  globalThis.HTMLElement = MiniElement;
  globalThis.SVGElement = MiniElement;
  globalThis.HTMLIFrameElement = MiniIFrameElement;
  globalThis.Event = MiniEvent;
  globalThis.KeyboardEvent = MiniEvent;
  globalThis.MouseEvent = MiniEvent;
  globalThis.ResizeObserver = win.ResizeObserver;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;

  return { win, doc, localStorage };
}

// --- In-memory TypeScript / TSX module loader (zero files written to disk) ---
const iconProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === '__esModule') return true;
      return function IconStub(props) {
        return React.createElement('svg', { 'data-icon': String(prop), className: props?.className || '' });
      };
    },
  }
);

const framerMotionStub = {
  __esModule: true,
  AnimatePresence: ({ children }) => React.createElement(React.Fragment, null, children),
  motion: new Proxy(
    {},
    {
      get(_t, tag) {
        return React.forwardRef((props, ref) => {
          const { layoutId: _l, initial: _i, animate: _a, exit: _e, transition: _tr, ...domProps } = props || {};
          return React.createElement(String(tag), { ...domProps, ref }, props?.children);
        });
      },
    }
  ),
};

const moduleCache = new Map();

function resolveTsFile(fromDir, spec) {
  const base = resolve(fromDir, spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.tsx'),
  ];
  for (const c of candidates) {
    if (existsSync(c) && (c.endsWith('.ts') || c.endsWith('.tsx'))) return c;
  }
  throw new Error(`Cannot resolve TypeScript module "${spec}" from "${fromDir}"`);
}

function loadSrcModule(relFromSrc) {
  const fullPath = resolveTsFile(srcDir, relFromSrc);
  return requireTsModule(fullPath);
}

function requireTsModule(fullPath) {
  if (moduleCache.has(fullPath)) return moduleCache.get(fullPath).exports;

  if (fullPath.endsWith('SpaceTopologyCanvas.tsx')) {
    const stub = {
      exports: {
        __esModule: true,
        SpaceTopologyCanvas: () => React.createElement('div', { 'data-testid': 'topology-canvas' }),
      },
    };
    moduleCache.set(fullPath, stub);
    return stub.exports;
  }

  const source = readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;

  const mod = { exports: {} };
  moduleCache.set(fullPath, mod);
  const dir = dirname(fullPath);

  const localRequire = (spec) => {
    if (spec === 'lucide-react') return iconProxy;
    if (spec === 'framer-motion') return framerMotionStub;
    if (spec.startsWith('.')) {
      const ext = extname(spec);
      if (ext === '.css' || ext === '.svg') return {};
      return requireTsModule(resolveTsFile(dir, spec));
    }
    return nodeRequire(spec);
  };

  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled);
  fn(mod.exports, localRequire, mod, fullPath, dir);
  return mod.exports;
}

// --- React prop & DOM query helpers ---
function getReactProps(el) {
  for (const k of Object.keys(el)) {
    if (k.startsWith('__reactProps$')) return el[k];
  }
  return null;
}

function normalizeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function findButtons(root, matcher) {
  return root.querySelectorAll('button').filter((btn) => {
    const txt = normalizeText(btn.textContent);
    const aria = btn.getAttribute('aria-label') || '';
    if (typeof matcher === 'string') return txt === matcher || aria === matcher;
    if (matcher instanceof RegExp) return matcher.test(txt) || matcher.test(aria);
    return matcher(btn, txt);
  });
}

function getButton(root, matcher, label = String(matcher)) {
  const found = findButtons(root, matcher);
  assert(found.length > 0, `Expected button matching ${label}; available buttons: ${root.querySelectorAll('button').map((b) => normalizeText(b.textContent)).join(' | ')}`);
  return found[0];
}

async function flushReact(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function clickElement(el) {
  assert(!el.disabled, `Cannot click disabled element: ${normalizeText(el.textContent)}`);
  await act(async () => {
    let cur = el;
    let stopped = false;
    const ev = {
      type: 'click',
      target: el,
      currentTarget: el,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    while (cur && cur.nodeType === 1) {
      ev.currentTarget = cur;
      const props = getReactProps(cur);
      if (typeof props?.onClick === 'function') {
        await props.onClick(ev);
      }
      if (stopped) break;
      cur = cur.parentNode;
    }
    const btnType = (el.getAttribute('type') || getReactProps(el)?.type || 'submit').toLowerCase();
    if (!ev.defaultPrevented && el.tagName === 'BUTTON' && btnType === 'submit') {
      let formCur = el.parentNode;
      while (formCur && formCur.nodeType === 1) {
        if (formCur.tagName === 'FORM') {
          const formProps = getReactProps(formCur);
          if (typeof formProps?.onSubmit === 'function') {
            ev.currentTarget = formCur;
            await formProps.onSubmit(ev);
          }
          break;
        }
        formCur = formCur.parentNode;
      }
    }
  });
  await flushReact();
}

async function changeInput(el, nextValue) {
  await act(async () => {
    el.value = String(nextValue);
    const props = getReactProps(el);
    assert(typeof props?.onChange === 'function', `Expected onChange handler on <${el.tagName}>`);
    await props.onChange({
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
  });
  await flushReact();
}

async function mountWithI18n(lang, element) {
  const env = installDomEnvironment('#/');
  env.localStorage.setItem('kb_token', 'unit-session-token');
  env.localStorage.setItem('kb_lang', lang);
  const { I18nProvider } = loadSrcModule('./i18n/index.tsx');
  const container = env.doc.createElement('main');
  env.doc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(I18nProvider, null, element));
  });
  await flushReact();
  return {
    ...env,
    container,
    root,
    async rerender(nextEl) {
      await act(async () => {
        root.render(React.createElement(I18nProvider, null, nextEl));
      });
      await flushReact();
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

function mockJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function createTestFixture() {
  const clusters = [
    {
      id: 'cls-local',
      name: 'host-cluster',
      env: 'dev',
      status: 'connected',
      k8sVersion: 'v1.31.2',
      poolConfig: {
        gatewayPlugin: 'envoy-gateway',
        baseDomain: 'apps.local',
        approvalPolicy: { autoApproveStorageMaxGi: 10, autoApproveDevHttpRoute: true, defaultLeaseHours: 24 },
      },
    },
  ];
  const teams = [
    { id: 'order-team', name: '订单业务组', description: '订单核心链路', quota: { cpuLimit: '16', memoryLimit: '32Gi', storageLimit: '200Gi', maxPods: 80, maxSpaces: 6 } },
    { id: 'pay-team', name: '支付结算组', description: '支付清结算', quota: { cpuLimit: '12', memoryLimit: '24Gi', storageLimit: '100Gi', maxPods: 60, maxSpaces: 4 } },
  ];
  const spaces = [
    { id: 'sp-order-dev', name: '订单中心-开发', namespace: 'dev-order', clusterId: 'cls-local', clusterName: 'host-cluster', clusterEnv: 'dev', environment: 'dev', teamId: 'order-team', teamName: '订单业务组', ownerUsername: 'alice' },
    { id: 'sp-order-test', name: '订单中心-测试', namespace: 'test-order', clusterId: 'cls-local', clusterName: 'host-cluster', clusterEnv: 'test', environment: 'test', teamId: 'order-team', teamName: '订单业务组', ownerUsername: 'wang.lead' },
    { id: 'sp-order-prod', name: '订单中心-生产', namespace: 'prod-order', clusterId: 'cls-local', clusterName: 'host-cluster', clusterEnv: 'prod', environment: 'prod', production: true, frozen: true, teamId: 'order-team', teamName: '订单业务组', ownerUsername: 'wang.lead' },
    { id: 'sp-pay-prod', name: '支付网关-生产', namespace: 'prod-pay', clusterId: 'cls-local', clusterName: 'host-cluster', clusterEnv: 'prod', environment: 'prod', production: true, frozen: true, teamId: 'pay-team', teamName: '支付结算组', ownerUsername: 'admin' },
    { id: 'sp-legacy-prod', name: '存量风控-生产', namespace: 'prod-legacy', clusterId: 'cls-local', clusterName: 'host-cluster', clusterEnv: 'prod', environment: 'prod', production: true, frozen: true, teamId: 'pay-team', teamName: '支付结算组', ownerUsername: 'admin' },
  ];
  const tracks = [
    {
      id: 'trk-order',
      name: '订单中心',
      description: '订单主链路发布通道',
      teamId: 'order-team',
      teamName: '订单业务组',
      devSpaceId: 'sp-order-dev',
      devSpaceName: '订单中心-开发',
      devNamespace: 'dev-order',
      devEnv: 'dev',
      testSpaceId: 'sp-order-test',
      testSpaceName: '订单中心-测试',
      testNamespace: 'test-order',
      testEnv: 'test',
      prodSpaceId: 'sp-order-prod',
      prodSpaceName: '订单中心-生产',
      prodNamespace: 'prod-order',
      prodEnv: 'prod',
      requireTestPass: true,
      autoFreezeProd: true,
      releases: [
        { id: 'rel-103', trackId: 'trk-order', version: 'v1.0.3', notes: '测试候选', currentStage: 'test', testStatus: 'deployed', prodStatus: 'pending', createdAt: '2026-12-25T08:00:00Z', updatedAt: '2026-12-25T08:10:00Z' },
        { id: 'rel-102', trackId: 'trk-order', version: 'v1.0.2', notes: '修复连接池', currentStage: 'test', testStatus: 'verified', testVerifiedAt: '2026-12-25T07:10:00Z', prodStatus: 'approval_pending', prodApprovalRequestId: 'req-order-102', createdAt: '2026-12-25T07:00:00Z', updatedAt: '2026-12-25T07:20:00Z' },
        { id: 'rel-101', trackId: 'trk-order', version: 'v1.0.1', notes: '失败版本', currentStage: 'prod', testStatus: 'verified', testVerifiedAt: '2026-12-24T05:00:00Z', prodStatus: 'failed', prodDeployedAt: '2026-12-24T06:00:00Z', createdAt: '2026-12-24T04:00:00Z', updatedAt: '2026-12-24T06:00:00Z' },
        { id: 'rel-100', trackId: 'trk-order', version: 'v1.0.0', notes: '线上稳定版本', currentStage: 'prod', testStatus: 'verified', testVerifiedAt: '2026-12-22T04:00:00Z', prodStatus: 'deployed', prodDeployedBy: 'admin', prodDeployedAt: '2026-12-22T06:00:00Z', createdAt: '2026-12-22T03:00:00Z', updatedAt: '2026-12-22T06:00:00Z' },
      ],
    },
    {
      id: 'trk-pay',
      name: '支付网关',
      description: '首次投产待审批通道',
      teamId: 'pay-team',
      teamName: '支付结算组',
      devSpaceId: 'sp-order-dev',
      devSpaceName: '订单中心-开发',
      devNamespace: 'dev-order',
      devEnv: 'dev',
      prodSpaceId: 'sp-pay-prod',
      prodSpaceName: '支付网关-生产',
      prodNamespace: 'prod-pay',
      prodEnv: 'prod',
      requireTestPass: false,
      autoFreezeProd: true,
      releases: [
        { id: 'rel-pay-010', trackId: 'trk-pay', version: 'v0.1.0', notes: '首次上线申请', currentStage: 'dev', testStatus: 'pending', prodStatus: 'approval_pending', prodApprovalRequestId: 'req-pay-010', createdAt: '2026-12-25T06:10:00Z', updatedAt: '2026-12-25T06:30:00Z' },
      ],
    },
  ];
  const allRequests = [
    { id: 'req-order-102', type: 'release_prod', status: 'pending', riskTier: 'red', clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'order-team', spaceId: 'sp-order-prod', spaceName: '订单中心-生产', namespace: 'prod-order', username: 'wang.lead', trackName: '订单中心', releaseId: 'rel-102', releaseVersion: 'v1.0.2', reason: '升级 v1.0.2', createdAt: '2026-12-25T07:20:00Z' },
    { id: 'req-pay-010', type: 'release_prod', status: 'pending', riskTier: 'red', clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'pay-team', spaceId: 'sp-pay-prod', spaceName: '支付网关-生产', namespace: 'prod-pay', username: 'admin', trackName: '支付网关', releaseId: 'rel-pay-010', releaseVersion: 'v0.1.0', reason: '首次投产', createdAt: '2026-12-25T06:30:00Z' },
    { id: 'req-hist-approved', type: 'release_prod', status: 'approved', riskTier: 'red', autoApproved: false, clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'order-team', spaceId: 'sp-order-prod', spaceName: '订单中心-生产', namespace: 'prod-order', username: 'wang.lead', reviewedBy: 'admin', reviewedAt: '2026-12-22T06:00:00Z', trackName: '订单中心', releaseId: 'rel-100', releaseVersion: 'v1.0.0', createdAt: '2026-12-22T05:30:00Z' },
    { id: 'req-hist-auto', type: 'storage', status: 'approved', riskTier: 'green', autoApproved: true, clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'order-team', spaceId: 'sp-order-dev', spaceName: '订单中心-开发', namespace: 'dev-order', username: 'alice', volumeName: 'order-cache', claimName: 'order-cache', size: '5Gi', reviewedAt: '2026-12-23T02:00:00Z', createdAt: '2026-12-23T02:00:00Z' },
    { id: 'req-hist-rejected', type: 'route', protocol: 'http', status: 'rejected', riskTier: 'red', clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'pay-team', spaceId: 'sp-pay-prod', spaceName: '支付网关-生产', namespace: 'prod-pay', username: 'admin', reviewedBy: 'admin', reviewedAt: '2026-12-23T04:00:00Z', serviceName: 'pay-gw', servicePort: 8080, subdomain: 'pay', rejectReason: '走发布通道', createdAt: '2026-12-23T03:50:00Z' },
    { id: 'req-hist-expired', type: 'route', protocol: 'http', status: 'expired', riskTier: 'yellow', autoApproved: true, leaseHours: 24, clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'order-team', spaceId: 'sp-order-dev', spaceName: '订单中心-开发', namespace: 'dev-order', username: 'alice', serviceName: 'order-preview', servicePort: 8080, subdomain: 'order-preview', expiresAt: '2026-12-24T02:00:00Z', reviewedAt: '2026-12-23T02:00:00Z', createdAt: '2026-12-23T02:00:00Z' },
    { id: 'req-hist-failed', type: 'release_prod', status: 'failed', riskTier: 'red', clusterId: 'cls-local', clusterName: 'host-cluster', teamId: 'order-team', spaceId: 'sp-order-prod', spaceName: '订单中心-生产', namespace: 'prod-order', username: 'wang.lead', reviewedBy: 'admin', reviewedAt: '2026-12-24T06:00:00Z', trackName: '订单中心', releaseId: 'rel-101', releaseVersion: 'v1.0.1', rejectReason: 'image pull backoff', createdAt: '2026-12-24T05:30:00Z' },
  ];
  const diffsByRelease = {
    'rel-102': {
      stage: 'prod',
      targetSpaceName: '订单中心-生产',
      targetNamespace: 'prod-order',
      clusterName: 'host-cluster',
      diffs: [
        {
          resource: 'Deployment/order-api',
          kind: 'Deployment',
          name: 'order-api',
          action: 'update',
          summary: '+2 / -2 lines modified',
          beforeYaml: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: order-api\nspec:\n  replicas: 2\n  template:\n    spec:\n      containers:\n        - name: app\n          image: registry.local/order-api:1.0.0\n',
          afterYaml: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: order-api\nspec:\n  replicas: 3\n  template:\n    spec:\n      containers:\n        - name: app\n          image: registry.local/order-api:1.0.2\n',
        },
        {
          resource: 'Service/order-api',
          kind: 'Service',
          name: 'order-api',
          action: 'unchanged',
          summary: 'No spec changes detected',
          beforeYaml: 'apiVersion: v1\nkind: Service\nmetadata:\n  name: order-api\n',
          afterYaml: 'apiVersion: v1\nkind: Service\nmetadata:\n  name: order-api\n',
        },
      ],
    },
    'rel-pay-010': {
      stage: 'prod',
      targetSpaceName: '支付网关-生产',
      targetNamespace: 'prod-pay',
      clusterName: 'host-cluster',
      diffs: [
        {
          resource: 'Deployment/pay-gw',
          kind: 'Deployment',
          name: 'pay-gw',
          action: 'create',
          summary: 'New resource will be created in prod-pay',
          afterYaml: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: pay-gw\nspec:\n  replicas: 2\n  template:\n    spec:\n      containers:\n        - name: app\n          image: registry.local/pay-gw:0.1.0\n',
        },
      ],
    },
  };
  const auditEvents = [
    { id: 901, clusterId: 'cls-local', spaceId: 'sp-order-prod', namespace: 'prod-order', username: 'alice', source: 'proxy', verb: 'patch', resource: 'deployments', name: 'order-api', statusCode: 403, durationMs: 4, denied: true, detail: 'production lock: direct write blocked', createdAt: '2026-12-25T07:55:00Z' },
    { id: 902, clusterId: 'cls-local', spaceId: 'sp-order-dev', namespace: 'dev-order', username: 'alice', source: 'mcp', verb: 'create', resource: 'persistentvolumeclaims', name: 'order-cache-pvc', statusCode: 403, durationMs: 6, denied: true, detail: 'managed storage request required before creating PVC', createdAt: '2026-12-25T07:10:00Z' },
    { id: 903, clusterId: 'cls-local', spaceId: 'sp-order-prod', namespace: 'prod-order', username: 'admin', source: 'console', verb: 'approve', resource: 'requests', name: 'req-hist-approved', requestId: 'req-hist-approved', statusCode: 200, durationMs: 38, denied: false, detail: '1/1 · approved production release', createdAt: '2026-12-25T06:45:00Z' },
    { id: 904, clusterId: 'cls-local', spaceId: 'sp-order-prod', namespace: 'prod-order', username: 'admin', source: 'console', verb: 'approve', resource: 'requests', name: 'req-hist-failed', requestId: 'req-hist-failed', statusCode: 502, durationMs: 120, denied: false, detail: 'rollout apply error', createdAt: '2026-12-25T06:20:00Z' },
  ];
  return { clusters, teams, spaces, tracks, allRequests, diffsByRelease, auditEvents };
}

test('pure state helpers distinguish loading, error, untracked, true-zero, and multi-version production states', () => {
  const { summarizeProdSpaceRelease } = loadSrcModule('./components/SpacesView.tsx');
  const { summarizeLiveWorkloads } = loadSrcModule('./components/ReleaseHistory.tsx');
  const fx = createTestFixture();

  // summarizeLiveWorkloads separates loading, error, genuine empty, and active components
  for (const zh of [true, false]) {
    assert.equal(summarizeLiveWorkloads(undefined, zh), zh ? '正在读取运行组件…' : 'Loading live components…');
    assert.equal(summarizeLiveWorkloads({ state: 'loading' }, zh), zh ? '正在读取运行组件…' : 'Loading live components…');
    assert.equal(
      summarizeLiveWorkloads({ state: 'error', error: 'HTTP 502' }, zh),
      zh ? '实时组件状态读取失败' : 'Component status unavailable'
    );
    assert.equal(
      summarizeLiveWorkloads(
        { state: 'ready', data: { summary: { total: 0, ready: 0, updating: 0, failed: 0, stopped: 0 }, workloads: [], events: [] } },
        zh
      ),
      zh ? '暂无运行组件' : 'No workloads'
    );
    assert.equal(
      summarizeLiveWorkloads(
        {
          state: 'ready',
          data: {
            summary: { total: 1, ready: 1, updating: 0, failed: 0, stopped: 0 },
            workloads: [{ kind: 'Deployment', name: 'order-api' }],
            events: [],
          },
        },
        zh
      ),
      zh ? '1 个组件 · order-api' : '1 component · order-api'
    );
  }

  // summarizeProdSpaceRelease separates deployed v1.0.0, pending v1.0.2, latest failed v1.0.1, first-deploy pending v0.1.0, untracked, and error
  const orderReqs = fx.allRequests.filter((r) => r.spaceId === 'sp-order-prod');
  const readySummary = summarizeProdSpaceRelease('ready', [fx.tracks[0]], orderReqs);
  assert.equal(readySummary.state, 'ready');
  assert.equal(readySummary.liveRelease?.version, 'v1.0.0');
  assert.equal(readySummary.pendingVersion, 'v1.0.2');
  assert.equal(readySummary.failedRelease?.version, 'v1.0.1');

  const firstDeploySummary = summarizeProdSpaceRelease('ready', [fx.tracks[1]], fx.allRequests.filter((r) => r.spaceId === 'sp-pay-prod'));
  assert.equal(firstDeploySummary.state, 'ready');
  assert.equal(firstDeploySummary.liveRelease, undefined);
  assert.equal(firstDeploySummary.pendingVersion, 'v0.1.0');

  const untrackedSummary = summarizeProdSpaceRelease('ready', [], []);
  assert.equal(untrackedSummary.state, 'untracked');
  assert.equal(untrackedSummary.liveRelease, undefined);

  const errorSummary = summarizeProdSpaceRelease('error', [], orderReqs);
  assert.equal(errorSummary.state, 'error');
  assert.equal(errorSummary.pendingVersion, 'v1.0.2');
});

test('ReleaseHistory and RolloutMonitorPanel fetch stage rollout status once, report failures honestly, and recover via Retry (ZH & EN)', async () => {
  const { ReleasesView } = loadSrcModule('./components/ReleasesView.tsx');

  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const fx = createTestFixture();
    let holdRollout = true;
    let failRollout = true;
    const holdResolvers = [];
    const rolloutHits = { 'sp-order-dev': 0, 'sp-order-test': 0, 'sp-order-prod': 0 };

    globalThis.fetch = async (url) => {
      const u = new URL(url, 'http://kb.test');
      const p = u.pathname;
      if (p === '/api/v1/release-tracks') return mockJsonResponse(200, { items: fx.tracks });
      const m = p.match(/^\/api\/v1\/spaces\/([^/]+)\/rollout-status$/);
      if (m) {
        const spId = m[1];
        rolloutHits[spId] = (rolloutHits[spId] || 0) + 1;
        if (holdRollout) {
          await new Promise((r) => holdResolvers.push(r));
        }
        if (failRollout) {
          return mockJsonResponse(502, { error: 'dial tcp 10.0.0.1:6443: i/o timeout' });
        }
        if (spId === 'sp-order-test') {
          return mockJsonResponse(200, {
            spaceId: spId,
            clusterId: 'cls-local',
            namespace: 'test-order',
            sampledAt: '2026-12-25T08:45:00Z',
            summary: { total: 0, ready: 0, updating: 0, failed: 0, stopped: 0 },
            workloads: [],
            events: [],
          });
        }
        return mockJsonResponse(200, {
          spaceId: spId,
          clusterId: 'cls-local',
          namespace: spId === 'sp-order-prod' ? 'prod-order' : 'dev-order',
          sampledAt: '2026-12-25T08:45:00Z',
          summary: { total: 1, ready: 1, updating: 0, failed: 0, stopped: 0 },
          workloads: [
            {
              kind: 'Deployment',
              name: 'order-api',
              images: ['registry.local/order-api:1.0.0'],
              desired: 2,
              ready: 2,
              updated: 2,
              available: 2,
              generation: 3,
              observedGeneration: 3,
              status: 'ready',
              pods: [
                {
                  name: 'order-api-7d4b-pod1',
                  phase: 'Running',
                  ready: true,
                  restarts: 0,
                  stateReason: 'Running',
                  image: 'registry.local/order-api:1.0.0',
                  createdAt: '2026-12-25T08:00:00Z',
                  terminating: false,
                  isNew: true,
                },
              ],
            },
          ],
          events: [],
        });
      }
      return mockJsonResponse(200, { items: [] });
    };

    const view = await mountWithI18n(
      lang,
      React.createElement(ReleasesView, {
        initialTrack: 'trk-order',
        canExecute: true,
        spaces: fx.spaces,
        teams: fx.teams,
        onRefreshGlobal: () => {},
      })
    );

    // 1. In-flight loading state: single request per stage, shows loading text, never "暂无运行组件 / No workloads"
    assert.deepEqual(rolloutHits, { 'sp-order-dev': 1, 'sp-order-test': 1, 'sp-order-prod': 1 });
    const loadingText = view.container.textContent;
    assert(loadingText.includes(zh ? '正在读取运行组件…' : 'Loading live components…'));
    assert(!loadingText.includes(zh ? '暂无运行组件' : 'No workloads'));

    // 2. Resolve with HTTP 502: shows failure text + stage alert banner + Unavailable stage badges, zero duplicate probes
    holdRollout = false;
    while (holdResolvers.length > 0) holdResolvers.shift()();
    await flushReact();

    assert.deepEqual(rolloutHits, { 'sp-order-dev': 1, 'sp-order-test': 1, 'sp-order-prod': 1 });
    const failText = view.container.textContent;
    assert(failText.includes(zh ? '实时组件状态读取失败' : 'Component status unavailable'));
    assert(!failText.includes(zh ? '暂无运行组件' : 'No workloads'));
    assert.equal(view.container.querySelectorAll('[role="alert"]').length, 1);

    // 3. Open RolloutMonitorPanel on failed Dev stage -> shows error alert, no All 0 / Ready 0 / No workloads
    const unavailableBtns = findButtons(view.container, zh ? '状态未获取' : 'Unavailable');
    assert.equal(unavailableBtns.length, 3);
    await clickElement(unavailableBtns[0]);

    const dialog = view.container.querySelector('[role="dialog"]');
    assert(dialog, 'Expected RolloutMonitorPanel dialog');
    const modalFailText = dialog.textContent;
    assert(!modalFailText.includes(zh ? '全部 0' : 'All 0'));
    assert(!modalFailText.includes(zh ? '已就绪 0' : 'Ready 0'));
    assert(!modalFailText.includes(zh ? '暂无 Deployment' : 'No workloads in this space'));

    // 4. Recover endpoint and click Retry inside RolloutMonitorPanel -> loads pod data AND syncs Dev stage without extra fetch
    failRollout = false;
    const modalRetryBtn = getButton(dialog, zh ? '重试' : 'Retry');
    await clickElement(modalRetryBtn);
    assert(dialog.textContent.includes('order-api-7d4b-pod1'));
    assert(dialog.textContent.includes(zh ? '全部 1' : 'All 1'));
    const closeBtns = findButtons(dialog, zh ? '关闭' : 'Close');
    await clickElement(closeBtns[closeBtns.length - 1]);

    const devHitsAfterModal = rolloutHits['sp-order-dev'];
    assert(view.container.textContent.includes(zh ? '1 个组件 · order-api' : '1 component · order-api'));
    // Test and Prod are still failed until stage Retry is clicked
    assert.equal(view.container.querySelectorAll('[role="alert"]').length, 1);

    // 5. Click Retry status on ReleaseHistory -> retries only failed Test & Prod stages, clears alert, renders true-zero Test & active Prod
    await clickElement(getButton(view.container, zh ? '重试组件状态' : 'Retry status'));
    assert.equal(rolloutHits['sp-order-dev'], devHitsAfterModal);
    assert.equal(rolloutHits['sp-order-test'], 2);
    assert.equal(rolloutHits['sp-order-prod'], 2);
    assert.equal(view.container.querySelectorAll('[role="alert"]').length, 0);
    assert(view.container.textContent.includes(zh ? '暂无运行组件' : 'No workloads'));
    assert(view.container.textContent.includes(zh ? '0 组件' : '0 workloads'));

    await view.unmount();
  }
});

test('ReleasesView list failure recovery, filter tab count parity, simultaneous version states, and reset (ZH & EN)', async () => {
  const { ReleasesView } = loadSrcModule('./components/ReleasesView.tsx');

  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const fx = createTestFixture();
    let failTracks = true;

    globalThis.fetch = async (url) => {
      const p = new URL(url, 'http://kb.test').pathname;
      if (p === '/api/v1/release-tracks') {
        return failTracks ? mockJsonResponse(503, { error: 'release store offline' }) : mockJsonResponse(200, { items: fx.tracks });
      }
      return mockJsonResponse(200, { items: [] });
    };

    const view = await mountWithI18n(
      lang,
      React.createElement(ReleasesView, {
        canExecute: true,
        spaces: fx.spaces,
        teams: fx.teams,
        onRefreshGlobal: () => {},
      })
    );

    // Failure state hides (0) tab counts and "No matching release tracks"
    assert.equal(view.container.querySelectorAll('[role="alert"]').length, 1);
    assert(!view.container.textContent.includes('(0)'));
    assert(!view.container.textContent.includes(zh ? '没有匹配的发布通道' : 'No matching release tracks'));

    // Recover via Retry
    failTracks = false;
    await clickElement(getButton(view.container, zh ? '重新加载' : 'Retry'));
    getButton(view.container, `${zh ? '全部' : 'All'} (2)`);
    getButton(view.container, `${zh ? '已上线' : 'Live'} (1)`);
    getButton(view.container, `${zh ? '待验收/审批' : 'Pending'} (2)`);
    assert.equal(view.container.querySelectorAll('tbody tr').length, 2);

    // Simultaneous Live v1.0.0, Pending v1.0.2, and Latest failed v1.0.1
    const tableText = view.container.querySelector('table').textContent;
    assert(tableText.includes('v1.0.0'));
    assert(tableText.includes(zh ? '待审批 v1.0.2' : 'In review v1.0.2'));
    assert(tableText.includes(zh ? '最新失败 v1.0.1' : 'Latest failed v1.0.1'));

    // Filter by pay-team -> All (1), Live (0), Pending (1); click Live (0) -> 0 rows; Reset -> 2 rows
    const teamSelect = view.container.querySelector('select');
    await changeInput(teamSelect, 'pay-team');
    getButton(view.container, `${zh ? '全部' : 'All'} (1)`);
    const liveZero = getButton(view.container, `${zh ? '已上线' : 'Live'} (0)`);
    await clickElement(liveZero);
    assert(view.container.textContent.includes(zh ? '没有匹配的发布通道。' : 'No matching release tracks.'));

    await clickElement(getButton(view.container, zh ? '重置' : 'Reset'));
    getButton(view.container, `${zh ? '全部' : 'All'} (2)`);
    assert.equal(view.container.querySelectorAll('tbody tr').length, 2);

    await view.unmount();
  }
});

test('SpacesView workbench separates loading, swallowed K8s failure, scaled-to-zero, empty onboarding, and URL filter reset (ZH & EN)', async () => {
  const { SpacesView } = loadSrcModule('./components/SpacesView.tsx');

  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const fx = createTestFixture();
    let mode = 'hold';
    let failTracks = false;
    let releaseHold = null;

    globalThis.fetch = async (url) => {
      const u = new URL(url, 'http://kb.test');
      const p = u.pathname;
      const q = u.searchParams;
      if (p === '/api/v1/spaces') return mockJsonResponse(200, { items: fx.spaces });
      if (p === '/api/v1/usage') return mockJsonResponse(200, { hasLiveMetrics: true, total: {}, teams: [], spaces: [] });
      if (p === '/api/v1/tokens') return mockJsonResponse(200, { items: [] });
      if (p === '/api/v1/release-tracks') {
        return failTracks ? mockJsonResponse(500, { error: 'tracks store unavailable' }) : mockJsonResponse(200, { items: fx.tracks });
      }
      if (p === '/api/v1/spaces/sp-legacy-prod/production') {
        return mockJsonResponse(200, {
          serviceStatus: 'observed',
          verificationStatus: 'observed',
          items: [{ kind: 'Deployment', name: 'legacy-risk', desired: 1, ready: 1, updated: 1, available: 1, status: 'ready' }],
          services: [],
          verifications: {},
        });
      }
      if (p === '/api/v1/spaces/sp-order-prod/production') {
        return mockJsonResponse(200, {
          serviceStatus: 'observed',
          verificationStatus: 'observed',
          items: [{ kind: 'Deployment', name: 'order-api', desired: 2, ready: 2, updated: 2, available: 2, status: 'ready' }],
          services: [{ name: 'order-api', status: 'ready', ready: 2 }],
          verifications: {},
        });
      }
      if (p === '/api/v1/requests') {
        const spId = q.get('spaceId');
        return mockJsonResponse(200, { items: spId ? fx.allRequests.filter((r) => r.spaceId === spId) : fx.allRequests });
      }
      if (p === '/api/v1/clusters/cls-local/resources' && q.get('namespace') === 'dev-order') {
        if (mode === 'hold') {
          await new Promise((r) => {
            releaseHold = r;
          });
          return mockJsonResponse(200, { items: [] });
        }
        if (mode === 'true_zero') {
          return mockJsonResponse(200, {
            items: [
              { kind: 'Deployment', name: 'order-worker', namespace: 'dev-order', status: 'Healthy', ready: '0/0' },
              { kind: 'Service', name: 'order-worker', namespace: 'dev-order', status: 'Active' },
            ],
          });
        }
        return mockJsonResponse(200, { items: [] });
      }
      if (p.endsWith('/topology')) {
        if (p.includes('sp-order-dev') && mode === 'hold') return new Promise(() => {});
        if (p.includes('sp-order-dev') && mode === 'true_zero') {
          return mockJsonResponse(200, {
            nodes: [{ id: 'Deployment/order-worker', layer: 'workload', kind: 'Deployment', name: 'order-worker', status: 'Healthy', ready: '0/0' }],
            edges: [],
            summary: { totalPods: 0, readyPods: 0, routeCount: 0, pvcCount: 0 },
          });
        }
        return mockJsonResponse(200, { nodes: [], edges: [], summary: { totalPods: 0, readyPods: 0, routeCount: 0, pvcCount: 0 } });
      }
      if (p === '/api/v1/spaces/sp-order-dev/secrets' && mode === 'k8s_down_swallowed') {
        return mockJsonResponse(502, { error: 'dial tcp 127.0.0.1:6443: connection refused' });
      }
      return mockJsonResponse(200, { items: [] });
    };

    const makeProps = (extra = {}) => ({
      canExecute: true,
      selectedClusterId: '',
      clusters: fx.clusters,
      teams: fx.teams,
      allSpaces: fx.spaces,
      plugins: [],
      registries: [],
      onGoIssuePack: () => {},
      onRefreshGlobal: () => {},
      ...extra,
    });

    // 1. Unloaded state
    const view = await mountWithI18n(lang, React.createElement(SpacesView, makeProps({ routeSpaceId: 'sp-order-dev' })));
    assert(view.container.textContent.includes(zh ? '正在读取空间实时状态…' : 'Loading live space status…'));
    assert(view.container.textContent.includes('(…)'));
    assert(!view.container.textContent.includes('0 / 0'));
    if (releaseHold) releaseHold();

    // 2. Swallowed K8s failure (resources/topology return 200 [], secrets returns 502)
    mode = 'k8s_down_swallowed';
    await view.rerender(React.createElement(SpacesView, makeProps({ routeSpaceId: undefined })));
    await view.rerender(React.createElement(SpacesView, makeProps({ routeSpaceId: 'sp-order-dev' })));
    assert(view.container.textContent.includes(zh ? '无法读取空间实时状态' : 'Failed to load live space status'));
    assert(view.container.textContent.includes(zh ? '读取失败' : 'Unavailable'));
    assert(view.container.textContent.includes('(—)'));
    assert(!view.container.textContent.includes('0 / 0'));
    assert(!view.container.textContent.includes(zh ? '当前为空' : 'has no workloads yet'));

    // 3. True zero (0/0 Deployment -> neutral 0 / 0, never emerald)
    mode = 'true_zero';
    await clickElement(getButton(view.container, zh ? '刷新' : 'Refresh'));
    assert(view.container.textContent.includes('0 / 0'));
    assert(view.container.textContent.includes(zh ? '1 个工作负载 · 期望副本为 0' : '1 workloads · scaled to 0'));

    // 4. Empty space onboarding
    mode = 'empty';
    await clickElement(getButton(view.container, zh ? '刷新' : 'Refresh'));
    assert(
      view.container.textContent.includes(
        zh ? '当前为空，等待首次应用部署' : 'has no workloads yet — awaiting your first deployment'
      )
    );

    // 5. Direct route switch from untracked prod space ("Live version unknown") to tracked prod space under track fetch error
    await view.rerender(React.createElement(SpacesView, makeProps({ routeSpaceId: 'sp-legacy-prod' })));
    const legacyRelCard = view.container.querySelectorAll('a').find((a) => a.textContent.includes(zh ? '生产版本' : 'Prod release'));
    assert(legacyRelCard, 'Expected Prod release KPI card on sp-legacy-prod');
    assert(legacyRelCard.textContent.includes(zh ? '未绑定通道' : 'No track'));
    assert(!legacyRelCard.textContent.includes('手动') && !legacyRelCard.textContent.includes('Manual'));

    failTracks = true;
    await act(async () => {
      view.root.render(
        React.createElement(
          loadSrcModule('./i18n/index.tsx').I18nProvider,
          null,
          React.createElement(SpacesView, makeProps({ routeSpaceId: 'sp-order-prod' }))
        )
      );
    });
    // Synchronous Frame 0 must already show sp-order-prod, never leaking sp-legacy-prod ("存量风控-生产" / "Live version unknown")
    assert(view.container.textContent.includes('订单中心-生产'));
    assert(!view.container.textContent.includes('存量风控-生产'));
    assert(!view.container.textContent.includes('Live version unknown'));
    await flushReact();

    // Settled error state renders Unknown + Pending v1.0.2 on Prod release card, never fabricating Deployed or Manual
    const orderErrCard = view.container.querySelectorAll('a').find((a) => a.textContent.includes(zh ? '生产版本' : 'Prod release'));
    assert(orderErrCard, 'Expected Prod release KPI card on sp-order-prod');
    assert(orderErrCard.textContent.includes(zh ? '状态未知' : 'Unknown'));
    assert(orderErrCard.textContent.includes(zh ? '待审批 v1.0.2' : 'Pending v1.0.2'));
    assert(!orderErrCard.textContent.includes('v1.0.0'));
    assert(!orderErrCard.textContent.includes('手动') && !orderErrCard.textContent.includes('Manual'));
    failTracks = false;

    // 6. Space list search + URL env reset
    view.win.location.hash = '#/spaces?env=__prod__';
    await view.rerender(React.createElement(SpacesView, makeProps({ routeSpaceId: undefined, initialEnvFilter: '__prod__' })));
    getButton(view.container, `${zh ? '全部' : 'All'} (5)`);
    assert.equal(view.container.querySelectorAll('.kb-space-row').length, 3);

    const searchInput = view.container.querySelector('input');
    await changeInput(searchInput, '支付网关');
    getButton(view.container, `${zh ? '全部' : 'All'} (1)`);
    await clickElement(getButton(view.container, `${zh ? '开发/测试' : 'Dev/Test'} (0)`));
    assert(view.container.textContent.includes(zh ? '没有匹配的空间。' : 'No matching spaces.'));

    await clickElement(getButton(view.container, zh ? '重置' : 'Reset'));
    getButton(view.container, `${zh ? '全部' : 'All'} (5)`);
    assert.equal(view.container.querySelectorAll('.kb-space-row').length, 5);
    assert.equal(view.win.location.hash, '#/spaces');

    await view.unmount();
  }
});

test('ApprovalsView production confirmation parity, Team Lead actionable scope, pending-vs-history separation, and error recovery (ZH & EN)', async () => {
  const { ApprovalsView } = loadSrcModule('./components/ApprovalsView.tsx');

  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const fx = createTestFixture();
    let role = 'admin';
    let failRequests = false;

    fx.allRequests.unshift({
      id: 'req-lead-dev-pvc',
      type: 'storage',
      status: 'pending',
      riskTier: 'red',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'order-team',
      spaceId: 'sp-order-dev',
      spaceName: '订单中心-开发',
      namespace: 'dev-order',
      username: 'alice',
      volumeName: 'dev-pgdata',
      claimName: 'dev-pgdata',
      size: '20Gi',
      reason: '开发环境数据库卷扩容',
      createdAt: '2026-12-25T08:10:00Z',
    });

    globalThis.fetch = async (url, init) => {
      const u = new URL(url, 'http://kb.test');
      const p = u.pathname;
      const q = u.searchParams;
      if (p === '/api/v1/requests') {
        if (failRequests) return mockJsonResponse(503, { error: 'requests store timeout' });
        let items = [...fx.allRequests];
        if (role === 'lead') items = items.filter((r) => r.teamId === 'order-team');
        if (q.get('status')) items = items.filter((r) => r.status === q.get('status'));
        return mockJsonResponse(200, { items });
      }
      if (p.startsWith('/api/v1/requests/') && p.endsWith('/approve') && init?.method === 'POST') {
        const reqId = p.slice('/api/v1/requests/'.length, -'/approve'.length);
        const target = fx.allRequests.find((r) => r.id === reqId);
        target.status = 'approved';
        target.reviewedBy = role === 'lead' ? 'wang.lead' : 'admin';
        target.reviewedAt = '2026-12-25T09:00:00Z';
        return mockJsonResponse(200, target);
      }
      if (p === '/api/v1/release-tracks') return mockJsonResponse(200, { items: fx.tracks });
      if (p.startsWith('/api/v1/releases/') && p.endsWith('/diff')) {
        const relId = p.slice('/api/v1/releases/'.length, -'/diff'.length);
        return mockJsonResponse(200, fx.diffsByRelease[relId]);
      }
      if (p.startsWith('/api/v1/releases/')) {
        const relId = p.slice('/api/v1/releases/'.length);
        return mockJsonResponse(200, fx.tracks.flatMap((t) => t.releases).find((r) => r.id === relId));
      }
      if (p.endsWith('/storage-pool')) return mockJsonResponse(200, { storageClasses: ['local-path'], availableStaticPVs: [] });
      return mockJsonResponse(200, { items: [] });
    };

    // 1. Admin production release confirmation modal shows live v1.0.0 -> target v1.0.2, latest failed v1.0.1, diff summary, and YAML diff modal
    const adminView = await mountWithI18n(
      lang,
      React.createElement(ApprovalsView, {
        spaces: fx.spaces,
        canExecute: true,
        currentUsername: 'admin',
        selectedClusterId: '',
        clusters: fx.clusters,
        plugins: [],
        onRefreshGlobal: () => {},
      })
    );

    const orderRow = adminView.container.querySelectorAll('tbody tr').find((tr) => tr.textContent.includes('v1.0.2'));
    assert(orderRow, 'Expected pending v1.0.2 row');
    await clickElement(getButton(orderRow, zh ? '审核发布' : 'Review'));

    const dialogs = adminView.container.querySelectorAll('[role="dialog"]');
    assert.equal(dialogs.length, 1);
    const confirmText = dialogs[0].textContent;
    assert(confirmText.includes('v1.0.0') && confirmText.includes('v1.0.2'));
    assert(confirmText.includes(zh ? '最新失败 v1.0.1' : 'Latest failed v1.0.1'));
    assert(confirmText.includes(zh ? '变更影响：1 项变更 · 1 项无变化跳过' : 'Impact: 1 changed · 1 unchanged'));
    assert(confirmText.includes('1.0.0 → 1.0.2'));

    await clickElement(getButton(dialogs[0], zh ? 'YAML 差异' : 'YAML diff'));
    const stackedDialogs = adminView.container.querySelectorAll('[role="dialog"]');
    assert.equal(stackedDialogs.length, 2);
    assert(stackedDialogs[1].textContent.includes('registry.local/order-api:1.0.2'));
    await adminView.unmount();

    // 2. Team Lead actionable count parity on production releases + pending-vs-history separation + error recovery
    role = 'lead';
    const leadView = await mountWithI18n(
      lang,
      React.createElement(ApprovalsView, {
        spaces: fx.spaces.filter((s) => s.teamId === 'order-team'),
        canExecute: false,
        currentUsername: 'wang.lead',
        selectedClusterId: '',
        clusters: fx.clusters,
        plugins: [],
        onRefreshGlobal: () => {},
      })
    );

    getButton(leadView.container, `${zh ? '全部待审批' : 'All pending'} (2)`);
    getButton(leadView.container, `${zh ? '待我处理' : 'Actionable by me'} (1)`);
    getButton(leadView.container, `${zh ? '我提交的' : 'Submitted by me'} (1)`);

    // Filter by Production Releases -> Actionable by me drops to (0) with 0 approve/review buttons
    await clickElement(getButton(leadView.container, zh ? '生产发布' : 'Releases'));
    getButton(leadView.container, `${zh ? '全部待审批' : 'All pending'} (1)`);
    const actionableZero = getButton(leadView.container, `${zh ? '待我处理' : 'Actionable by me'} (0)`);
    assert.equal(findButtons(leadView.container.querySelector('tbody'), /批准|审核发布|Approve|Review/).length, 0);
    await clickElement(actionableZero);
    assert.equal(leadView.container.querySelectorAll('tbody tr').length, 0);

    // Reset and approve dev storage request -> moves to Request History, keeping pending v1.0.2 out of History
    await clickElement(getButton(leadView.container, zh ? '重置筛选' : 'Reset'));
    await clickElement(getButton(leadView.container.querySelector('tbody'), zh ? '批准并下发' : 'Approve'));
    const approveDialog = leadView.container.querySelector('[role="dialog"]');
    await clickElement(getButton(approveDialog, zh ? '确认批准并下发' : 'Approve & Provision'));

    getButton(leadView.container, `${zh ? '全部待审批' : 'All pending'} (1)`);
    getButton(leadView.container, `${zh ? '待我处理' : 'Actionable by me'} (0)`);

    await clickElement(getButton(leadView.container, (_, txt) => txt.startsWith(zh ? '申请记录' : 'Request History'), 'Request History tab'));
    getButton(leadView.container, `${zh ? '全部' : 'All'} (5)`);
    getButton(leadView.container, `${zh ? '人工批准' : 'Manual approved'} (2)`);
    const historyBodyText = leadView.container.querySelector('tbody').textContent;
    assert(historyBodyText.includes('dev-pgdata'));
    assert(!historyBodyText.includes('v1.0.2'));

    // Requests error hides (0) counts and recovers via Retry
    failRequests = true;
    await clickElement(getButton(leadView.container, zh ? '刷新' : 'Refresh'));
    assert(leadView.container.textContent.includes(zh ? '未能读取申请单记录' : 'Unable to load requests'));
    assert(!leadView.container.textContent.includes('(0)'));
    failRequests = false;
    await clickElement(getButton(leadView.container, zh ? '重试' : 'Retry'));
    getButton(leadView.container, `${zh ? '全部' : 'All'} (5)`);

    await leadView.unmount();
  }
});

test('AuditView reports load failures without zero-record claims, recovers via Retry, and aligns source tab counts and URL reset (ZH & EN)', async () => {
  const { AuditView } = loadSrcModule('./components/AuditView.tsx');

  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const fx = createTestFixture();
    let failAudit = true;

    globalThis.fetch = async (url) => {
      const u = new URL(url, 'http://kb.test');
      const p = u.pathname;
      const q = u.searchParams;
      if (p === '/api/v1/audit') {
        if (failAudit) return mockJsonResponse(500, { error: 'audit store offline' });
        let pool = [...fx.auditEvents];
        const src = q.get('source') || '';
        if (src === 'ai') pool = pool.filter((e) => e.source === 'proxy' || e.source === 'mcp');
        else if (src) pool = pool.filter((e) => e.source === src);
        if (q.get('onlyDenied') === 'true') pool = pool.filter((e) => e.denied);
        if (q.get('onlyFailed') === 'true') pool = pool.filter((e) => e.denied || e.statusCode >= 400);
        return mockJsonResponse(200, { items: pool });
      }
      return mockJsonResponse(200, { items: [] });
    };

    const view = await mountWithI18n(
      lang,
      React.createElement(AuditView, {
        selectedClusterId: '',
        spaces: fx.spaces,
        initialDenied: true,
        initialHours: '24',
      })
    );
    view.win.location.hash = '#/audit?denied=1&hours=24';

    // Failure state: no "0 records", no "(0)" tabs, no empty table
    assert.equal(view.container.querySelectorAll('[role="alert"]').length, 1);
    assert(!view.container.textContent.includes(zh ? '共 0 条' : '0 records'));
    assert(!view.container.textContent.includes('(0)'));
    assert.equal(view.container.querySelectorAll('table').length, 0);

    // Recover via Retry -> Blocked (2)
    failAudit = false;
    await clickElement(getButton(view.container.querySelector('[role="alert"]'), zh ? '重试' : 'Retry'));
    getButton(view.container, `${zh ? '仅拦截' : 'Blocked'} (2)`);
    assert.equal(view.container.querySelectorAll('tbody tr').length, 2);

    // Switch Source to console -> Blocked (0), Errors (1), All (2)
    const sourceSelect = view.container.querySelectorAll('select').find((s) => s.getAttribute('aria-label') === (zh ? '来源' : 'Source'));
    assert(sourceSelect, 'Expected Source select');
    await changeInput(sourceSelect, 'console');
    getButton(view.container, `${zh ? '仅拦截' : 'Blocked'} (0)`);
    getButton(view.container, `${zh ? '异常' : 'Errors'} (1)`);
    getButton(view.container, `${zh ? '全部' : 'All'} (2)`);
    assert.equal(view.container.querySelectorAll('tbody tr').length, 0);

    // Reset clears filters and strips URL query back to #/audit
    await clickElement(getButton(view.container, zh ? '重置' : 'Reset'));
    getButton(view.container, `${zh ? '全部' : 'All'} (4)`);
    assert.equal(view.container.querySelectorAll('tbody tr').length, 4);
    assert.equal(view.win.location.hash, '#/audit');

    await view.unmount();
  }
});
