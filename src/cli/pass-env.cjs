'use strict';
// pass-env.cjs — the `pass_env` setting on its way from belay.config.json to the checks and git hooks of the process that holds the store
// (src/core/held-env.cjs), and the line `belay run` prints about what they will not get.

const H = require('../core/held-env.cjs');

// The config decides, so a value inherited from the shell is replaced. -> an error text, with everything held back, or null.
function exportFrom(found, env = process.env) {
  delete env[H.PASS_VAR];
  const r = H.parseNames(found.config.pass_env, `pass_env in ${found.path}`);
  if (r.error) return r.error;
  if (r.value.length) env[H.PASS_VAR] = r.value.join(',');
  return null;
}

// Said only when the project's own files name a held variable, so a shell full of unrelated keys prints nothing.
async function startLine(dir) {
  const names = await H.namedInTree(dir, H.heldNames());
  if (!names.length) return null;
  return `belay run: checks and git hooks run without ${H.some(names)}: the name looks like a secret, and this project's files mention it. If a check needs it, stop the run, run \`${H.command(names)}\` and start the run again.`;
}

module.exports = { exportFrom, startLine };
