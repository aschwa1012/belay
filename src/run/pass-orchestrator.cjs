'use strict';
// pass-orchestrator.cjs — what `worker_surface: "pass"` changes for the HEADLESS orchestrator (`belay run` without --interactive),
// in one place. It reuses pass-argv.cjs for everything the orchestrator shares with a builder worker (no `--tools`, no
// `--setting-sources=`, no `--strict-mcp-config`, no plugin-disable block, the live global file excluded, the narrow start check)
// and differs in three ways: it keeps the tools that start agents and message sessions (no denied list), account connectors are off
// as for a worker, and what its session had is recorded on the run's `orchestrator` block, since it has no worker row.
// The mode is read from the run's agent defaults at every launch; the orchestrator's own `agents.orchestrator.worker_surface`, else
// the top-level value. The interactive orchestrator never reads it here: it stays locked, and the CLI says so in one line.

const WS = require('./worker-surface.cjs'); // pure
const PA = require('./pass-argv.cjs');

const modeFor = (defaults) => (WS.forType(defaults, 'orchestrator') === 'pass' ? 'pass' : 'locked');

// What a pass launch carries beyond today's, null for a locked one: pass-argv's options with no agent or messaging tools denied, only what the user excluded (the orchestrator
// keeps the agent-starting and messaging tools), and the live global file excluded when the run froze a copy of it.
// The user's exclusions (`agents.orchestrator.exclude` added to `workers.exclude`) apply as a worker's do: tools in the
// denied list; servers, plugins and instruction files in belay's settings file.
// Account connectors are off unless `agents.orchestrator.connectors` names some (connectors.cjs).
function options({ mode, dataDir, runId, defaults = null }) {
  if (mode !== 'pass') return null;
  return PA.launchOptions({ mode, allowSubagents: true, dataDir, runId, exclude: require('./exclusions.cjs').forType(defaults, 'orchestrator'), connectors: require('./connectors.cjs').forLaunch({ defaults, type: 'orchestrator' }) });
}

// The two fields the start check reads off its first argument to take pass-argv's narrow check; nothing for a locked launch.
// A pass launch also names the orchestrator's own listing for this run's levers (notes and the permission prompt, the two that change
// tool names), so a user server called `belay` that shadows the adapter is refused as a worker's is; the adapter reads the same levers.
const gateFields = (mode, { notes = false, permissionPrompt = false } = {}, pass = null) => (mode === 'pass'
  ? { surfaceMode: 'pass', deniedTools: pass ? pass.denied : [], deniedServers: pass ? pass.user.servers : [], connectors: pass ? pass.connectors : null, expectBelay: require('../mcp/tools.cjs').toolsFor('orchestrator', { notes: !!notes, permissions: !!permissionPrompt }).map((t) => `mcp__belay__${t.name}`) }
  : {});

// The surface record of the orchestrator's session (surface-record.cjs, the same record a worker's row carries), or null for a
// locked launch. The first call's input size is written when its first turn ends (firstCall).
function record(mode, ready, pass) {
  if (mode !== 'pass') return null;
  return require('../core/surface-record.cjs').build(ready, { settingSources: ['default'], denied: pass ? pass.denied : [], exclusions: [...(pass && pass.excludes.length ? ['global instructions (frozen copy given)'] : []), ...(pass ? pass.user.labels : [])], userSettingsFile: require('./launch.cjs').userSettingsPath(), connectors: pass ? require('./connectors.cjs').withPresent(pass.connectors, ready && ready.mcp_servers) : null });
}

function firstCall(state, turn) {
  const r = state.record;
  if (r && r.first_call_tokens == null && turn && turn.first_call_tokens != null) state.record = { ...r, first_call_tokens: turn.first_call_tokens };
}

// One line for `belay run --interactive` when the config says pass for the orchestrator: the setting does not reach that session.
function interactiveNote(defaults) {
  return modeFor(defaults) === 'pass' ? "the orchestrator's worker_surface is pass: this interactive orchestrator still launches locked (your settings, plugins and servers are not loaded) and gets your global instructions" : null;
}

module.exports = { modeFor, options, gateFields, record, firstCall, interactiveNote };
