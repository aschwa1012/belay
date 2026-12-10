'use strict';
// run-billing.cjs — run.setBilling: the run's API-key billing, as a fact on the run row (`api_billing`, JSON). Written only by the run process
// (operator role), which knows how the opt-in was given (run-api-key.cjs) and, for a headless orchestrator, what its init reported. Names and
// labels only: `names` are credential variable NAMES found in the environment, `orchestrator_source` is Claude Code's apiKeySource label.
// Calls merge into what is stored; nothing here decides or refuses a launch.

const rows = require('./rows.cjs');
const { err } = require('./errors.cjs');

const NAME = /^[A-Z0-9_]{1,64}$/;
const LABEL = /^[\x20-\x7e]{1,80}$/;

function shape(args) {
  const a = args || {};
  const out = {};
  if (a.allowed !== undefined) { if (a.allowed !== true) throw err('E_ARGS', 'run.setBilling allowed must be true', { field: 'allowed' }); out.allowed = true; }
  if (a.from !== undefined) { if (a.from !== 'flag' && a.from !== 'environment') throw err('E_ARGS', 'run.setBilling from must be "flag" or "environment"', { field: 'from' }); out.from = a.from; }
  if (a.names !== undefined) {
    if (!Array.isArray(a.names) || a.names.length > 8 || !a.names.every((n) => typeof n === 'string' && NAME.test(n))) throw err('E_ARGS', 'run.setBilling names must be up to 8 variable names', { field: 'names' });
    out.names = a.names;
  }
  if (a.orchestrator_reported !== undefined) { if (typeof a.orchestrator_reported !== 'boolean') throw err('E_ARGS', 'run.setBilling orchestrator_reported must be a boolean', { field: 'orchestrator_reported' }); out.orchestrator_reported = a.orchestrator_reported; }
  if (a.orchestrator_source !== undefined) { if (typeof a.orchestrator_source !== 'string' || !LABEL.test(a.orchestrator_source)) throw err('E_ARGS', 'run.setBilling orchestrator_source must be the short apiKeySource label', { field: 'orchestrator_source' }); out.orchestrator_source = a.orchestrator_source; out.orchestrator_reported = true; }
  if (!Object.keys(out).length) throw err('E_ARGS', 'run.setBilling needs a field to record');
  return out;
}

async function setBilling(E, caller, args) {
  const add = shape(args);
  const prev = rows.current(E.store, 'run', caller.run_id);
  if (!prev) throw err('E_NOT_FOUND', `no run row exists for ${caller.run_id}`, { run_id: caller.run_id });
  if (prev.ended_at != null) throw err('E_ARGS', `run ${caller.run_id} has already ended`, { run_id: caller.run_id, ended_at: prev.ended_at });
  const old = prev.api_billing && typeof prev.api_billing === 'object' ? prev.api_billing : {};
  const row = require('./methods-run.cjs').appendRunRow(E, { ...prev, api_billing: { ...old, ...add } }, E.writtenBy(caller));
  E.noteWrite();
  return row;
}

module.exports = { setBilling };
