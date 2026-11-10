'use strict';
// long-paths.cjs — Windows' 260-character path limit. belay's own git carries `-c core.longpaths=true` per command (git.cjs); a
// process it launches or a command it runs gets the same setting from the environment (git >= 2.31 reads GIT_CONFIG_COUNT,
// GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n for one process), so no config file of the user's is written. Without it a tree with
// files past the limit reads, to plain git, as having every one of them deleted, and `git add -A` would stage the deletions.

const G = require('./git.cjs');

// A copy of `env` that also sets core.longpaths=true, appended after any GIT_CONFIG_COUNT entries it already carries.
function withLongPaths(env) {
  const out = { ...env };
  const n = /^\d+$/.test(String(out.GIT_CONFIG_COUNT || '')) ? Number(out.GIT_CONFIG_COUNT) : 0;
  for (let i = 0; i < n; i++) if (String(out[`GIT_CONFIG_KEY_${i}`] || '').toLowerCase() === 'core.longpaths' && out[`GIT_CONFIG_VALUE_${i}`] === 'true') return out;
  out[`GIT_CONFIG_KEY_${n}`] = 'core.longpaths';
  out[`GIT_CONFIG_VALUE_${n}`] = 'true';
  out.GIT_CONFIG_COUNT = String(n + 1);
  return out;
}

const LIMIT = 260;
// One line for a tree's record when a tracked path of `sha` is, inside `wtPath`, at or past the Windows limit; else null. Never throws.
async function noteFor(top, sha, wtPath) {
  if (process.platform !== 'win32') return null;
  try {
    const r = await G.run(top, ['ls-tree', '-r', '-z', '--name-only', sha]);
    if (!r.ok) return null;
    let longest = 0;
    for (const p of r.stdout.split('\0')) if (p.length > longest) longest = p.length;
    const total = String(wtPath).length + 1 + longest;
    return total >= LIMIT ? `this tree holds paths past the Windows limit (the longest is ${total} characters); belay and its workers run git with core.longpaths=true, but a shell or editor outside belay needs core.longpaths=true to see these files correctly` : null;
  } catch { return null; }
}

module.exports = { withLongPaths, noteFor };
