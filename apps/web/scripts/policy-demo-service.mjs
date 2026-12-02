#!/usr/bin/env node
/**
 * Standalone demo service for the mobile screenshot: same scripted turn as
 * `e2e-policy-summary.mjs` (five bash calls + four other tools, all resolved by
 * a session scope), served so the iOS simulator can connect.
 *
 *   node apps/web/scripts/policy-demo-service.mjs [port]
 *
 * Prints `base=<url> token=<token>` and stays up until Ctrl-C.
 */

import { createServer } from 'node:http';

import { FakePolicyService, POLICY_TOKEN as TOKEN } from './e2e-policy-summary.mjs';

const port = Number(process.argv[2] || 4321);

const service = new FakePolicyService({
  autoStart: true,
  // Multi-tool turn for the phone shot: write ×2 runs first, then bash ×5, so
  // the single notice bar still names the folded bash count while the chat
  // shows two different tool kinds.
  turnOneTools: ['write', 'write', 'bash', 'bash', 'bash', 'bash', 'bash'],
});
const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://local');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  const handled = await service.handle(req, res, url);
  if (!handled) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'not_found', message: url.pathname }));
  }
});
service.attachWebSocket(server);
server.listen(port, '127.0.0.1', () => {
  console.log(`base=http://127.0.0.1:${port} token=${TOKEN}`);
});
