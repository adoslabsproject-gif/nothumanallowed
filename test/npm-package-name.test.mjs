/**
 * The names WebCraft passes to `npm install` (src/services/npm-package-name.mjs),
 * and that the install commands in webcraft.mjs pass only those.
 */

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { installableNames, isNpmPackageName, npmInstallCommand } from '../src/services/npm-package-name.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const REAL = ['express', 'lodash.merge', 'socket.io', '@types/node', '@babel/core', 'JSONStream', 'left-pad', 'node-fetch', 'a', '~tilde'];
const HOSTILE = [
  'x$(touch PWNED)', 'x`id`', 'a;id', 'a&&id', 'a|id', 'a b', 'a"b', "a'b", 'a\nb',
  '--registry=https://evil.example', '-g', '.hidden', '_private', '', '@scope', '@scope/', '@/x',
  '../../etc', 'a/b/c', 'x>out', 'x<in', '%PATH%', '!x', 'a'.repeat(215),
];

describe('npm package names', () => {
  it('accepts real package names', () => {
    for (const name of REAL) assert.ok(isNpmPackageName(name), name);
  });

  it('refuses everything else', () => {
    for (const name of HOSTILE) assert.equal(isNpmPackageName(name), false, JSON.stringify(name));
    assert.equal(isNpmPackageName(undefined), false);
    assert.equal(isNpmPackageName(42), false);
  });

  it('splits a list into installable and refused names', () => {
    assert.deepEqual(installableNames(['express', 'x$(id)', '@types/node']), {
      install: ['express', '@types/node'],
      refused: ['x$(id)'],
    });
  });

  it('accepts no name that a POSIX shell would change', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-npm-name-'));
    try {
      for (const name of [...REAL, ...HOSTILE].filter(isNpmPackageName)) {
        const echoed = execSync(`printf '%s' ${name}`, { cwd: work, encoding: 'utf8' });
        assert.equal(echoed, name, `the shell changed ${name}`);
      }
      assert.deepEqual(fs.readdirSync(work), []);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it('builds the install command with the accepted names only', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-npm-cmd-'));
    try {
      const marker = path.join(work, 'PWNED');
      const { command, install, refused } = npmInstallCommand(['express', `x$(touch ${marker})`, '@types/node'], ['--no-audit', '--no-fund']);
      assert.equal(command, 'npm install --save --no-audit --no-fund express @types/node');
      assert.deepEqual(install, ['express', '@types/node']);
      assert.deepEqual(refused, [`x$(touch ${marker})`]);
      // What a shell makes of it: the same words, nothing run.
      const words = execSync(`printf '%s\\n' ${command}`, { cwd: work, encoding: 'utf8' }).trim().split('\n');
      assert.deepEqual(words, ['npm', 'install', '--save', '--no-audit', '--no-fund', 'express', '@types/node']);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it('installs package.json as it is when no name is accepted', () => {
    assert.equal(npmInstallCommand(['a;id'], ['--prefer-offline']).command, 'npm install --prefer-offline');
    assert.equal(npmInstallCommand([], ['--prefer-offline']).command, 'npm install --prefer-offline');
  });

  // webcraft.mjs is 6.000 lines around a sandbox that runs projects: its two
  // install sites are held to the builder by reading them, the one place
  // where this suite reads source instead of running it.
  it('is the only way webcraft.mjs builds an npm install', () => {
    const code = fs.readFileSync(path.join(ROOT, 'src', 'server', 'routes', 'webcraft.mjs'), 'utf8');
    const literal = code.split('\n').filter((line) => /['"`]npm install/.test(line) && !/^\s*(\/\/|\*)/.test(line) && !/msg:|hint:|emit\(/.test(line));
    assert.deepEqual(literal, [], 'an npm install command is still written by hand');
    assert.ok((code.match(/npmInstallCommand\(/g) || []).length >= 2, 'the two install sites do not use npmInstallCommand');
  });
});
