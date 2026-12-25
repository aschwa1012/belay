'use strict';
// held-env.cjs — the variables belay holds back from the checks and git hooks it starts. Both run code a worker may have written, in the
// environment of the shell that started belay, so a variable whose NAME looks like a secret is left out unless the user named it in the
// `pass_env` setting. Only names are judged, stored and printed, never a value: a password inside DATABASE_URL still passes.
// The same setting names what the agents get beyond their own short list (src/run/env.cjs). It is one list because a check runs what a worker
// wrote, so a variable the checks have is within a worker's reach whatever the worker's own environment holds.
// Pure at load.

// The command that ran exports the setting here (src/cli/pass-env.cjs), so the owner's checks and every launch read one place. Names, comma-separated.
const PASS_VAR = 'BELAY_PASS_ENV';

// A last word that names a secret, with an optional qualifier after it (OPENAI_KEY_2, SECRET_KEY_BASE, STRIPE_SECRET_TEST). KEY, PASS and PAT
// must be whole words (MONKEY and COMPASS are not secrets); the longer words also count glued on (PGPASSWORD, authToken). Names for
// addresses, ids, files, paths and hosts pass: tests need them and they are rarely secret.
const AFTER = '(?:_(?:BASE|BASE64|B64|PEM|DEV|TEST|STAGING|PROD|PRODUCTION|LIVE|\\d+))?$';
const SECRET = [
  new RegExp(`(?:^|_)(?:KEYS?|PASS|PAT|CREDENTIALS?)${AFTER}`, 'i'),
  new RegExp(`(?:TOKEN|SECRETS?|PASSWORD|PASSWD|PASSPHRASE|APIKEY|ACCESSKEY|SECRETKEY|PRIVATEKEY)${AFTER}`, 'i'),
  /_PWD$/i, // MYSQL_PWD; PWD and OLDPWD are folders
  /_WEBHOOK_URL$/i, // whoever holds the address can post
  /^AWS_ACCESS_KEY_ID$/i, // the AWS tools fail on an id without its secret, where with neither they fall back to a profile
];
const NOT_SECRET = [
  /^GIT_CONFIG_KEY_\d+$/i, // git's own; without it GIT_CONFIG_COUNT is an error
  /(?:^|_)(?:PUBLIC|PUBLISHABLE)_KEY$/i,
  /^(?:NEXT_|NUXT_|EXPO_)?PUBLIC_/i, // copied into the code a browser gets, and a build needs it
];
const looksSecret = (name) => SECRET.some((re) => re.test(name)) && !NOT_SECRET.some((re) => re.test(name));

const NAME = /^(?:[A-Za-z_][A-Za-z0-9_.()-]*|npm_config_\/\/[^\s,=]+)$/i; // npm's name for a registry's token holds the address
// A stored `pass_env` -> { value: [names] } or { error }. The error never repeats an entry: a user who writes NAME=value put a secret there.
function parseNames(v, where = 'pass_env') {
  if (v === undefined || v === null) return { value: [] };
  if (!Array.isArray(v)) return { error: `${where} must be a list of variable names` };
  const at = v.findIndex((n) => typeof n !== 'string' || !NAME.test(n));
  return at >= 0 ? { error: `${where}: entry ${at + 1} is not a variable name; it takes names only, never values` } : { value: [...new Set(v)] };
}

const listOf = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

// What no agent gets even when `pass_env` names it: the variables that decide who pays for Claude Code or Codex or where it connects, and
// Claude Code's own session variables. Checks and hooks do get them. OPENAI_ is Codex's credential only: an MCP server of a Claude Code
// agent may need it.
const neverToAgents = (name, substrate = 'claude-code') => /^(?:ANTHROPIC_|CLAUDE|CODEX_)/i.test(name) || (substrate === 'codex' && /^OPENAI_/i.test(name));
// The names of the run's `pass_env`, as the user wrote them.
const passNames = (env = process.env) => listOf(env && env[PASS_VAR]);
// Those an agent gets, in capitals.
const passedToAgents = (env, substrate) => new Set(passNames(env).filter((n) => !neverToAgents(n, substrate)).map((n) => n.toUpperCase()));

// The names in `env` that are held back. BELAY_ENV_ALLOW names variables the user already gave to every agent, so they pass here too.
function heldNames(env = process.env) {
  const pass = new Set([...listOf(env[PASS_VAR]), ...listOf(env.BELAY_ENV_ALLOW)].map((n) => n.toUpperCase()));
  return Object.keys(env).filter((n) => env[n] && looksSecret(n) && !pass.has(n.toUpperCase())).sort();
}

// `env` itself when nothing is held back, else a copy without the held names.
function withoutHeld(env = process.env, held = heldNames(env)) {
  if (!held.length) return env;
  const out = { ...env };
  for (const n of held) delete out[n];
  return out;
}

const MAX_NAMED = 5;
const some = (names) => (names.length > MAX_NAMED ? `${names.slice(0, MAX_NAMED).join(', ')} and ${names.length - MAX_NAMED} more` : names.join(', '));
// The setting is a whole list, so the command repeats what it already holds.
const command = (names, env = process.env) => `belay settings pass_env ${[...new Set([...listOf(env[PASS_VAR]), ...names])].join(',')}`;
// What naming them opens to the agents: nothing is said of a name that agents never get.
const withCodex = (n) => (neverToAgents(n, 'codex') ? `${n} (not Codex workers)` : n);
function reads(names) {
  const open = names.filter((n) => !neverToAgents(n)), shown = open.map(withCodex);
  const all = open.length === names.length && shown.every((n, i) => n === open[i]);
  return open.length ? ` Every agent can then read ${!all ? some(shown) : names.length > 1 ? 'them' : 'it'}.` : '';
}
const note = (names, what) => `belay held back ${some(names)} from this ${what} (the name looks like a secret). If it is needed, the user runs \`${command(names)}\` and starts the run again.${reads(names)}`;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// How code may write a name the shell holds: as it is and, on Windows, where the letter case of a name does not matter, in capitals.
const spellings = (n) => (process.platform === 'win32' ? [...new Set([n, n.toUpperCase()])] : [n]);
const namedIn = (text, names) => names.filter((n) => new RegExp(`(?<![A-Za-z0-9_])(?:${spellings(n).map(escape).join('|')})(?![A-Za-z0-9_])`).test(String(text || '')));

// The names that a tracked file of the repository around `dir` mentions, documents left out: one read of the tree for all of them. A read
// that passes the time limit answers with what it had found; nothing when git cannot say. Each output line must be the bare name, so the
// user's own grep settings (line numbers, columns, colours) are switched off.
const TREE_MS = 5000;
async function namedInTree(dir, names) {
  if (!names.length) return [];
  const r = await require('./git-safe.cjs').safeGit(['grep', '--no-line-number', '--no-column', '--no-color', '-h', '-o', '-I', '-w', '-F', ...names.flatMap(spellings).flatMap((n) => ['-e', n]), '--', ':/', ':(top,exclude)*.md'], dir, TREE_MS, { tail: 4 * 1024 * 1024 });
  const seen = new Set(String(r.stdout || '').split(/\r?\n/));
  return names.filter((n) => spellings(n).some((s) => seen.has(s)));
}

// A check that ran and failed, with `held_back` added when a held variable may be why: its output names one, or else the project's files
// do. The output itself is left as it is: a skipped test names a variable too, and the real error must stay the last thing read.
async function explain(r, cwd, held) {
  if (!held.length || !r.executable) return r;
  const said = namedIn(`${r.stdout}\n${r.stderr}`, held);
  const names = said.length ? said : await namedInTree(cwd, held);
  return names.length ? { ...r, held_back: note(names, 'check') } : r;
}

module.exports = { PASS_VAR, looksSecret, parseNames, heldNames, withoutHeld, neverToAgents, passNames, passedToAgents, some, command, withCodex, reads, note, namedIn, namedInTree, explain };
