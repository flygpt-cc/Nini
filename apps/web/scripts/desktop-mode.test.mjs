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
  ],
  'nini-desktop-mode-',
);
const mode = await build.load('lib/desktopMode.js');
const projects = await build.load('lib/desktopProjects.js');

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
    machines: [{ machine: 'mac-mini', url: 'http://mini:4096', relay: '', opened_at: 2 }, {}],
  });
  assert.deepEqual(
    parsed.projects.map((row) => row.path),
    ['/Users/example/nini', '/tmp/demo/'],
  );
  // A missing name falls back to the last path component.
  assert.equal(parsed.projects[1].name, 'demo');
  assert.equal(parsed.machines.length, 1);
  assert.equal(parsed.machines[0].machine, 'mac-mini');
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
