'use strict';
// worker-surface.cjs — the `worker_surface` setting ("pass" or "locked"), and where the user's own Claude Code config lies.
// Pure: no fs, no process; the caller gives the home folder and the environment.
//
// `pass` is the default: a setting left out means pass. It launches a Claude Code worker on the user's own setup (pass-argv.cjs: a reviewer, and a worker on a review task, read only the user source;
// deny_tools leaves tools out; stage jobs and Codex stay locked), with Claude Code loading the instruction files itself (coder-tree.cjs, pass-orchestrator.cjs).
// `locked` is the fixed launch of earlier versions, kept as a value.

const MODES = ['pass', 'locked'];
const DEFAULT = require('../core/surface-default.cjs'); // an absent setting means this (pass); the one place it lives
const WORKERS = ['coder', 'tester', 'reviewer', 'researcher', null]; // the worker types a setting can name (agent-defaults.cjs WORKER_TYPES), and a worker spawned with no type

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

// Can any worker of the run resolve to `pass`? A run in which none can asks nothing more at a launch.
const anyPass = (defaults) => WORKERS.some((t) => forType(defaults, t) === 'pass');

// Claude Code's config directory, where it reads the user's global instruction file and rules: `CLAUDE_CONFIG_DIR` when that is set and
// `<home>/.claude` otherwise.
function configDir({ home, env = {} }) {
  const dir = env.CLAUDE_CONFIG_DIR || `${String(home).replace(/[\\/]+$/, '')}/.claude`;
  return String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
}

module.exports = { MODES, DEFAULT, check, explicit, forType, recorded, anyPass, configDir };
