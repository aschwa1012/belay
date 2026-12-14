'use strict';
// exclusions.cjs — what the user leaves out of a pass-mode agent: `workers.exclude` in belay.config.json, and `agents.<type>.exclude`
// which ADDS to it. Four lists: `tools` (built-in or MCP tool names), `mcp_servers` (server names), `plugins` (plugin names, as
// `enabledPlugins` keys) and `instructions` (instruction-file paths or globs). Pure: no fs, no process; agent-defaults.cjs and
// settings-keys.cjs require it, so `belay settings` lists the block without loading a run module.
//
// belay adds no exclusion of its own. Nothing here knows an agent type or a mode: pass-argv.cjs applies the result to whatever
// launches in pass mode.

const KINDS = ['tools', 'mcp_servers', 'plugins', 'instructions'];
const MAX_ENTRIES = 40; // per list, so the argv and the surface record stay bounded
const MAX_TEXT = 200; // per entry
const EMPTY = () => ({ tools: [], mcp_servers: [], plugins: [], instructions: [] });

// `block` is the value under `exclude` (undefined or null: nothing). `where` names it in a refusal ("workers.exclude").
// Returns { value } with the four lists (deduplicated, in the order given) or { error }.
function parse(block, where) {
  const value = EMPTY();
  if (block === undefined || block === null) return { value };
  if (typeof block !== 'object' || Array.isArray(block)) return { error: `${where} must be an object with the lists ${KINDS.join(', ')}` };
  for (const [k, list] of Object.entries(block)) {
    if (!KINDS.includes(k)) return { error: `${where}.${k} is not a list (known: ${KINDS.join(', ')})` };
    if (list === null) continue;
    if (!Array.isArray(list)) return { error: `${where}.${k} must be a list of names` };
    const seen = new Set();
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) return { error: `${where}.${k} must hold only non-empty text (got ${JSON.stringify(raw)})` };
      const e = k === 'instructions' ? raw : raw.trim(); // every check below runs on the value that is stored
      if (e.length > MAX_TEXT) return { error: `${where}.${k} entries are at most ${MAX_TEXT} characters` };
      if (/[\u0000-\u001f]/.test(e)) return { error: `${where}.${k} entries must be one line of plain text` };
      if (k === 'tools') { // passed to Claude Code as a flag value
        if (e.includes(',')) return { error: `${where}.${k}: ${JSON.stringify(e)} holds a comma, which separates the names passed to Claude Code` };
        if (/^-|\s/.test(e)) return { error: `${where}.${k}: ${JSON.stringify(e)} must be one name that does not start with "-" or hold spaces (it is passed to Claude Code as a flag value)` };
      }
      if (k === 'tools' || k === 'mcp_servers') { // a server is written to belay's settings file as it is named, so a name with spaces is fine
        if (e.includes('*')) return { error: `${where}.${k}: ${JSON.stringify(e)} holds "*"; patterns are not supported, name each one` };
        if (e === 'belay' || e === 'mcp__belay' || e.startsWith('mcp__belay__')) return { error: `${where}.${k}: ${JSON.stringify(e)} is belay's own adapter, which every agent needs to report to the run` };
      }
      if (k === 'mcp_servers' && e.startsWith('mcp__')) return { error: `${where}.mcp_servers: name the server, not its tool prefix (${JSON.stringify(e)})` };
      const entry = k === 'instructions' ? e.replace(/\\/g, '/') : e;
      if (!seen.has(entry)) { seen.add(entry); value[k].push(entry); }
    }
    if (value[k].length > MAX_ENTRIES) return { error: `${where}.${k} lists more than ${MAX_ENTRIES} entries` };
  }
  return { value };
}

// The top level: the config's `workers` object (whose other key, allow_subagents, agent-defaults.cjs reads).
const fromWorkers = (workers) => (workers && typeof workers === 'object' && !Array.isArray(workers) ? parse(workers.exclude, 'workers.exclude') : { value: EMPTY() });

// The lists for one agent type: the top level, then the type's own added after (union, no repeats).
function forType(defaults, type) {
  const top = (defaults && defaults.exclude) || EMPTY();
  const own = (defaults && defaults.types && defaults.types[type] && defaults.types[type].exclude) || EMPTY();
  const out = EMPTY();
  for (const k of KINDS) out[k] = [...new Set([...(top[k] || []), ...(own[k] || [])])];
  return out;
}

// What a launch does with the lists: `denied` (the tools) joins the `--disallowedTools` list, `servers` become `deniedMcpServers` entries
// in belay's settings file (the server is then never started; `--disallowedTools mcp__<server>` only hid its tools and left it
// connected), `plugins` become `enabledPlugins: false` entries, `instructions` join `claudeMdExcludes`, and `labels` are what the
// surface record states (names only: a path may sit under the user's folder, so an instruction exclusion is a count).
function apply(ex) {
  const e = ex || EMPTY();
  return {
    denied: [...e.tools],
    servers: [...e.mcp_servers],
    plugins: [...e.plugins],
    instructions: [...e.instructions],
    labels: [
      ...e.tools.map((t) => `tool ${t}`),
      ...e.mcp_servers.map((s) => `mcp server ${s}`),
      ...e.plugins.map((p) => `plugin ${p}`),
      ...(e.instructions.length ? [`instructions: ${e.instructions.length} path(s)`] : []),
    ].map((l) => l.slice(0, 80)),
  };
}

// Does this agent's instruction list name `file` (the user's global instruction file) exactly? The entries are stored with forward
// slashes (parse), so the file is compared the same way, with the drive letter upper-cased on both sides (Claude Code takes `c:/` and
// `C:/` alike and the rest as case-sensitive); a glob that happens to cover it is not evaluated here.
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^[a-z]:/, (d) => d.toUpperCase());
const namesFile = (ex, file) => !!file && !!ex && Array.isArray(ex.instructions) && ex.instructions.some((e) => norm(e) === norm(file));

module.exports = { KINDS, MAX_ENTRIES, MAX_TEXT, parse, fromWorkers, forType, apply, namesFile };
