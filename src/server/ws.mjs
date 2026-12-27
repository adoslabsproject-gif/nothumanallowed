/**
 * WebSocket handler — broadcasts daemon events + interactive terminal.
 * Uses the `ws` package already bundled in nha-cli.
 */

import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { NHA_DIR } from '../constants.mjs';
import { guardUpgrade, parseRequestTarget } from './request-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { WebSocketServer } = require(
  path.resolve(__dirname, '../../node_modules/ws/index.js')
);

let wss = null;
let wssTerminal = null;

/**
 * @param {import('http').Server} server
 * @param {{ check: Function }} guard  the server's request guard
 *   (request-guard.mjs). Required: without it /ws/terminal is a shell for
 *   any page the user opens, which is what 17.0.2 was.
 */
export function setupWebSocket(server, guard) {
  if (!guard || typeof guard.check !== 'function') {
    throw new Error('setupWebSocket needs the request guard: the terminal is a shell');
  }
  // ── Main WS — daemon events + version ──
  wss = new WebSocketServer({ noServer: true });

  wss.on('connection', async (ws) => {
    const { VERSION } = await import('../constants.mjs');
    ws.send(JSON.stringify({ type: 'connected', ts: Date.now() }));
    ws.send(JSON.stringify({ type: 'version', version: VERSION }));

    // ── Heartbeat: ping every 30 s so the OS / proxy / browser don't
    // close the connection for inactivity. The client just discards the
    // ping frame; pongs come back automatically per RFC 6455. We also
    // track `isAlive` to detect stale clients and drop them.
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        broadcast({ type: 'echo', payload: msg });
      } catch {}
    });

    ws.on('error', () => {});
  });

  // Server-wide heartbeat loop: every 30 s, ping all clients and prune the ones
  // that didn't pong since the last cycle (they're stale).
  const heartbeatInterval = setInterval(() => {
    if (!wss) return;
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        try { client.terminate(); } catch {}
        continue;
      }
      client.isAlive = false;
      try { client.ping(); } catch {}
    }
  }, 30_000);
  // The heartbeat lives as long as the HTTP server, and alone it does not
  // keep the process running: until 17.0.3 it outlived a closed server.
  heartbeatInterval.unref();
  wss.on('close', () => clearInterval(heartbeatInterval));
  server.on('close', () => clearInterval(heartbeatInterval));

  // ── Terminal WS — interactive shell ──
  wssTerminal = new WebSocketServer({ noServer: true });

  // ── Manual upgrade handling — prevents conflicts with HTTP handler ──
  server.on('upgrade', (req, socket, head) => {
    // Origin, Host and, in LAN mode, the session token, before anything:
    // a browser opens a WebSocket to localhost from any page.
    // The guard also refuses (400) an address that cannot be parsed.
    if (!guardUpgrade(guard, req, socket)) return;
    const { pathname } = parseRequestTarget(req);
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => { wss.emit('connection', ws, req); });
    } else if (pathname.startsWith('/ws/terminal')) {
      wssTerminal.handleUpgrade(req, socket, head, (ws) => { wssTerminal.emit('connection', ws, req); });
    } else {
      socket.destroy();
    }
  });

  wssTerminal.on('connection', (ws, req) => {
    const url = parseRequestTarget(req);
    const cwdParam = url.searchParams.get('cwd') || '';
    let cwd;
    if (cwdParam && !cwdParam.includes('/') && !cwdParam.includes('\\')) {
      cwd = path.join(NHA_DIR, 'webcraft', cwdParam);
    } else if (cwdParam) {
      cwd = cwdParam;
    } else {
      cwd = path.join(NHA_DIR, 'webcraft');
    }
    const home = os.homedir();
    if (!cwd.startsWith(NHA_DIR) && !cwd.startsWith(home)) cwd = home;
    if (!fs.existsSync(cwd)) cwd = home;

    // Command runner mode — user sends commands, we exec them and return output
    let currentCwd = cwd;
    let cmdBuffer = '';

    const send = (text) => { if (ws.readyState === 1) ws.send(text); };

    send(`\x1b[32mNHA Terminal\x1b[0m\r\n`);
    send(`\x1b[90m${currentCwd}\x1b[0m\r\n`);
    send(`\x1b[36m$ \x1b[0m`);

    ws.on('message', (data) => {
      const char = data.toString();

      // Handle special keys
      if (char === '\r' || char === '\n') {
        send('\r\n');
        const cmd = cmdBuffer.trim();
        cmdBuffer = '';

        if (!cmd) {
          send(`\x1b[36m$ \x1b[0m`);
          return;
        }

        // Built-in: cd
        if (cmd.startsWith('cd ')) {
          const target = cmd.slice(3).trim().replace('~', home);
          const newCwd = path.resolve(currentCwd, target);
          if (fs.existsSync(newCwd) && fs.statSync(newCwd).isDirectory()) {
            currentCwd = newCwd;
            send(`\x1b[90m${currentCwd}\x1b[0m\r\n`);
          } else {
            send(`\x1b[31mcd: no such directory: ${target}\x1b[0m\r\n`);
          }
          send(`\x1b[36m$ \x1b[0m`);
          return;
        }

        // Built-in: clear
        if (cmd === 'clear' || cmd === 'cls') {
          send('\x1b[2J\x1b[H');
          send(`\x1b[90m${currentCwd}\x1b[0m\r\n`);
          send(`\x1b[36m$ \x1b[0m`);
          return;
        }

        // Execute command — fully isolated from parent process stdio
        const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
        const shellArg = process.platform === 'win32' ? '/c' : '-c';
        const child = execFile(shell, [shellArg, cmd], {
          cwd: currentCwd,
          timeout: 30_000,
          env: { ...process.env, TERM: 'dumb', NODE_ENV: 'development' },
          maxBuffer: 1024 * 1024,
          stdio: ['pipe', 'pipe', 'pipe'],
        }, (err, stdout, stderr) => {
          if (stdout) send(stdout.replace(/\n/g, '\r\n'));
          if (stderr) send(`\x1b[31m${stderr.replace(/\n/g, '\r\n')}\x1b[0m`);
          if (err && err.killed) send(`\x1b[31m[timeout]\x1b[0m\r\n`);
          else if (err && !stdout && !stderr) send(`\x1b[31m${err.message}\x1b[0m\r\n`);
          send(`\x1b[90m${currentCwd}\x1b[0m\r\n`);
          send(`\x1b[36m$ \x1b[0m`);
        });
      } else if (char === '\x7f' || char === '\b') {
        // Backspace
        if (cmdBuffer.length > 0) {
          cmdBuffer = cmdBuffer.slice(0, -1);
          send('\b \b');
        }
      } else if (char === '\x03') {
        // Ctrl+C
        cmdBuffer = '';
        send('^C\r\n');
        send(`\x1b[36m$ \x1b[0m`);
      } else if (char.charCodeAt(0) >= 32) {
        // Normal character
        cmdBuffer += char;
        send(char);
      }
    });

    ws.on('close', () => {});
    ws.on('error', () => {});
  });
}

export function broadcast(msg) {
  if (!wss) return;
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}
