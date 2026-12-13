'use strict';
// deny-tools.cjs --- what a pass-mode worker's built-in tools are decided by: a per-type deny list (`agents.<type>.deny_tools`) and a
// spawn's `allowed_tools` as a narrowing. Pure: it requires only tool-policy.cjs, so `belay settings` can load it on a read path.
//
// In pass mode a worker has every built-in tool the user's Claude Code lists. A type leaves some out (`--disallowedTools`, with the
// tools that start agents or message sessions), and a spawn may narrow what is left to a list of built-in names (`--tools`). `--tools`
// narrows the built-ins only: the MCP tools and the skills in the init are the same with it and without it (measured: the stub
// server's tool and all 51 skills stayed with `--tools Read,Grep`). The `Skill` and `ToolSearch` tools are built-ins like any other,
// so a narrowing that leaves them out leaves them out.

const TP = require('./tool-policy.cjs'); // pure

const FIELD = 'deny_tools';
// What a type leaves out when the config says nothing. The researcher is denied the built-in tools that run commands or open network
// connections: in a live run it reached the web through Bash with spoofed headers; PowerShell is a second shell, and Monitor runs a
// shell command and opens WebSockets. A user's own MCP tool that runs commands is not named here (this list names built-ins only).
// Every other type denies nothing beyond the agent and messaging tools.
const BUILTIN = Object.freeze({ researcher: Object.freeze(['Bash', 'PowerShell', 'Monitor']) });

// The shape of a built-in tool name. A name that starts with `mcp__` is an MCP tool: not a built-in, so not this module's.
const isName = (t) => typeof t === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(t);

// A deny list as the config states it: an array (it may be empty: deny nothing) of built-in tool names with no repeats.
function checkList(list, label = FIELD) {
  if (!Array.isArray(list)) return { error: `${label} must be an array of built-in tool names` };
  const bad = list.filter((t) => !isName(t));
  if (bad.length) return { error: `${label} names ${bad.map((t) => JSON.stringify(t)).join(', ')}, which is not a built-in tool name (letters and digits only)` };
  if (new Set(list).size !== list.length) return { error: `${label} repeats a tool` };
  return { value: [...list] };
}

// The list for a type and where it came from: the config's, else the built-in one, else none.
function forType(defaults, agentType) {
  const set = defaults && defaults.types && defaults.types[agentType] && defaults.types[agentType][FIELD];
  if (Array.isArray(set)) return [...set];
  return [...(BUILTIN[agentType] || [])];
}

// A stored narrowing (the worker row's `tools`) is a list of built-in names: the shape check, with no fixed vocabulary.
const looseList = (list) => Array.isArray(list) && list.length > 0 && new Set(list).size === list.length && list.every(isName);

const fail = (message, detail) => Object.assign(new Error(message), { code: 'E_ARGS', detail });

// RunManager.spawn's tool decision for a pass-mode worker. Returns { tools, allowedTools }: `tools` the `--tools` list when the spawn
// narrowed (null otherwise: nothing narrowed, and the type's own list is a deny list, never a `--tools`), `allowedTools` the
// --allowedTools list as the locked path has it (null: the launch default), with the web tools the worker has pre-approved (in `auto`
// mode a web tool is otherwise judged per call). Throws E_ARGS before anything is written for a name that is not a built-in tool name,
// one this launch denies, or a list with no built-in tool in it. `mcp__*` names are pre-approval only and never narrow.
function passSurface(defaults, { agent_type = null, allowed_tools = null, defaultAllowed = [] }) {
  const denied = require('./pass-argv.cjs').denied(!!(defaults && defaults.allowSubagents), [...forType(defaults, agent_type), ...require('./exclusions.cjs').forType(defaults, agent_type).tools]); // the type's deny list and the user's excluded tools
  let tools = null;
  if (allowed_tools !== null && allowed_tools !== undefined) {
    if (!Array.isArray(allowed_tools) || allowed_tools.some((t) => typeof t !== 'string')) throw fail('allowed_tools must be an array of strings', { allowed_tools });
    const named = [...new Set(allowed_tools.filter((t) => !t.startsWith('mcp__')))];
    const bad = named.filter((t) => !isName(t));
    if (bad.length) throw fail(`allowed_tools names ${bad.join(', ')}, which is not a built-in tool name`, { allowed_tools, refused: bad });
    const out = named.filter((t) => denied.some((d) => d.toLowerCase() === t.toLowerCase())); // a name that differs from a denied one only by case is refused too
    if (out.length) throw fail(`allowed_tools names ${out.join(', ')}, which this ${agent_type || 'worker'} launch denies (its deny_tools, the exclude list, or the tools that start agents or message sessions); a spawn may narrow, never widen`, { allowed_tools, refused: out, agent_type, denied });
    if (!named.length) throw fail('allowed_tools names no built-in tool; name at least one, or omit allowed_tools for all of them', { allowed_tools, agent_type });
    tools = named;
  }
  const base = allowed_tools || defaultAllowed;
  const web = (tools || TP.forType(defaults, agent_type).tools).filter((t) => TP.WEB_TOOLS.includes(t) && !denied.includes(t));
  const extra = web.filter((t) => !base.includes(t));
  return { tools, allowedTools: extra.length ? [...base, ...extra] : allowed_tools };
}

// The mode, the setting sources (`user`: a reviewer or a worker on a review task) and the whole tool decision of a spawn, in one place.
// Returns { mode, user, tools, allowedTools, passTools }: in pass mode `tools`
// is the type's locked list (tool-policy.cjs, with no narrowing: a pass worker that later launches locked has its type's list, never the
// six by default) and `passTools` the pass narrowing (null when none or locked); see effectiveLocked for what a locked launch of a
// narrowed pass worker gets. Throws E_ARGS before anything is written.
async function spawnSurface(defaults, { substrate, agent_type = null, allowed_tools = null, tools = null, defaultAllowed = [], id = null, readsTree, connectors = null }) {
  const { mode, user } = await require('./pass-argv.cjs').surfaceFor({ defaults, agentType: agent_type, substrate, id, readsTree });
  const CN = require('./connectors.cjs');
  const passConnectors = CN.narrow(connectors, mode === 'pass' ? CN.forType(defaults, agent_type) : []); // a spawn's connectors only narrow; a launch that is not pass (locked, Codex, a stage job) allows none. Refused before anything is written
  const locked = (at) => TP.spawnSurface(defaults, { substrate, agent_type, allowed_tools: at, tools, defaultAllowed });
  if (mode !== 'pass') return { mode, user, ...locked(allowed_tools), passTools: null, passConnectors: null };
  const p = passSurface(defaults, { agent_type, allowed_tools, defaultAllowed });
  const l = locked(null);
  return { mode, user, tools: l.tools, allowedTools: p.allowedTools, passTools: p.tools, passConnectors };
}

// The row's `tools` column for a Claude Code worker. A worker with no pass narrowing and not in pass mode writes what it always did: its
// locked list (an array: the narrowed list or the six). A pass worker, or one that holds a pass narrowing, writes an object
// { locked: <that array>, pass: <the narrowing or null> }, so a reader tells the two apart by Array.isArray and a locked launch never
// reads the narrowing as its list. An adopted record whose mode is not yet known writes back what it read.
function rowTools(w, six) {
  if (w.surfaceMode === undefined && w.rowToolsRaw != null) return w.rowToolsRaw;
  const locked = w.tools || six;
  if (!(w.surfaceMode === 'pass' || w.passTools || Array.isArray(w.passConnectors))) return locked;
  return { locked, pass: w.passTools || null, ...(Array.isArray(w.passConnectors) ? { connectors: w.passConnectors } : {}) }; // `connectors`: the spawn's narrowing of the account connectors, absent when it gave none (an adapter that does not know it launches with connectors off, never wider)
}

// The locked part of a row's column (an array as it always was, or the object's `locked`).
const lockedPart = (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.locked : raw);

// An adopted worker takes its pass narrowing from the object a pass launch wrote (worker.cjs adopt keeps the raw column), in either mode.
function restore(w) {
  const p = w.rowToolsRaw && !Array.isArray(w.rowToolsRaw) ? w.rowToolsRaw.pass : null;
  w.passTools = looseList(p) ? [...p] : null;
  w.passConnectors = require('./connectors.cjs').restore(w.rowToolsRaw); // the connectors narrowing, from the row
}

// The built-in list a LOCKED launch of a worker uses (null: the six, as `w.tools` has it). A worker that carries a pass narrowing and
// launches locked (an adapter whose config is locked for its type adopted it) gets the intersection of the
// narrowing and its type's locked list, never more than either; an empty intersection refuses the launch (E_ARGS), no silent widening.
function effectiveLocked(w) {
  if (w.surfaceMode === 'pass' || !Array.isArray(w.passTools)) return w.tools;
  const base = w.tools || TP.SIX;
  const eff = w.passTools.filter((t) => base.includes(t));
  if (!eff.length) throw fail(`worker ${w.id}: its spawn narrowed its built-in tools to ${w.passTools.join(', ')}, and none of them is in the locked list of its type (${base.join(', ')}); a locked launch is refused`, { worker_id: w.id, narrowing: w.passTools, locked: base });
  return eff;
}

module.exports = { FIELD, BUILTIN, checkList, forType, looseList, passSurface, spawnSurface, rowTools, lockedPart, restore, effectiveLocked };
