'use strict';
// lease-held.cjs - the one rule for a lease that has run out and is still its holder's. A lease expires passively (nothing sweeps it), and a host
// that slept past its length wakes with every lease expired while the workers go on. Such a lease is still the task's current lease: nobody was
// given the task and no take-control happened. `lease.renew` restates it for its holder (methods-task.cjs) and the plan's readers count it as held
// until that renewal lands (the `held_through_expiry` field of a task's lease in task.list and task.get), so a busy worker is not read as free.
// Pure over rows: the caller reads the lease, the task and the worker and says whether the pid answers.

// The lease is a worker's, unreleased, and its task is still `assigned`. The lease row must be the task's current one (the caller read it so).
const currentlyHeld = (lease, task) => !!lease && lease.released_at == null && lease.holder_role === 'worker' && !!task && task.state === 'assigned';

// The plan's reading, for an EXPIRED lease: held while the holder's row says running, mid-turn or waiting on its own background command
// (`bg_running`, which the run manager sets only while the worker holds a lease, for at most 30 minutes), and its pid answers. A worker between turns
// is written `running` too, but it owes nothing and streams nothing, so nothing would ever renew its lease: it reads free at expiry, as it always did.
// A dead or stopped holder, or a paused, parked or starting one, does not hold it either, so its task is moved as before. The pid is a bare check:
// the creation-time check of task.assign needs a process snapshot (about a second), which a read of the task list must not take.
const heldThroughExpiry = (lease, task, worker, pidIsAlive) => currentlyHeld(lease, task) && !!worker && worker.state === 'running' && (Number(worker.mid_turn) === 1 || Number(worker.bg_running) === 1) && pidIsAlive === true;

module.exports = { currentlyHeld, heldThroughExpiry };
