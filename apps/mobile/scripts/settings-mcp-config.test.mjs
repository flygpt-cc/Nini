#!/usr/bin/env node
/**
 * T778 — the MCP connector config on the phone: a validated form first, a
 * read-only JSON view, and an advanced editor that validates before saving.
 *
 *   node apps/mobile/scripts/settings-mcp-config.test.mjs
 *
 * The card's four requirements, one group each:
 *
 *   1. a valid config saved from the form sends the **same request body** the
 *      old raw-JSON screen sent (`PUT /api/mcp/config {raw}` + `POST
 *      /api/mcp/reload`), and an untouched form sends the original bytes;
 *   2. an invalid config sends **no request at all** and the error names the
 *      exact field (`servers[0].name`, `mcpServers.demo.command`, …) instead of
 *      a generic "invalid JSON";
 *   3. switching form ↔ JSON editor never loses what the user typed; a JSON
 *      document that cannot be parsed refuses the switch and keeps the text;
 *   4. every new copy key exists in both languages and English carries no CJK.
 *
 * The `.ts` module has no imports, so node's type stripping loads it directly.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  parseMcpConfig,
  planMcpSaveConfig,
  saveMcpConfig,
  switchToEdit,
  switchToForm,
  validateRawConfig,
} = await import(pathToFileURL(path.join(srcDir, 'screens/mcp-config.ts')).href);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const settings = readFileSync(path.join(srcDir, 'screens', 'SettingsScreen.tsx'), 'utf8');

/** A realistic mcp.json with an extra key the form does not edit (cwd). */
const RAW = JSON.stringify(
  {
    mcpServers: {
      demo: {
        command: 'npx',
        args: ['-y', '@volcengine/mem0-mcp'],
        env: { MEM0_API_KEY: '${MEM0_API_KEY}', REGION: 'cn' },
        cwd: '/Users/jerry/work',
        autoApprove: true,
      },
    },
  },
  null,
  2,
);

function fakeRequest() {
  const calls = [];
  const request = async (method, route, body) => {
    calls.push(body === undefined ? [method, route] : [method, route, body]);
    return {};
  };
  return { calls, request };
}

/* --------------------------------------------- 1. valid save = same body */

test('T778: an untouched form saves the original raw bytes and the same routes', async () => {
  const parsed = parseMcpConfig(RAW);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.servers.length, 1);
  assert.equal(parsed.servers[0].name, 'demo');
  assert.equal(parsed.servers[0].command, 'npx');
  assert.equal(parsed.servers[0].args, '-y\n@volcengine/mem0-mcp');
  assert.equal(parsed.servers[0].env, 'MEM0_API_KEY=${MEM0_API_KEY}\nREGION=cn');

  const { calls, request } = fakeRequest();
  const result = await saveMcpConfig(
    {
      mode: 'form',
      form: parsed.servers,
      baseDocument: parsed.document,
      serversKey: parsed.serversKey,
      originalRaw: parsed.raw,
    },
    request,
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  // Same two requests the old raw editor sent, with the same body shape `{raw}`.
  assert.deepEqual(calls, [
    ['PUT', '/api/mcp/config', { raw: RAW }],
    ['POST', '/api/mcp/reload'],
  ]);
});

test('T778: an edited form keeps fields it does not own (cwd / autoApprove)', async () => {
  const parsed = parseMcpConfig(RAW);
  const form = parsed.servers.map((server) => ({
    ...server,
    args: '-y\n@volcengine/mem0-mcp\n--verbose',
    env: 'MEM0_API_KEY=abc\nREGION=cn',
    command: 'node',
  }));
  const { calls, request } = fakeRequest();
  const result = await saveMcpConfig(
    {
      mode: 'form',
      form,
      baseDocument: parsed.document,
      serversKey: parsed.serversKey,
      originalRaw: parsed.raw,
    },
    request,
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'PUT');
  assert.equal(calls[0][1], '/api/mcp/config');
  const body = JSON.parse(calls[0][2].raw);
  assert.deepEqual(body.mcpServers.demo, {
    command: 'node',
    args: ['-y', '@volcengine/mem0-mcp', '--verbose'],
    env: { MEM0_API_KEY: 'abc', REGION: 'cn' },
    cwd: '/Users/jerry/work',
    autoApprove: true,
  });
  assert.deepEqual(calls[1], ['POST', '/api/mcp/reload']);
});

test('T778: adding a server from the form writes it into mcpServers', () => {
  const parsed = parseMcpConfig('{"mcpServers": {}}');
  assert.equal(parsed.ok, true);
  const form = [
    ...parsed.servers,
    { name: 'fetch', command: 'uvx', args: 'mcp-server-fetch\n--ignore-robots', env: 'TOKEN=1' },
  ];
  const plan = planMcpSaveConfig({
    mode: 'form',
    form,
    baseDocument: parsed.document,
    serversKey: parsed.serversKey,
    originalRaw: parsed.raw,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const body = JSON.parse(plan.raw);
  assert.deepEqual(body.mcpServers.fetch, {
    command: 'uvx',
    args: ['mcp-server-fetch', '--ignore-robots'],
    env: { TOKEN: '1' },
  });
});

/* ------------------------------------- 2. invalid: field + no request */

test('T778: invalid form fields point at the exact field and send NOTHING', async () => {
  const base = parseMcpConfig('{"mcpServers": {"keep": {"command": "npx"}}}');
  assert.equal(base.ok, true);

  const cases = [
    {
      name: 'missing name',
      form: [{ name: '', command: 'npx', args: '', env: '' }],
      field: 'servers[0].name',
      key: 'settings.connectors.error.nameRequired',
    },
    {
      name: 'bad name characters',
      form: [{ name: 'bad name', command: 'npx', args: '', env: '' }],
      field: 'servers[0].name',
      key: 'settings.connectors.error.nameInvalid',
    },
    {
      name: 'duplicate name',
      form: [
        { name: 'dup', command: 'npx', args: '', env: '' },
        { name: 'dup', command: 'node', args: '', env: '' },
      ],
      field: 'servers[1].name',
      key: 'settings.connectors.error.nameDuplicate',
    },
    {
      name: 'missing command',
      form: [{ name: 'nocmd', command: '   ', args: '', env: '' }],
      field: 'servers[0].command',
      key: 'settings.connectors.error.commandRequired',
    },
    {
      name: 'bad env line',
      form: [{ name: 'envbad', command: 'npx', args: '', env: 'GOOD=1\nnot-an-assignment' }],
      field: 'servers[0].env',
      key: 'settings.connectors.error.envFormat',
    },
    {
      name: 'duplicate env key',
      form: [{ name: 'envdup', command: 'npx', args: '', env: 'A=1\nA=2' }],
      field: 'servers[0].env',
      key: 'settings.connectors.error.envDuplicate',
    },
  ];

  for (const entry of cases) {
    const { calls, request } = fakeRequest();
    const result = await saveMcpConfig(
      {
        mode: 'form',
        form: entry.form,
        baseDocument: base.document,
        serversKey: base.serversKey,
        originalRaw: base.raw,
      },
      request,
    );
    assert.equal(result.ok, false, `${entry.name}: expected invalid`);
    assert.deepEqual(calls, [], `${entry.name}: must not send a request`);
    assert.ok(
      result.errors.some((error) => error.field === entry.field && error.messageKey === entry.key),
      `${entry.name}: expected ${entry.field} / ${entry.key}, got ${JSON.stringify(result.errors)}`,
    );
    // The field is always present in the error (the screen renders "字段 …").
    for (const error of result.errors) assert.ok(error.field, 'error must name a field');
  }
});

test('T778: invalid JSON points at line/column, not just "invalid"', async () => {
  const broken = '{\n  "mcpServers": {\n    "demo": {,\n  }\n}';
  const { calls, request } = fakeRequest();
  const result = await saveMcpConfig({ mode: 'edit', raw: broken }, request);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, [], 'invalid JSON must not send a request');
  const error = result.errors[0];
  assert.equal(error.field, 'json');
  assert.equal(error.messageKey, 'settings.connectors.error.json');
  assert.ok(Number.isInteger(error.line) && error.line >= 1, JSON.stringify(error));
  assert.ok(Number.isInteger(error.column) && error.column >= 1, JSON.stringify(error));
  // The i18n line actually prints both positions.
  setLang('zh');
  const zh = t(error.messageKey, { ...error.params, line: error.line, column: error.column });
  assert.match(zh, /第 3 行/);
  assert.match(zh, /第 \d+ 列/);
  setLang('en');
  const en = t(error.messageKey, { ...error.params, line: error.line, column: error.column });
  assert.match(en, /line 3/);
  setLang(null);
});

test('T778: semantic errors in the JSON editor name the server field', async () => {
  const raw = JSON.stringify({
    mcpServers: {
      demo: { args: ['--x'], env: { A: 1 } },
      bad: { command: 'npx', args: 'not-an-array' },
      both: { command: 'npx', url: 'https://example.test/mcp' },
    },
  });
  const checked = validateRawConfig(raw);
  assert.equal(checked.ok, false);
  const fields = checked.errors.map((error) => error.field);
  assert.ok(fields.includes('mcpServers.demo.command'), JSON.stringify(fields));
  assert.ok(fields.includes('mcpServers.demo.env'), JSON.stringify(fields));
  assert.ok(fields.includes('mcpServers.bad.args'), JSON.stringify(fields));
  assert.ok(fields.includes('mcpServers.both.command'), JSON.stringify(fields));
  const { calls, request } = fakeRequest();
  const result = await saveMcpConfig({ mode: 'edit', raw }, request);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
});

test('T778: a valid JSON edit is accepted and sent as {raw}', async () => {
  const raw = JSON.stringify({ mcpServers: { ok: { command: 'npx', args: ['-y', 'x'] } } }, null, 2);
  const { calls, request } = fakeRequest();
  const result = await saveMcpConfig({ mode: 'edit', raw }, request);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(calls, [
    ['PUT', '/api/mcp/config', { raw }],
    ['POST', '/api/mcp/reload'],
  ]);
});

/* ------------------------------------ 3. switching modes keeps content */

test('T778: form → JSON → form round-trips every field the user typed', () => {
  const parsed = parseMcpConfig(RAW);
  const form = parsed.servers.map((server) => ({
    ...server,
    args: '-y\n@volcengine/mem0-mcp\n--verbose',
    env: 'MEM0_API_KEY=abc\nREGION=cn',
  }));

  const toEdit = switchToEdit({
    mode: 'form',
    form,
    baseDocument: parsed.document,
    serversKey: parsed.serversKey,
    originalRaw: parsed.raw,
  });
  assert.equal(toEdit.ok, true, JSON.stringify(toEdit));
  const raw = toEdit.raw;
  assert.match(raw, /--verbose/);
  assert.match(raw, /MEM0_API_KEY/);

  const back = switchToForm(raw);
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(back.servers, form, 'form content survives the round-trip');
});

test('T778: a broken JSON draft refuses the switch and stays in the editor', () => {
  const broken = '{"mcpServers": {"demo": {';
  const back = switchToForm(broken);
  assert.equal(back.ok, false);
  assert.equal(back.raw, broken, 'the draft is handed back untouched');
  assert.equal(back.errors[0].field, 'json');
  // And an invalid form does not throw away its rows either: no raw is produced.
  const base = parseMcpConfig('{"mcpServers": {}}');
  const toEdit = switchToEdit({
    mode: 'form',
    form: [{ name: '', command: '', args: '', env: '' }],
    baseDocument: base.document,
    serversKey: base.serversKey,
    originalRaw: base.raw,
  });
  assert.equal(toEdit.ok, false);
  assert.ok(toEdit.errors.length > 0);
});

test('T778: the screen wires the form-first UI, read-only JSON and validated save', () => {
  // The old single raw editor is gone; the screen renders the form fields.
  assert.doesNotMatch(settings, /request\('PUT', '\/api\/mcp\/config', \{ raw: configRaw \}\)/);
  assert.match(settings, /saveMcpConfig\(/);
  assert.match(settings, /testID="settings-mcp-config-form"/);
  assert.match(settings, /testID="settings-mcp-config-edit"/);
  assert.match(settings, /testID="settings-mcp-json-view"/);
  assert.match(settings, /testID="settings-mcp-json-panel"/);
  assert.match(settings, /editable=\{false\}/, 'the JSON panel is read-only');
  assert.match(settings, /settings\.connectors\.mode\.form/);
  assert.match(settings, /settings\.connectors\.mode\.edit/);
  assert.match(settings, /settings\.connectors\.field\.name/);
  assert.match(settings, /settings\.connectors\.field\.command/);
  assert.match(settings, /settings\.connectors\.field\.args/);
  assert.match(settings, /settings\.connectors\.field\.env/);
  // Existing connector copy keys keep their meaning.
  for (const key of ['settings.connectors.servers', 'settings.connectors.config', 'settings.connectors.save', 'settings.connectors.saved']) {
    assert.ok(MESSAGES[key], `missing existing key ${key}`);
  }
});

/* ------------------------------------------------ 4. copy completeness */

const NEW_KEYS = [
  'settings.connectors.mode.form',
  'settings.connectors.mode.edit',
  'settings.connectors.viewJson',
  'settings.connectors.hideJson',
  'settings.connectors.addServer',
  'settings.connectors.removeServer',
  'settings.connectors.formHint',
  'settings.connectors.editHint',
  'settings.connectors.field.name',
  'settings.connectors.field.command',
  'settings.connectors.field.args',
  'settings.connectors.field.env',
  'settings.connectors.error.withField',
  'settings.connectors.error.title',
  'settings.connectors.error.json',
  'settings.connectors.error.root',
  'settings.connectors.error.mcpServers',
  'settings.connectors.error.serverObject',
  'settings.connectors.error.nameRequired',
  'settings.connectors.error.nameInvalid',
  'settings.connectors.error.nameDuplicate',
  'settings.connectors.error.commandRequired',
  'settings.connectors.error.commandString',
  'settings.connectors.error.commandUrlExclusive',
  'settings.connectors.error.argsArray',
  'settings.connectors.error.envObject',
  'settings.connectors.error.envFormat',
  'settings.connectors.error.envDuplicate',
  'settings.connectors.error.autoApprove',
  'settings.connectors.error.urlScheme',
];

test('T778: every new connector copy key exists in zh and en, en has no CJK', () => {
  const cjk = /[\u4e00-\u9fff]/;
  for (const key of NEW_KEYS) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy key: ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key}.zh is empty`);
    assert.ok(entry.en.trim().length > 0, `${key}.en is empty`);
    assert.equal(cjk.test(entry.en), false, `${key}.en contains CJK: ${entry.en}`);
  }
  setLang('zh');
  assert.match(
    t('settings.connectors.error.withField', {
      field: 'servers[0].name',
      message: t('settings.connectors.error.nameRequired', { index: 1 }),
    }),
    /servers\[0\]\.name/,
  );
  setLang('en');
  assert.match(
    t('settings.connectors.error.withField', {
      field: 'servers[0].name',
      message: t('settings.connectors.error.nameRequired', { index: 1 }),
    }),
    /servers\[0\]\.name/,
  );
  setLang(null);
});
