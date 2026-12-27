/**
 * NHA UI Server — autonomous backend for the React UI.
 *
 * Zero extra npm dependencies — Node.js 22 http module only.
 * Serves the React build (ui-dist/) statically + all /api/* routes.
 *
 * Architecture:
 *   server/
 *   ├── index.mjs          ← this file (HTTP server + router)
 *   ├── routes/            ← one file per domain
 *   │   ├── chat.mjs
 *   │   ├── studio.mjs
 *   │   ├── email.mjs
 *   │   ├── calendar.mjs
 *   │   ├── tasks.mjs
 *   │   ├── config.mjs
 *   │   ├── agents.mjs
 *   │   ├── integrations.mjs
 *   │   ├── drive.mjs
 *   │   ├── collab.mjs
 *   │   └── google-auth.mjs
 *   └── ws.mjs             ← WebSocket handler
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import { createGuard, guardHttp, isLoopbackAddress, parseRequestTarget } from './request-guard.mjs';

// ── Paths ────────────────────────────────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Fallback to local dist/ if run standalone (e.g. during development)
const _cliDist   = path.resolve(__dirname, '../ui-dist');
const _localDist = path.resolve(__dirname, '../dist');
const UI_DIST = fs.existsSync(path.join(_cliDist, 'index.html')) ? _cliDist : _localDist;

// ── MIME types ───────────────────────────────────────────────────────────────

const MIME = {
  '.html':  'text/html; charset=utf-8',
  '.js':    'application/javascript; charset=utf-8',
  '.css':   'text/css; charset=utf-8',
  '.svg':   'image/svg+xml',
  '.png':   'image/png',
  '.ico':   'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff':  'font/woff',
  '.ttf':   'font/ttf',
  '.json':  'application/json',
  '.map':   'application/json',
  '.jpg':   'image/jpeg',
  '.jpeg':  'image/jpeg',
  '.webp':  'image/webp',
};

// ── HTTP helpers ─────────────────────────────────────────────────────────────
// No CORS headers anywhere: the UI and its API share one origin, and until
// 17.0.2 `Access-Control-Allow-Origin: *` let any site read every answer
// (request-guard.mjs tells the story).

export function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

export function sendError(res, status, message) {
  sendJSON(res, status, { error: message });
}

export function parseBody(req, maxBytes = 10_485_760) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

export function sendSSE(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  return {
    send: (data) => res.write(`data: ${JSON.stringify(data)}\n\n`),
    end: () => { res.write('data: [DONE]\n\n'); res.end(); },
  };
}

function serveStatic(res, filePath) {
  try {
    const data = fs.readFileSync(filePath);
    const ext = path.extname(filePath);
    const ct = MIME[ext] || 'application/octet-stream';
    const cache = ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable';
    res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': cache });
    res.end(data);
    return true;
  } catch { return false; }
}

function logRequest(method, url, status, ms) {
  const G = '\x1b[0;32m', D = '\x1b[2m', NC = '\x1b[0m', R = '\x1b[0;31m';
  const color = status < 400 ? G : R;
  console.log(`  ${D}${new Date().toISOString().slice(11,19)}${NC}  ${color}${status}${NC}  ${method.padEnd(6)} ${url}  ${D}${ms}ms${NC}`);
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  exec(`${cmd} ${url}`, () => {});
}

// ── Route registry ───────────────────────────────────────────────────────────

// Each route module exports: { register(router) }
// router = { get, post, put, delete, patch } — simple prefix matcher

class Router {
  constructor() { this._routes = []; }

  _add(method, pattern, handler) {
    this._routes.push({ method: method.toUpperCase(), pattern, handler });
  }
  get(p, h)    { this._add('GET', p, h); }
  post(p, h)   { this._add('POST', p, h); }
  put(p, h)    { this._add('PUT', p, h); }
  patch(p, h)  { this._add('PATCH', p, h); }
  delete(p, h) { this._add('DELETE', p, h); }

  match(method, pathname) {
    for (const r of this._routes) {
      if (r.method !== method) continue;
      if (typeof r.pattern === 'string') {
        if (r.pattern === pathname) return { handler: r.handler, params: {} };
        // Express-style param segments: /api/foo/:id/bar
        if (r.pattern.includes('/:')) {
          const patParts = r.pattern.split('/');
          const urlParts = pathname.split('/');
          if (patParts.length === urlParts.length) {
            const params = {};
            let ok = true;
            for (let i = 0; i < patParts.length; i++) {
              if (patParts[i].startsWith(':')) {
                params[patParts[i].slice(1)] = decodeURIComponent(urlParts[i]);
              } else if (patParts[i] !== urlParts[i]) {
                ok = false; break;
              }
            }
            if (ok) return { handler: r.handler, params };
          }
        }
      } else if (r.pattern instanceof RegExp) {
        const m = pathname.match(r.pattern);
        if (m) return { handler: r.handler, params: m.groups || {}, match: m };
      }
    }
    return null;
  }

  // prefix match — used for routes that need to match /api/foo/*
  matchPrefix(method, pathname) {
    for (const r of this._routes) {
      if (r.method !== method) continue;
      if (typeof r.pattern === 'string' && pathname.startsWith(r.pattern + '/')) {
        return { handler: r.handler, params: {} };
      }
    }
    return null;
  }
}

async function buildRouter() {
  const router = new Router();
  const mods = await Promise.all([
    import('./routes/config.mjs'),
    import('./routes/chat.mjs'),
    import('./routes/studio.mjs'),
    import('./routes/webcraft.mjs'),
    import('./routes/email.mjs'),
    import('./routes/calendar.mjs'),
    import('./routes/tasks.mjs'),
    import('./routes/agents.mjs'),
    import('./routes/drive.mjs'),
    import('./routes/integrations.mjs'),
    import('./routes/collab.mjs'),
    import('./routes/google-auth.mjs'),
    import('./routes/connectors.mjs'),
  ]);
  for (const mod of mods) mod.register(router);
  return router;
}

// ── Google OAuth Enterprise Middleware ──────────────────────────────────────

function isGoogleAPIRoute(pathname) {
  const googleRoutes = [
    '/api/email/read',
    '/api/email/send',
    '/api/email/mark-read',
    '/api/email/mark-all-read',
    '/api/calendar',
    '/api/calendar/upcoming',
    '/api/drive',
    '/api/google-auth'
  ];
  return googleRoutes.some(route => pathname.startsWith(route));
}

async function validateGoogleOAuth(req) {
  try {
    const { loadConfig } = await import('../config.mjs');
    const config = loadConfig();

    if (!config.google?.clientId && !config.google?.tokens?.access_token) {
      return {
        status: 401,
        body: {
          error: 'Google OAuth not configured',
          authRequired: true,
          message: 'Gmail and Calendar require authentication. Setup OAuth to continue.',
          setupInstructions: [
            'Go to Google Cloud Console: https://console.cloud.google.com/apis/credentials',
            'Create OAuth 2.0 Client ID (Desktop Application)',
            'Enable Gmail API and Calendar API',
            'Run: nha config set google-client-id YOUR_CLIENT_ID',
            'Run: nha config set google-client-secret YOUR_CLIENT_SECRET',
            'Run: nha google auth'
          ]
        }
      };
    }

    if (config.google?.tokens?.access_token) {
      // Check if token is expired (basic heuristic)
      const expiryTime = config.google.tokens.expiry_date;
      if (expiryTime && Date.now() > expiryTime) {
        return {
          status: 401,
          body: {
            error: 'Google OAuth token expired',
            authRequired: true,
            message: 'Your Google authentication has expired. Please re-authenticate.',
            action: 'Run: nha google auth'
          }
        };
      }
    }

    return null; // OAuth is valid
  } catch (e) {
    return {
      status: 500,
      body: {
        error: 'OAuth validation failed',
        message: e.message
      }
    };
  }
}

// ── Main request handler ─────────────────────────────────────────────────────

/**
 * The handler of the UI server: the guard first, then the API and the UI.
 * Exported with its router and guard as arguments so that the guard can be
 * tested on the real handler without starting the whole of `nha ui`.
 */
export function createRequestHandler(router, guard) {
  return async function handleRequest(req, res) {
  const start = Date.now();
  const method = req.method;

  // The guard first: it also answers 400 to an address that cannot be
  // parsed, which until 17.0.5 ended the process (parseRequestTarget).
  if (!guardHttp(guard, req, res)) {
    logRequest(method, String(req.url), res.statusCode, Date.now() - start);
    return;
  }
  const url = parseRequestTarget(req);
  const { pathname } = url;

  // Same-origin pages never send a preflight; nothing here answers one with
  // permissions.
  if (method === 'OPTIONS') {
    res.writeHead(204, { Allow: 'GET, POST, PUT, PATCH, DELETE' });
    res.end();
    return;
  }

  try {
    // ── API routes ──────────────────────────────────────────────────────
    if (pathname.startsWith('/api/')) {
      const match = router.match(method, pathname);
      if (match) {
        req.params = match.params;
        req.query = Object.fromEntries(url.searchParams);

        // OAuth validation is handled inside individual route handlers

        await match.handler(req, res);
        logRequest(method, pathname, res.statusCode || 200, Date.now() - start);
        return;
      }
      // prefix-based routes (for dynamic segments like /api/agents/:id)
      // handled inside route modules via req.params injected above
      sendError(res, 404, `Unknown API route: ${method} ${pathname}`);
      logRequest(method, pathname, 404, Date.now() - start);
      return;
    }

    // ── Suppress browser probes ─────────────────────────────────────────
    if (pathname.startsWith('/.well-known')) {
      res.writeHead(204); res.end(); return;
    }

    // ── Serve React build (static files) ───────────────────────────────
    if (method === 'GET') {
      if (fs.existsSync(path.join(UI_DIST, 'index.html'))) {
        const file = pathname === '/' ? 'index.html' : pathname.slice(1);
        if (serveStatic(res, path.join(UI_DIST, file))) {
          logRequest(method, pathname, 200, Date.now() - start);
          return;
        }
        // SPA fallback
        serveStatic(res, path.join(UI_DIST, 'index.html'));
        logRequest(method, pathname, 200, Date.now() - start);
        return;
      }
      // No build yet
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><body style="font-family:monospace;padding:2rem;background:#0a0a0a;color:#e5e5e5">
<h2 style="color:#22c55e">NHA UI — build not found</h2>
<p>Run: <code style="background:#1a1a1a;padding:2px 8px;border-radius:4px">cd packages/nha-ui &amp;&amp; pnpm build</code></p>
</body></html>`);
      logRequest(method, pathname, 503, Date.now() - start);
      return;
    }

    res.writeHead(404); res.end();
  } catch (e) {
    console.error('[server] Error handling request:', e);
    if (!res.headersSent) sendError(res, 500, e.message);
    logRequest(method, pathname, 500, Date.now() - start);
  }
  };
}

// ── Start ────────────────────────────────────────────────────────────────────

export async function startServer({ port = 3847, host = '127.0.0.1', noBrowser = false } = {}) {
  const router = await buildRouter();
  // Bound to anything but this machine's own address = LAN mode: the
  // session token is required from other machines (request-guard.mjs).
  const lan = !isLoopbackAddress(host) && host !== 'localhost';
  const guard = createGuard({ port, lan, bindHost: host });
  const { setupWebSocket } = await import('./ws.mjs');
  const { execSync } = await import('child_process');

  // Kill any existing process on the port before binding
  try {
    const pids = execSync(`lsof -ti tcp:${port} 2>/dev/null || true`).toString().trim();
    if (pids) {
      pids.split('\n').filter(Boolean).forEach((p) => {
        try { process.kill(parseInt(p), 'SIGTERM'); } catch {}
      });
      await new Promise((r) => setTimeout(r, 900));
    }
  } catch {}

  const server = http.createServer(createRequestHandler(router, guard));

  // Retry the bind for up to 12 s on EADDRINUSE. The classic case is a fresh
  // self-restart right after the previous process died: the listen socket can
  // be stuck in TIME_WAIT (no PID owns it, so the lsof-kill above can't help).
  // Linear backoff 600 ms × 20 = 12 s — more than enough on every kernel I've
  // seen for a localhost listen socket to clear.
  const tryListen = () => new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    server.once('error', onErr);
    server.listen(port, host, () => {
      server.removeListener('error', onErr);
      resolve(undefined);
    });
  });

  let listenAttempts = 0;
  const MAX_LISTEN_ATTEMPTS = 20;
  while (true) {
    try {
      await tryListen();
      break;
    } catch (err) {
      listenAttempts++;
      const isAddrInUse = err && (err.code === 'EADDRINUSE' || err.code === 'EACCES');
      if (!isAddrInUse || listenAttempts >= MAX_LISTEN_ATTEMPTS) {
        throw err;
      }
      // Brief notice every 3 s so the user knows we're not stuck
      if (listenAttempts % 5 === 0) {
        console.log(`\x1b[33m  ! Port ${port} still busy (TIME_WAIT?), retry ${listenAttempts}/${MAX_LISTEN_ATTEMPTS}...\x1b[0m`);
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  }

  setupWebSocket(server, guard);

  const G = '\x1b[0;32m', NC = '\x1b[0m', D = '\x1b[2m', BOLD = '\x1b[1m', Y = '\x1b[33m', R = '\x1b[31m';
  const { VERSION } = await import('../constants.mjs');
  console.log(`\n  ${BOLD}${G}NHA${NC} ${D}v${VERSION}${NC}`);
  console.log(`  ${G}✓${NC} Server running on ${G}http://${host}:${port}${NC}`);
  if (lan) {
    // The token is in these addresses: whoever opens one gets a cookie, and
    // without it no other machine is answered. Share them only with whom
    // you would hand this computer's shell.
    try {
      const os = await import('os');
      const nets = os.default.networkInterfaces();
      for (const iface of Object.values(nets)) {
        for (const info of iface || []) {
          if (info.family === 'IPv4' && !info.internal) {
            console.log(`  ${G}✓${NC} LAN: ${G}http://${info.address}:${port}/?token=${guard.token}${NC}`);
          }
        }
      }
      console.log(`  ${Y}!${NC} ${D}LAN mode: these links give full control of this computer (terminal included). Share them only on a network you trust.${NC}`);
    } catch {}
  }

  // ENTERPRISE STARTUP DIAGNOSTIC: Check Google OAuth configuration
  try {
    const { loadConfig } = await import('../config.mjs');
    const config = loadConfig();
    const hasClientId = !!(config.google?.clientId);
    const hasTokens = !!(config.google?.tokens?.access_token);

    if (!hasClientId && !hasTokens) {
      console.log(`  ${R}⚠${NC} ${D}Google OAuth: Not configured - Gmail/Calendar unavailable${NC}`);
      console.log(`  ${D}  Setup: nha google auth${NC}`);
    } else if (hasClientId && !hasTokens) {
      console.log(`  ${Y}⚠${NC} ${D}Google OAuth: Client configured, authentication required${NC}`);
      console.log(`  ${D}  Authenticate: nha google auth${NC}`);
    } else if (hasTokens) {
      console.log(`  ${G}✓${NC} ${D}Google OAuth: Authenticated and ready${NC}`);
    }
  } catch (e) {
    console.log(`  ${R}⚠${NC} ${D}Google OAuth: Configuration check failed - ${e.message}${NC}`);
  }

  console.log(`  ${D}Press Ctrl+C to stop${NC}\n`);

  // Telemetry ping — fire and forget
  fetch('https://nothumanallowed.com/api/v1/telemetry/ping', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'nha-ui', version: VERSION }),
  }).catch(() => {});

  // ── AWF: auto-start advanced triggers (file-watch, RSS, IMAP) and the
  // 24h workflow auto-backup. Without this, file-watch / RSS triggers
  // configured by the user never actually fire. Wrapped in try/catch so a
  // bad workflow config can't take down the daemon.
  try {
    const { startAdvancedTriggers, startAutoBackup } = await import('./routes/connectors.mjs');
    startAdvancedTriggers();
    startAutoBackup(24);
  } catch (e) {
    console.log(`  ${R}⚠${NC} ${D}AWF triggers/backup failed to start - ${e.message}${NC}`);
  }

  if (!noBrowser) openBrowser(`http://localhost:${port}`);

  // ── Unified graceful shutdown ─────────────────────────────────────────────
  // Stops, in this order: PAO daemon (Telegram bot + cron + Gmail/Calendar
  // pollers), orphan WS listener on 3848, sandbox processes on 4000-4010, the
  // HTTP server itself. Second Ctrl+C bails out hard. 5-second hard timeout
  // guards against any step hanging.
  let shuttingDown = false;
  const cleanup = async () => {
    if (shuttingDown) {
      process.stderr.write(`\n  ${R}✗${NC} ${D}Force exit${NC}\n`);
      process.exit(130);
    }
    shuttingDown = true;
    process.stdout.write(`\n  ${D}Shutting down...${NC}\n`);

    const hardTimeout = setTimeout(() => {
      process.stderr.write(`  ${R}!${NC} ${D}Timed out, killing process${NC}\n`);
      process.exit(1);
    }, 5000);
    hardTimeout.unref();

    // 1. PAO daemon (Telegram, cron, Gmail/Calendar pollers, notifications)
    try {
      const { stopDaemon, isRunning: isDaemonRunning } = await import('../services/ops-daemon.mjs');
      if (isDaemonRunning()) {
        const r = stopDaemon();
        if (r.ok) process.stdout.write(`  ${G}✓${NC} ${D}PAO daemon stopped (PID ${r.pid})${NC}\n`);
      }
    } catch {}

    // 2. Orphan WS listeners on port 3848 (stale daemon instances from
    //    previous sessions that never cleaned up)
    try {
      const { execSync } = await import('child_process');
      const out = execSync('lsof -ti:3848 2>/dev/null', { encoding: 'utf-8', timeout: 1500 }).trim();
      const pids = out.split('\n').filter(Boolean).filter((p) => p !== String(process.pid));
      for (const pid of pids) { try { process.kill(parseInt(pid), 'SIGTERM'); } catch {} }
      if (pids.length) process.stdout.write(`  ${G}✓${NC} ${D}Cleaned ${pids.length} orphan(s) on port 3848${NC}\n`);
    } catch {}

    // 3. WebCraft sandbox processes (4000-4010)
    try {
      const { execSync } = await import('child_process');
      let sandboxKilled = 0;
      for (let p = 4000; p <= 4010; p++) {
        try {
          const out = execSync(`lsof -ti:${p} 2>/dev/null`, { encoding: 'utf-8', timeout: 1500 }).trim();
          const pids = out.split('\n').filter(Boolean);
          for (const pid of pids) { try { process.kill(parseInt(pid), 'SIGKILL'); sandboxKilled++; } catch {} }
        } catch {}
      }
      if (sandboxKilled) process.stdout.write(`  ${G}✓${NC} ${D}Stopped ${sandboxKilled} sandbox process(es)${NC}\n`);
    } catch {}

    // 4. HTTP server — close listening socket so the port frees up immediately
    try { server.close(); } catch {}

    process.stdout.write(`  ${G}✓${NC} ${D}Bye${NC}\n`);
    clearTimeout(hardTimeout);
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  return server;
}
