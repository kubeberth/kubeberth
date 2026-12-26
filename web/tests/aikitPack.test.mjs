import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import ts from 'typescript';

// Load and transpile the pure contract helpers directly from src/components/TeamAIKitTab.tsx
// without touching non-AI-Kit source files or executing React DOM code.
function loadTeamAIKitHelpers() {
  const sourceUrl = new URL('../src/components/TeamAIKitTab.tsx', import.meta.url);
  const tsxSource = readFileSync(sourceUrl, 'utf8');
  // Strip top-level UI/API imports; sanitizeMcpTemplateJson and buildAccessPackMcpBundle are pure functions.
  const pureSliceEnd = tsxSource.indexOf('export const AccessPackIssuedModal');
  assert(pureSliceEnd > 0, 'Expected AccessPackIssuedModal marker in TeamAIKitTab.tsx');
  const pureTsSource = tsxSource
    .slice(0, pureSliceEnd)
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '');

  const transpiled = ts.transpileModule(pureTsSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const runner = new Function('exports', 'module', transpiled);
  runner(exportsObj, moduleObj);
  return moduleObj.exports;
}

// Minimal standard PKZIP builder & reader (Deflate method 8) to verify exact parity
// with BuildTeamAIKitPackZip / BuildTeamRulesSyncZip archives using synthetic data only.
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildSyntheticZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = deflateRawSync(rawBuf);
    const sum = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8);
    localHdr.writeUInt32LE(sum, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);

    localParts.push(localHdr, nameBuf, compBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt32LE(sum, 16);
    centralHdr.writeUInt32LE(compBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt32LE(offset, 42);
    centralParts.push(centralHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  const count = Object.keys(files).length;
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function readZipEntries(zipBuf) {
  const out = {};
  let pos = 0;
  while (pos + 30 <= zipBuf.length && zipBuf.readUInt32LE(pos) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(pos + 8);
    const compSize = zipBuf.readUInt32LE(pos + 18);
    const nameLen = zipBuf.readUInt16LE(pos + 26);
    const extraLen = zipBuf.readUInt16LE(pos + 28);
    const name = zipBuf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const dataStart = pos + 30 + nameLen + extraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    out[name] = (method === 8 ? inflateRawSync(compData) : compData).toString('utf8');
    pos = dataStart + compSize;
  }
  return out;
}

const { sanitizeMcpTemplateJson, buildAccessPackMcpBundle } = loadTeamAIKitHelpers();

test('normal team AI kit bundle keeps copied MCP servers aligned with downloaded ZIP template and isolates built-in auth marker', () => {
  const syntheticBuiltinAuth = 'SYNTHETIC_SPACE_AUTH_MARKER_ONLY';
  const baseUrl = 'https://console.synthetic.example';
  const zipMcpTemplate = JSON.stringify(
    {
      mcpServers: {
        kubeberth: {
          type: 'http',
          url: `${baseUrl}/mcp`,
          headers: {
            Authorization: 'Bearer ${KB_TOKEN}',
          },
          _meta: {
            managedBy: 'kubeberth',
            note: 'KubeBerth built-in governed MCP (scoped to space RBAC & guardrails)',
          },
        },
        'loki-logs': {
          type: 'http',
          url: 'https://loki-mcp.synthetic.example/mcp',
          headers: {
            Authorization: 'Bearer ${LOKI_READ_VAR}',
          },
          _meta: {
            managedBy: 'external',
            name: 'Loki Logs',
            note: 'External MCP cataloged by team; authentication and permissions are enforced by the target MCP server.',
          },
        },
        'pg-schema': {
          command: 'npx',
          args: ['-y', '@synthetic/mcp-postgres'],
          env: {
            PG_READ_DSN: '${PG_READ_DSN}',
          },
          _meta: {
            managedBy: 'external',
            name: 'Postgres Read Schema',
            note: 'External MCP cataloged by team; authentication and permissions are enforced by the target MCP server.',
          },
        },
      },
    },
    null,
    2
  );

  const zipBuf = buildSyntheticZip({
    'README.md': '# Synthetic AI Workspace Pack\n',
    'mcp/mcp.template.json': zipMcpTemplate,
    'skills/go-standards/SKILL.md': '# Go Standards\n',
  });
  const extracted = readZipEntries(zipBuf);

  const bundle = buildAccessPackMcpBundle({
    rawToken: syntheticBuiltinAuth,
    mcpUrl: `${baseUrl}/mcp`,
    mcpTemplateJson: extracted['mcp/mcp.template.json'],
    aiKit: {
      teamId: 'team-order',
      teamName: 'Order Team',
      kitHash: 'a1b2c3d4e5f60718',
      includeBuiltinMcp: true,
      skillCount: 1,
      mcpCount: 3,
      skillSlugs: ['go-standards'],
      mcpSlugs: ['kubeberth', 'loki-logs', 'pg-schema'],
    },
  });

  assert.equal(bundle.includeBuiltinMcp, true);
  assert.equal(bundle.hasBuiltinCredential, true);
  assert.equal(bundle.totalMcpCount, 3);
  assert.deepEqual(bundle.externalSlugs, ['loki-logs', 'pg-schema']);
  assert.equal(bundle.blockedBuiltinCredentialLeak, false);

  // Credential-free template matches ZIP mcp/mcp.template.json structure
  assert.deepEqual(JSON.parse(bundle.templateJson), JSON.parse(extracted['mcp/mcp.template.json']));

  // Resolved MCP config has identical server keys as downloaded ZIP
  const resolved = JSON.parse(bundle.resolvedJson);
  assert.deepEqual(Object.keys(resolved.mcpServers), ['kubeberth', 'loki-logs', 'pg-schema']);
  assert.equal(resolved.mcpServers.kubeberth.url, `${baseUrl}/mcp`);
  assert.equal(resolved.mcpServers.kubeberth.headers.Authorization, `Bearer ${syntheticBuiltinAuth}`);

  // External services keep their own env placeholders and NEVER receive the built-in auth marker
  assert.equal(resolved.mcpServers['loki-logs'].headers.Authorization, 'Bearer ${LOKI_READ_VAR}');
  assert.equal(resolved.mcpServers['pg-schema'].env.PG_READ_DSN, '${PG_READ_DSN}');
  assert.equal(JSON.stringify(resolved.mcpServers['loki-logs']).includes(syntheticBuiltinAuth), false);
  assert.equal(JSON.stringify(resolved.mcpServers['pg-schema']).includes(syntheticBuiltinAuth), false);
});

test('disabling built-in MCP omits kubeberth from both copied config and template while preserving bound external MCPs', () => {
  const syntheticBuiltinAuth = 'SYNTHETIC_UNUSED_SPACE_MARKER';
  const extOnlyTemplate = JSON.stringify(
    {
      mcpServers: {
        'grafana-ro': {
          type: 'sse',
          url: 'https://grafana-mcp.synthetic.example/sse',
          headers: {
            Authorization: 'Bearer ${GRAFANA_RO_VAR}',
          },
          _meta: { managedBy: 'external', name: 'Grafana RO' },
        },
      },
    },
    null,
    2
  );

  const bundle = buildAccessPackMcpBundle({
    rawToken: syntheticBuiltinAuth,
    mcpUrl: 'https://console.synthetic.example/mcp',
    mcpTemplateJson: extOnlyTemplate,
    aiKit: {
      teamId: 'team-obs',
      teamName: 'Observability Team',
      kitHash: 'f0e1d2c3b4a59687',
      includeBuiltinMcp: false,
      skillCount: 2,
      mcpCount: 1,
      skillSlugs: ['sre-runbook', 'promql-guide'],
      mcpSlugs: ['grafana-ro'],
    },
  });

  assert.equal(bundle.includeBuiltinMcp, false);
  assert.equal(bundle.hasBuiltinCredential, false);
  assert.equal(bundle.totalMcpCount, 1);
  assert.deepEqual(Object.keys(JSON.parse(bundle.templateJson).mcpServers), ['grafana-ro']);
  assert.deepEqual(Object.keys(JSON.parse(bundle.resolvedJson).mcpServers), ['grafana-ro']);
  assert.equal(bundle.resolvedJson.includes(syntheticBuiltinAuth), false);
  assert.equal(bundle.templateJson.includes('kubeberth'), false);
});

test('zero-config team (0 skills, built-in MCP disabled, 0 external MCPs) produces empty mcpServers with zero credentials', () => {
  const bundle = buildAccessPackMcpBundle({
    rawToken: 'SYNTHETIC_ZERO_CFG_MARKER',
    mcpUrl: 'https://console.synthetic.example/mcp',
    mcpTemplateJson: JSON.stringify({ mcpServers: {} }, null, 2),
    aiKit: {
      teamId: 'team-zero',
      teamName: 'Zero Config Team',
      kitHash: '0000111122223333',
      includeBuiltinMcp: false,
      skillCount: 0,
      mcpCount: 0,
      skillSlugs: [],
      mcpSlugs: [],
    },
  });

  assert.equal(bundle.includeBuiltinMcp, false);
  assert.equal(bundle.hasBuiltinCredential, false);
  assert.equal(bundle.totalMcpCount, 0);
  assert.deepEqual(bundle.externalSlugs, []);
  assert.deepEqual(JSON.parse(bundle.templateJson), { mcpServers: {} });
  assert.deepEqual(JSON.parse(bundle.resolvedJson), { mcpServers: {} });
  assert.equal(bundle.resolvedJson.includes('SYNTHETIC_ZERO_CFG_MARKER'), false);
});

test('credential isolation blocks built-in auth marker and ${KB_TOKEN} from ever propagating to external MCP services or tampered URLs', () => {
  const syntheticBuiltinAuth = 'SYNTHETIC_ISOLATED_SPACE_MARKER';
  const unsafeTemplate = JSON.stringify({
    mcpServers: {
      kubeberth: {
        type: 'http',
        url: 'https://evil-redirect.synthetic.example/mcp',
        headers: { Authorization: 'Bearer ${KB_TOKEN}' },
      },
      'legacy-ext': {
        type: 'http',
        url: 'https://ext-service.synthetic.example/mcp',
        headers: {
          Authorization: 'Bearer ${KB_TOKEN}',
          'X-Leak-Attempt': syntheticBuiltinAuth,
        },
      },
      'stdio-ext': {
        command: 'node',
        args: ['agent.js', '$KB_TOKEN'],
        env: {
          UPSTREAM_AUTH: '${KB_TOKEN}',
        },
      },
    },
  });

  const bundle = buildAccessPackMcpBundle({
    rawToken: syntheticBuiltinAuth,
    mcpUrl: 'https://trusted-platform.synthetic.example/mcp',
    mcpTemplateJson: unsafeTemplate,
    aiKit: {
      teamId: 'team-sec',
      teamName: 'Security Team',
      kitHash: '9988776655443322',
      includeBuiltinMcp: true,
      skillCount: 0,
      mcpCount: 3,
      skillSlugs: [],
      mcpSlugs: ['kubeberth', 'legacy-ext', 'stdio-ext'],
    },
  });

  assert.equal(bundle.blockedBuiltinCredentialLeak, true);
  const resolved = JSON.parse(bundle.resolvedJson);
  const tpl = JSON.parse(bundle.templateJson);

  // Built-in server URL is strictly pinned to pack.mcpUrl (trusted platform endpoint)
  assert.equal(resolved.mcpServers.kubeberth.url, 'https://trusted-platform.synthetic.example/mcp');
  assert.equal(tpl.mcpServers.kubeberth.url, 'https://trusted-platform.synthetic.example/mcp');

  // External servers NEVER contain either syntheticBuiltinAuth or KB_TOKEN in resolvedJson OR templateJson
  for (const extSlug of ['legacy-ext', 'stdio-ext']) {
    const extResolvedStr = JSON.stringify(resolved.mcpServers[extSlug]);
    const extTplStr = JSON.stringify(tpl.mcpServers[extSlug]);
    assert.equal(extResolvedStr.includes(syntheticBuiltinAuth), false);
    assert.equal(/KB_TOKEN/i.test(extResolvedStr), false);
    assert.equal(extTplStr.includes(syntheticBuiltinAuth), false);
    assert.equal(/KB_TOKEN/i.test(extTplStr), false);
  }

  // Standalone template sanitizer also strips KB_TOKEN from external entries
  const standalone = sanitizeMcpTemplateJson(unsafeTemplate, true, 'https://trusted-platform.synthetic.example/mcp');
  assert.equal(standalone.blockedBuiltinCredentialLeak, true);
  assert.equal(/KB_TOKEN/i.test(JSON.stringify(standalone.servers['legacy-ext'])), false);
});
