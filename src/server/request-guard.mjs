/**
 * Who may talk to the local servers of `nha ui` (port 3847) and of the PAO
 * daemon (port 3848).
 *
 * Until 17.0.2 nobody was asked. The UI server answered every origin
 * (Access-Control-Allow-Origin: *) and upgraded /ws/terminal, a shell, for
 * any page: a site open in the user's browser could run commands on the
 * user's computer, because a browser opens a WebSocket to localhost from any
 * page and leaves the Origin check to the server. Reported privately by
 * F1Security Team HLML on 2026-12-27.
 *
 * The rules, for every HTTP request and every WebSocket upgrade:
 *
 *  1. Host must be one of the names this server answers to: localhost,
 *     127.0.0.1, [::1] with its port, and in LAN mode the machine's own
 *     addresses and name. Anything else is a page whose DNS was pointed at
 *     127.0.0.1 (DNS rebinding): its Origin would look consistent, its Host
 *     does not.
 *  2. Origin, when the request carries one, must be the origin of this same
 *     server. A browser always sends it on a cross-site request and on every
 *     WebSocket; "null" (sandboxed frames, file://) is refused too.
 *     Sec-Fetch-Site: cross-site is refused even without an Origin.
 *  3. In LAN mode a request that does not come from this machine must carry
 *     the session token, generated at start and printed in the terminal:
 *     once in the URL (?token=…), which sets an HttpOnly, SameSite=Strict
 *     cookie, then in the cookie. The workflow webhooks are the exception:
 *     they are called by other programs, which have no cookie; their slug is
 *     their secret, and rules 1 and 2 still keep browsers out.
 *
 * Requests without an Origin from this machine (curl, the CLI, a webhook
 * caller) pass rules 1-2: a program that runs as the user already has the
 * user's rights.
 */

import crypto from 'crypto';
import os from 'os';

export const TOKEN_COOKIE = 'nha_ui_token';

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The address of a request, parsed without throwing: null when it cannot be
 * parsed. `new URL('//', base)` throws, and until 17.0.5 every handler of the
 * local servers parsed `req.url` outside a try, so one request for `//` ended
 * the process (reported by F1Security Team HLML on 2026-12-28). Every handler
 * parses through here, and the guard answers 400 before anything else.
 */
export function parseRequestTarget(req) {
  try {
    return new URL(req.url || '/', 'http://local');
  } catch {
    return null;
  }
}

/** True for a socket address of this machine (IPv4, IPv6, IPv4-mapped). */
export function isLoopbackAddress(address) {
  if (!address) return false;
  const a = address.startsWith('::ffff:') ? address.slice(7) : address;
  return a === '::1' || a.startsWith('127.');
}

/** The names a LAN-mode server can be reached by: addresses and host name. */
function lanNames(bindHost) {
  const names = new Set();
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') names.add(bindHost.toLowerCase());
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const info of iface || []) {
      if (info.internal) continue;
      names.add(info.family === 'IPv6' ? `[${info.address.toLowerCase()}]` : info.address);
    }
  }
  const hostname = os.hostname().toLowerCase();
  names.add(hostname);
  if (!hostname.endsWith('.local')) names.add(`${hostname}.local`);
  return names;
}

/**
 * The guard of one server.
 *
 * @param {object} opts
 * @param {number} opts.port         the port the server listens on
 * @param {boolean} [opts.lan]       reachable from the network (nha ui --lan)
 * @param {string} [opts.bindHost]   the address it was bound to
 * @param {string} [opts.token]      LAN session token (made here if absent)
 * @param {number[]} [opts.alsoOriginPorts] other local ports whose pages may
 *                                   call this server (the daemon accepts the
 *                                   UI's origin)
 * @param {string[]} [opts.extraNames] names to accept besides the defaults
 *                                   (tests)
 */
export function createGuard({ port, lan = false, bindHost, token, alsoOriginPorts = [], extraNames = [] }) {
  const names = new Set([...LOOPBACK_NAMES, ...extraNames.map((n) => n.toLowerCase())]);
  if (lan) for (const n of lanNames(bindHost)) names.add(n);

  const hosts = new Set([...names].map((n) => `${n}:${port}`));
  const origins = new Set();
  for (const p of [port, ...alsoOriginPorts]) {
    for (const n of names) origins.add(`http://${n}:${p}`);
  }
  const sessionToken = lan ? (token || crypto.randomBytes(32).toString('base64url')) : null;

  function tokenMatches(candidate) {
    if (!sessionToken || typeof candidate !== 'string') return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(sessionToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function cookieToken(header) {
    if (!header) return undefined;
    for (const part of header.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === TOKEN_COOKIE) return v.join('=');
    }
    return undefined;
  }

  /**
   * The verdict on one request (or WebSocket upgrade).
   * @returns {{ ok: true, setCookie?: string, redirect?: string }
   *         | { ok: false, status: number, reason: string }}
   */
  function check(req) {
    const url = parseRequestTarget(req);
    if (!url) {
      return { ok: false, status: 400, reason: 'request target cannot be parsed' };
    }
    const host = String(req.headers.host || '').toLowerCase();
    if (!hosts.has(host)) {
      return { ok: false, status: 403, reason: `host not allowed: ${host || '(none)'}` };
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(String(origin).toLowerCase())) {
      return { ok: false, status: 403, reason: `origin not allowed: ${origin}` };
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      return { ok: false, status: 403, reason: 'cross-site request' };
    }
    if (!sessionToken || isLoopbackAddress(req.socket?.remoteAddress)) return { ok: true };

    if (url.pathname.startsWith('/api/webhooks/')) return { ok: true };
    if (tokenMatches(cookieToken(req.headers.cookie))) return { ok: true };
    const fromQuery = url.searchParams.get('token');
    if ((req.method === 'GET' || req.method === 'HEAD') && tokenMatches(fromQuery)) {
      url.searchParams.delete('token');
      return {
        ok: true,
        setCookie: `${TOKEN_COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
        redirect: url.pathname + (url.search || ''),
      };
    }
    return { ok: false, status: 401, reason: 'LAN access needs the session token printed by nha ui' };
  }

  return { check, token: sessionToken, hosts, origins };
}

/**
 * Applies a guard to an HTTP request. Answers and returns false when the
 * request is refused or redirected; returns true when the caller goes on.
 */
export function guardHttp(guard, req, res) {
  const verdict = guard.check(req);
  if (!verdict.ok) {
    res.writeHead(verdict.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`${verdict.reason}\n`);
    return false;
  }
  if (verdict.redirect) {
    res.writeHead(303, { 'Set-Cookie': verdict.setCookie, Location: verdict.redirect, 'Cache-Control': 'no-store' });
    res.end();
    return false;
  }
  return true;
}

/**
 * Applies a guard to a WebSocket upgrade. Writes the refusal on the raw
 * socket and destroys it; returns true when the upgrade may go on.
 */
export function guardUpgrade(guard, req, socket) {
  const verdict = guard.check(req);
  if (verdict.ok && !verdict.redirect) return true;
  const status = verdict.ok ? 401 : verdict.status;
  const text = { 400: 'Bad Request', 401: 'Unauthorized' }[status] || 'Forbidden';
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
  return false;
}
