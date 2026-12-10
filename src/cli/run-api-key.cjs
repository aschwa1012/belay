'use strict';
// run-api-key.cjs — the user's opt-in to billing a run on an API key. Belay runs on the subscription unless the person who starts the run
// says otherwise, by hand, at that start: `belay run --allow-api-key`, or their own BELAY_ALLOW_API_KEY=1 in the environment `belay run` starts in.
// Never a file: a committed config or a spec (which a model can edit) cannot turn billing on, and is refused by name. Never inherited: a
// process in a worker's environment, or one started under a run that already bills a key, honours neither the flag nor the variable.
// `begin` rewrites the environment it hands to its children: the user's variable is removed, and the internal variable
// (env.cjs ALLOW_API_KEY_ENV) is set only when the opt-in holds, so a stale export from a parent can never leak in.

const E = require('../run/env.cjs');

const FLAG = '--allow-api-key';
const USER_ENV = 'BELAY_ALLOW_API_KEY';
const FILE_REFUSAL = 'allow_api_key cannot be set in a file: start the run with --allow-api-key';
const USAGE = `${FLAG}  bill this run's Claude Code sessions to the API key in your environment (ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN) instead of the subscription; your own ${USER_ENV}=1 in the shell that starts the run does the same. Never from a file`;

// { rest, flag } with the flag removed from the arguments.
function take(argv) {
  const rest = argv.filter((a) => a !== FLAG);
  return { rest, flag: rest.length !== argv.length };
}

// Decides, edits `env`, says it once. { error } when a config names the key; else { on, from, names, ignored? } (the receipt's facts).
function begin(taken, found, { json = false, env = process.env, stderr = process.stderr } = {}) {
  if (found && found.found && found.config && Object.prototype.hasOwnProperty.call(found.config, 'allow_api_key')) return { error: `${FILE_REFUSAL} (named in ${found.path})` };
  const asked = taken.flag ? 'flag' : (env[USER_ENV] === '1' ? 'environment' : null);
  const nested = !!env.BELAY_WORKER_ID || env[E.ALLOW_API_KEY_ENV] === '1';
  delete env[USER_ENV]; delete env[E.ALLOW_API_KEY_ENV];
  if (!asked) return { on: false };
  if (nested) {
    if (!json) stderr.write(`belay: ${asked === 'flag' ? FLAG : USER_ENV} is not honoured here: this process runs inside a belay session, and only a person's own start of a run can allow API-key billing\n`);
    return { on: false, ignored: asked };
  }
  const names = E.API_KEY_NAMES.filter((n) => Object.keys(env).some((k) => k.toUpperCase() === n && env[k]));
  env[E.ALLOW_API_KEY_ENV] = '1';
  const from = asked === 'flag' ? FLAG : USER_ENV;
  if (!json) stderr.write(`belay: API-key billing is allowed for this run (${from}): sessions bill the API key, not the subscription; credential variables present: ${names.length ? names.join(', ') : 'none'}\n`);
  return { on: true, from: asked, names };
}

// Once the run row exists: the opt-in is a fact on it, so `belay status` says it for the whole life of the run. An interactive orchestrator
// has no init to report its source, and the row says that. A failed write is said and the run goes on (the start line already said it).
async function record(core, state, interactive, stderr = process.stderr) {
  if (!state || !state.on) return;
  try { await core.run.setBilling({ allowed: true, from: state.from, names: state.names, ...(interactive ? { orchestrator_reported: false } : {}) }); } catch (e) { stderr.write(`belay: the API-key billing record was not written to the run row: ${(e && e.message) || e}\n`); }
}

// The run row's api_billing as one line for `belay status`.
function statusLine(b) {
  const orch = b.orchestrator_source ? `the orchestrator reported apiKeySource ${b.orchestrator_source}`
    : b.orchestrator_reported === false ? 'the orchestrator is an interactive session and reports no billing source; the key is passed to it'
      : 'the orchestrator has not reported its billing source';
  return `API-key billing is allowed for this run (${b.from === 'flag' ? FLAG : USER_ENV}); credential variables present at the start: ${b.names && b.names.length ? b.names.join(', ') : 'none'}; ${orch}`;
}

module.exports = { take, begin, record, statusLine, FLAG, USER_ENV, FILE_REFUSAL, USAGE };
