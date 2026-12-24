'use strict';
// pass-orchestrator.cjs — what `worker_surface: "pass"` changes for the HEADLESS orchestrator (`belay run` without --interactive),
// in one place. It reuses pass-argv.cjs for everything the orchestrator shares with a builder worker (no `--tools`, no
// `--setting-sources=`, no `--strict-mcp-config`, no plugin-disable block, the live global file excluded, the narrow start check)
// and differs in three ways: it keeps the tools that start agents and message sessions (no denied list), account connectors are off
// as for a worker, and what its session had is recorded on the run's `orchestrator` block, since it has no worker row.
// The mode is read from the run's agent defaults at every launch; the orchestrator's own `agents.orchestrator.worker_surface`, else
// the top-level value. The interactive orchestrator reads it too (orchestrator-interactive.cjs): its connectors stay on, as the user's own session's are.

const WS = require('./worker-surface.cjs'); // pure
const PA = require('./pass-argv.cjs');

const modeFor = (defaults) => (WS.forType(defaults, 'orchestrator') === 'pass' ? 'pass' : 'locked');

// What a pass launch carries beyond today's, null for a locked one: pass-argv's options with no agent or messaging tools denied, only what the user excluded (the orchestrator
// keeps the agent-starting and messaging tools), and the live global file excluded when the run froze a copy of it.
// The user's exclusions (`agents.orchestrator.exclude` added to `workers.exclude`) apply as a worker's do: tools in the
// denied list; servers, plugins and instruction files in belay's settings file.
// The HEADLESS orchestrator's account connectors are off unless `agents.orchestrator.connectors` names some (connectors.cjs). The interactive
// one (`interactive: true`) is the user's own session: no connector list, no deny, no refusal, whatever that key says.
// `effort`: the headless one runs at the level asked for, as a worker does; the interactive launcher passes none here, so the user's own variable still applies.
function options({ mode, dataDir, runId, defaults = null, interactive = false, effort = null }) {
  if (mode !== 'pass') return null;
  return PA.launchOptions({ mode, effort, allowSubagents: true, dataDir, runId, exclude: require('./exclusions.cjs').forType(defaults, 'orchestrator'), connectors: interactive ? null : require('./connectors.cjs').forLaunch({ defaults, type: 'orchestrator' }) });
}

// A pass orchestrator keeps Claude Code's auto memory and auto dream as the user has them: belay writes neither key, so Claude Code's own
// default and the user's own setting decide, and names no memory folder. A locked orchestrator and every worker keep both keys false
// (surface.cjs hygieneSettings); this only drops them from the settings of a pass launch (`pass` is null for a locked one).
function keepMemory(settings, pass) {
  if (!pass) return settings;
  const { autoMemoryEnabled, autoDreamEnabled, ...rest } = settings; // eslint-disable-line no-unused-vars
  return rest;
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
  return require('../core/surface-record.cjs').build(ready, { memoryAsFlag: true, settingSources: ['default'], denied: pass ? pass.denied : [], exclusions: [...(pass && pass.excludes.length ? ['global instructions (frozen copy given)'] : []), ...(pass ? pass.user.labels : [])], userSettingsFile: require('./launch.cjs').userSettingsPath(), connectors: pass ? require('./connectors.cjs').withPresent(pass.connectors, ready && ready.mcp_servers) : null });
}

function firstCall(state, turn) {
  const r = state.record;
  if (r && r.first_call_tokens == null && turn && turn.first_call_tokens != null) state.record = { ...r, first_call_tokens: turn.first_call_tokens };
}

// What the interactive orchestrator's recording gate is told about this launch (interactive-record.cjs): the setting sources, the denied
// list and what was left out, as a worker's record states them, and belay's own tool listing for the run's levers, which is compared and
// recorded, never enforced. A locked launch has none.
function interactiveRecordLaunch(mode, spec, pass) {
  if (mode !== 'pass') return null;
  return { settingSources: ['default'], denied: pass.denied, exclusions: [...(pass.excludes.length ? ['global instructions (frozen copy given)'] : []), ...pass.user.labels], userSettingsFile: require('./launch.cjs').userSettingsPath(), expectBelay: gateFields(mode, spec, pass).expectBelay };
}

module.exports = { modeFor, options, keepMemory, gateFields, record, firstCall, interactiveRecordLaunch };
