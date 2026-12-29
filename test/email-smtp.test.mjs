/**
 * Sending mail with the nodemailer that package.json declares.
 *
 * Until 17.0.5 nodemailer was not declared: it arrived through mailparser,
 * which pins its own version (issue #6). Now it is a dependency, and this
 * sends a message through the SMTP code of the toolkit to a local server, so
 * an upgrade that breaks sending fails here and not in a user's outbox.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createRequire } from 'node:module';

import { SMTPServer } from 'smtp-server';

import { testSmtpConnection } from '../src/services/email-smtp.mjs';

const require = createRequire(import.meta.url);

let server;
let port;
const received = [];

before(async () => {
  server = new SMTPServer({
    secure: false,
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    logger: false,
    onAuth(auth, _session, cb) {
      if (auth.username === 'nico' && auth.password === 'right-password') return cb(null, { user: 'nico' });
      return cb(new Error('Invalid username or password'));
    },
    onData(stream, _session, cb) {
      let raw = '';
      stream.on('data', (chunk) => { raw += chunk; });
      stream.on('end', () => { received.push(raw); cb(); });
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// The local server here has no TLS: the account says so, as a user would
// with `nha email tls`. TLS itself is tested in email-tls.test.mjs.
const creds = (password) => ({
  smtp_host: '127.0.0.1',
  smtp_port: String(port),
  username: 'nico',
  password,
  email_address: 'nico@example.it',
  from_name: 'Nico',
  tls_policy: 'plaintext',
});

describe('SMTP with the declared nodemailer', () => {
  it('uses the nodemailer of package.json, not the copy inside mailparser', () => {
    const pkg = require('../package.json');
    const resolved = require.resolve('nodemailer', { paths: [new URL('../src/services/', import.meta.url).pathname] });
    assert.ok(!resolved.includes('/mailparser/'), resolved);
    let dir = path.dirname(resolved);
    while (!fs.existsSync(path.join(dir, 'package.json')) || require(path.join(dir, 'package.json')).name !== 'nodemailer') {
      assert.notEqual(path.dirname(dir), dir, `no nodemailer package.json above ${resolved}`);
      dir = path.dirname(dir);
    }
    const version = require(path.join(dir, 'package.json')).version;
    assert.equal(version.split('.')[0], pkg.dependencies.nodemailer.replace(/^\^/, '').split('.')[0]);
  });

  it('authenticates and sends the test message', async () => {
    const result = await testSmtpConnection(creds('right-password'), { sendTest: true });
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.ok(result.messageId);
    const message = received.at(-1);
    assert.match(message, /^Subject: =\?UTF-8\?|^Subject: NHA/m);
    assert.match(message, /^From: Nico <nico@example\.it>/m);
    assert.match(message, /^To: nico@example\.it/m);
  });

  it('refuses a wrong password', async () => {
    await assert.rejects(testSmtpConnection(creds('wrong'), { sendTest: true }), /Invalid username or password|auth/i);
  });
});
