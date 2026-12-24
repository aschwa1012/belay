'use strict';
// worker-surface.cjs — the `worker_surface` setting ("pass" or "locked"), and where the user's own Claude Code config lies.
// Pure: no fs, no process; the caller gives the home folder and the environment.
//
// `locked` is today's launch. `pass` launches a Claude Code worker on the user's own setup (pass-argv.cjs: a reviewer, and a worker on a review task, read only the user source;
// deny_tools leaves tools out; stage jobs and Codex stay locked), with Claude Code loading the instruction files itself (coder-tree.cjs, pass-orchestrator.cjs).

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

// Can any worker of the run resolve to `pass`? A run in which none can asks nothing more at a launch.
const anyPass = (defaults) => !!defaults && (defaults.surface === 'pass' || Object.entries(defaults.types || {}).some(([type, t]) => type !== 'orchestrator' && t && t.worker_surface === 'pass'));

// Claude Code's config directory, where it reads the user's global instruction file and rules: `CLAUDE_CONFIG_DIR` when that is set and
// `<home>/.claude` otherwise.
function configDir({ home, env = {} }) {
  const dir = env.CLAUDE_CONFIG_DIR || `${String(home).replace(/[\\/]+$/, '')}/.claude`;
  return String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
}

module.exports = { MODES, DEFAULT, check, forType, anyPass, configDir };
