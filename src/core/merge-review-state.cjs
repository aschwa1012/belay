'use strict';
// merge-review-state.cjs: where each task's review stood at the moment of a merge, written on that task's entry in the integration row's
// `merged[]` as `review_at_merge: { state, review_id }`. The words are the task view's own (task-derived.cjs, which reads review-state.cjs: never a
// second definition): `state` is `holds`, `refuted` or `pending`, or null for work no review has named; `review_id` is the review that decides, else
// null; `unreviewed_fix` is added when the earlier hold does not cover a fix no review has seen. The view is derived from current rows, so a review
// answered after the merge changes what a reader sees; this is the fact as it was. A merge accepts and refuses exactly what it did before: this only
// reads, and a read that fails records nothing (the entry has no field, as a row written before this existed).

const TD = require('./task-derived.cjs');

// -> a function from a task id to the record to write on its merged entry, or undefined (a task with no row, or a read that failed).
function reader(E) {
  try {
    const ctx = TD.context(E);
    const byId = new Map(ctx.all.map((t) => [t.id, t]));
    return (id) => {
      try {
        const t = byId.get(id);
        if (!t) return undefined;
        const r = TD.of(t, ctx).review;
        return { state: r ? r.state : null, review_id: r ? r.review_id : null, ...(r && r.unreviewed_fix ? { unreviewed_fix: r.unreviewed_fix } : {}) };
      } catch (e) { return undefined; }
    };
  } catch (e) { return () => undefined; }
}

// The `merged[]` entry with the record added when there is one.
const withReview = (entry, record) => (record === undefined ? entry : { ...entry, review_at_merge: record });

// One task's record, read now: called just before that task's own merge, so a review answered while the earlier tasks of the call merged is seen.
// Only an entry this call landed carries it (`by_this_call`); work already on the branch keeps the record of the call that landed it.
const at = (E, id) => reader(E)(id);

module.exports = { reader, withReview, at };
