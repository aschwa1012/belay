'use strict';
// shutdown-gate.cjs - once a run manager's shutdown has begun it starts no worker process. `flags.begun` is set by `begin` (the manager's
// `refuseStarts`, which the adapter calls as its own shutdown starts, and its shutdown at its entry, lifecycle.cjs), before anything else
// there runs. Each entry that can start a process (spawn, restart, resume, a Codex
// message's relaunch) asks here before it takes its slot, and the launch chokepoint (bind-launch.cjs) asks again in the tick the process
// would be spawned, so a start already past its entry check cannot launch either. A refusal is E_SHUTDOWN. A refusal at an entry
// changes nothing. A refusal at the launch leaves a resumed worker parked and writes nothing for it; a first launch writes its
// `starting` row dead, as other refused launches do; a restart refused there has already stopped the old process.
// A plan step met by the refusal is not a failure: `skipped` answers it (below), the claim is reopened and the next session retakes the step.

const { fail } = require('./errors.cjs');

const begun = (flags) => !!(flags && flags.begun);

// From now on no worker process is started. Idempotent, and safe before any worker exists.
function begin(flags) { flags.begun = true; }

// Throws E_SHUTDOWN naming what was refused when shutdown has begun; otherwise returns.
function refuse(flags, what, detail) {
  if (!begun(flags)) return;
  fail('E_SHUTDOWN', `${what} was refused: the run manager is shutting down and starts no worker process`, { ...(detail || {}), refused: what });
}

// A plan step's end when a start it made was refused for the shutdown: skipped with the error a claim reopens from (E_NOT_NOW, core/policy-steps.cjs).
// Only the run manager's own start refusal (`detail.refused`, set by `refuse`): the core's E_SHUTDOWN for a write while the owner retires is not one.
const isRefusal = (e) => !!e && e.code === 'E_SHUTDOWN' && !!e.detail && typeof e.detail.refused === 'string';
// The same refusal as the text of a step's recorded error (errText of the thrown refusal).
const REFUSED_TEXT = /^E_SHUTDOWN: .*the run manager is shutting down/;
const skipped = (why) => ({ outcome: 'skipped', error: `E_NOT_NOW: ${why}; the claim is reopened and the step retaken by the next session` });

module.exports = { refuse, begun, begin, isRefusal, skipped, REFUSED_TEXT };
