/**
 * TypeScript check of a WebCraft project's JS files (`--checkJs`), used by
 * the lint and scan routes of webcraft.mjs, which fall back to the acorn
 * linter when this returns null.
 *
 * tsc is the `typescript` dependency of this package, found by Node's own
 * resolution, and runs with this Node through execFile: no shell, so a file
 * name is only ever an argument. Until 17.0.5 tsc was looked for at two
 * paths into node_modules/.bin, which miss it under npx and local installs,
 * and ran through a shell with the file name between double quotes: a
 * project file named `a$(cmd).js` ran `cmd` at the first scan.
 */

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

// --pretty false: the parser reads `file(line,col): error TSnnnn: message`,
// and tsc switches to its colored `file:line:col - error` layout by itself
// in some environments (it did under the pseudo-terminal of npm publish).
const TSC_ARGS = ['--noEmit', '--checkJs', '--allowJs', '--target', 'es2020', '--moduleResolution', 'bundler', '--skipLibCheck', '--ignoreConfig', '--pretty', 'false'];
const TIMEOUT_MS = 10_000;

let resolved;

/** The tsc script of the `typescript` dependency, or null when it cannot be found. */
export function resolveTsc() {
  if (resolved !== undefined) return resolved;
  try {
    resolved = require.resolve('typescript/bin/tsc');
  } catch (err) {
    console.error('[tsc-lint] typescript not found, the acorn linter is used instead:', err.message);
    resolved = null;
  }
  return resolved;
}

function parse(output) {
  const diagnostics = [];
  const lineRegex = /\((\d+),(\d+)\):\s+(error|warning)\s+TS\d+:\s+(.+)/g;
  let m;
  while ((m = lineRegex.exec(output)) !== null) {
    diagnostics.push({
      from: { line: parseInt(m[1], 10), col: parseInt(m[2], 10) - 1 },
      severity: m[3] === 'error' ? 'error' : 'warning',
      message: m[4].trim(),
    });
  }
  return diagnostics;
}

/**
 * Diagnostics of one file: [] when tsc finds nothing, null when tsc could not
 * judge it (not found, file missing, crash, timeout), so the caller uses its
 * fallback instead of showing a clean file.
 */
export function lintWithTsc(projectDir, relPath) {
  const tsc = resolveTsc();
  if (!tsc) return Promise.resolve(null);
  const absFile = path.join(projectDir, relPath);
  if (!fs.existsSync(absFile)) return Promise.resolve(null);

  return new Promise((resolve) => {
    execFile(process.execPath, [tsc, ...TSC_ARGS, absFile], { cwd: projectDir, timeout: TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout || ''}${stderr || ''}`;
      if (!err) return resolve(parse(output));
      // tsc exits with 1 or 2 when it found errors: its output is the answer.
      const diagnostics = parse(output);
      if (diagnostics.length > 0) return resolve(diagnostics);
      console.error('[tsc-lint] tsc failed on', relPath, ':', err.killed ? `timeout after ${TIMEOUT_MS} ms` : err.message);
      resolve(null);
    });
  });
}
