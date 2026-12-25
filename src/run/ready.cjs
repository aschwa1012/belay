'use strict';
// The ADR 0001 §8 ready gate, one function. It is asked once per launch, after the ready event and
// before any `running` row: a worker that cannot reach its own belay MCP server cannot write to the
// store, and what a worker writes is the whole point of a worker. The two substrates offer
// different evidence, so this is the only place that knows the difference.

const L = require('./launch.cjs');
const S = require('./surface.cjs'); // ADR 0024, build step S2: the surface gate.

const WIRE_LOG_POLL_MS = 50;  // how often the Codex adapter log is re-read while waiting for tools/list
const SETTLED_GRACE_MS = 300; // how much longer that log is read after the worker itself has died
const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The oldest Claude Code belay runs on. The Claude 5.6 models, belay's defaults, arrived in this build, so an
// older binary is refused by name here.
const MIN_CLAUDE_CODE_VERSION = '2.1.354';

// Compares the leading dotted numbers of two version strings ('2.1.355', '2.1.354-fake'): -1, 0, 1.
function compareVersions(a, b) {
  const nums = (v) => String(v).split(/[^0-9.]/)[0].split('.').map((n) => Number(n) || 0);
  const x = nums(a); const y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

// The tool names a worker's own adapter lists, from the adapter's listing function with the arguments its launch gave it
// (worker id, notes lever). A caller with no worker id (the orchestrator, whose listing depends on run levers read from the
// store) gets null and keeps the looser check.
function expectedBelayTools(w) {
  if (w && Array.isArray(w.expectBelay)) return w.expectBelay; // a pass orchestrator's own listing (pass-orchestrator.cjs)
  if (!w || typeof w.id !== 'string') return null;
  return require('../mcp/tools.cjs').toolsFor('worker', { workerId: w.id, notes: !!w.notesOn }).map((t) => `mcp__${L.MCP_SERVER_NAME}__${t.name}`);
}

// The whole Claude Code branch of the ready gate, entirely synchronous, in one fixed order: version,
// then `mcp_servers`, then the ADR 0024 surface. Factored out (S2 fix round 3, review 2 should-fix) so
// the orchestrator can call it directly, synchronously, from `handleEvent` — fix round 2's own
// synchronous pre-check called `checkSurface` alone, ahead of this order, so a belay connection failure
// (whose real init lists no `mcp__belay__*` tools either, same as a worker's) was reported as "no
// mcp__belay__* tool is listed" instead of the true cause. `verifyReady` below calls this unchanged, so
// a worker's `spawn`/`restart`/`resume` keep exactly the order and evidence they already had.
function verifyClaudeReady(w, ready) {
  const version = ready && ready.claude_code_version;
  if (version && compareVersions(version, MIN_CLAUDE_CODE_VERSION) < 0) {
    return { ok: false, reason: `the session reported Claude Code ${version} in its system/init, and belay needs ${MIN_CLAUDE_CODE_VERSION} or later; update Claude Code, or set BELAY_CLAUDE_EXE to a newer install` };
  }
  // Belay runs on the subscription only. An init whose apiKeySource is anything but "none" (ANTHROPIC_API_KEY, an auth token, a
  // helper) means the session is billed elsewhere: refuse it, naming the source. An init that carries no apiKeySource at all is
  // refused too: a future Claude Code that renames the field must not silently disarm the gate.
  const keySource = ready && ready.api_key_source;
  if (typeof keySource !== 'string') {
    return { ok: false, reason: 'the system/init event carried no apiKeySource, so belay cannot establish that the session runs on the subscription (apiKeySource "none")' };
  }
  // The user's opt-in (`belay run --allow-api-key`, see env.cjs) lets any named source through. It is a record, never silent: a worker's
  // source goes on its row (noteInit), the run's start says so, and the headless orchestrator's source goes on the run row.
  if (keySource !== 'none' && !require('./env.cjs').apiKeyAllowed()) {
    return { ok: false, reason: `the session reported apiKeySource "${keySource}" in its system/init, and belay runs on the subscription only (apiKeySource "none"); remove it from your Claude Code settings (apiKeyHelper, or a key under env) or your environment, or start the run with --allow-api-key` };
  }
  // The mode the session says it runs in: outside the allowed list, or different from the one asked for other than auto falling
  // back to default, is a mode something outside the launch chose. Refused for a spawn, a restart, a resume and the headless orchestrator, each of which
  // passes the mode it asked for as `w.permissionMode`; a caller that passes none gets the list check only.
  const modeRefusal = require('./permission-modes.cjs').effectiveRefusal((w && w.permissionMode) || null, ready && ready.permission_mode);
  if (modeRefusal) return { ok: false, reason: modeRefusal };
  const servers = ready && ready.mcp_servers;
  if (!Array.isArray(servers)) {
    return { ok: false, reason: `the ${L.MCP_SERVER_NAME} MCP server was not verified at ready: the system/init event carried no mcp_servers list` };
  }
  const seen = servers.map((s) => ({ name: s && s.name, status: s && s.status }));
  const belay = seen.find((s) => s.name === L.MCP_SERVER_NAME);
  if (!belay || belay.status !== 'connected') {
    return { ok: false, reason: `the system/init event listed mcp_servers ${JSON.stringify(seen)}, and belay requires ${L.MCP_SERVER_NAME} there with status connected` };
  }
  // ADR 0024, build step S2: a surface other than the one it allows fails this same gate, for a
  // fresh launch, a restart, a resume and the orchestrator alike (extends the gate; adds no new one).
  // A pass-mode worker keeps only belay's own invariants here (the surface record states the rest): pass-argv.cjs checkPass.
  const surface = w && w.surfaceMode === 'pass' ? require('./pass-argv.cjs').checkPass(ready, { expectBelay: expectedBelayTools(w), denied: w.deniedTools || [], deniedServers: w.deniedServers || [], connectors: w.connectors || null, cwd: require('./home.cjs').isHome(w) ? require('./coder-tree.cjs').cwdOf(w) : null }) : S.checkSurface(ready, { expectBelay: expectedBelayTools(w), permissionPrompt: !!(w && w.permissionPrompt), tools: (w && require('./deny-tools.cjs').effectiveLocked(w)) || null, job: !!(w && require('./job-prefixes.cjs').isJobId(w.id)), cwd: w && require('./home.cjs').isHome(w) ? w.worktree : null });
  if (!surface.ok) return { ok: false, reason: surface.reason, ...(surface.connectorsOnly ? { connectorsOnly: true } : {}) };
  return { ok: true, evidence: { mcp_servers: seen, ...surface.evidence } };
}

async function verifyReady(w, ready, deadline) {
  if (w.substrate === 'claude-code') return verifyClaudeReady(w, ready);
  const logPath = w.adapterLogPath;
  let settledAt = null;
  for (;;) {
    const hit = L.wireLogHasToolsList(logPath, w.adapterLogBytes || 0);
    if (hit.seen) return { ok: true, evidence: { adapter_log: logPath, tools_list_lines: hit.count } };
    // A worker that has died is not going to connect, so the wait ends early rather than burning
    // the whole window — but the adapter is a separate process writing a separate file, so it is
    // given a short grace to finish flushing what it wrote before the worker went. Evidence in
    // the log is evidence; whether the worker is still alive is the next check's question, not
    // this one's.
    if (w.settled && settledAt === null) settledAt = now();
    const spent = settledAt === null ? 0 : now() - settledAt;
    if (now() >= deadline || spent >= SETTLED_GRACE_MS) {
      return {
        ok: false,
        reason: `the worker adapter logged no tools/list to ${logPath} inside the startup window, so nothing establishes that the ${L.MCP_SERVER_NAME} MCP server connected: ${hit.reason || 'no such line in ' + hit.new_bytes + ' bytes'}`,
      };
    }
    await sleep(WIRE_LOG_POLL_MS);
  }
}

// ADR 0021 decisions 3 and 4: the permission mode a Claude Code launch asked for beside the one its
// system/init says it got, and the substrate's version. `auto` falling back to `default` on a
// model without auto mode is reported here (stricter, not looser); any other mismatch never gets this far (verifyClaudeReady). All null when
// the ready event carried no mode (Codex, or an init that omits it), so nothing is claimed.
function initFacts(requested, ready) {
  const effective = (ready && ready.permission_mode) || null;
  return {
    permission_mode_requested: effective ? requested : null,
    permission_mode_effective: effective,
    permission_mode_degraded: effective ? effective !== requested : null,
    claude_code_version: (ready && ready.claude_code_version) || null,
  };
}

module.exports = { verifyReady, verifyClaudeReady, initFacts, compareVersions, MIN_CLAUDE_CODE_VERSION, WIRE_LOG_POLL_MS, SETTLED_GRACE_MS };
