'use strict';
// check-start.cjs — a check whose command cannot start on this machine, whoever works on the task: belay spawns a check without a shell, so a bare name that no program
// carries (`pnpm`, `tsc` and other `.cmd` tools on Windows, a tool that is not installed) is not found, and a `.cmd` or `.bat` file is refused. A builder can change neither
// the check nor the machine. A command given by a path is one of these only when belay saw a script there as the check ran (`scriptError`): with nothing there, the work may
// be what makes that file. `noStart` and `firstNoStart` are pure: a check of a results row or an integration row in.

const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = 'a script is there, which does not start without a shell';
const PATHLIKE = /[\\/]/;

// The error of a command that Windows could not start although a script lies there, recorded where the check ran: a path it did not find as a program while the file, or its
// `.cmd`, exists (`node_modules/.bin/vitest`: ENOENT), or a file it found that is no program (`scripts/test.sh`: EFTYPE). Any other error as it is. The codes were read from
// Node; the table is in tests/run/policy-check-cannot-start.test.cjs.
function scriptError(argv0, cwd, error, platform = process.platform, exists = fs.existsSync) {
  if (platform !== 'win32') return error;
  const at = path.resolve(cwd, argv0);
  if (error === 'ENOENT' && PATHLIKE.test(argv0) && (exists(at) || exists(`${at}.cmd`))) return SCRIPT;
  return error === 'EFTYPE' &&!/\.(exe|com)$/i.test(argv0) && exists(at) ? SCRIPT : error;
}

const errorOf = (c) => c.spawn_error || (c.detail && c.detail.spawn_error) || null;

// -> the command's name, or null when it could start or belay cannot say.
function noStart(c) {
  if (!c || c.executable !== false || !Array.isArray(c.argv) || typeof c.argv[0] !== 'string' || !c.argv[0]) return null;
  const e = errorOf(c), name = c.argv[0];
  return e === SCRIPT || (e === 'ENOENT' && !PATHLIKE.test(name)) || (e === 'EINVAL' && /\.(cmd|bat)$/i.test(name)) ? name : null;
}
// The first failed check that cannot start: { name, run_level } or null.
function firstNoStart(checks) {
  const c = (Array.isArray(checks) ? checks : []).find((x) => x && x.passed === false && noStart(x));
  return c ? { name: noStart(c), run_level: c.run_level === true } : null;
}

module.exports = { noStart, firstNoStart, scriptError, SCRIPT };
