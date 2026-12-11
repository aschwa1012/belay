'use strict';
// surface.cjs — build step S2, ADR 0024: a worker sees
// only the tools, instructions and settings belay gives it, on every launch including a resume.
// Everything ADR 0024 adds lives here: the positive tool list, the settings-source restriction, the
// ancestor instruction-file excludes, the hygiene settings block, and the gate that reads a
// system/init and refuses one whose surface differs. Pure: no process, no fs, no network. Invariant 9
// (CLAUDE.md): no read path may import anything beyond node:path, node:crypto
// and tool-policy.cjs (which requires nothing).

const path = require('node:path');
const crypto = require('node:crypto');
const TP = require('./tool-policy.cjs'); // pure, requires nothing: the tools a list may name (ADR 0054)

// ADR 0024 decisions 1 and 2: one positive list, every role, every launch (fresh or resume).
const CLAUDE_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'];
// ADR 0054 amendment 2 (proposed; the operator, 2026-10-27): the orchestrator has the workers' six, Bash included. belay
// enhances an authoritative orchestrator and does not restrict it: the prompt says to prefer belay's tools, and nothing
// refuses the shell (a headless orchestrator's kill-by-name is refused by the PreToolUse hook, and its CLI calls are never
// the operator: ADR 0045 decision 4). Headless launches are held to the list by checkSurface; interactive ones pass it and
// record it as requested (ADR 0037 decision 5: the built-in list cannot be read there). SendMessage and ListAgents let it
// message other Claude sessions; workers do not get them (CLAUDE_TOOLS above).
const ORCHESTRATOR_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'SendMessage', 'ListAgents'];
// ADR 0024 decision 3 as replaced by amendment 1: no settings file is read except belay's own
// `--settings`. ONE argv token, exactly the form the settings-sources probe measured; the two-token form
// with an empty value was never measured. The worktree's CLAUDE.md arrives by instructions.cjs instead.
const SETTING_SOURCES_ARG = '--setting-sources=';

const fwd = (p) => String(p).replace(/\\/g, '/');

// Strict ancestors of an absolute, forward-slashed path, root-inclusive, nearest first. Works on a
// drive-rooted path ('C:/a/b') and a posix one ('/a/b') alike, without relying on path.dirname's own
// platform behaviour (which would treat a posix-shaped string as win32 on this host). The root keeps
// exactly one trailing slash internally so a caller can strip it once, uniformly (ancestorExcludes).
function ancestorsOf(resolved) {
  const isDrive = /^[A-Za-z]:\//.test(resolved);
  const rootLen = isDrive ? 3 : 1; // 'C:/'.length === 3, '/'.length === 1
  const root = resolved.slice(0, rootLen);
  const out = [];
  let cur = resolved;
  for (;;) {
    const trimmed = cur.length > rootLen && cur.endsWith('/') ? cur.slice(0, -1) : cur;
    const idx = trimmed.lastIndexOf('/');
    if (idx < rootLen - 1) break; // nothing left above the root
    const parent = idx === rootLen - 1 ? root : trimmed.slice(0, idx);
    out.push(parent);
    if (parent === root) break;
    cur = parent;
  }
  return out;
}

// ADR 0024 decision 4: every ancestor of the worktree, root-inclusive, cwd-exclusive, gets its own
// instruction files excluded — never the cwd's own copy, which the worker is meant to keep reading.
function ancestorExcludes(cwd) {
  const resolved = fwd(path.resolve(cwd));
  const out = [];
  for (const a of ancestorsOf(resolved)) {
    // The root already carries exactly one trailing slash ('C:/', '/'); every other ancestor has
    // none. Stripping it uniformly before appending is what keeps 'C:/CLAUDE.md' from becoming
    // 'C://CLAUDE.md'.
    const base = a.endsWith('/') ? a.slice(0, -1) : a;
    out.push(`${base}/CLAUDE.md`, `${base}/CLAUDE.local.md`, `${base}/.claude/CLAUDE.md`, `${base}/.claude/rules/**`);
  }
  return out;
}

// ADR 0024 decisions 4 and 5, one settings-file block.
// Off is what every worker gets: Claude Code's own auto-memory and auto-dream are disabled.
function hygieneSettings(cwd, { extraDirs = null } = {}) {
  // ADR 0089 piece 1: a worker in its home folder is given the trees' folder; each tree's own instruction files and every ancestor's are excluded too (the tree's CLAUDE.md arrives as the spawn-time copy). None given: byte-identical to before.
  const own = (d) => { const b = fwd(path.resolve(d)).replace(/[/]+$/, ''); return [`${b}/CLAUDE.md`, `${b}/CLAUDE.local.md`, `${b}/.claude/CLAUDE.md`, `${b}/.claude/rules/**`]; };
  const kids = (d) => { const b = fwd(path.resolve(d)).replace(/[/]+$/, ''); return [`${b}/*/CLAUDE.md`, `${b}/*/CLAUDE.local.md`, `${b}/*/.claude/CLAUDE.md`, `${b}/*/.claude/rules/**`]; }; // the sibling trees under an added folder (a glob entry `<dir>/*`)
  const more = Array.isArray(extraDirs) ? extraDirs.flatMap((d) => (/[/][*]$/.test(fwd(d)) ? kids(fwd(d).slice(0, -2)) : [...own(d), ...ancestorExcludes(d)])) : [];
  const off = { claudeMdExcludes: [...new Set([...ancestorExcludes(cwd), ...more])], autoMemoryEnabled: false, autoDreamEnabled: false }; // key order is part of the file: off is byte-identical to before the lever
  return off;
}

// Two paths name the same folder: separators, case and a trailing slash do not matter (Windows).
const sameDir = (a, b) => {
  const n = (p) => fwd(p).replace(/\/+$/, '').toLowerCase();
  return typeof a === 'string' && typeof b === 'string' && a !== '' && n(a) === n(b);
};

// ADR 0024 decisions 1 and 3: a launch may narrow the built-in list (a read-only job narrows it), never widen it past
// the six; ADR 0054 decision 4 admits WebFetch and WebSearch beside them, for an agent type whose list names them.
// Returns null for exactly the six, or the list; anything else is refused before any file or row exists.
function narrowTools(tools) {
  if (tools == null) return null;
  const ok = Array.isArray(tools) && tools.length > 0 && new Set(tools).size === tools.length && tools.every((t) => TP.POLICY_TOOLS.includes(t));
  if (!ok) throw Object.assign(new Error(`tools must be a non-empty subset of ${TP.POLICY_TOOLS.join(', ')} with no repeats`), { code: 'E_ARGS', detail: { tools } });
  return tools.length === CLAUDE_TOOLS.length && CLAUDE_TOOLS.every((t) => tools.includes(t)) ? null : [...tools];
}

// ADR 0024 decision 6: the ready event reports the surface the worker actually got; a wrong surface
// is a failed launch. Reads only `tools`, `plugins` and `memory_paths` off the ready event the parser
// already built (parsers.cjs), never the raw system/init line.
// `tools`: the narrowed built-in list this launch was given (launch.cjs narrowTools), checked exactly as the full
// list is; null for the full list.
// `job`: the worker carries a reserved job id prefix (src/core/job-ids.cjs). Its adapter lists no belay tool by design, so the gate
// expects none (ADR 0024 decision 6, amendment 2); the built-in check is unchanged and exact.
// `expectBelay`: the exact `mcp__belay__*` names the adapter lists for this worker (ready.cjs takes them from the adapter's
// own listing); null keeps the older "at least one" rule, which the orchestrator's launch still uses.
function checkSurface(ready, { permissionPrompt = false, tools: wanted = null, job = false, cwd: wantCwd = null, expectBelay = null } = {}) {
  const tools = ready && ready.tools;
  if (!Array.isArray(tools)) {
    return {
      ok: false,
      reason: `the system/init surface is not the one belay allows: tools is not an array (system/init carried ${JSON.stringify(tools)})`,
    };
  }

  const reasons = [];
  const builtins = tools.filter((t) => !String(t).startsWith('mcp__'));
  const mcpTools = tools.filter((t) => String(t).startsWith('mcp__'));

  const want = wanted || CLAUDE_TOOLS;
  const wantSet = new Set(want);
  const gotSet = new Set(builtins);
  const extra = builtins.filter((t) => !wantSet.has(t));
  const missing = want.filter((t) => !gotSet.has(t));
  if (extra.length) reasons.push(`extra built-in tool(s) beyond the allowed list: ${extra.join(', ')}`);
  if (missing.length) reasons.push(`missing built-in tool(s) from the allowed list: ${missing.join(', ')}`);

  const foreign = mcpTools.filter((t) => !t.startsWith('mcp__belay__'));
  if (foreign.length) reasons.push(`mcp tool(s) not under mcp__belay__: ${foreign.join(', ')}`);

  // A worker's belay tools must equal its adapter's own listing (expectBelay); a caller without one (the orchestrator) keeps
  // "at least one".
  const belayTools = mcpTools.filter((t) => t.startsWith('mcp__belay__'));
  if (job) {
    if (belayTools.length) reasons.push(`a job worker lists no belay tool, and this one lists: ${belayTools.join(', ')}`);
  } else if (Array.isArray(expectBelay)) {
    // The adapter's own listing for this worker, compared as sets: a second server named belay that replaced the adapter
    // shows other names, or fewer, and is refused whichever way it differs.
    const have = new Set(belayTools);
    const want = new Set(expectBelay);
    const absent = [...want].filter((t) => !have.has(t));
    const unexpected = [...have].filter((t) => !want.has(t));
    if (absent.length || unexpected.length) {
      reasons.push(`the mcp__belay__ tools are not the adapter's own listing (missing: ${absent.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`);
    }
  } else if (belayTools.length === 0) reasons.push('no mcp__belay__* tool is listed (at least one is expected)');

  if (permissionPrompt && mcpTools.includes('mcp__belay__permit')) {
    reasons.push('mcp__belay__permit is listed even though a permission-prompt tool was configured for this launch');
  }

  // F1/F2 (should-fix 1 and 2): plugins must be an array, and only ever refused, never thrown on — a
  // blind .filter over an object or a string (review 1 finding 1) left verifyReady rejecting instead
  // of refusing, and the orchestrator's un-caught .then an unhandled rejection. Absent, null or any
  // other non-array shape is refused by naming its own shape.
  const pluginsField = ready && ready.plugins;
  let plugins = [];
  if (!Array.isArray(pluginsField)) {
    reasons.push(`plugins is not an array (system/init carried ${JSON.stringify(pluginsField)})`);
  } else {
    plugins = pluginsField;
    const badPlugins = plugins.filter((p) => !(p && String(p.source).endsWith('@builtin')));
    if (badPlugins.length) {
      reasons.push(`non-builtin plugin(s): ${badPlugins.map((p) => (p && p.source) || JSON.stringify(p)).join(', ')}`);
    }
  }

  // F2: decision 6 expects no memory_paths at all — any value that is not null or undefined is
  // refused, not only a truthy `.auto` (review 1 finding 2: {project:...}, a string, an array and
  // {auto:''} all passed the looser check).
  const memoryPaths = ready && ready.memory_paths;
  if (memoryPaths !== null && memoryPaths !== undefined) {
    if (memoryPaths && typeof memoryPaths === 'object' && 'auto' in memoryPaths) {
      reasons.push(`memory_paths.auto is set: ${memoryPaths.auto}`);
    } else {
      reasons.push(`memory_paths is present, and none is expected: ${JSON.stringify(memoryPaths)}`);
    }
  }

  // ADR 0089 piece 1: a worker launched in its home folder must report that folder as its cwd; a session that started anywhere else is refused.
  if (wantCwd != null && !sameDir(ready && ready.cwd, wantCwd)) reasons.push(`cwd is ${JSON.stringify(ready && ready.cwd !== undefined ? ready.cwd : null)}, and this launch asked for its home folder ${wantCwd}`);

  if (reasons.length) {
    return { ok: false, reason: `the system/init surface is not the one belay allows: ${reasons.join('; ')}` };
  }

  const toolsHash = crypto.createHash('sha256').update([...tools].sort().join('\n')).digest('hex');
  return {
    ok: true,
    evidence: {
      tools_hash: toolsHash,
      builtins: [...builtins].sort(),
      belay_tools: belayTools.sort(),
      plugins,
    },
  };
}

// F4 (S2 review 1, should-fix 4): the fields spawn, restart, resume and the orchestrator report as
// `surface`, picked from checkSurface's own evidence — never `mcp_servers`, which is ready.cjs's own
// concern, never stored alongside it. `null` when there is no evidence yet (a launch that never
// reached this gate, or a Codex worker, whose verifyReady branch returns none of these fields).
function surfaceFields(evidence) {
  if (!evidence) return null;
  const { tools_hash, builtins, belay_tools, plugins } = evidence;
  if (tools_hash === undefined && builtins === undefined && belay_tools === undefined && plugins === undefined) return null;
  return { tools_hash: tools_hash ?? null, builtins: builtins ?? null, belay_tools: belay_tools ?? null, plugins: plugins ?? null };
}

// Plugins Claude Code ships built in (keyed `<name>@builtin`) that are on unless a settings file says false. The settings file belay
// writes switches each of these off, so a locked session never loads their servers or skills. Claude Code 2.1.337 added
// `claude-platform` (an HTTP MCP server and a skill), offered in interactive sessions only.
const BUILTIN_PLUGINS_OFF = ['claude-platform@builtin'];

module.exports = { BUILTIN_PLUGINS_OFF, sameDir, CLAUDE_TOOLS, ORCHESTRATOR_TOOLS, narrowTools, SETTING_SOURCES_ARG, ancestorExcludes, hygieneSettings, checkSurface, surfaceFields };
