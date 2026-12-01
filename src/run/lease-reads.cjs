'use strict';
// lease-reads.cjs - how the plan reads a task row's lease. A lease that ran out reads as free unless the core says it is still its running, live
// holder's (`lease.held_through_expiry`, src/core/lease-held.cjs): a host that slept past the lease's length wakes with every lease expired and the
// workers going on, and until the keepalive renews them the plan must not hand work into those turns, start builds past the cap or stop those workers.
// A dead, stopped or paused holder, a released lease and a task given to another worker never carry the field, so the task is moved as before.

const holdsLease = (t) => !!(t && t.lease && (!t.lease.expired || t.lease.held_through_expiry === true));

module.exports = { holdsLease };
