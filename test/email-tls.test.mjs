/**
 * Mail servers are trusted only as far as the account says (tls_policy).
 *
 * Until 17.0.7 IMAP and SMTP accepted any certificate (rejectUnauthorized:
 * false), IMAP fell back by itself to a connection without TLS, and SMTP
 * sent the password in clear when the server did not offer STARTTLS: on an
 * untrusted network whoever answered in the server's place got the password.
 * Now every account starts at 'verify'; 'untrusted-certificate' and
 * 'plaintext' are chosen per account with `nha email tls`.
 *
 * The servers here are local: smtp-server, and two small IMAP servers that
 * record whether a LOGIN ever reached them. Certificates are made by openssl
 * in a temporary directory, for this run only.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { SMTPServer } from 'smtp-server';

import { testSmtpConnection } from '../src/services/email-smtp.mjs';
import { probeImapPort, testImapConnection } from '../src/services/email-imap.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

let work;
let key;
let cert;

before(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-email-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(work, 'key.pem'), '-out', path.join(work, 'cert.pem')], { stdio: 'ignore' });
  key = fs.readFileSync(path.join(work, 'key.pem'));
  cert = fs.readFileSync(path.join(work, 'cert.pem'));
});

after(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

const ADDRESS = 'nico@example.it';
const TRUST_HINT = /nha email tls nico@example\.it untrusted-certificate/;

/** starttls: offers STARTTLS with the self-signed certificate; otherwise no TLS at all. */
async function smtpServer({ starttls }) {
  const seen = { auth: 0, messages: 0 };
  const server = new SMTPServer({
    secure: false,
    ...(starttls ? { key, cert } : { disabledCommands: ['STARTTLS'], allowInsecureAuth: true }),
    logger: false,
    onAuth(auth, _session, cb) { seen.auth += 1; cb(null, { user: auth.username }); },
    onData(stream, _session, cb) { stream.resume(); stream.on('end', () => { seen.messages += 1; cb(); }); },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, port: server.server.address().port, close: () => new Promise((r) => server.close(r)) };
}

const smtpCreds = (port, tls_policy) => ({
  smtp_host: '127.0.0.1', smtp_port: String(port), username: 'nico', password: 'secret',
  email_address: ADDRESS, ...(tls_policy ? { tls_policy } : {}),
});

/**
 * A small IMAP server on plain TCP. With starttls it offers STARTTLS and
 * upgrades with the self-signed certificate; without, it offers no TLS at
 * all. It answers enough for a client to log in and records every LOGIN or
 * AUTHENTICATE it receives.
 */
async function imapServer({ starttls }) {
  const seen = { logins: 0 };
  const caps = starttls ? 'IMAP4rev1 STARTTLS AUTH=PLAIN' : 'IMAP4rev1 AUTH=PLAIN';
  const serve = (stream) => {
    stream.on('error', () => {});
    let buffer = '';
    const onData = (chunk) => {
      // A TLS handshake on the plain port: a real server answers BAD and
      // closes at once, instead of leaving the client to its timeout.
      if (!(stream instanceof tls.TLSSocket) && chunk[0] === 0x16) {
        stream.end('* BAD not a TLS port\r\n');
        return;
      }
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const [tag, command = ''] = line.split(' ');
        const verb = command.toUpperCase();
        if (verb === 'STARTTLS' && starttls) {
          stream.write(`${tag} OK begin TLS\r\n`);
          stream.removeListener('data', onData);
          const secure = new tls.TLSSocket(stream, { isServer: true, key, cert });
          serve(secure);
          return;
        } else if (verb === 'LOGIN' || verb === 'AUTHENTICATE') {
          seen.logins += 1;
          stream.write(`${tag} NO [AUTHENTICATIONFAILED] no\r\n`);
        } else if (verb === 'CAPABILITY') {
          stream.write(`* CAPABILITY ${caps}\r\n${tag} OK done\r\n`);
        } else if (verb === 'LOGOUT') {
          stream.end(`* BYE\r\n${tag} OK bye\r\n`);
        } else if (tag) {
          stream.write(`${tag} OK done\r\n`);
        }
      }
    };
    stream.on('data', onData);
  };
  const server = net.createServer((socket) => {
    socket.write(`* OK [CAPABILITY ${caps}] ready\r\n`);
    serve(socket);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

const imapCreds = (port, tls_policy) => ({
  imap_host: '127.0.0.1', imap_port: String(port), username: 'nico', password: 'secret',
  email_address: ADDRESS, ...(tls_policy ? { tls_policy } : {}),
});

describe('SMTP and the account TLS policy', () => {
  it('refuses a self-signed certificate by default, says how to allow it, and sends nothing', async () => {
    const s = await smtpServer({ starttls: true });
    try {
      await assert.rejects(testSmtpConnection(smtpCreds(s.port), { sendTest: true }), (err) => {
        assert.match(err.message, /not trusted/);
        assert.match(err.message, TRUST_HINT);
        return true;
      });
      assert.deepEqual(s.seen, { auth: 0, messages: 0 });
    } finally { await s.close(); }
  });

  it('sends through a self-signed certificate when the account allows it', async () => {
    const s = await smtpServer({ starttls: true });
    try {
      const r =await testSmtpConnection(smtpCreds(s.port, 'untrusted-certificate'), { sendTest: true });
      assert.equal(r.sent, true);
      assert.equal(s.seen.messages, 1);
    } finally { await s.close(); }
  });

  it('never sends the password in clear to a server without STARTTLS, unless the account allows plaintext', async () => {
    const s = await smtpServer({ starttls: false });
    try {
      await assert.rejects(testSmtpConnection(smtpCreds(s.port), { sendTest: true }));
      await assert.rejects(testSmtpConnection(smtpCreds(s.port, 'untrusted-certificate'), { sendTest: true }));
      assert.equal(s.seen.auth, 0, 'the password reached a server without TLS');
      const r = await testSmtpConnection(smtpCreds(s.port, 'plaintext'), { sendTest: true });
      assert.equal(r.sent, true);
    } finally { await s.close(); }
  });
});

describe('IMAP and the account TLS policy', () => {
  it('refuses a self-signed certificate by default and does not fall back to a connection without TLS', async () => {
    const s = await imapServer({ starttls: true });
    try {
      await assert.rejects(testImapConnection(imapCreds(s.port)), (err) => {
        assert.match(err.message, /not trusted/);
        assert.match(err.message, TRUST_HINT);
        return true;
      });
      assert.equal(s.seen.logins, 0);
    } finally { await s.close(); }
  });

  it('logs in through a self-signed certificate when the account allows it', async () => {
    const s = await imapServer({ starttls: true });
    try {
      // The server refuses the password: reaching that answer means the TLS
      // connection was accepted and the login went through it.
      await assert.rejects(testImapConnection(imapCreds(s.port, 'untrusted-certificate')), /AUTHENTICATIONFAILED|authentication|Command failed/i);
      assert.equal(s.seen.logins, 1);
    } finally { await s.close(); }
  });

  it('never sends the password in clear to a server without STARTTLS, unless the account allows plaintext', async () => {
    const s = await imapServer({ starttls: false });
    try {
      await assert.rejects(testImapConnection(imapCreds(s.port)), /STARTTLS/);
      await assert.rejects(testImapConnection(imapCreds(s.port, 'untrusted-certificate')), /STARTTLS/);
      assert.equal(s.seen.logins, 0, 'the password reached a server without TLS');
      await assert.rejects(testImapConnection(imapCreds(s.port, 'plaintext')), /AUTHENTICATIONFAILED|authentication|Command failed/i);
      assert.equal(s.seen.logins, 1);
    } finally { await s.close(); }
  });
});

describe('sendEmail retries', () => {
  // Until 17.0.7 a failed attempt followed by one that succeeded still threw:
  // the message had left and the user was told it had not.
  it('reports success when a later attempt delivers the message', async () => {
    let attempts = 0;
    const server = new SMTPServer({
      secure: false, disabledCommands: ['STARTTLS'], allowInsecureAuth: true, logger: false,
      onAuth(_auth, _session, cb) { cb(null, { user: 'nico' }); },
      onData(stream, _session, cb) {
        attempts += 1;
        stream.resume();
        stream.on('end', () => (attempts === 1 ? cb(Object.assign(new Error('try again later'), { responseCode: 451 })) : cb()));
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-send-'));
    try {
      const result = await new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(ROOT, 'test', 'fixtures', 'send-email-child.mjs')], {
          env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SMTP_PORT: String(server.server.address().port) },
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code) => resolve({ code, stderr }));
      });
      assert.equal(attempts, 2);
      assert.equal(result.code, 0, `sendEmail threw after delivering: ${result.stderr}`);
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('IMAP port probe', () => {
  it('reads a short greeting at once instead of calling the server unreachable after 10 s', async () => {
    const plain = await imapServer({ starttls: false });
    const starttls = await imapServer({ starttls: true });
    try {
      const started = Date.now();
      const a = await probeImapPort('127.0.0.1', plain.port);
      const b = await probeImapPort('127.0.0.1', starttls.port);
      assert.equal(a.advice, 'plaintext', a.message);
      assert.equal(b.advice, 'starttls', b.message);
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    } finally { await plain.close(); await starttls.close(); }
  });
});

function nha(home, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'nha'), ...args], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        NODE_OPTIONS: '--import=' + path.join(ROOT, 'test', 'fixtures', 'network-guard.mjs'),
        NHA_TEST_NETWORK_LOG: path.join(home, 'network.log'),
        NHA_TEST_ALLOWED_ORIGIN: 'http://127.0.0.1:9',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('nha email tls', () => {
  it('adds the column to a mailbox made by an older version, starting every account at verify', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-email-cli-'));
    try {
      const Database = require('better-sqlite3');
      fs.mkdirSync(path.join(home, '.nha'));
      const db = new Database(path.join(home, '.nha', 'email.db'));
      // The accounts table as 17.0.7 created it.
      db.exec(`CREATE TABLE email_accounts (
        id TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'imap', email_address TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL, from_name TEXT, imap_host TEXT, imap_port INTEGER DEFAULT 993,
        smtp_host TEXT, smtp_port INTEGER DEFAULT 587, username TEXT, encrypted_password TEXT,
        sync_status TEXT NOT NULL DEFAULT 'idle', last_sync_at TEXT, last_sync_error TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
      db.prepare("INSERT INTO email_accounts (id, email_address, display_name, imap_host) VALUES ('a1', ?, 'Nico', 'mail.example.it')").run(ADDRESS);
      db.close();

      const listed = await nha(home, ['email', 'accounts']);
      assert.equal(listed.code, 0, listed.stderr);
      assert.match(listed.stdout, /nico@example\.it\s+verify/);

      const set = await nha(home, ['email', 'tls', ADDRESS, 'untrusted-certificate']);
      assert.equal(set.code, 0, set.stderr);
      const check = new Database(path.join(home, '.nha', 'email.db'), { readonly: true });
      assert.equal(check.prepare('SELECT tls_policy FROM email_accounts WHERE id = ?').get('a1').tls_policy, 'untrusted-certificate');
      check.close();

      const wrong = await nha(home, ['email', 'tls', ADDRESS, 'anything']);
      assert.equal(wrong.code, 1);
      assert.match(wrong.stderr, /verify, untrusted-certificate, plaintext/);

      const missing = await nha(home, ['email', 'tls', 'nobody@example.it', 'verify']);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /No email account nobody@example\.it/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
