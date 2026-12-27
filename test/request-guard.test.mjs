/**
 * The guard of the local servers (src/server/request-guard.mjs), on the real
 * request handler and WebSocket setup of `nha ui`.
 *
 * On 17.0.2 a client sending the Origin of another site got a shell on
 * /ws/terminal and answers with Access-Control-Allow-Origin: * (report of
 * F1Security Team HLML, 2026-12-27). These tests send what such a page
 * sends; on 17.0.2 the WebSocket opened and the API answered.
 *
 *   node --test test/request-guard.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createGuard } from '../src/server/request-guard.mjs';
import { createRequestHandler, sendJSON } from '../src/server/index.mjs';
import { setupWebSocket } from '../src/server/ws.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('../node_modules/ws/index.js');

const EVIL = 'https://evil.example';

/** A request as the guard sees it. */
function req({ host, origin, site, url = '/', method = 'GET', cookie, remote = '127.0.0.1' }) {
  const headers = {};
  if (host !== undefined) headers.host = host;
  if (origin !== undefined) headers.origin = origin;
  if (site !== undefined) headers['sec-fetch-site'] = site;
  if (cookie !== undefined) headers.cookie = cookie;
  return { headers, url, method, socket: { remoteAddress: remote } };
}

test('local mode: this server\'s own pages and local programs pass', () => {
  const g = createGuard({ port: 3847 });
  assert.equal(g.check(req({ host: 'localhost:3847' })).ok, true);
  assert.equal(g.check(req({ host: '127.0.0.1:3847', origin: 'http://127.0.0.1:3847' })).ok, true);
  assert.equal(g.check(req({ host: 'localhost:3847', origin: 'http://localhost:3847', site: 'same-origin' })).ok, true);
  assert.equal(g.check(req({ host: '[::1]:3847' })).ok, true);
  assert.equal(g.token, null, 'no token in local mode');
});

test('local mode: another site, a null origin, a rebound name and a cross-site fetch are refused', () => {
  const g = createGuard({ port: 3847 });
  assert.equal(g.check(req({ host: 'localhost:3847', origin: EVIL })).status, 403);
  assert.equal(g.check(req({ host: 'localhost:3847', origin: 'null' })).status, 403);
  // Another local port is another origin: a WebCraft preview on 4000 runs user code.
  assert.equal(g.check(req({ host: 'localhost:3847', origin: 'http://localhost:4000' })).status, 403);
  // DNS rebinding: the attacker's name resolves to 127.0.0.1, its Origin matches its Host.
  assert.equal(g.check(req({ host: 'rebind.evil.example:3847', origin: 'http://rebind.evil.example:3847' })).status, 403);
  assert.equal(g.check(req({ host: 'localhost:3847', site: 'cross-site' })).status, 403);
  assert.equal(g.check(req({})).status, 403, 'no Host at all');
  assert.equal(g.check(req({ host: 'localhost:9999' })).status, 403, 'another port in Host');
});

test('LAN mode: other machines need the token, once in the URL and then in the cookie', () => {
  const g = createGuard({ port: 3847, lan: true, extraNames: ['192.0.2.10'], token: 'T0k3n' });
  const remote = '192.0.2.77';
  const base = { host: '192.0.2.10:3847', remote };

  assert.equal(g.check(req(base)).status, 401);
  assert.equal(g.check(req({ ...base, url: '/?token=wrong' })).status, 401);

  const first = g.check(req({ ...base, url: '/chat?token=T0k3n&x=1' }));
  assert.equal(first.ok, true);
  assert.equal(first.redirect, '/chat?x=1', 'the token leaves the address bar');
  assert.match(first.setCookie, /^nha_ui_token=T0k3n; HttpOnly; SameSite=Strict; Path=\/$/);

  assert.equal(g.check(req({ ...base, cookie: 'a=b; nha_ui_token=T0k3n' })).ok, true);
  assert.equal(g.check(req({ ...base, cookie: 'nha_ui_token=T0k3' })).status, 401);
  // A POST cannot log in through the address: only GET and HEAD.
  assert.equal(g.check(req({ ...base, method: 'POST', url: '/api/x?token=T0k3n' })).status, 401);
  // Webhooks are called by programs with no cookie; their slug is the secret.
  assert.equal(g.check(req({ ...base, method: 'POST', url: '/api/webhooks/orders' })).ok, true);
  // This machine itself needs no token, but still the right Origin.
  assert.equal(g.check(req({ ...base, remote: '::ffff:127.0.0.1' })).ok, true);
  assert.equal(g.check(req({ ...base, origin: EVIL, cookie: 'nha_ui_token=T0k3n' })).status, 403);
});

test('LAN mode makes a fresh random token when none is given', () => {
  const a = createGuard({ port: 3847, lan: true });
  const b = createGuard({ port: 3847, lan: true });
  assert.ok(a.token && a.token.length >= 43);
  assert.notEqual(a.token, b.token);
});

/** A real UI server: the exported handler with a stub router, and its WebSockets. */
async function startUiServer() {
  const router = {
    match: () => ({ handler: (_req, res) => sendJSON(res, 200, { ok: true }), params: {} }),
  };
  let guard;
  const server = http.createServer((rq, rs) => handler(rq, rs));
  let handler;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  guard = createGuard({ port });
  handler = createRequestHandler(router, guard);
  setupWebSocket(server, guard);
  return { server, port };
}

function get(port, path, headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    }).on('error', reject);
  });
}

function openSocket(port, path, origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${port}${path}`, { origin });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_rq, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
  });
}

test('the API refuses another site and sends no CORS permission', async () => {
  const { server, port } = await startUiServer();
  try {
    const evil = await get(port, '/api/anything', { host: `localhost:${port}`, origin: EVIL });
    assert.equal(evil.statusCode, 403);
    assert.equal(evil.headers['access-control-allow-origin'], undefined);

    const own = await get(port, '/api/anything', { host: `localhost:${port}`, origin: `http://localhost:${port}` });
    assert.equal(own.statusCode, 200);
    assert.equal(own.headers['access-control-allow-origin'], undefined);

    const preflight = await new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, path: '/api/anything', method: 'OPTIONS',
        headers: { host: `localhost:${port}`, origin: EVIL } }, (res) => { res.resume(); resolve(res); })
        .on('error', reject).end();
    });
    assert.equal(preflight.statusCode, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  } finally {
    server.close();
  }
});

test('/ws/terminal and /ws refuse a page of another site, and open for this server\'s own', async () => {
  const { server, port } = await startUiServer();
  try {
    assert.equal(await openSocket(port, '/ws/terminal', EVIL), 403);
    assert.equal(await openSocket(port, '/ws', EVIL), 403);
    assert.equal(await openSocket(port, '/ws/terminal', `http://localhost:${port}`), 'open');
    assert.equal(await openSocket(port, '/ws', `http://localhost:${port}`), 'open');
  } finally {
    server.close();
  }
});

test('setupWebSocket refuses to start without a guard', () => {
  const server = http.createServer();
  assert.throws(() => setupWebSocket(server), /needs the request guard/);
});
