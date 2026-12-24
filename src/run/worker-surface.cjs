'use strict';
// worker-surface.cjs — the `worker_surface` setting ("pass" or "locked") and the two pure facts about the user's global
// instruction file that follow from it. Pure: no fs, no process; the caller gives the home folder and the environment.
//
// `locked` is today's launch. `pass` launches a Claude Code worker on the user's own setup (pass-argv.cjs: a reviewer, and a worker on a review task, read only the user source;
// deny_tools leaves tools out; stage jobs and Codex stay locked) and gives every pass worker a copy of the user's global instruction file, frozen at run start (run-instructions.cjs). A pass orchestrator loads the live file itself (pass-orchestrator.cjs).

const MODES = ['pass', 'locked'];
const DEFAULT = 'locked';

// Config value -> a mode, or null when it is not one (the caller refuses a file that holds such a value).
const check = (v) => (MODES.includes(v) ? v : null);

// The mode an agent type launches with: its own `agents.<type>.worker_surface`, else the top-level value, else `locked`.
// `defaults` is agent-defaults.cjs `fromConfig`'s answer ({ types, surface }); null or empty gives the default.
function forType(defaults, type) {
  const own = defaults && defaults.types && defaults.types[type] && defaults.types[type].worker_surface;
  return check(own) || check(defaults && defaults.surface) || DEFAULT;
}

// Can any worker of the run resolve to `pass`? Only then does the run read and copy the user's global file at all.
const anyPass = (defaults) => !!defaults && (defaults.surface === 'pass' || Object.entries(defaults.types || {}).some(([type, t]) => type !== 'orchestrator' && t && t.worker_surface === 'pass'));

// Where Claude Code reads the user's global instruction file: `CLAUDE.md` in its config directory, which is `CLAUDE_CONFIG_DIR`
// when that is set and `<home>/.claude` otherwise (the probe's case c15 loaded the file from there).
function globalFile({ home, env = {} }) {
  const dir = env.CLAUDE_CONFIG_DIR || `${String(home).replace(/[\\/]+$/, '')}/.claude`;
  return `${String(dir).replace(/\\/g, '/').replace(/\/+$/, '')}/CLAUDE.md`;
}

// A launch whose setting sources are left at Claude Code's default (`settingSources` null: no flag) loads the live global file by
// itself (probe case c15). With `--setting-sources user` it does not (c14), and with the empty value it does not either. Returns the
// `claudeMdExcludes` entries that keep the frozen copy the only one, so the file is not loaded twice (probe case c16).
function globalExcludes({ settingSources = null, file }) {
  return settingSources === null || settingSources === undefined ? [file] : [];
}

module.exports = { MODES, DEFAULT, check, forType, anyPass, globalFile, globalExcludes };
