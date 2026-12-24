'use strict';
// surface-record.cjs — what a Claude Code worker's session had, as the worker row's `surface` (JSON, bounded).
// From the session's own system/init (names and counts), what belay passed at launch, and the NAMES of the hook
// events and env keys in the user's settings file. Never a value of any setting or env key. A record, not a check:
// nothing here refuses a launch. Pure apart from one read of the user's settings file; no process.

const fs = require('node:fs');
const crypto = require('node:crypto');

const CAP = { builtin: 40, servers: 30, plugins: 20, skills: 40, agents: 20, events: 20, keys: 40, memory: 5, name: 80, path: 200 };

const strs = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string').map((x) => x.slice(0, CAP.name)) : null);

// `cut` collects the names of the lists that were cut, so one top-level field says which.
function cap(list, n, name, cut) {
  if (list === null) return null; // the init carried no such list
  if (list.length > n) cut.push(name);
  return { n: list.length, names: list.slice(0, n) };
}

// The names of the hook events and env keys of a settings file; [] for each when it is absent or unreadable.
function userSettingsNames(file, cut = []) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const keys = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).map((k) => k.slice(0, CAP.name)) : []);
    const ev = keys(j.hooks); const env = keys(j.env);
    if (ev.length > CAP.events) cut.push('user_settings.hook_events');
    if (env.length > CAP.keys) cut.push('user_settings.env_keys');
    return { hook_events: ev.slice(0, CAP.events), env_keys: env.slice(0, CAP.keys) };
  } catch (e) { return { hook_events: [], env_keys: [], ...(e && e.code === 'ENOENT' ? {} : { unreadable: true }) }; } // a file that is there but cannot be read or parsed is recorded, not refused (pass mode)
}

// `ready` is the parsed ready event (parsers.cjs); `launch` what belay passed: { settingSources, denied, exclusions, userSettingsFile }.
function build(ready, launch) {
  const cut = [];
  const tools = strs(ready && ready.tools) || [];
  const builtin = tools.filter((t) => !t.startsWith('mcp__'));
  if (builtin.length > CAP.builtin) cut.push('tools.builtin');
  const x = (ready && ready.extra) || {};
  const servers = (Array.isArray(ready && ready.mcp_servers) ? ready.mcp_servers : []).filter((s) => s && typeof s.name === 'string').map((s) => ({ name: s.name.slice(0, CAP.name), status: typeof s.status === 'string' ? s.status.slice(0, CAP.name) : null }));
  if (servers.length > CAP.servers) cut.push('servers');
  const plugins = (Array.isArray(ready && ready.plugins) ? ready.plugins : []).map((p) => (p && typeof (p.source || p.name) === 'string' ? (p.source || p.name).slice(0, CAP.name) : null)).filter(Boolean); // names only: a plugin's path is under the user folder
  const mp = ready && ready.memory_paths;
  const mpAll = mp && typeof mp === 'object' ? Object.entries(mp).filter(([, v]) => typeof v === 'string') : null;
  // `memoryAsFlag` (a pass orchestrator, whose auto memory is on): the record says that a memory folder was reported, never where.
  if (!launch.memoryAsFlag && mpAll && (mpAll.length > CAP.memory || mpAll.some(([k, v]) => k.length > CAP.name || v.length > CAP.path))) cut.push('memory_paths');
  const memoryPaths = launch.memoryAsFlag ? (mpAll && mpAll.length ? true : null) : mpAll ? Object.fromEntries(mpAll.slice(0, CAP.memory).map(([k, v]) => [k.slice(0, CAP.name), v.slice(0, CAP.path)])) : null; // as Claude Code reports them
  const record = {
    tools: { n: tools.length, hash: crypto.createHash('sha256').update(JSON.stringify([...tools].sort())).digest('hex').slice(0, 12), builtin: builtin.slice(0, CAP.builtin), mcp: tools.length - builtin.length },
    servers: { n: servers.length, list: servers.slice(0, CAP.servers) },
    plugins: cap(plugins, CAP.plugins, 'plugins', cut),
    skills: cap(strs(x.skills), CAP.skills, 'skills', cut),
    agents: cap(strs(x.agents), CAP.agents, 'agents', cut),
    slash_commands: Array.isArray(x.slash_commands) ? x.slash_commands.length : null,
    memory_paths: memoryPaths,
    messaging_socket: x.messaging === true,
    first_call_tokens: null,
    setting_sources: launch.settingSources,
    denied: launch.denied,
    exclusions: launch.exclusions,
    user_settings: launch.userSettingsFile ? userSettingsNames(launch.userSettingsFile, cut) : { hook_events: [], env_keys: [] },
    caps: `lists cut at ${CAP.builtin} built-in tools, ${CAP.servers} servers, ${CAP.plugins} plugins, ${CAP.skills} skills, ${CAP.agents} agents, ${CAP.events} hook events, ${CAP.keys} env keys, ${CAP.memory} memory paths of ${CAP.path} characters`,
  };
  if (launch.connectors) { // a pass launch: the account connectors it allowed and the known names it denied, names only (state: whether Claude Code's state file could be read for the names)
    const names = (l) => { const a = (l || []).filter((n) => typeof n === 'string').map((n) => n.slice(0, CAP.name)); if (a.length > CAP.servers) cut.push('connectors'); return a.slice(0, CAP.servers); };
    record.connectors = { allowed: names(launch.connectors.allowed), denied: names(launch.connectors.denied), state: launch.connectors.state, present_not_connected: names(launch.connectors.present_not_connected), retried: launch.connectors.retried === true }; // retried: this session is the one retry of a launch that showed a connector outside the set
  }
  if (launch.hooksOff) record.hooks_off = launch.hooksOff; // which settings switch all hooks off for this session, belay's guard with them
  if (cut.length) record.cut = cut;
  return record;
}

// One compact text line for a receipt; '' for a row with no record. A list the init did not carry is left out.
function line(s) {
  if (!s || typeof s !== 'object' || !s.tools) return '';
  const n = (o) => (o && o.n != null ? o.n : null);
  const src = Array.isArray(s.setting_sources) ? (s.setting_sources.length ? s.setting_sources.join('+') : 'none') : '?';
  const part = (v, word) => (v == null ? [] : [`${v} ${word}`]);
  return `surface: ${[`${n(s.tools)} tools (${s.tools.hash})`, ...part(n(s.servers), 'servers'), ...part(n(s.plugins), 'plugins'), ...part(n(s.skills), 'skills'), ...part(n(s.agents), 'agents'), `sources ${src}`, `first call ${s.first_call_tokens == null ? 'not seen' : `${s.first_call_tokens} tokens`}`].join(', ')}`;
}

module.exports = { build, line, userSettingsNames, CAP };
