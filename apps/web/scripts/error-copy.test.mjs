#!/usr/bin/env node
/**
 * Connect-error classification: the copy table has one entry per failure kind
 * (rotated token vs refused port vs expired pairing code), so the console must
 * pick the right one from the SDK error rather than printing `连接失败：<raw>`.
 *
 *   node apps/web/scripts/error-copy.test.mjs
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, repoRoot, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/errorCopy.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-errcopy-',
);
const {
  connectErrorCopy,
  promptBusyCopy,
  imageUnsupportedCopy,
  capabilityDeniedCopy,
  permissionDeniedFromError,
  serviceErrorCopy,
  serviceErrorCopyFromError,
  serviceErrorText,
} = await build.load('lib/errorCopy.js');
const { setLang, t, MESSAGES } = await build.load('lib/i18n.js');

const mobileBuild = await compileForNode(
  [
    path.join(repoRoot, 'apps/mobile/src/i18n.ts'),
    path.join(repoRoot, 'apps/mobile/src/lib/error-banner.ts'),
  ],
  'nini-mobile-errcopy-',
);
const mobileI18n = await mobileBuild.load('apps/mobile/src/i18n.js');
const mobileBanner = await mobileBuild.load('apps/mobile/src/lib/error-banner.js');

test.after(() => {
  build.cleanup();
  mobileBuild.cleanup();
});

test('401 / unauthorized → 连接被拒绝 + the nini token instruction', () => {
  const copy = connectErrorCopy('missing or invalid token', 'unauthorized');
  assert.equal(copy.title, t('error.unauthorized.title'));
  assert.equal(copy.body, t('error.unauthorized.body'));
  // Older services report the bare HTTP status.
  assert.equal(connectErrorCopy('401 Unauthorized').title, t('error.unauthorized.title'));
});

test('an expired pairing code is not reported as a generic connect failure', () => {
  const copy = connectErrorCopy(
    '配对码无效或已过期（10 位 Crockford，有效期 300s）：请回 service 侧执行 `nini pair` 重新取码',
    'invalid_code',
  );
  assert.equal(copy.title, t('error.invalidCode.title'));
  assert.equal(connectErrorCopy('bad code', 'invalid_code').title, t('error.invalidCode.title'));
});

test('a stale reconnect token tells the user to pair again', () => {
  const copy = connectErrorCopy('anything', 'invalid_token');
  assert.equal(copy.title, t('error.invalidToken.title'));
  assert.equal(copy.body, t('error.invalidToken.body'));
});

test('relay offline is its own message (NINI_RELAY_URL hint), not "connection failed"', () => {
  assert.equal(
    connectErrorCopy('machine offline', 'machine_offline').title,
    t('error.relayOffline.title'),
  );
  assert.equal(connectErrorCopy('relay 路由到机器失败').title, t('error.relayOffline.title'));
});

test('anything else is a plain connection failure with the checklist body', () => {
  const copy = connectErrorCopy('Failed to fetch');
  assert.equal(copy.title, t('error.connect.title'));
  assert.equal(copy.body, t('error.connect.body'));
});

test('the body switches language with the console', () => {
  setLang('en');
  assert.equal(connectErrorCopy('', 'unauthorized').title, 'Connection refused');
  assert.equal(connectErrorCopy('', 'invalid_code').title, 'Invalid pairing code');
  setLang('zh');
  assert.equal(connectErrorCopy('', 'unauthorized').title, '连接被拒绝');
});

// ---------------------------------------------------------------------------
// 409 session_busy — the old client printed `发送失败：<session>（HTTP 409）`
// ---------------------------------------------------------------------------
test('a busy prompt is copy with the elapsed seconds, not a raw HTTP status', () => {
  const copy = promptBusyCopy(
    { code: 'session_busy', message: 'a turn is still running', running_ms: 12400 },
    'session_busy',
  );
  assert.equal(copy.title, t('error.sessionBusy.title'));
  assert.equal(copy.seconds, 12);
  assert.equal(copy.stale, false);
  assert.equal(copy.body, t('error.sessionBusy.body', { seconds: 12 }));
  assert.match(copy.body, /12/);
  assert.doesNotMatch(copy.body, /HTTP/);
});

test('a busy body without a live turn is flagged stale (force-idle + retry)', () => {
  assert.equal(promptBusyCopy({ code: 'session_busy' }, 'session_busy').stale, true);
  assert.equal(promptBusyCopy({ code: 'session_busy', running_ms: 0 }, 'session_busy').stale, true);
  assert.equal(
    promptBusyCopy({ code: 'session_busy', running_ms: 250 }, 'session_busy').stale,
    false,
  );
});

test('any other failure is not classified as busy', () => {
  assert.equal(promptBusyCopy({ code: 'agent_error' }, 'agent_error'), null);
  assert.equal(promptBusyCopy(undefined, undefined), null);
  assert.equal(promptBusyCopy('HTTP 500', 'http_500'), null);
});

test('the busy copy switches language too', () => {
  setLang('en');
  const copy = promptBusyCopy({ code: 'session_busy', running_ms: 3000 });
  assert.equal(copy.title, 'A turn is still running');
  assert.match(copy.body, /3s/);
  assert.match(copy.body, /abort/i);
  setLang('zh');
  assert.equal(promptBusyCopy({ code: 'session_busy' }).title, '上一回合仍在运行');
});

// ---------------------------------------------------------------------------
// A text-only model refusing an image: actionable copy, never the provider 400
// ---------------------------------------------------------------------------
const DEEPSEEK_400 =
  '400 invalid_parameter_error: The current model only supports text modality and does not support image input. Please remove the image content and retry.';
const GATEWAY_400 = 'Unsupported Image';
const JSON_400 = JSON.stringify(
  {
    error: {
      message: 'bad request',
      detail:
        '{"code":"invalid_parameter_error","message":"the model Does Not Support Image content"}',
    },
  },
  null,
  2,
);

test('a text-modality refusal matches from message / detail / body', () => {
  assert.ok(imageUnsupportedCopy({ code: 'http_400', message: DEEPSEEK_400 }));
  assert.ok(imageUnsupportedCopy({ message: 'request failed', detail: DEEPSEEK_400 }));
  assert.ok(imageUnsupportedCopy({ message: 'request failed', body: DEEPSEEK_400 }));
  assert.ok(imageUnsupportedCopy({ body: { error: { message: DEEPSEEK_400 } } }));
});

test('the gateway wording and case variants match too', () => {
  assert.ok(imageUnsupportedCopy({ code: 'http_400', message: GATEWAY_400 }));
  assert.ok(imageUnsupportedCopy({ message: 'UNSUPPORTED IMAGE (model=gpt-4o-mini)' }));
  assert.ok(imageUnsupportedCopy({ message: 'Only Supports Text Modality' }));
  assert.ok(imageUnsupportedCopy({ message: 'this endpoint cannot take IMAGE INPUT' }));
});

test('a phrase buried in a long JSON body is still recognised', () => {
  const copy = imageUnsupportedCopy({
    code: 'http_400',
    message: 'request failed',
    body: JSON_400,
  });
  assert.ok(copy);
  assert.doesNotMatch(copy.body, /invalid_parameter_error|invalid_parameter/);
});

test('a plain 400 that has nothing to do with images is not misclassified', () => {
  assert.equal(
    imageUnsupportedCopy({ code: 'http_400', message: 'bad request: unknown field' }),
    null,
  );
  assert.equal(imageUnsupportedCopy({ code: 'http_400', message: 'model not found' }), null);
  assert.equal(
    imageUnsupportedCopy({ code: 'http_400', body: { error: 'invalid api key' } }),
    null,
  );
  assert.equal(imageUnsupportedCopy({ code: 'http_500', message: 'internal error' }), null);
  assert.equal(imageUnsupportedCopy({}), null);
});

test('the copy names provider · model but never the raw JSON', () => {
  const copy = imageUnsupportedCopy({
    code: 'http_400',
    message: DEEPSEEK_400,
    body: { error: DEEPSEEK_400, provider_id: 'deepseek-mainland', model: 'deepseek-v4-pro' },
    provider: 'deepseek-mainland',
    model: 'deepseek-v4-pro',
  });
  assert.equal(copy.scope, 'deepseek-mainland · deepseek-v4-pro');
  assert.equal(copy.title, t('error.imageUnsupported.title'));
  assert.equal(copy.body, t('error.imageUnsupported.body'));
  assert.match(copy.body, /GLM-4\.6V/);
  assert.doesNotMatch(copy.body, /invalid_parameter_error|400/);
});

test('the image copy switches language with the console', () => {
  setLang('en');
  const en = imageUnsupportedCopy({ message: DEEPSEEK_400 });
  assert.equal(en.title, 'The model does not take images');
  assert.equal(
    en.body,
    'This model does not accept image input. Switch to a vision model (GLM-4.6V, Qwen-VL, GPT-4o, Claude, Gemini) or remove the image and resend.',
  );
  setLang('zh');
  assert.equal(
    imageUnsupportedCopy({ message: DEEPSEEK_400 }).body,
    '当前模型不支持图片输入。请切换到视觉模型（如 GLM-4.6V、Qwen-VL、GPT-4o、Claude、Gemini），或移除图片后重发。',
  );
});

// ---------------------------------------------------------------------------
// T1217 — contract §43 capability refusals (`agent_tools_denied` + any 403
// that names a `capability`) must name the permission, not a generic error.
// ---------------------------------------------------------------------------
test('agent_tools_denied → the specific sentence plus the agents.tools guidance', () => {
  setLang('zh');
  const copy = capabilityDeniedCopy({
    code: 'agent_tools_denied',
    status: 403,
    body: {
      code: 'agent_tools_denied',
      capability: 'agents.tools',
      reason: 'deny',
      message: '访客默认不能驱动会执行主机工具的 agent，请主机在访客权限里开启',
    },
  });
  assert.ok(copy);
  assert.equal(copy.capability, 'agents.tools');
  assert.equal(copy.title, t('error.agentToolsDenied.title'));
  assert.match(copy.title, /没有允许你驱动会执行工具的会话/);
  assert.match(copy.body, /agents\.tools/, 'the guidance names the capability bit');
});

test('any 403 with a capability renders 「缺少权限：<capability>」 (B is generic)', () => {
  setLang('zh');
  for (const capability of [
    'sessions.prompt',
    'sessions.create',
    'files.write',
    'a.brand_new_bit',
  ]) {
    const copy = capabilityDeniedCopy({
      code: 'guest_forbidden',
      status: 403,
      body: { code: 'guest_forbidden', capability, reason: 'deny' },
    });
    assert.ok(copy, capability);
    assert.equal(copy.capability, capability);
    assert.equal(copy.title, `缺少权限：${capability}`);
    assert.equal(copy.body, t('error.capabilityDenied.body'));
  }
  // Even an unknown `code` on a 403 is covered by the capability field alone.
  const future = capabilityDeniedCopy({
    code: 'future_gate_denied',
    status: 403,
    capability: 'files.write',
  });
  assert.ok(future);
  assert.equal(future.title, '缺少权限：files.write');
});

test('a 403 without a capability, and a non-403 capability, are not misclassified', () => {
  assert.equal(capabilityDeniedCopy({ code: 'guest_forbidden', status: 403 }), null);
  assert.equal(
    capabilityDeniedCopy({ code: 'guest_forbidden', status: 403, body: { reason: 'deny' } }),
    null,
  );
  assert.equal(capabilityDeniedCopy({ code: 'ok', status: 200, capability: 'agents.tools' }), null);
  assert.equal(capabilityDeniedCopy({ code: 'session_busy', status: 409 }), null);
});

test('the classifier reads a thrown NiniApiError shape end to end', () => {
  setLang('zh');
  const thrown = Object.assign(new Error('403 Forbidden'), {
    status: 403,
    code: 'guest_forbidden',
    body: { code: 'guest_forbidden', capability: 'sessions.prompt', reason: 'deny' },
  });
  const copy = permissionDeniedFromError(thrown);
  assert.ok(copy);
  assert.equal(copy.title, '缺少权限：sessions.prompt');
  assert.equal(permissionDeniedFromError(new Error('boom')), null);
  assert.equal(permissionDeniedFromError(null), null);

  const agent = permissionDeniedFromError({
    status: 403,
    code: 'agent_tools_denied',
    body: { capability: 'agents.tools' },
  });
  assert.ok(agent);
  assert.equal(agent.title, t('error.agentToolsDenied.title'));
});

test('the capability copy switches language too (no hardcoded Chinese)', () => {
  setLang('en');
  const agent = capabilityDeniedCopy({
    code: 'agent_tools_denied',
    status: 403,
    body: { capability: 'agents.tools' },
  });
  assert.equal(agent.title, 'This machine does not let you drive a session that runs host tools');
  assert.equal(agent.body, 'Ask the host to enable agents.tools in guest permissions');
  const generic = capabilityDeniedCopy({
    code: 'guest_forbidden',
    status: 403,
    body: { capability: 'sessions.prompt' },
  });
  assert.equal(generic.title, 'Missing permission: sessions.prompt');
  assert.equal(generic.body, "This action needs the host's permission");
  setLang('zh');
});

// ---------------------------------------------------------------------------
// T1226 — server error codes the console names directly (never 未知错误 / HTTP)
// ---------------------------------------------------------------------------
test('T1226 knows the named server codes in zh, never a bare HTTP status', () => {
  setLang('zh');
  const cases = {
    store_busy: [/存储正忙/, /没有写入/],
    host_only_approval: [/只有主机能批准这个操作/, /主机专属/],
    name_taken: [/名字已被占用/, /另一个访客/],
    code_taken: [/配对码已被占用/, /另一个访客/],
    import_busy: [/导入正在进行/, /opencode 导入/],
    import_failed: [/导入失败/, /服务日志/],
    media_token_invalid: [/媒体授权已失效/, /重新授权/],
    restart_helper_failed: [/重启助手启动失败/, /手动重启/],
  };
  for (const [code, [titleRe, bodyRe]] of Object.entries(cases)) {
    const copy = serviceErrorCopy({ code });
    assert.ok(copy, code);
    assert.equal(copy.code, code);
    assert.match(copy.title, titleRe, code);
    assert.match(copy.body, bodyRe, code);
    assert.doesNotMatch(`${copy.title} ${copy.body}`, /未知错误|服务端错误/, code);
  }
  const busy = serviceErrorCopy({ code: 'store_busy', status: 503 });
  assert.ok(busy);
  assert.doesNotMatch(
    `${busy.title} ${busy.body}`,
    /中继|relay/i,
    'store_busy is not relay_offline',
  );
  setLang('zh');
});

test('T1226 copy switches to English with no Chinese left over', () => {
  setLang('en');
  for (const code of [
    'store_busy',
    'host_only_approval',
    'name_taken',
    'code_taken',
    'import_busy',
    'import_failed',
    'media_token_invalid',
    'restart_helper_failed',
  ]) {
    const copy = serviceErrorCopy(code);
    assert.ok(copy, code);
    assert.doesNotMatch(`${copy.title} ${copy.body}`, /[\u4e00-\u9fff]/, code);
    assert.doesNotMatch(`${copy.title} ${copy.body}`, /Unknown error|Service error/, code);
  }
  assert.equal(
    serviceErrorCopy('host_only_approval').title,
    'Only the host can approve this action',
  );
  setLang('zh');
});

test('T1226 an unknown code stays unknown to the table (callers keep the server message)', () => {
  assert.equal(serviceErrorCopy({ code: 'future_code', message: 'server says this' }), null);
  assert.equal(serviceErrorCopy('future_code'), null);
  const thrown = Object.assign(new Error('server says this'), {
    status: 418,
    code: 'future_code',
  });
  assert.equal(serviceErrorCopyFromError(thrown), null);
  assert.equal(serviceErrorText(thrown), null);
  assert.equal(serviceErrorCopyFromError(new Error('boom')), null);
});

test('T1226 host_only_approval is explicit even without a capability field', () => {
  setLang('zh');
  const copy = capabilityDeniedCopy({
    code: 'host_only_approval',
    status: 403,
    body: { code: 'host_only_approval', reason: 'host_only' },
  });
  assert.ok(copy);
  assert.match(copy.title, /只有主机能批准这个操作/);
  setLang('en');
  const en = capabilityDeniedCopy({ code: 'host_only_approval', status: 403 });
  assert.ok(en);
  assert.equal(en.title, 'Only the host can approve this action');
  setLang('zh');
});

test('T1226 reason ask + approval_id says the request is waiting for the host', () => {
  setLang('zh');
  const copy = capabilityDeniedCopy({
    code: 'guest_forbidden',
    status: 403,
    body: {
      code: 'guest_forbidden',
      capability: 'sessions.prompt',
      reason: 'ask',
      approval_id: 'perm_ask_1',
    },
  });
  assert.ok(copy);
  assert.equal(copy.pending, true);
  assert.equal(copy.approvalId, 'perm_ask_1');
  assert.match(copy.title, /已发送给主机审批（等待批准）/);
  assert.match(copy.body, /sessions\.prompt/);
  assert.match(copy.body, /perm_ask_1/, 'the approval id is read and named');
  // Without an approval_id an `ask` cannot promise a pending row: fall back to B.
  const noId = capabilityDeniedCopy({
    code: 'guest_forbidden',
    status: 403,
    body: { capability: 'sessions.prompt', reason: 'ask' },
  });
  assert.ok(noId);
  assert.equal(noId.pending, undefined);
  assert.equal(noId.title, '缺少权限：sessions.prompt');

  setLang('en');
  const en = capabilityDeniedCopy({
    code: 'guest_forbidden',
    status: 403,
    body: {
      code: 'guest_forbidden',
      capability: 'sessions.prompt',
      reason: 'ask',
      approval_id: 'perm_ask_1',
    },
  });
  assert.ok(en);
  assert.match(en.title, /Sent to the host for approval/);
  assert.match(en.body, /perm_ask_1/);
  assert.doesNotMatch(`${en.title} ${en.body}`, /[\u4e00-\u9fff]/);
  setLang('zh');
});

// ---------------------------------------------------------------------------
// T1227 — cross-end copy parity + generic capability field (web vs mobile).
// Values are read from both sources (compiled i18n modules), never hardcoded;
// adding a key under either group on one end only turns this red.
// ---------------------------------------------------------------------------
test('T1227 cross-end: error.agentToolsDenied.* / error.capabilityDenied.* are literal-identical on web and mobile', () => {
  const group = /^error\.(agentToolsDenied|capabilityDenied)\./;
  const webKeys = Object.keys(MESSAGES)
    .filter((key) => group.test(key))
    .sort();
  const mobileKeys = Object.keys(mobileI18n.MESSAGES)
    .filter((key) => group.test(key))
    .sort();
  assert.ok(webKeys.length >= 4, `expected the contract §43 copy group, got ${webKeys.length}`);
  assert.deepEqual(mobileKeys, webKeys, 'same key set on both ends (no one-sided new key)');
  for (const key of webKeys) {
    assert.deepEqual(
      mobileI18n.MESSAGES[key],
      MESSAGES[key],
      `${key} drifted between apps/web/src/lib/i18n.ts and apps/mobile/src/i18n.ts`,
    );
    assert.ok(MESSAGES[key].zh.trim() && MESSAGES[key].en.trim(), `${key} needs both languages`);
  }
  // Every shared `error.*` key is also identical — catches drift beyond the group.
  for (const key of Object.keys(MESSAGES).filter((name) => name.startsWith('error.'))) {
    if (!(key in mobileI18n.MESSAGES)) continue;
    assert.deepEqual(
      mobileI18n.MESSAGES[key],
      MESSAGES[key],
      `${key} drifted between the two catalogs`,
    );
  }
});

test('T1227 cross-end: capability denial is generic on mobile too (any 403/capability, same sentence as web)', () => {
  setLang('zh');
  const mobileT = mobileI18n.t;
  for (const input of [
    { code: 'guest_forbidden', status: 403, body: { capability: 'files.write', reason: 'deny' } },
    { status: 403, capability: 'agents.tools' },
    { code: 'future_code', status: 403, capability: 'future.cap' },
  ]) {
    const web = capabilityDeniedCopy(input);
    const mobile = mobileBanner.capabilityDeniedCopy(input, mobileT);
    assert.ok(web && mobile, JSON.stringify(input));
    assert.equal(mobile.title, web.title, `title parity for ${JSON.stringify(input)}`);
    assert.equal(mobile.hint, web.body, `body parity for ${JSON.stringify(input)}`);
    assert.deepEqual(mobile.capability, web.capability);
  }
  // A status that is not 403 and a code outside the §43 set keeps old behavior
  // on both ends (never a permission sentence from a bare capability field).
  for (const input of [
    { code: 'future_code', status: 409, capability: 'sessions.prompt' },
    { code: 'ok', status: 200, capability: 'agents.tools' },
  ]) {
    assert.equal(capabilityDeniedCopy(input), null);
    assert.equal(mobileBanner.capabilityDeniedCopy(input, mobileT), null);
  }
});
