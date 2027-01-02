/**
 * The address people write to is info@nicia.it, the same the site shows.
 *
 * SECURITY.md is where a researcher looks for where to report a flaw, and
 * the package's author field is what npm shows on its page. Until 2027-01-02
 * both named a personal Gmail address.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTACT_EMAIL = 'info@nicia.it';

test('SECURITY.md sends reports to the public address', () => {
  const security = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');
  assert.match(security, /by email to info@nicia\.it\./);
  assert.doesNotMatch(security, /@gmail\.com/);
});

test('the author npm shows is reachable at the public address', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.author, `Nicola Cucurachi <${CONTACT_EMAIL}>`);
});
