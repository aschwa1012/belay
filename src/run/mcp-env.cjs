'use strict';
// mcp-env.cjs — which of the user's MCP servers read a shell variable that belay does not pass to its agents. Claude Code puts a variable in
// for `${NAME}` in a server's definition; when the session has no such variable the server starts with that text as its key, and can still read as
// connected. Only the names in `${...}` leave this file: the definitions can hold keys and are never kept or printed.
// Not seen: a server whose program reads a variable its definition does not name, and one a hook or a managed configuration adds.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WS = require('./worker-surface.cjs'); // pure
const EX = require('./exclusions.cjs'); // pure
const H = require('../core/held-env.cjs'); // pure at load
const { AGENT_KEYS } = require('./agent-defaults.cjs');

const OWN = /^CLAUDE_(?:PLUGIN_ROOT|PLUGIN_DATA|PROJECT_DIR)$/i; // Claude Code sets these for a server itself
const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const obj = (v) => (isObject(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
function readJson(file) {
  try { return obj(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))); } catch { return {}; }
}
const same = (a, b) => { const n = (p) => path.resolve(String(p)).replace(/\\/g, '/').toLowerCase(); return n(a) === n(b); };

// A plugin's servers: its .mcp.json (with or without the `mcpServers` wrapper) and its manifest's own, which may name a file.
function pluginServers(root) {
  const file = readJson(path.join(root, '.mcp.json')), own = readJson(path.join(root, '.claude-plugin', 'plugin.json')).mcpServers;
  const named = typeof own === 'string' ? readJson(path.join(root, own)) : own;
  return { ...obj(file.mcpServers || file), ...obj(isObject(named) && named.mcpServers ? named.mcpServers : named) };
}

// -> [{ server, name }], each variable the shell that started belay holds and a pass-mode agent would not get. `defaults`: the run's agent defaults;
// `dir`: the project folder.
function missing({ defaults, dir, env = process.env, home = os.homedir() }) {
  const types = AGENT_KEYS.filter((t) => WS.forType(defaults, t) === 'pass').map((t) => EX.forType(defaults, t)); // a locked agent loads none of them
  if (!types.length) return [];
  const leftOut = (kind, names) => types.every((ex) => names.some((n) => ex[kind].includes(n))); // by every agent that would load it
  const config = WS.configDir({ home, env });
  const state = readJson(`${env.CLAUDE_CONFIG_DIR || home}/.claude.json`);
  const project = obj((Object.entries(obj(state.projects)).find(([p]) => same(p, dir)) || [])[1]);
  const settings = [`${config}/settings.json`, `${dir}/.claude/settings.json`, `${dir}/.claude/settings.local.json`].map(readJson);
  const servers = [state.mcpServers, project.mcpServers, readJson(`${dir}/.mcp.json`).mcpServers].flatMap((s) => Object.entries(obj(s)));
  const enabled = Object.assign({}, ...settings.map((s) => obj(s.enabledPlugins)));
  for (const [plugin, installs] of Object.entries(obj(readJson(`${config}/plugins/installed_plugins.json`).plugins))) {
    const short = plugin.split('@')[0];
    if (enabled[plugin] !== true || leftOut('plugins', [plugin, short])) continue;
    for (const i of list(installs)) {
      if (!i || typeof i.installPath !== 'string' || (i.projectPath && !same(i.projectPath, dir))) continue;
      for (const [n, def] of Object.entries(pluginServers(i.installPath))) servers.push([`plugin:${short}:${n}`, def]); // the name Claude Code shows it by, and stores when the user turns it off
    }
  }
  const off = new Set([...list(project.disabledMcpServers), ...list(project.disabledMcpjsonServers), ...settings.flatMap((s) => list(s.disabledMcpjsonServers))]);
  const used = [];
  for (const [server, def] of servers) {
    if (off.has(server) || leftOut('mcp_servers', [server])) continue;
    for (const [, name] of JSON.stringify(def).matchAll(REF)) if (!OWN.test(name)) used.push({ server: server.replace(/[\u0000-\u001f\u007f]/g, ' '), name });
  }
  const has = (e) => { const s = new Set(Object.keys(e).filter((n) => e[n]).map((n) => n.toUpperCase())); return (n) => s.has(n.toUpperCase()); };
  const launch = (names) => require('./env.cjs').buildEnv(names ? { ...env, [H.PASS_VAR]: names.join(',') } : env, { cwd: dir });
  let given, could; // what an agent gets now, and what it would get with every one of the names in pass_env: some it never gets, such as OLDPWD
  try { given = has({ ...Object.assign({}, ...settings.map((s) => obj(s.env))), ...launch() }); could = has(launch(used.map((u) => u.name))); } catch { return []; } // a refused BELAY_ENV_ALLOW stops the launch with its own message
  const held = has(env);
  return used.filter((u, i) => held(u.name) && !given(u.name) && (could(u.name) || H.neverToAgents(u.name)) && used.findIndex((o) => o.server === u.server && o.name === u.name) === i);
}

module.exports = { missing };
