'use strict';
// pass-argv.cjs — what `worker_surface: "pass"` changes for a Claude Code worker, in one place. Pure apart from the one
// read of the run's frozen-global record. The mode is never stored where a worker can write it: a spawn, a relaunch and an adoption
// each compute it with surfaceFor from the agent type, the task and the run's agent defaults.
//
// Pass mode gives the worker the user's own Claude Code setup: no `--tools`, no `--setting-sources=`, no `--strict-mcp-config`,
// no plugin-disable block in belay's settings file, and no refusal of an unreadable user settings file. What stays: belay's own
// settings file, its adapter by `--mcp-config` (the last MCP flag), the permission mode, the effort, the model, the instructions
// file, and a denied list for the tools that start other agents or message other sessions (off unless the config allows them).
// Account connectors are off by environment. A reviewer and a worker on a review task also get `--setting-sources user`. Stage jobs and
// Codex stay on today's launch. A type's `deny_tools` (the researcher's command-running tools by default) join the denied list; a spawn's
// narrowing is the one `--tools` (deny-tools.cjs).

const WS = require('./worker-surface.cjs'); // pure

// The tools that start another agent or reach another session, denied to a worker unless `workers.allow_subagents` is true.
// New spawning tools a Claude Code upgrade adds are not here until this list names them; the surface record lists them.
const SUBAGENT_TOOLS = ['Agent', 'Task', 'Workflow', 'SendMessage', 'ListAgents', 'TeamCreate', 'TeamDelete', 'RemoteTrigger', 'CronCreate', 'ScheduleWakeup'];

// Set in the worker's environment in pass mode: no claude.ai account connector loads (an allowlist comes later).
const CONNECTORS_OFF = Object.freeze({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });

// What a pass launch denies: the agent and messaging tools (unless the config allows subagents) and the type's own `deny_tools` (deny-tools.cjs).
const denied = (allowSubagents, typeDenied = []) => [...new Set([...(allowSubagents === true ? [] : SUBAGENT_TOOLS), ...typeDenied])];

// The surface a spawn launches with: { mode, user }. Pass for a Claude Code worker that is not a stage job. `user` is true for a reviewer
// or any worker (a researcher included) on a review task (`readsTree` answers the second,
// asked only when the config says pass): it launches with `--setting-sources user`, so nothing in the tree it judges loads.
async function surfaceFor({ defaults, agentType, substrate, id, readsTree }) {
  if (substrate !== 'claude-code' || require('./job-prefixes.cjs').isJobId(id)) return { mode: 'locked', user: false };
  if (WS.forType(defaults, agentType) !== 'pass') return { mode: 'locked', user: false };
  return { mode: 'pass', user: agentType === 'reviewer' || !!(await readsTree()) };
}
const modeFor = async (a) => (await surfaceFor(a)).mode;

// A relaunch (restart, resume, park-resume, a message to a stopped worker): the mode again, from the worker's CURRENT type and task, so
// a pass coder given a review task relaunches on the user source only. Only a run with a pass setting can differ from a locked launch,
// so any other run answers false without an await. True when the mode or the sources changed (the caller then rewrites the launch files).
function refresh(w, { defaults, core }) {
  if (w.substrate !== 'claude-code' || !(w.surfaceMode === 'pass' || WS.anyPass(defaults))) return false;
  return surfaceFor({ defaults, agentType: w.agentType, substrate: w.substrate, id: w.id, readsTree: () => require('./trusted-instructions.cjs').readsReviewedTree({ core, agentType: w.agentType, taskId: w.taskId }) })
    .then((s) => {
      const C = require('./connectors.cjs'); // the type's CURRENT list and the names known now, against what the files were written with (a config edit, a name an earlier init learned)
      const cn = s.mode === 'pass' ? C.forLaunch({ defaults, type: w.agentType, narrowing: w.passConnectors }) : null;
      const same = JSON.stringify(cn) === JSON.stringify(w.connectors || null);
      if (s.mode === w.surfaceMode && s.user === !!w.surfaceUser && same) return false;
      w.surfaceMode = s.mode; w.surfaceUser = s.user; return true;
    }); // the sources too: a task that becomes or stops being a review changes them
}

// The agent's own folder's CLAUDE.md and CLAUDE.local.md, one entry for each the run froze (rec.parts), when the frozen text is intact
// (the same check copyFrozen makes; otherwise no copy was given and the live file must keep loading). `.claude/CLAUDE.md`, `.claude/rules`
// and nested files are not frozen, so they are not excluded. Absolute entries, as the ancestors' and the global file's are.
function projectExcludes(cwd, dataDir, runId) {
  try {
    const f = require('../core/frozen-instructions-view.cjs').readFrozen(dataDir, runId);
    if (!f || !f.rec.parts.length || !f.rec.sha256) return [];
    const fs = require('node:fs'); const crypto = require('node:crypto');
    const all = fs.readFileSync(f.file);
    if (crypto.createHash('sha256').update(all).digest('hex') !== f.rec.sha256) return [];
    const bases = [require('node:path').resolve(cwd)];
    try { const real = fs.realpathSync.native(bases[0]); if (real !== bases[0]) bases.push(real); } catch { /* the plain entries only */ }
    let at = 0; const out = [];
    for (const p of f.rec.parts) { // the frozen text is the parts in order, two bytes (a blank line) between them
      const text = all.subarray(at, at + p.bytes).toString('utf8'); at += p.bytes + 2;
      if (/(^|\s)@\S/.test(text)) continue; // a file that may import others with `@` is left to Claude Code (belay's copy is not expanded), so it loads as it did
      for (const b of bases) out.push(`${b.replace(/\\/g, '/').replace(/[/]+$/, '')}/${p.name}`);
    }
    return out;
  } catch { return []; }
}

// What a pass launch carries beyond today's: null for a locked one. `excludes` keeps the live global instruction file out of a
// worker that was given the frozen copy (the default setting sources would load it twice).
// `exclude` is what the user leaves out for this agent's type (exclusions.cjs forType): tools join the ONE denied list,
// servers, plugins and instruction files go to belay's settings file, and `user` keeps the whole answer for the record.
// `connectors` is connectors.cjs forLaunch's answer for this agent: the allowed names and the known ones to deny (empty: connectors off).
// `cwd` is the agent's own working folder when it is a project or task folder (null for a home folder, which sits under the project
// folder and already has the project's files excluded as an ancestor's): the live CLAUDE.md and CLAUDE.local.md there are excluded
// when, and only when, the run's frozen copy holds that file and still matches its record (WS.projectExcludes), so the text is given once.
function launchOptions({ mode, user = false, allowSubagents, typeDenied = [], dataDir, runId, exclude = null, connectors = null, cwd = null }) {
  if (mode !== 'pass') return null;
  let g = null;
  try { g = require('../core/frozen-instructions-view.cjs').readGlobal(dataDir, runId); } catch { /* none frozen */ }
  const settingSources = user ? 'user' : null; // a reviewer or a worker on a review task: the `user` source does not load the global file (measured), so nothing is excluded and the frozen copy is the only one
  const excludes = g && g.rec && g.rec.sha256 && g.rec.path ? WS.globalExcludes({ settingSources, file: g.rec.path }) : [];
  const mine = require('./exclusions.cjs').apply(exclude);
  const proj = settingSources === null && cwd ? projectExcludes(cwd, dataDir, runId) : [];
  const user2 = proj.length ? { ...mine, instructions: [...mine.instructions, ...proj], labels: ['project instructions (frozen copy given)', ...mine.labels] } : mine; // the files ride the user's instruction excludes and the label leads the user's own labels
  return { denied: denied(allowSubagents, [...typeDenied, ...mine.denied]), typeDenied, excludes, settingSources, user: user2, connectors: connectors || { allowed: [], denied: [], state: 'unused' } };
}

// belay's settings file for a pass launch: no plugin-disable block unless the user excluded plugins, and the live global file and the
// user's excluded instruction files in claudeMdExcludes.
function settingsFor(settings, pass) {
  if (!pass) return settings;
  const { enabledPlugins, ...rest } = settings; // eslint-disable-line no-unused-vars
  const user = pass.user || { plugins: [], instructions: [], servers: [] };
  if (user.plugins.length) rest.enabledPlugins = Object.fromEntries(user.plugins.map((n) => [n, false]));
  if (user.servers && user.servers.length) rest.deniedMcpServers = user.servers.map((serverName) => ({ serverName })); // the exact name, as `claude mcp list` and the init show it
  const more = [...pass.excludes, ...user.instructions];
  if (more.length) rest.claudeMdExcludes = [...new Set([...(rest.claudeMdExcludes || []), ...more])];
  const cn = pass.connectors && pass.connectors.allowed.length ? require('./connectors.cjs').deniedEntries(pass.connectors.denied) : []; // an allowlist: every known connector outside it is denied by server name (connectors off needs none: the environment switch)
  if (cn.length) rest.deniedMcpServers = [...new Map([...(rest.deniedMcpServers || []), ...cn].map((e) => [e.serverName, e])).values()]; // beside the user's excluded servers, no name twice
  return rest;
}

// The start check of a pass launch: belay's adapter connected with exactly its own tool set (the earlier checks in ready.cjs
// already hold the subscription, the version floor, the permission mode and the adapter's connection), and none of the denied
// tools in the init. Everything else is the surface record's to state. Same evidence shape as surface.cjs checkSurface.
function checkPass(ready, { expectBelay = null, denied: list = [], deniedServers = [], cwd: wantCwd = null, connectors = null } = {}) {
  const tools = ready && ready.tools;
  const strayed = connectors && connectors.allowed.length ? require('./connectors.cjs').outside(ready && ready.mcp_servers, connectors.allowed).refusable : []; // names learned first, for the rest of this process; a connector that needs sign-in or failed is recorded by `record`, not refused
  if (!Array.isArray(tools)) return { ok: false, reason: `the system/init surface is not the one belay allows: tools is not an array (system/init carried ${JSON.stringify(tools)})` };
  const reasons = [];
  const belayTools = tools.filter((t) => String(t).startsWith('mcp__belay__'));
  if (Array.isArray(expectBelay)) {
    const have = new Set(belayTools); const want = new Set(expectBelay);
    const absent = [...want].filter((t) => !have.has(t)); const unexpected = [...have].filter((t) => !want.has(t));
    if (absent.length || unexpected.length) reasons.push(`the mcp__belay__ tools are not the adapter's own listing (missing: ${absent.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`);
  } else if (!belayTools.length) reasons.push('no mcp__belay__* tool is listed (at least one is expected)');
  const present = list.filter((t) => tools.includes(t));
  if (present.length) reasons.push(`tool(s) belay denied for this launch are present: ${present.join(', ')}`);
  const listed = (Array.isArray(ready.mcp_servers) ? ready.mcp_servers : []).map((s) => s && s.name); // a server the user excluded is denied by name in the settings file, so it is absent from the init
  const connected = deniedServers.filter((n) => listed.includes(n));
  if (connected.length) reasons.push(`MCP server(s) the user excluded are present: ${connected.join(', ')}`);
  if (strayed.length) reasons.push(`account connector(s) outside the allowed set are in the init: ${strayed.map((n) => `claude.ai ${n}`).join(', ')} (allowed: ${connectors.allowed.join(', ')}); to deny one, add it to exclude.mcp_servers as "claude.ai <Name>"`);
  if (wantCwd != null && !require('./surface.cjs').sameDir(ready && ready.cwd, wantCwd)) reasons.push(`cwd is ${JSON.stringify(ready && ready.cwd !== undefined ? ready.cwd : null)}, and this launch asked for its home folder ${wantCwd}`); // a home-folder worker must start in its home
  if (reasons.length) return { ok: false, reason: `the system/init surface is not the one belay allows: ${reasons.join('; ')}`, ...(strayed.length && reasons.length === 1 ? { connectorsOnly: true } : {}) }; // connectorsOnly: nothing else is wrong, so a worker's start may be retried once with the names denied (connector-retry.cjs)
  const builtins = tools.filter((t) => !String(t).startsWith('mcp__'));
  const toolsHash = require('node:crypto').createHash('sha256').update([...tools].sort().join('\n')).digest('hex');
  return { ok: true, evidence: { tools_hash: toolsHash, builtins: [...builtins].sort(), belay_tools: belayTools.sort(), plugins: (Array.isArray(ready.plugins) ? ready.plugins : []).map((p) => ({ name: p && p.name, source: p && p.source })) } }; // names only: a plugin's path is under the user folder
}

// The worker row's surface record for a launch: pass mode records the denied list, the setting sources (Claude Code's default, or `user` for a reviewer or a review task) and
// that the live global file was excluded (a label: the path is under the user folder). Locked mode is as before.
function record(w, ready) {
  const SR = require('../core/surface-record.cjs');
  const userSettingsFile = w.userSettingsFile || require('./launch.cjs').userSettingsPath();
  if (w.surfaceMode !== 'pass') return SR.build(ready, { settingSources: [], denied: [], exclusions: [], userSettingsFile }); // locked launch: no setting sources, no denied list, no exclusions
  return SR.build(ready, { settingSources: w.passSources ? [w.passSources] : ['default'], denied: w.deniedTools || [], exclusions: [...(w.passExcludes && w.passExcludes.length ? ['global instructions (frozen copy given)'] : []), ...(w.passUser || [])], userSettingsFile, connectors: w.connectors && { ...require('./connectors.cjs').withPresent(w.connectors, ready && ready.mcp_servers), retried: w.connectorRetriedAt === w.launches } }); // what belay and the user left out; an excluded plugin that the init still lists is recorded, not refused (an excluded tool or server is refused at the start check)
}

module.exports = { SUBAGENT_TOOLS, CONNECTORS_OFF, denied, surfaceFor, modeFor, refresh, launchOptions, settingsFor, checkPass, record };
