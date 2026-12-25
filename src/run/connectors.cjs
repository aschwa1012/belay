'use strict';
// connectors.cjs --- which claude.ai account connectors (mail, chat, calendar, files) a pass-mode agent may have. Off unless the user names
// them: `workers.connectors` is a list of names (the part after "claude.ai ": "Gmail"), `agents.<worker type>.connectors` REPLACES it for
// that type, and a spawn's `connectors` argument can only narrow what the type allows. For the headless orchestrator the one list is
// `agents.orchestrator.connectors` (it never reads `workers.connectors`); absent or [] is none.
//
// Claude Code has no allow-by-name form for connectors, so belay denies every KNOWN connector outside the allowed set by name
// (`deniedMcpServers` in belay's settings file) and the start check refuses a session that still shows one. The known names are the one key
// `claudeAiMcpEverConnected` of Claude Code's state file (nothing else of that file is read here; mcp-env.cjs reads its server definitions for variable names only) plus every
// `claude.ai *` server name an init of this process has shown. The parser is pure; only `known` touches a file and only when called.

const MAX_ENTRIES = 40;
const MAX_TEXT = 80;
const PREFIX = 'claude.ai ';
const FIELD = 'connectors';

// "claude.ai Gmail" reads as "Gmail".
const bare = (s) => String(s).trim().replace(/^claude\.ai\s+/i, '').trim();
const same = (a, b) => bare(a).toLowerCase() === bare(b).toLowerCase();

// `list` is the value under `connectors` (undefined or null: none). Returns { value: [names] } deduplicated, or { error }.
function parse(list, where) {
  if (list === undefined || list === null) return { value: [] };
  if (!Array.isArray(list)) return { error: `${where} must be a list of connector names (the part after "claude.ai ", for example "Gmail")` };
  const out = [];
  for (const e of list) {
    if (typeof e !== 'string' || !bare(e)) return { error: `${where} must hold only non-empty text (got ${JSON.stringify(e)})` };
    const n = bare(e);
    if (n.length > MAX_TEXT) return { error: `${where} entries are at most ${MAX_TEXT} characters` };
    if (/[\u0000-\u001f]/.test(n)) return { error: `${where} entries must be one line of plain text` };
    if (!out.some((x) => same(x, n))) out.push(n);
  }
  if (out.length > MAX_ENTRIES) return { error: `${where} lists more than ${MAX_ENTRIES} entries` };
  return { value: out };
}

// The config's `workers` object.
const fromWorkers = (workers) => (workers && typeof workers === 'object' && !Array.isArray(workers) && workers.connectors !== undefined ? parse(workers.connectors, 'workers.connectors') : { value: [] });

// The names a type allows: the orchestrator reads only its own list; a worker type's own list REPLACES the top level (a type with `[]` has none).
function forType(defaults, type) {
  const own = defaults && defaults.types && defaults.types[type] && defaults.types[type][FIELD];
  if (type === 'orchestrator') return Array.isArray(own) ? [...own] : [];
  if (Array.isArray(own)) return [...own];
  return Array.isArray(defaults && defaults.connectors) ? [...defaults.connectors] : [];
}

// A row's narrowing (null: none given) applied to what the type allows now: the intersection, in the type's spelling.
const effective = (defaults, type, narrowing) => {
  const allowed = forType(defaults, type);
  return Array.isArray(narrowing) ? allowed.filter((a) => narrowing.some((n) => same(a, n))) : allowed;
};

// A spawn's `connectors` argument against what the type allows. Returns the narrowing (null when the argument is absent), or throws
// E_CONNECTOR_NOT_ALLOWED naming the allowed ones. `allowed` is [] for a launch that is locked, Codex or a stage job.
function narrow(arg, allowed) {
  if (arg === undefined || arg === null) return null;
  const c = parse(arg, 'connectors');
  if (c.error) throw Object.assign(new Error(`worker_spawn: ${c.error}`), { code: 'E_ARGS', detail: { field: 'connectors' } });
  const out = c.value.filter((n) => !allowed.some((a) => same(a, n)));
  if (out.length) throw Object.assign(new Error(`worker_spawn: connector(s) ${out.join(', ')} are not allowed for this worker; allowed: ${allowed.length ? allowed.join(', ') : 'none'}. A spawn may narrow the config's list, never widen it`), { code: 'E_CONNECTOR_NOT_ALLOWED', detail: { refused: out, allowed } });
  return allowed.filter((a) => c.value.some((n) => same(a, n)));
}

// The narrowing as the row's `tools` object stores it: a list of names, or null. A stored value of another shape reads as none allowed.
const restore = (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) && 'connectors' in raw ? (Array.isArray(raw.connectors) && raw.connectors.every((s) => typeof s === 'string') ? [...raw.connectors] : []) : null);

// ---- the names belay knows

const seenNames = new Set(); // names an init of this process showed (the bare name, as shown)
const learn = (names) => { for (const n of names) seenNames.add(bare(n)); };
const resetSeen = () => seenNames.clear();
const serverNames = (servers) => (Array.isArray(servers) ? servers.map((s) => s && s.name).filter((n) => typeof n === 'string' && n.startsWith(PREFIX)).map(bare) : []);

// The state file's one key. Claude Code's config folder when CLAUDE_CONFIG_DIR names one, else the home folder. Returns { names, state }
// where state is 'ok', 'missing' or 'unreadable' (recorded, never a refusal). Nothing else of the file is kept.
function readState(env = process.env, home = require('node:os').homedir()) {
  const fs = require('node:fs');
  const file = `${String((env && env.CLAUDE_CONFIG_DIR) || home).replace(/[\\/]+$/, '')}/.claude.json`;
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { return { names: [], state: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  const v = j && j.claudeAiMcpEverConnected;
  const list = Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.keys(v) : []);
  return { names: list.filter((n) => typeof n === 'string').map(bare).filter((n) => n && n.length <= MAX_TEXT).slice(0, 200), state: 'ok' };
}

// What one launch uses: { allowed, denied, state }. `denied` are the known names outside the allowed set; empty when nothing is allowed
// (the environment switch turns every connector off, so no name is needed).
function forLaunch({ defaults, type, narrowing = null, env = process.env, home }) {
  const allowed = effective(defaults, type, narrowing);
  if (!allowed.length) return { allowed: [], denied: [], state: 'unused' };
  const st = readState(env, home);
  const denied = [];
  for (const n of [...st.names, ...seenNames]) if (!allowed.some((a) => same(a, n)) && !denied.some((d) => same(d, n))) denied.push(n);
  return { allowed, denied, state: st.state };
}

// The entries for belay's settings file: server names as Claude Code shows them.
const deniedEntries = (denied) => denied.map((n) => ({ serverName: `${PREFIX}${n}` }));

// A connector that needs a human to sign in, or has failed, has no tools in the init (measured: the receipts list none for them) and
// cannot connect without that person; every other status (connected, or one not seen in the receipts, such as pending) is treated as able to.
const QUIET = ['needs-auth', 'failed'];
const isQuiet = (status) => QUIET.includes(String(status).toLowerCase());

// The start check. Learns every connector the init shows (so a later launch of this process denies it by name), then splits those
// outside the allowed set: `refusable` (a status that can carry tools) refuse the start; `quiet` ones are recorded, never refused.
function outside(servers, allowed) {
  const out = { refusable: [], quiet: [] };
  for (const s of Array.isArray(servers) ? servers : []) {
    if (!s || typeof s.name !== 'string' || !s.name.startsWith(PREFIX)) continue;
    const n = bare(s.name); learn([n]);
    if (allowed.some((a) => same(a, n))) continue;
    (isQuiet(s.status) ? out.quiet : out.refusable).push(n);
  }
  return out;
}

// The launch's connectors block for a record: the allowed and denied names, and the quiet connectors this session listed.
const withPresent = (conn, servers) => (conn ? { ...conn, present_not_connected: conn.allowed.length ? outside(servers, conn.allowed).quiet : [] } : conn);

module.exports = { FIELD, MAX_ENTRIES, PREFIX, parse, fromWorkers, forType, effective, narrow, restore, learn, resetSeen, serverNames, readState, forLaunch, deniedEntries, outside, withPresent };
