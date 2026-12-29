#!/usr/bin/env node
/**
 * T1284 — Web echo hidden identity + visitor echo notice (EVAL-20261214-001/002).
 *
 *   node apps/web/scripts/echo-hidden-notice.test.mjs
 *
 * What must hold:
 *
 *   1. an echo-bucket session (`$NINI_HOME/echo`, data-layer `project_id="echo"`
 *      masked to `project_id: null` on the wire) never leaks `echo` as a
 *      sidebar project label, context-bar project chip or file-panel path —
 *      even after `PATCH {agent:"nini"}` rebinds it to the built-in engine;
 *   2. a real user project (including one literally named `echo` with a
 *      project id) keeps its normal project label;
 *   3. the raw wire `project_id: null` is preserved by `parseSession` (so the
 *      client can tell 「no project / echo bucket」 from a legacy omitted field);
 *   4. a visitor on a Web echo session reads the same notice copy as the App
 *      (`chat.echoHint` before / `chat.echoSent` after a message), while the
 *      host role never sees it and the visible copy does not contain `echo`;
 *   5. the host guest-policy screen explains the T1141 `agents.tools` gate for
 *      echo-area sessions switched to Nini.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');
const read = (rel) => readFileSync(path.join(src, rel), 'utf8');

/* --------------------------------------------------------------- compile */

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-echo-hidden-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      lib: ['es2022', 'dom', 'dom.iterable'],
      types: [],
      module: 'commonjs',
      moduleResolution: 'node10',
      jsx: 'react-jsx',
      ignoreDeprecations: '6.0',
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      isolatedModules: true,
      outDir,
      rootDir: repoRoot,
      baseUrl: repoRoot,
      paths: WORKSPACE_PATHS,
    },
    include: [
      path.join(src, 'lib/i18n.ts'),
      path.join(src, 'lib/parse.ts'),
      path.join(src, 'lib/echoHide.ts'),
      path.join(src, 'lib/echoNotice.ts'),
      path.join(src, 'lib/projects.ts'),
      path.join(src, 'lib/contextBar.ts'),
      path.join(src, 'lib/sessionPath.ts'),
      path.join(src, 'lib/engine.ts'),
      path.join(src, 'lib/guestPolicy.ts'),
      path.join(src, 'lib/settingsSections.ts'),
      path.join(src, 'components/EchoNotice.tsx'),
      path.join(src, 'components/GuestPolicyAdmin.tsx'),
    ],
  }),
);

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  ['-p', path.join(outDir, 'tsconfig.json')],
  {
    stdio: 'inherit',
  },
);

const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}

const require = createRequire(import.meta.url);
const load = (rel) => require(path.join(outDir, rel));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const i18n = load('apps/web/src/lib/i18n.js');
const { parseSession } = load('apps/web/src/lib/parse.js');
const hide = load('apps/web/src/lib/echoHide.js');
const notice = load('apps/web/src/lib/echoNotice.js');
const projects = load('apps/web/src/lib/projects.js');
const contextBar = load('apps/web/src/lib/contextBar.js');
const sessionPath = load('apps/web/src/lib/sessionPath.js');
const { EchoNotice } = load('apps/web/src/components/EchoNotice.js');
const { GuestPolicyAdmin } = load('apps/web/src/components/GuestPolicyAdmin.js');

const CAPS = ['projects.list', 'projects.select'];
const ECHO_CWD = '/Users/jerry/.nini/echo';
const PROJECTS = [{ id: 'prj_nini', name: 'nini', path: '/w/nini', sessions: 1 }];
const visibleText = (html) => html.replace(/<[^>]*>/g, '');

/* ------------------------------------ 1. echo bucket is hidden everywhere */

test('1. echo-bucket session (even rebound to nini) never leaks echo as project label', () => {
  const rebound = { engine: 'nini', cwd: ECHO_CWD, project_id: null, path: null };
  assert.equal(hide.isEchoBucketSession(rebound), true);
  assert.equal(hide.isEchoBucketSession({ engine: 'echo', cwd: ECHO_CWD, project_id: null }), true);
  assert.equal(projects.sessionProjectLabel(rebound, CAPS), '');
  assert.equal(
    projects.sessionProjectLabel({ engine: 'echo', cwd: ECHO_CWD, project_id: null }, CAPS),
    '',
  );
  assert.equal(
    projects.sessionHeaderLocation({
      capabilities: CAPS,
      projects: PROJECTS,
      session: rebound,
    }),
    null,
  );
  assert.equal(
    contextBar.projectChip({
      capabilities: CAPS,
      projects: PROJECTS,
      session: { id: 'ses_echo_area', ...rebound },
    }),
    null,
  );
});

test('2. real user projects (including one named echo) keep their label', () => {
  const alpha = { engine: 'nini', cwd: '/w/ProjectAlpha', project_id: 'prj_alpha' };
  assert.equal(hide.isEchoBucketSession(alpha), false);
  assert.equal(projects.sessionProjectLabel(alpha, CAPS), 'ProjectAlpha');

  const realEcho = { engine: 'nini', cwd: '/w/echo', project_id: 'prj_echo', path: '' };
  assert.equal(hide.isEchoBucketSession(realEcho), false);
  assert.equal(projects.sessionProjectLabel(realEcho, CAPS), 'echo');
  assert.equal(
    contextBar.projectChip({
      capabilities: CAPS,
      projects: [{ id: 'prj_echo', name: 'echo', path: '/w/echo', sessions: 1 }],
      session: { id: 'ses_real_echo', ...realEcho },
    }).label,
    'echo',
  );
  // A legacy row without a project_id in a normal project directory stays visible.
  assert.equal(hide.isEchoBucketSession({ engine: 'nini', cwd: '/w/ProjectAlpha' }), false);
  assert.equal(
    projects.sessionProjectLabel({ engine: 'nini', cwd: '/w/ProjectAlpha' }, CAPS),
    'ProjectAlpha',
  );
  // A PATCH/session.updated payload omits project_id when it is None (`exclude_if`):
  // the echo bucket cwd basename is still enough to hide it.
  const omittedKey = { engine: 'nini', cwd: ECHO_CWD };
  assert.equal(hide.isEchoBucketSession(omittedKey), true);
  assert.equal(projects.sessionProjectLabel(omittedKey, CAPS), '');
});

test('3. parseSession preserves the wire project_id: null (no-project / echo bucket)', () => {
  const parsed = parseSession({
    id: 'ses_echo_area',
    title: '访客区',
    engine: 'nini',
    cwd: ECHO_CWD,
    project_id: null,
    path: null,
    status: 'idle',
  });
  assert.equal(parsed.project_id, null, 'explicit null survives parsing');
  assert.equal(parsed.path ?? undefined, undefined);
  const legacy = parseSession({ id: 'ses_legacy', title: 'x', status: 'idle' });
  assert.equal(legacy.project_id, undefined, 'absent stays absent for old daemons');
});

test('4. file panel / PTY never surface the echo bucket cwd', () => {
  const context = {
    workspace: '/w/nini',
    projects: [],
    capabilities: ['files', 'files.roots'],
  };
  const rebound = { cwd: ECHO_CWD, engine: 'nini', project_id: null };
  const loc = sessionPath.fileRootFor(rebound, context);
  assert.equal(loc.outside, false, 'no outside-workspace banner for the echo bucket');
  assert.equal(loc.cwd, null, 'the internal cwd is not handed to the UI');
  assert.equal(loc.root, null);
  const echoLoc = sessionPath.fileRootFor({ cwd: ECHO_CWD, engine: 'echo' }, context);
  assert.equal(echoLoc.outside, false);
  assert.equal(echoLoc.cwd, null);

  // A genuine outside root (e.g. an ACP agent in $HOME) still explains itself.
  const outside = sessionPath.fileRootFor({ cwd: '/Users/jerry' }, context);
  assert.equal(outside.outside, true);
  assert.equal(outside.cwd, '/Users/jerry');
  // A real project literally named echo stays normal.
  const real = sessionPath.fileRootFor(
    { cwd: '/w/echo', engine: 'nini', project_id: 'prj_echo' },
    {
      workspace: '/w/nini',
      projects: [{ path: '/w/echo' }],
      capabilities: ['files', 'files.roots'],
    },
  );
  assert.equal(real.root, '/w/echo');
  assert.equal(real.outside, false);

  assert.equal(sessionPath.ptyCwdOf(rebound), null);
  assert.equal(
    sessionPath.ptyCwdOf({ cwd: '/w/echo', engine: 'nini', project_id: 'prj_echo' }),
    '/w/echo',
  );
});

/* ----------------------------------------- 2. Web visitor echo notice copy */

test('5. visitor echo notice: hint before / sent after; host and real engines get nothing', () => {
  const echoSession = { engine: 'echo', project_id: null, cwd: ECHO_CWD };
  assert.equal(
    notice.echoNoticeKey({ session: echoSession, actorRole: 'member', hasUserMessage: false }),
    'chat.echoHint',
  );
  assert.equal(
    notice.echoNoticeKey({ session: echoSession, actorRole: 'member', hasUserMessage: true }),
    'chat.echoSent',
  );
  assert.equal(
    notice.echoNoticeKey({ session: echoSession, actorRole: 'admin', hasUserMessage: true }),
    'chat.echoSent',
  );
  assert.equal(
    notice.echoNoticeKey({ session: echoSession, actorRole: 'host', hasUserMessage: true }),
    null,
    'host never sees the guest notice',
  );
  assert.equal(
    notice.echoNoticeKey({
      session: { engine: 'nini', cwd: '/w/nini', project_id: 'prj_nini' },
      actorRole: 'member',
      hasUserMessage: true,
    }),
    null,
    'a real engine never sprouts the line',
  );
  assert.equal(
    notice.echoNoticeKey({
      session: echoSession,
      actorRole: undefined,
      connectionMode: 'direct',
      hasUserMessage: true,
    }),
    null,
    'missing role on a direct connection is host, not guest',
  );
  assert.equal(
    notice.echoNoticeKey({
      session: echoSession,
      actorRole: undefined,
      connectionMode: 'relay',
      hasUserMessage: true,
    }),
    'chat.echoSent',
    'pre-actor_role relay guests still get the notice',
  );
});

test('T1304: host-level paired guest (effective.source === host) gets no echo notice', () => {
  const echoSession = { engine: 'echo', project_id: null, cwd: ECHO_CWD };
  assert.equal(
    notice.echoNoticeKey({
      session: echoSession,
      actorRole: 'admin',
      effectiveSource: 'host',
      hasUserMessage: true,
    }),
    null,
    'host-level guest is the host, not a visitor',
  );
  assert.equal(
    notice.echoNoticeKey({
      session: echoSession,
      actorRole: 'member',
      effectiveSource: 'code',
      hasUserMessage: true,
    }),
    'chat.echoSent',
    'a non-host source keeps the visitor notice',
  );
  const chat = read('components/ChatView.tsx');
  assert.match(chat, /state\.server\?\.effective\?\.source/);
  assert.match(
    chat,
    /echoNoticeKey\(\{ session, actorRole, connectionMode, effectiveSource, hasUserMessage \}\)/,
  );
});

test('6. i18n copy is readable in zh/en, matches the App wording and never says echo', () => {
  i18n.setLang('zh');
  const zhHint = i18n.t('chat.echoHint');
  const zhSent = i18n.t('chat.echoSent');
  assert.match(zhHint, /不会有模型回复/);
  assert.match(zhHint, /主机/);
  assert.match(zhSent, /消息已送出/);
  assert.match(zhSent, /主机需要开启模型回复/);
  assert.doesNotMatch(zhHint, /echo/i);
  assert.doesNotMatch(zhSent, /echo/i);
  i18n.setLang('en');
  const enHint = i18n.t('chat.echoHint');
  const enSent = i18n.t('chat.echoSent');
  assert.ok(enHint.trim().length > 10);
  assert.match(enSent, /host/i);
  assert.notEqual(enHint, zhHint);
  assert.notEqual(enSent, zhSent);
  assert.doesNotMatch(enHint, /echo/i);
  assert.doesNotMatch(enSent, /echo/i);
  i18n.setLang('zh');
});

test('7. EchoNotice renders the visible line without leaking the test id word as text', () => {
  i18n.setLang('zh');
  assert.equal(renderToStaticMarkup(React.createElement(EchoNotice, { notice: null })), '');
  const html = renderToStaticMarkup(React.createElement(EchoNotice, { notice: 'chat.echoSent' }));
  assert.match(html, /data-testid="chat-echo-notice"/);
  const text = visibleText(html);
  assert.match(text, /消息已送出，主机需要开启模型回复。/);
  assert.doesNotMatch(text, /echo/i);
});

test('8. ChatView wires the notice inside the composer dock and gates on guest role', () => {
  const chat = read('components/ChatView.tsx');
  assert.match(chat, /import \{ EchoNotice \} from '\.\/EchoNotice'/);
  assert.match(chat, /echoNoticeKey\(/);
  assert.match(chat, /state\.server\?\.actor_role/);
  const dockAt = chat.lastIndexOf('<ComposerDock>');
  assert.ok(dockAt > 0, 'the session view has a ComposerDock');
  const dock = chat.slice(dockAt);
  const noticeAt = dock.indexOf('<EchoNotice');
  const composerAt = dock.indexOf('<Composer />');
  assert.ok(
    noticeAt > 0 && composerAt > noticeAt,
    'echo notice sits in the dock above the composer',
  );
});

/* ------------------------------------------------- 3. host UI hint (T1141) */

test('9. host guest-policy screen explains the agents.tools gate for echo-area sessions', () => {
  i18n.setLang('zh');
  const html = renderToStaticMarkup(
    React.createElement(GuestPolicyAdmin, {
      visible: true,
      loading: true,
      error: null,
      notice: null,
      saved: null,
      draft: null,
      busy: false,
      timeoutText: '120',
      timeoutInvalid: false,
      approvals: [],
      approvalsError: null,
      denied: [],
      deniedError: null,
      now: 0,
      onRefresh() {},
      onChangeBit() {},
      onChangeApprovalMode() {},
      onTimeoutTextChange() {},
      onDiscard() {},
      onSave() {},
      onDecideApproval() {},
    }),
  );
  assert.match(html, /data-testid="guest-policy-tools-hint"/);
  assert.match(visibleText(html), /agents\.tools/);
  assert.match(visibleText(html), /默认关闭/);
  assert.doesNotMatch(visibleText(html), /echo/i);
  i18n.setLang('en');
  const en = i18n.t('settings.guestPolicy.toolsHint');
  assert.ok(en.trim().length > 20);
  assert.doesNotMatch(en, /echo/i);
  i18n.setLang('zh');
});
