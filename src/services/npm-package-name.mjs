/**
 * Which names WebCraft may pass to `npm install`.
 *
 * The names come from the imports of a project's files and from the
 * "Cannot find module" lines of its crashes: text written by the model or by
 * whoever wrote the project. They are joined into a command that a shell
 * runs (npm is a .cmd on Windows, which Node only starts through a shell),
 * so a name is accepted only if it is a package name and nothing else: the
 * npm name characters, an optional @scope, no leading dot, underscore or
 * dash (a dash would be read as an option). Until 17.0.5 any name went in
 * between double quotes, where `$(...)` still runs.
 *
 * Upper case is accepted: npm still serves old names such as JSONStream.
 */

const NAME = /^(?:@[A-Za-z0-9~][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~][A-Za-z0-9._~-]*$/;
const MAX_LENGTH = 214;

export function isNpmPackageName(name) {
  return typeof name === 'string' && name.length <= MAX_LENGTH && NAME.test(name);
}

/** Splits names into those npm may install and those refused. */
export function installableNames(names) {
  const install = [];
  const refused = [];
  for (const name of names) (isNpmPackageName(name) ? install : refused).push(name);
  return { install, refused };
}

/**
 * The `npm install` command line for these names: `npm install <flags>` plus
 * the accepted names, and the refused ones for the caller to report. With no
 * accepted name the command installs package.json as it is.
 */
export function npmInstallCommand(names, flags) {
  const { install, refused } = installableNames(names);
  const save = install.length > 0 ? ['--save'] : [];
  return { command: ['npm', 'install', ...save, ...flags, ...install].join(' '), install, refused };
}
