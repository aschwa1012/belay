'use strict';
// interactive-record.cjs - what the interactive orchestrator's session had (pass mode), as the run's `orchestrator.surface_record`.
// The same shape as a worker's surface record (core/surface-record.cjs, whose caps and settings-file reader it reuses), built from the two
// files Claude Code writes: the debug log and the session file. Both formats are undocumented and were read on Claude Code 2.1.321
// only; a line that is absent leaves its field null or empty, never invented. Recorded, never checked: nothing here kills a session.
// Names and counts only: no path (instruction files are a count), no value of a setting. Text in, record out; the one file it reads is the user's settings file, for key names.

const crypto = require('node:crypto');
const SR = require('../core/surface-record.cjs');
const { parseLines } = require('./interactive-session.cjs');
const { contextTokensOf } = require('./parsers.cjs');

const RE_SERVER = /MCP server "([^"]+)":? (Successfully connected|Connection failed|Failed to connect|Connection error|Connection timed out|Connection timeout|No URL configured)/g;
const RE_LEFT_OUT = /Left out MCP server "([^"]+)"/g;
const RE_PLUGIN = /Checking plugin ([^\s:]+):/g;
const RE_SKILLS = /Loaded (\d+) unique skills/g;
const RE_DIR_LOADED = /Loaded (\d+) directory-loaded plugins/g;
const RE_PLUGINS =/Loaded plugins - Enabled: (\d+), Disabled: (\d+), Commands: (\d+), Agents: (\d+)/g;
const RE_INSTR = /Loaded (\d+) CLAUDE\.md\/rules files/;
const STATUS = { 'Successfully connected': 'connected', 'No URL configured': 'not configured' };

// The servers the debug log shows, with the last status each had (a retry line replaces an earlier one).
function servers(t) {
  const seen = new Map();
  for (const m of t.matchAll(RE_SERVER)) seen.set(m[1], STATUS[m[2]] || 'failed');
  for (const m of t.matchAll(RE_LEFT_OUT)) if (!seen.has(m[1])) seen.set(m[1], 'left out');
  return [...seen].map(([name, status]) => ({ name: name.slice(0, SR.CAP.name), status }));
}

// The tool names the session file lists: every `deferred_tools_delta` attachment's added names, less its removed ones.
function toolNames(entries) {
  const have = new Set();
  for (const e of entries) {
    const a = e.attachment;
    if (!a || a.type !== 'deferred_tools_delta') continue;
    for (const n of a.addedNames || []) if (typeof n === 'string') have.add(n);
    for (const n of a.removedNames || []) have.delete(n);
  }
  return [...have];
}

const maxOf = (t, re, i = 1) => { const v = [...t.matchAll(re)].map((m) => Number(m[i])); return v.length ? Math.max(...v) : null; };

// launch: { settingSources, denied, exclusions, userSettingsFile, expectBelay } (what belay passed).
function build({ debugText, sessionText, launch }) {
  const t = String(debugText || '');
  const { entries } = parseLines(sessionText);
  const cut = [];
  const tools = toolNames(entries);
  const builtin = tools.filter((n) => !n.startsWith('mcp__'));
  const srv = servers(t);
  if (srv.length > SR.CAP.servers) cut.push('servers');
  const plugins = [...new Set([...t.matchAll(RE_PLUGIN)].map((m) => m[1]).filter((n) => !n.startsWith('cc-plugin-')))].map((n) => n.slice(0, SR.CAP.name));
  if (plugins.length > SR.CAP.plugins) cut.push('plugins');
  if (builtin.length > SR.CAP.builtin) cut.push('tools.builtin');
  const pl = [...t.matchAll(RE_PLUGINS)].pop();
  const isAuto = (f) => !!f && f.type === 'AutoMem'; // MEMORY.md, listed beside the instruction files when auto memory is on: a flag, not an instruction file
  const lists = entries.filter((e) => e.attachment && e.attachment.type === 'instructions').map((e) => (Array.isArray(e.attachment.files) ? e.attachment.files : []));
  const files = lists.reduce((n, l) => n + l.filter((f) => !isAuto(f)).length, 0);
  const autoDebug = (t.match(/\[AutoMem\]/g) || []).length;
  const memoryOn = lists.some((l) => l.some(isAuto)) || autoDebug > 0;
  const instr = RE_INSTR.exec(t);
  const first = entries.find((e) => e.type === 'assistant' && e.message && e.message.usage);
  const have = new Set(tools.filter((n) => n.startsWith('mcp__belay__')));
  const want = Array.isArray(launch.expectBelay) ? new Set(launch.expectBelay) : null;
  const record = {
    tools: { n: tools.length, hash: crypto.createHash('sha256').update(JSON.stringify([...tools].sort())).digest('hex').slice(0, 12), builtin: builtin.slice(0, SR.CAP.builtin), mcp: tools.length - builtin.length, source: 'deferred_tools_delta' },
    servers: { n: srv.length, list: srv.slice(0, SR.CAP.servers) },
    plugins: { n: plugins.length, names: plugins.slice(0, SR.CAP.plugins) },
    other_directory_plugins: Math.max(0, (maxOf(t, RE_DIR_LOADED) || 0) - 1), // the user's own directory-loaded plugins: the log's count less belay's
    skills: { n: maxOf(t, RE_SKILLS), names: [] }, // a count: the debug log names no skill
    agents: { n: pl ? Number(pl[4]) : null, names: [] },
    slash_commands: pl ? Number(pl[3]) : null,
    instruction_files: files || (instr ? Math.max(0, Number(instr[1]) - autoDebug) : 0), // a count, never a path
    memory_paths: memoryOn ? true : null, // auto memory was on (an AutoMem file in the session file or the debug log's [AutoMem] tag): a flag, never the folder
    messaging_socket: /\[uds-messaging\] Listening/.test(t),
    first_call_tokens: first ? contextTokensOf(first.message.usage) : null,
    setting_sources: launch.settingSources,
    denied: launch.denied,
    exclusions: launch.exclusions,
    belay_tools: want ? { expected: want.size, present: have.size, missing: [...want].filter((n) => !have.has(n)).sort(), unexpected: [...have].filter((n) => !want.has(n)).sort() } : null, // recorded, never a kill
    user_settings: launch.userSettingsFile ? SR.userSettingsNames(launch.userSettingsFile, cut) : { hook_events: [], env_keys: [] },
    caps: `lists cut at ${SR.CAP.builtin} built-in tools, ${SR.CAP.servers} servers, ${SR.CAP.plugins} plugins, ${SR.CAP.events} hook events, ${SR.CAP.keys} env keys`,
  };
  if (cut.length) record.cut = cut;
  return record;
}

module.exports = { build };
