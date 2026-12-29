/**
 * Desktop notifications never run what is written in them.
 *
 * The daemon notifies the sender and subject of an important or suspicious
 * email and the title of a coming meeting: text written by anyone who can
 * send the user an email or a calendar invitation. Until 17.0.5 that text
 * went into a shell command (only `"` escaped on macOS, nothing on Linux and
 * Windows), so a subject with `$(...)` ran on the user's machine.
 *
 * The notifiers are replaced by fakes on PATH that record what they receive;
 * the hostile text only creates marker files, so on the old code the test
 * fails without harm.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { sendDesktop } from '../src/services/notification.mjs';

const NOTIFIERS = ['terminal-notifier', 'osascript', 'notify-send', 'powershell'];

let work;
let savedPath;
let savedCwd;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-notify-'));
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  const fake = [
    '#!/bin/sh',
    '{ printf \'PROGRAM=%s\\0\' "$(basename "$0")"',
    '  for a in "$@"; do printf \'%s\\0\' "$a"; done',
    '  printf \'ENV_TITLE=%s\\0ENV_BODY=%s\\0\' "$NHA_NOTIFY_TITLE" "$NHA_NOTIFY_BODY"',
    '} >> "$FAKE_LOG"',
    '',
  ].join('\n');
  for (const name of NOTIFIERS) fs.writeFileSync(path.join(bin, name), fake, { mode: 0o755 });
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.FAKE_LOG = path.join(work, 'calls');
  savedCwd = process.cwd();
  process.chdir(work);
});

afterEach(() => {
  process.chdir(savedCwd);
  process.env.PATH = savedPath;
  delete process.env.FAKE_LOG;
  fs.rmSync(work, { recursive: true, force: true });
});

function recorded() {
  const file = path.join(work, 'calls');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\0').filter(Boolean) : [];
}

function hostile(tag) {
  const m = (n) => path.join(work, `${tag}-${n}`);
  return {
    markers: [m(1), m(2), m(3), m(4)],
    text: `Invoice $(touch ${m(1)}) \`touch ${m(2)}\` "; touch ${m(3)}; echo " '; touch ${m(4)}; echo '`,
  };
}

// The Windows branch runs here with the fake powershell: what matters is
// what reaches the program, and a POSIX shell is the stricter judge.
for (const platform of ['darwin', 'linux', 'win32']) {
  describe(`desktop notification on ${platform}`, () => {
    it('runs nothing written in the title or the body', () => {
      const title = hostile('title');
      const body = hostile('body');
      sendDesktop(title.text, body.text, platform);
      const ran = [...title.markers, ...body.markers].filter((m) => fs.existsSync(m)).map((m) => path.basename(m));
      assert.deepEqual(ran, [], 'the notification executed text from the message');
    });

    it('shows the title and the body as they are', () => {
      const title = 'Meeting with "Rossi" $(date)';
      const body = 'From: a@b.it\nSubject: 50% off `today` it\'s here';
      sendDesktop(title, body, platform);
      const calls = recorded();
      assert.ok(calls.length > 0, 'no notifier was called');
      const seen = calls.join('\n');
      assert.ok(seen.includes(title), `title not delivered as written: ${JSON.stringify(calls)}`);
      assert.ok(seen.includes(body), `body not delivered as written: ${JSON.stringify(calls)}`);
    });
  });
}
