/**
 * WebCraft's TypeScript check of a project's JS files (src/services/tsc-lint.mjs).
 *
 * Until 17.0.5 the check found tsc through two paths into node_modules/.bin,
 * which miss it under npx and local installs, and ran it through a shell with
 * the file name between double quotes: a project file named `a$(cmd).js`, from
 * a cloned repository or written by the model, ran `cmd` on the user's machine
 * at the first scan. These tests fail on that code.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { lintWithTsc, resolveTsc } from '../src/services/tsc-lint.mjs';

let project;

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-tsc-'));
});

afterEach(() => {
  fs.rmSync(project, { recursive: true, force: true });
});

const BROKEN = 'const total = 1;\ntotal.push(2);\n';

describe('tsc-lint', () => {
  it('runs the TypeScript of this package, found by Node like any import', () => {
    const tsc = resolveTsc();
    assert.ok(tsc, 'tsc not found');
    assert.equal(path.basename(tsc), 'tsc');
    assert.equal(path.basename(path.dirname(path.dirname(tsc))), 'typescript', `not the typescript package: ${tsc}`);
    assert.ok(fs.existsSync(tsc));
  });

  it('reports the errors of a file', async () => {
    fs.writeFileSync(path.join(project, 'app.js'), BROKEN);
    const diagnostics = await lintWithTsc(project, 'app.js');
    assert.ok(Array.isArray(diagnostics));
    assert.ok(diagnostics.some((d) => d.from.line === 2 && /push/.test(d.message)), JSON.stringify(diagnostics));
  });

  // FORCE_COLOR, set by many terminals and by npm under a pseudo-terminal,
  // made tsc print its colored layout, which the parser does not read: the
  // check returned nothing (found when npm publish ran these tests).
  it('reads the errors when the environment forces colors', async () => {
    const saved = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = '1';
    try {
      fs.writeFileSync(path.join(project, 'app.js'), BROKEN);
      const diagnostics = await lintWithTsc(project, 'app.js');
      assert.ok(diagnostics?.some((d) => d.from.line === 2 && /push/.test(d.message)), JSON.stringify(diagnostics));
    } finally {
      if (saved === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = saved;
    }
  });

  it('returns no diagnostics for a correct file', async () => {
    fs.writeFileSync(path.join(project, 'ok.js'), 'export const total = [1].concat([2]);\n');
    assert.deepEqual(await lintWithTsc(project, 'ok.js'), []);
  });

  it('never runs a command written in a file name', async () => {
    const marker = path.join(project, 'PWNED');
    const name = 'a$(touch PWNED)`touch PWNED`.js';
    fs.writeFileSync(path.join(project, name), BROKEN);
    const diagnostics = await lintWithTsc(project, name);
    assert.equal(fs.existsSync(marker), false, 'a command in the file name was executed');
    assert.ok(diagnostics?.some((d) => d.from.line === 2), `the file itself was not checked: ${JSON.stringify(diagnostics)}`);
  });

  it('checks a file whose name has quotes and spaces', async () => {
    const name = 'it\'s a "test".js';
    fs.writeFileSync(path.join(project, name), BROKEN);
    const diagnostics = await lintWithTsc(project, name);
    assert.ok(diagnostics?.some((d) => d.from.line === 2), JSON.stringify(diagnostics));
  });

  it('returns null for a file that does not exist', async () => {
    assert.equal(await lintWithTsc(project, 'missing.js'), null);
  });
});
