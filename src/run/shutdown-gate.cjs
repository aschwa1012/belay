'use strict';
// shutdown-gate.cjs - once a run manager's shutdown has begun it starts no worker process. `flags.begun` is set at the entry of
// shutdown (lifecycle.cjs), before anything else there runs. Each entry that can start a process (spawn, restart, resume, a Codex
// message's relaunch) asks here before it takes its slot, and the launch chokepoint (bind-launch.cjs) asks again in the tick the process
// would be spawned, so a start already past its entry check cannot launch either. A refusal is E_SHUTDOWN. A refusal at an entry
// changes nothing. A refusal at the launch leaves a resumed worker parked and writes nothing for it; a first launch writes its
// `starting` row dead, as other refused launches do; a restart refused there has already stopped the old process.

const { fail } = require('./errors.cjs');

const begun = (flags) => !!(flags && flags.begun);

// Throws E_SHUTDOWN naming what was refused when shutdown has begun; otherwise returns.
function refuse(flags, what, detail) {
  if (!begun(flags)) return;
  fail('E_SHUTDOWN', `${what} was refused: the run manager is shutting down and starts no worker process`, { ...(detail || {}), refused: what });
}

module.exports = { refuse, begun };
