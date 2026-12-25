'use strict';
// unchecked-reader.cjs — a read that reaches a bound owner with no key and no operator check is served as a worker no run owns (owner-admit.cjs). That is
// ordinarily the user's own `belay tasks` or the panel, so such a reader is shown the plan, which a worker's belay tools (a keyed caller) are not. The mark
// is a symbol: only belay's own code in the owner's process can set it, and no request can carry one, since a request is JSON. It is no barrier: a read
// command a worker runs in its shell sends no key either, cannot be told from the user's, and shows the plan too.

const UNCHECKED = Symbol('belay unchecked reader');

const mark = (caller) => { caller[UNCHECKED] = true; return caller; };
const isUnchecked = (caller) => !!caller && caller[UNCHECKED] === true;
// A worker's own adapter: what belongs to the plan is withheld from it.
const isRunWorker = (caller) => !!caller && caller.role === 'worker' && !isUnchecked(caller);

module.exports = { mark, isUnchecked, isRunWorker };
