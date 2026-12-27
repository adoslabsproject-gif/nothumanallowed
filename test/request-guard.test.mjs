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
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createGuard } from '../src/server/request-guard.mjs';
import { createRequestHandler, sendJSON } from '../src/server/index.mjs';
import { setupWebSocket } from '../src/server/ws.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('../node_modules/ws/index.js');

const EVIL = 'https://evil.example';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

test('an address that cannot be parsed gets 400, before any other rule', () => {
  // new URL('//', base) throws; until 17.0.5 that ended the process.
  const local = createGuard({ port: 3847 });
  assert.equal(local.check(req({ host: 'localhost:3847', url: '//' })).status, 400);
  assert.equal(local.check(req({ host: 'evil.example:3847', origin: EVIL, url: '//' })).status, 400);
  const lan = createGuard({ port: 3847, lan: true, extraNames: ['192.0.2.10'], token: 'T0k3n' });
  assert.equal(lan.check(req({ host: '192.0.2.10:3847', remote: '192.0.2.77', url: '//' })).status, 400);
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

/** A WebSocket upgrade with a raw request target, as `curl --path-as-is` sends it. */
function rawUpgrade(port, path) {
  return new Promise((resolve, reject) => {
    const rq = http.request({
      host: '127.0.0.1', port, path,
      headers: {
        host: `localhost:${port}`, connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    rq.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    rq.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
    rq.on('error', reject);
    rq.end();
  });
}

test('a request for "//" gets 400 and the UI server keeps running (HTTP and WebSocket)', async () => {
  // Reported by F1Security Team HLML on 17.0.4: one request for "//" ended
  // `nha ui` with "TypeError: Invalid URL", from any local program or page.
  const { server, port } = await startUiServer();
  try {
    const plain = await get(port, '//', { host: `localhost:${port}` });
    assert.equal(plain.statusCode, 400);
    const crossSite = await get(port, '//', { host: `localhost:${port}`, origin: EVIL, 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.statusCode, 400);
    assert.equal(await rawUpgrade(port, '//'), 400);
    const after = await get(port, '/api/anything', { host: `localhost:${port}` });
    assert.equal(after.statusCode, 200, 'the server still answers');
  } finally {
    server.close();
  }
});

test('setupWebSocket refuses to start without a guard', () => {
  const server = http.createServer();
  assert.throws(() => setupWebSocket(server), /needs the request guard/);
});

/** A free local port. */
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function request(port, { method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    rq.on('error', reject);
    if (body) rq.write(body);
    rq.end();
  });
}

test('nha voice: another site cannot drive /api/chat, which runs tools', async () => {
  // The real command, with a HOME of its own and a fake key: on 17.0.3 this
  // request reached the model and the tools and came back with CORS for all.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-voice-'));
  fs.mkdirSync(path.join(home, '.nha'));
  fs.writeFileSync(path.join(home, '.nha', 'config.json'),
    JSON.stringify({ llm: { provider: 'anthropic', apiKey: 'test-key-not-real' } }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'nha.mjs'), 'voice', `--port=${port}`, '--no-browser'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`nha voice did not start:\n${out}`)), 20_000);
      const seen = (d) => { out += d; if (out.includes('NHA Voice')) { clearTimeout(timer); resolve(); } };
      child.stdout.on('data', seen);
      child.stderr.on('data', seen);
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`nha voice exited ${code}:\n${out}`)); });
    });
    const host = `127.0.0.1:${port}`;
    const evil = await request(port, {
      method: 'POST', path: '/api/chat',
      headers: { host, origin: EVIL, 'content-type': 'text/plain' },
      body: JSON.stringify({ message: 'read my email' }),
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers['access-control-allow-origin'], undefined);

    const page = await request(port, { headers: { host } });
    assert.equal(page.status, 200);
    assert.match(page.text, /NHA Voice/);

    // "//" ended the process until 17.0.5 (F1Security Team HLML, 2026-12-28).
    const slashes = await request(port, { path: '//', headers: { host } });
    assert.equal(slashes.status, 400);
    const after = await request(port, { headers: { host } });
    assert.equal(after.status, 200, 'nha voice still answers');
    assert.equal(child.exitCode, null, 'nha voice is still running');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

for (const [name, mod] of [['google', '../src/services/google-oauth.mjs'], ['microsoft', '../src/services/microsoft-oauth.mjs']]) {
  test(`${name} OAuth callback shows the error text, never runs it`, async () => {
    const { waitForCallback } = await import(mod);
    const port = await freePort();
    const waiting = waitForCallback('the-state', port);
    waiting.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    // "//" first: until 17.0.5 it ended the login command. Now a 404, and the
    // callback still arrives afterwards.
    const slashes = await request(port, { path: '//' });
    assert.equal(slashes.status, 404);
    const payload = '<img src=x onerror=alert(1)>';
    const page = await request(port, {
      path: `/callback?error=${encodeURIComponent(payload)}&error_description=${encodeURIComponent(payload)}`,
    });
    assert.ok(!page.text.includes('<img'), page.text);
    assert.ok(page.text.includes('&lt;img src=x onerror=alert(1)&gt;'), page.text);
    await assert.rejects(waiting, /OAuth error/);
  });
}
