'use strict';
// run-default-spec.cjs — which spec `belay run` reads. A spec path on the command line is used as given. With none, `--interactive` needs an
// initialised project (a belay.config.json found by the normal discovery, which never finds one in the home directory) and then reads
// belay-spec.json beside that config, else starts from built-in defaults (the project root is the worktree, interactive mode, belay's
// shipped template). Without `--interactive` the missing spec is a usage error that says what to do. Nothing is created on a refusal.

const fs = require('node:fs');
const path = require('node:path');

const SPEC_NAME = 'belay-spec.json';

const fwd = (p) => String(p).split('\\').join('/');

// Is `dir` the home directory itself (by path, or by what both resolve to)?
function isHome(dir) {
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const real = (p) => { try { return fwd(fs.realpathSync.native(p)); } catch { return fwd(path.resolve(p)); } };
  return same(real(dir), real(require('node:os').homedir()));
}

// { specPath, root?, defaultSpec? } or { error }. `positional` is what is left of argv once the flags are taken; `found` is the discovered config.
function resolveSpec(positional, interactive, cwd, found) {
  if (positional.length > 1) return { error: `belay run takes one spec path; got ${positional.length}` };
  if (positional.length === 1) return { specPath: fwd(path.resolve(cwd, positional[0])) };
  if (!interactive) return { error: 'a spec file is needed: belay run <spec.json>. To start an interactive session in an initialised project with no spec, run: belay run --interactive (belay init --spec writes a starter spec)' };
  if (!found || !found.found) {
    const home = isHome(cwd);
    return { error: `belay run --interactive needs an initialised project, and there is none here (no belay.config.json found from ${fwd(cwd)}${home ? '; the home directory is never a project' : ''}): cd into the project and run \`belay init\` first` };
  }
  const here = `${found.dir}/${SPEC_NAME}`;
  if (fs.existsSync(here)) return { specPath: here, root: found.dir };
  return { specPath: null, root: found.dir, defaultSpec: { worktree: found.dir, mode: 'interactive' } };
}

module.exports = { resolveSpec, SPEC_NAME };
