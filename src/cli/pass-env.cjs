'use strict';
// pass-env.cjs — the `pass_env` setting on its way from belay.config.json to the agents, checks and git hooks of a run (src/run/env.cjs,
// src/core/held-env.cjs), and the lines `belay run` prints about what they get and will not get.

const H = require('../core/held-env.cjs');

// The config decides, so a value inherited from the shell is replaced. -> an error text, with everything held back, or null.
function exportFrom(found, env = process.env) {
  delete env[H.PASS_VAR];
  const r = H.parseNames(found.config.pass_env, `pass_env in ${found.path}`);
  if (r.error) return r.error;
  if (r.value.length) env[H.PASS_VAR] = r.value.join(',');
  return null;
}

const uniq = (list) => [...new Set(list)];
// "GITHUB_PAT, which your MCP server github reads from the shell"
function readBy(list) {
  const servers = uniq(list.map((s) => s.server));
  return `${H.some(uniq(list.map((s) => s.name)))}, which your MCP server${servers.length > 1 ? 's' : ''} ${H.some(servers)} ${servers.length > 1 ? 'read' : 'reads'} from the shell`;
}

// What the setting lets through, every name of it, since a merged change of the config can have added one: or null when it is empty.
function passedLine(env) {
  const all = H.passNames(env), checksOnly = all.filter((n) => H.neverToAgents(n)), both = all.filter((n) => !H.neverToAgents(n));
  const parts = [both.length && `agents, checks and git hooks have ${both.map(H.withCodex).join(', ')}`, checksOnly.length && `only checks and git hooks have ${checksOnly.join(', ')}`].filter(Boolean);
  return parts.length ? `belay run: by the setting pass_env, ${parts.join('; ')}.` : null;
}

// -> the lines: what pass_env lets through, then what the run is known to use and will not get. A shell full of unrelated keys prints
// nothing. One command names every variable, since the setting is a whole list and a second command would undo the first.
async function startLines({ defaults, dir, ...from }) {
  const checks = await H.namedInTree(dir, H.heldNames());
  const servers = require('../run/mcp-env.cjs').missing({ defaults, dir, ...from });
  const can = servers.filter((s) => !H.neverToAgents(s.name)), never = servers.filter((s) => H.neverToAgents(s.name));
  const names = uniq([...checks, ...can.map((s) => s.name)]);
  return [
    passedLine(from.env || process.env),
    checks.length && `belay run: checks and git hooks run without ${H.some(checks)}: the name looks like a secret, and this project's files mention it.`,
    can.length && `belay run: agents run without ${readBy(can)}. A server can fail to sign in then, and still show as connected.`,
    names.length && `belay run: if that is needed, stop the run, run \`${H.command(names)}\` and start the run again.${H.reads(names)}`,
    never.length && `belay run: agents never get ${readBy(never)}: a name of that kind can change who pays for them, or belongs to a session of Claude Code or Codex. Put the key itself in the server's own \`env\` entry in your user-level Claude Code configuration.`,
  ].filter(Boolean);
}

module.exports = { exportFrom, startLines };
