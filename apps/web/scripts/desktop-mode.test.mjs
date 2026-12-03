#!/usr/bin/env node
/**
 * `本机 | 远程` switch, the remote sheet payload and the project picker (no browser).
 *
 *   node apps/web/scripts/desktop-mode.test.mjs
 *
 * A desktop window is fixed at creation (`docs/DESKTOP-MODES.md`), so the top
 * bar switches *windows*: host + 远程 opens the remote sheet, client + 本机
 * focuses/opens the host window. What must hold:
 *
 *   1. the switch exists only in the desktop shell and names the right role
 *      (a plain browser has no window to switch to);
 *   2. the sheet validates per tab and submits the exact Rust payload
 *      (`nini_desktop_connect_remote {remote}`), never a half-filled one;
 *   3. 「本机」 from a client window invokes `nini_desktop_show_host`;
 *   4. failures resolve to copy instead of throwing;
 *   5. the recents payload of the shell is parsed defensively (a broken row is
 *      dropped, never rendered as `undefined`), and choosing a project maps to
 *      `nini_desktop_select_project`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const build = await compileForNode(
  [
    path.join(libDir, 'desktop.ts'),
    path.join(libDir, 'desktopMode.ts'),
    path.join(libDir, 'desktopProjects.ts'),
    path.join(libDir, 'mode.ts'),
  ],
  'nini-desktop-mode-',
);
const mode = await build.load('lib/desktopMode.js');
const layout = await build.load('lib/mode.js');
const projects = await build.load('lib/desktopProjects.js');
const desktop = await build.load('lib/desktop.js');

test.after(() => build.cleanup());
test.afterEach(() => {
  delete globalThis.window;
});

/** The `withGlobalTauri` handshake the shell seeds, with an IPC spy. */
function stubShell(handler = () => 'client-1') {
  const calls = [];
  globalThis.window = {
    __NINI_DESKTOP__: { shell: 'tauri', mode: 'host' },
    __TAURI__: {
      core: {
        invoke: async (command, args) => {
          calls.push({ command, args });
          return handler(command, args);
        },
      },
    },
  };
  return calls;
}

// ------------------------------------------------------------------- switch

test('the switch is desktop-only and names the other role', () => {
  assert.deepEqual(mode.modeSwitchView('host', true), { active: 'host', other: 'client' });
  assert.deepEqual(mode.modeSwitchView('client', true), { active: 'client', other: 'host' });
  assert.equal(mode.modeSwitchView(null, true), null, 'no role → no switch');
  assert.equal(mode.modeSwitchView('host', false), null, 'a browser cannot switch windows');
});

// --------------------------------------------------------------------- sheet

test('direct tab needs an http(s) URL and keeps the token', () => {
  const draft = {
    tab: 'direct',
    baseUrl: '  http://mac-mini.local:4096  ',
    token: ' abc ',
    relayUrl: '',
    code: '',
  };
  assert.deepEqual(mode.checkRemoteDraft(draft), {
    ok: true,
    remote: { url: 'http://mac-mini.local:4096', token: 'abc' },
  });
  assert.deepEqual(mode.checkRemoteDraft({ ...draft, baseUrl: '' }), {
    ok: false,
    error: 'direct-url',
  });
  assert.deepEqual(mode.checkRemoteDraft({ ...draft, baseUrl: 'mac-mini' }), {
    ok: false,
    error: 'direct-url',
  });
  // A direct draft never leaks relay fields into the payload.
  const checked = mode.checkRemoteDraft(draft);
  assert.equal(checked.ok && 'relay' in checked.remote, false);
});

test('relay tab needs a relay URL and a 10-character pairing code', () => {
  const draft = {
    tab: 'relay',
    baseUrl: '',
    token: '',
    relayUrl: ' wss://relay.example.com ',
    code: 'abcde fghjk',
  };
  assert.deepEqual(mode.checkRemoteDraft(draft), {
    ok: true,
    remote: { relay: 'wss://relay.example.com', code: 'ABCDE-FGHJK' },
  });
  assert.deepEqual(mode.checkRemoteDraft({ ...draft, relayUrl: ' ' }), {
    ok: false,
    error: 'relay-url',
  });
  assert.deepEqual(mode.checkRemoteDraft({ ...draft, code: 'ABC' }), {
    ok: false,
    error: 'code',
  });
  assert.equal(mode.formatRelayCode('abcdefghjk'), 'ABCDE-FGHJK');
  assert.equal(mode.formatRelayCode('ABCD'), 'ABCD');
});

test('a remembered remote refills the matching tab', () => {
  const direct = mode.draftFromRecent({ url: 'http://mini:4096' });
  assert.equal(direct.tab, 'direct');
  assert.equal(direct.baseUrl, 'http://mini:4096');
  const relay = mode.draftFromRecent({ relay: 'wss://r.example', code: 'abcdefghjk' });
  assert.equal(relay.tab, 'relay');
  assert.equal(relay.code, 'ABCDE-FGHJK');
});

test('a remembered remote connects in one click with what was stored', () => {
  // The sheet used to fill the form and lose the token/code; the record now
  // carries them, so one click is enough.
  assert.deepEqual(
    mode.remoteFromRecent({ machine: 'mac-mini', url: 'http://mini:4096', token: 'tok' }),
    { url: 'http://mini:4096', token: 'tok', machine: 'mac-mini' },
  );
  assert.deepEqual(
    mode.remoteFromRecent({ machine: 'ABCDEF', relay: 'wss://r.example', code: 'abcdefghjk' }),
    { relay: 'wss://r.example', code: 'ABCDE-FGHJK', machine: 'ABCDEF' },
  );
});

// ------------------------------------------- blank client window (reopen) state

test('a blank client window prefills the last record but does not auto-connect', () => {
  // What `client_init_script(None)` leaves behind: the auto-connect key holds
  // `null`, the record moved to the prefill key, and autoConnect is false.
  const store = new Map([
    ['nini.web.connection.client', 'null'],
    [
      'nini.desktop.lastClient',
      JSON.stringify({ mode: 'direct', baseUrl: 'http://mini:4096', token: 'tok' }),
    ],
    ['nini.desktop.autoConnect', 'false'],
  ]);
  globalThis.window = {
    __NINI_DESKTOP__: { shell: 'tauri', mode: 'client' },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
  };
  assert.deepEqual(desktop.loadLastClientForm(), {
    mode: 'direct',
    baseUrl: 'http://mini:4096',
    token: 'tok',
    relayUrl: '',
    code: '',
  });
  // `loadConnection()` reads this key; JSON `null` means "nothing to restore".
  assert.equal(JSON.parse(store.get('nini.web.connection.client')), null);
  assert.equal(store.get('nini.desktop.autoConnect'), 'false');

  // A relay pairing keeps the relay URL and code for the form.
  store.set(
    'nini.desktop.lastClient',
    JSON.stringify({ mode: 'relay', relayUrl: 'wss://r.example', code: 'ABCDE-FGHJK' }),
  );
  assert.deepEqual(desktop.loadLastClientForm(), {
    mode: 'relay',
    baseUrl: '',
    token: '',
    relayUrl: 'wss://r.example',
    code: 'ABCDE-FGHJK',
    clientToken: undefined,
  });

  // A real connection clears the "do not reconnect" marker.
  desktop.markClientConnected();
  assert.equal(store.get('nini.desktop.autoConnect'), 'true');
  assert.equal(desktop.autoConnectEnabled(), true);
  store.delete('nini.desktop.lastClient');
  assert.equal(desktop.loadLastClientForm(), null);

  // A blank window marks autoConnect=false: prefill yes, reconnect no.
  store.set('nini.desktop.autoConnect', 'false');
  assert.equal(desktop.autoConnectEnabled(), false);
});

// ------------------------------------------------------ pairing address book

test('the pairing address book is keyed by machineId and masks its token', () => {
  const pairings = desktop.pairingsFromPayload({
    now: 1000,
    pairings: [
      {
        id: 'pair_aaaa1111',
        machineId: 'mac-mini-home-abc123',
        machine: 'mac-mini-home',
        relayUrl: 'wss://relay.flygpt.cc',
        code: 'ABCDE-FGHJK',
        clientToken: 'secret-token-1234',
        tokenHint: '••••1234',
        pairedAt: '2026-12-03T00:00:00Z',
        expiresAt: '2026-12-10T00:00:00Z',
        lastUsedAt: '2026-12-03T00:00:00Z',
        expired: false,
      },
      // Two machines behind one relay are two rows (not merged).
      {
        id: 'pair_bbbb2222',
        machineId: 'studio-def456',
        machine: 'studio',
        relayUrl: 'wss://relay.flygpt.cc',
        code: 'ZZZZZ-YYYYY',
        clientToken: 'other-token-9876',
        expired: true,
      },
      // No machineId → not a usable row (the shell never writes one like this).
      { id: 'pair_cccc3333', machine: 'legacy', relayUrl: 'wss://r' },
      null,
    ],
  });
  assert.equal(pairings.length, 2);
  assert.deepEqual(
    pairings.map((row) => row.machineId),
    ['mac-mini-home-abc123', 'studio-def456'],
  );
  assert.equal(pairings[0].tokenHint, '••••1234');
  assert.equal(pairings[0].code, 'ABCDE-FGHJK', 'the E2E code is carried for reconnect');
  assert.equal(pairings[1].expired, true);
  assert.equal(pairings[1].tokenHint, '••••9876', 'a missing hint is derived');
  assert.equal(desktop.maskToken('secret-token-1234'), '••••1234');
  assert.equal(desktop.maskToken('short'), '••••');
  assert.equal(desktop.maskToken(undefined), '••••');
  assert.deepEqual(desktop.pairingsFromPayload(null), []);
});

test('recording a pairing sends machineId + relayUrl + clientToken', async () => {
  const calls = stubShell((command) =>
    command === 'nini_desktop_pairing_record' ? { now: 1, pairings: [] } : null,
  );
  await desktop.recordPairing({
    machineId: 'mac-mini-home-abc123',
    machine: 'mac-mini-home',
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'ABCDE-FGHJK',
    clientToken: 'tok-1234',
  });
  assert.equal(calls[0].command, 'nini_desktop_pairing_record');
  assert.deepEqual(calls[0].args, {
    machineId: 'mac-mini-home-abc123',
    machine: 'mac-mini-home',
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'ABCDE-FGHJK',
    clientToken: 'tok-1234',
  });
});

test('a machine label can be read back from the role badge', () => {
  assert.equal(desktop.machineFromBadge('远程 · mac-mini-home'), 'mac-mini-home');
  assert.equal(desktop.machineFromBadge('Client · studio'), 'studio');
  assert.equal(desktop.machineFromBadge('远程'), '');
  assert.equal(desktop.machineFromBadge(null), '');
});

test('submitting the sheet invokes the right command with the remote', async () => {
  const calls = stubShell();
  const result = await mode.submitRemote({ url: 'http://mini:4096', token: 't' });
  assert.deepEqual(result, { ok: true, label: 'client-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'nini_desktop_connect_remote');
  assert.deepEqual(calls[0].args, { remote: { url: 'http://mini:4096', token: 't' } });
});

test('submitting turns a Rust error into copy', async () => {
  stubShell(() => {
    throw new Error('无法打开远程窗口');
  });
  assert.deepEqual(await mode.submitRemote({ relay: 'wss://r', code: 'ABCDE-FGHJK' }), {
    ok: false,
    message: '无法打开远程窗口',
  });
});

// -------------------------------------------------------------- back to host

test('client 本机 invokes nini_desktop_show_host', async () => {
  const calls = stubShell(() => 'main');
  assert.deepEqual(await mode.focusHostWindow(), { ok: true, label: 'main' });
  assert.deepEqual(
    calls.map((call) => call.command),
    ['nini_desktop_show_host'],
  );
  assert.equal(calls[0].args, undefined);
});

test('show-host failure is data, not an exception', async () => {
  stubShell(() => {
    throw new Error('无法打开本机窗口');
  });
  assert.deepEqual(await mode.focusHostWindow(), { ok: false, message: '无法打开本机窗口' });
});

// ------------------------------------------------------------------- projects

test('the shell recents payload is parsed defensively', () => {
  const parsed = projects.parseDesktopRecent({
    projects: [
      { path: '/Users/example/nini', name: 'nini', opened_at: 3 },
      { name: 'no path' },
      null,
      { path: '/tmp/demo/' },
    ],
    machines: [
      {
        machine: 'mac-mini',
        url: 'http://mini:4096',
        relay: '',
        code: '',
        token: 'tok',
        last_used: 2,
      },
      { machine: 'ABCDEF', relay: 'wss://r', code: 'ABCDE-FGHJK', opened_at: 5 },
      {},
    ],
  });
  assert.deepEqual(
    parsed.projects.map((row) => row.path),
    ['/Users/example/nini', '/tmp/demo/'],
  );
  // A missing name falls back to the last path component.
  assert.equal(parsed.projects[1].name, 'demo');
  assert.equal(parsed.machines.length, 2);
  assert.equal(parsed.machines[0].machine, 'mac-mini');
  assert.equal(parsed.machines[0].token, 'tok');
  assert.equal(parsed.machines[0].last_used, 2);
  // `opened_at` is the old spelling of `last_used`; both load.
  assert.equal(parsed.machines[1].last_used, 5);
  assert.equal(parsed.machines[1].code, 'ABCDE-FGHJK');
  // Anything that is not an object is an empty list, never a throw.
  assert.deepEqual(projects.parseDesktopRecent(null), { projects: [], machines: [] });
  assert.deepEqual(projects.parseDesktopRecent('nope'), { projects: [], machines: [] });
});

test('choosing a project invokes nini_desktop_select_project', async () => {
  const calls = stubShell((command) =>
    command === 'nini_desktop_select_project'
      ? { cancelled: false, path: '/Users/example/nini' }
      : null,
  );
  assert.deepEqual(await projects.selectProject('/Users/example/nini'), {
    status: 'opened',
    path: '/Users/example/nini',
  });
  assert.deepEqual(calls[0].args, { path: '/Users/example/nini' });

  // No path → the native picker; a cancel is reported, not swallowed as a success.
  globalThis.window.__TAURI__.core.invoke = async (command, args) => {
    calls.push({ command, args });
    return { cancelled: true };
  };
  assert.deepEqual(await projects.selectProject(), { status: 'cancelled' });
  assert.deepEqual(calls[1].args, {});
});

test('select-project failure becomes copy', async () => {
  stubShell(() => {
    throw new Error('不是目录：/nope');
  });
  assert.deepEqual(await projects.selectProject('/nope'), {
    status: 'failed',
    message: '不是目录：/nope',
  });
});

// ------------------------------------------------------------- top bar density

test('the top bar keeps the same controls at each breakpoint', () => {
  const full = ['identity', 'status', 'seq', 'model', 'theme', 'lang', 'disconnect'];
  const mid = ['identity', 'status', 'model', 'disconnect', 'more'];
  const narrow = ['identity', 'status', 'more'];

  assert.deepEqual(layout.topbarItems(1440), full);
  assert.deepEqual(layout.topbarItems(1280), full, '1280 is the full bar');
  assert.deepEqual(layout.topbarItems(1279), mid, 'seq leaves the bar');
  assert.deepEqual(layout.topbarItems(1100), mid);
  assert.deepEqual(layout.topbarItems(1024), mid);
  assert.deepEqual(layout.topbarItems(1023), narrow, 'below 1024 only the ⋯ menu');
  assert.deepEqual(layout.topbarItems(900), narrow);
  assert.deepEqual(layout.topbarItems(390), narrow, 'the phone never shows the desktop groups');
  assert.deepEqual(layout.topbarItems(Number.NaN), narrow, 'a bad width is the safe default');
});

test('文件 / 终端 are session tools, never top-bar items', () => {
  // They live in the chat head (see `panel-tabs.test.mjs`); a global entry
  // point at any width would be the crowding the user reported.
  for (const width of [390, 900, 1023, 1024, 1100, 1280, 1440, 1920, Number.NaN]) {
    const items = layout.topbarItems(width);
    assert.equal(items.includes('files'), false, `files leaked into topbarItems(${width})`);
    assert.equal(items.includes('terminal'), false, `terminal leaked into topbarItems(${width})`);
  }
});

test('the identity chip merges role, relay and direct into one label', () => {
  assert.deepEqual(layout.identityOf({ mode: 'host', project: '/Users/example/nini' }), {
    kind: 'host',
    name: 'nini',
  });
  assert.deepEqual(layout.identityOf({ mode: 'host', project: '' }), {
    kind: 'host',
    name: '',
  });
  // Relay: the machine name wins over the short pairing-code label.
  assert.deepEqual(
    layout.identityOf({
      mode: 'client',
      connectionMode: 'relay',
      relayMachine: 'leodemac-mini',
      machine: '1KE6A5',
    }),
    { kind: 'relay', name: 'leodemac-mini' },
  );
  assert.deepEqual(
    layout.identityOf({
      mode: 'client',
      connectionMode: 'relay',
      relayMachine: '',
      machine: '1KE6A5',
    }),
    { kind: 'relay', name: '1KE6A5' },
  );
  assert.deepEqual(
    layout.identityOf({
      mode: 'client',
      connectionMode: 'direct',
      directHost: 'mac-mini.local:4096',
      machine: 'mac-mini',
    }),
    { kind: 'direct', name: 'mac-mini.local:4096' },
  );
  assert.deepEqual(layout.identityOf({ mode: 'client', machine: 'studio' }), {
    kind: 'remote',
    name: 'studio',
  });
});

// ------------------------------------------------------ remote machines panel

function pairingRow(id, machine, expired = false, lastUsedAt = '2026-12-03T12:00:00Z') {
  return { id, machine, expired, lastUsedAt };
}

test('the remote machines panel is open window → pairings → connect', () => {
  assert.deepEqual(
    layout.remotePanelRows({ pairings: [] }).map((row) => row.kind),
    ['connect'],
    '0 pairings, no open window',
  );
  assert.deepEqual(
    layout
      .remotePanelRows({
        openMachine: 'mac-mini',
        pairings: [],
      })
      .map((row) => row.kind),
    ['open', 'connect'],
    '0 pairings + an open window',
  );
  assert.deepEqual(
    layout
      .remotePanelRows({
        pairings: [pairingRow('a', 'mac-mini')],
      })
      .map((row) => row.kind),
    ['paired', 'connect'],
    '1 pairing, no open window',
  );
  assert.deepEqual(
    layout
      .remotePanelRows({
        pairings: [pairingRow('a', 'mac-mini'), pairingRow('b', 'studio', true)],
      })
      .map((row) => row.kind),
    ['paired', 'paired', 'connect'],
    '2 pairings (one expired), no open window',
  );
  const both = layout.remotePanelRows({
    openMachine: 'mac-mini',
    pairings: [pairingRow('a', 'mac-mini'), pairingRow('b', 'studio', true)],
  });
  assert.deepEqual(
    both.map((row) => row.kind),
    ['open', 'paired', 'paired', 'connect'],
    '2 pairings + an open window',
  );
  assert.deepEqual(
    both.filter((row) => row.kind === 'paired').map((row) => [row.machine, row.state]),
    [
      ['mac-mini', 'paired'],
      ['studio', 'expired'],
    ],
    'order and state are preserved',
  );
  assert.equal(both.at(-1).kind, 'connect', 'the code form is always last');
});

test('the panel lists at most eight pairings', () => {
  const nine = Array.from({ length: 9 }, (_, index) => pairingRow(`p${index}`, `machine-${index}`));
  const rows = layout.remotePanelRows({ openMachine: 'x', pairings: nine });
  assert.equal(rows.filter((row) => row.kind === 'paired').length, 8);
  assert.deepEqual(
    rows.filter((row) => row.kind === 'paired').map((row) => row.id),
    ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'],
  );
  assert.equal(rows.at(-1).kind, 'connect');
});

// ------------------------------------------------- open/reopen a client window

test('the shell client-window state is parsed defensively', () => {
  assert.deepEqual(desktop.clientWindowFromPayload(null), {
    open: false,
    label: '',
    machine: '',
  });
  assert.deepEqual(
    desktop.clientWindowFromPayload({ open: true, label: 'client-1', machine: 'mac-mini' }),
    { open: true, label: 'client-1', machine: 'mac-mini' },
  );
  assert.deepEqual(desktop.clientWindowFromPayload({ open: false }), {
    open: false,
    label: '',
    machine: '',
  });
});

test('a live pairing opens the client window with code + token', async () => {
  const calls = stubShell((command) =>
    command === 'nini_desktop_open_client' ? 'client-1' : null,
  );
  const pairing = {
    id: 'pair_1',
    machineId: 'mac-mini-1',
    machine: 'mac-mini',
    relayUrl: 'wss://relay.example.com',
    code: 'ABCDE-FGHJK',
    clientToken: 'secret-token-1234',
    tokenHint: '••••1234',
    pairedAt: '',
    expiresAt: '',
    lastUsedAt: '',
    expired: false,
  };
  const target = desktop.pairingTarget(pairing);
  assert.deepEqual(target, {
    relay: 'wss://relay.example.com',
    code: 'ABCDE-FGHJK',
    clientToken: 'secret-token-1234',
    machine: 'mac-mini',
  });
  // What the panel row calls: one pairing → `openPairing` (mock assertion).
  assert.deepEqual(await desktop.openPairing(pairing), { ok: true, label: 'client-1' });
  const call = calls.find((entry) => entry.command === 'nini_desktop_open_client');
  assert.equal(call.args.relay, 'wss://relay.example.com');
  assert.equal(call.args.code, 'ABCDE-FGHJK');
  assert.equal(call.args.clientToken, 'secret-token-1234', 'the token is carried for reopening');
});

test('an expired pairing cannot reuse the old credential', () => {
  const expired = {
    relayUrl: 'wss://relay.example.com',
    code: 'ABCDE-FGHJK',
    clientToken: 'secret-token-1234',
    machine: 'mac-mini',
    expired: true,
  };
  assert.equal(desktop.pairingTarget(expired), null);
  assert.equal(desktop.pairingTarget({ ...expired, expired: false, code: '' }), null);
  assert.equal(desktop.pairingTarget({ ...expired, expired: false, clientToken: '' }), null);
  // A direct-only pairing has no relay → the relay form is the honest path.
  assert.equal(desktop.pairingTarget({ ...expired, expired: false, relayUrl: '' }), null);
});

test('focusing the open client window never re-seeds it', async () => {
  const calls = stubShell((command) =>
    command === 'nini_desktop_focus_client' ? 'client-1' : null,
  );
  assert.deepEqual(await desktop.focusClientWindow(), { ok: true, label: 'client-1' });
  assert.deepEqual(
    calls.map((call) => call.command),
    ['nini_desktop_focus_client'],
  );
  assert.equal(calls[0].args, undefined, 'no remote payload on a focus-only call');

  stubShell(() => {
    throw new Error('没有打开的远程窗口');
  });
  assert.deepEqual(await desktop.focusClientWindow(), {
    ok: false,
    message: '没有打开的远程窗口',
  });
});

test('opening a closed client window reports shell errors as copy', async () => {
  stubShell(() => {
    throw new Error('无法打开远程窗口');
  });
  assert.deepEqual(await desktop.openRemoteWindow({ relay: 'wss://r', code: 'ABCDE-FGHJK' }), {
    ok: false,
    message: '无法打开远程窗口',
  });
});
