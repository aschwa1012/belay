'use strict';
// worker-surface.cjs — the `worker_surface` setting ("pass" or "locked") and the two pure facts about the user's global
// instruction file that follow from it. Pure: no fs, no process; the caller gives the home folder and the environment.
//
// `pass` is the default: a setting left out means pass. `locked` is the fixed launch of earlier versions, kept as a value. `pass` launches a Claude Code worker on the user's own setup (pass-argv.cjs: a reviewer, and a worker on a review task, read only the user source;
// deny_tools leaves tools out; stage jobs and Codex stay locked) and gives every pass agent a copy of the user's global instruction file, frozen at run start (run-instructions.cjs).

const MODES = ['pass', 'locked'];
const DEFAULT = require('../core/surface-default.cjs'); // an absent setting means this (pass); the one place it lives
const TYPES = ['coder', 'tester', 'reviewer', 'researcher', 'orchestrator']; // the agent types a setting can name (agent-defaults.cjs AGENT_KEYS)

// Config value -> a mode, or null when it is not one (the caller refuses a file that holds such a value).
const check = (v) => (MODES.includes(v) ? v : null);

// The setting an agent type has in the config, its own `agents.<type>.worker_surface` or else the top-level value; null when neither is set.
function explicit(defaults, type) {
  const own = defaults && defaults.types && defaults.types[type] && defaults.types[type].worker_surface;
  return check(own) || check(defaults && defaults.surface) || null;
}

// The mode an agent type launches with: the setting if there is one, else the default (`pass`; `locked` restores the fixed launch).
// `defaults` is agent-defaults.cjs `fromConfig`'s answer ({ types, surface }); null or empty gives the default.
const forType = (defaults, type) => explicit(defaults, type) || DEFAULT;

// The mode a worker's own row records, or null when it records none: a surface record's setting sources (empty: a locked launch), else a
// tools column that is an array (what every locked launch has always written; a pass launch writes an object). Only the claude-code
// workers a run launched have either. Used so that a run carried on after an upgrade does not move a worker from locked to the new default.
function recorded(w) {
  const s = w && w.surface && w.surface.setting_sources;
  if (Array.isArray(s)) return s.length ? 'pass' : 'locked';
  return w && Array.isArray(w.rowToolsRaw) ? 'locked' : null;
}

// Does any agent of the run resolve to `pass`? Only then does the run read and copy the user's global file at all.
const anyPass = (defaults) => TYPES.some((t) => forType(defaults, t) === 'pass');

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

module.exports = { MODES, DEFAULT, check, explicit, forType, recorded, anyPass, globalFile, globalExcludes };
