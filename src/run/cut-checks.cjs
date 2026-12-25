'use strict';
// cut-checks.cjs: a stop ends belay's checks of the work its worker had handed back, and belay starts nothing by itself on the work of a worker that was
// stopped. So the one who has to act is told which tasks were not checked: `not_checked` in the receipt of the stop (the answer of worker_stop, and through
// `previous_holder` those of task_cancel, task_assign and worker_spawn; the CLI prints it), and for a stop the operator made, the wake about that stop.
// A stop that `belay task assign` had to make is told by the record of the cut checks (release-eval.cjs moved).

// The stop's receipt, with the tasks whose checks it cut (lifecycle.cjs runOp names them in `cancelled_evaluation`).
function withCut(receipt) {
  const ids = (receipt && receipt.cancelled_evaluation && receipt.cancelled_evaluation.task_ids) || [];
  return ids.length ? { ...receipt, not_checked: { tasks: ids, next: 'the stop cut belay\'s checks of this handed-back work, so no wake brings their result: call task_evaluate for each' } } : receipt;
}

// An operator_stop event takes the ids of `hands`, the worker's hand-backs nothing has checked. One whose checks ended in a failure of their own (`fails`: the run's
// release_failed events) is left out: that record has its own wake, or the plan acts on it. A turn that ends while the stop waits leaves such a record too
// (E_NOT_STARTED). What the wake names is watched no more, so the worker's held turn end (`h`) does not promise a result.
function mark(ev, hands, fails, h, pending) {
  const own = (t) => fails.some((f) => f.task_id === t.id && f.code !== 'E_CANCELLED' && Number(f.written_at) >= Number(t.handoff.at));
  const ids = hands.filter((t) => !own(t)).map((t) => t.id);
  if (!ids.length) return;
  ev.not_checked = ids;
  for (const id of ids) pending.delete(id);
  if (h) h.ids = h.ids.filter((id) => !ids.includes(id));
}

// The end of that wake, at most `room` bytes: whole ids, then "+N" for the rest, else the count.
function tail(ids, room) {
  const n = ids ? ids.length : 0;
  if (!n) return '';
  const s = n === 1 ? '' : 's', end = ` ${n === 1 ? 'was' : 'were'} not checked: call task_evaluate.`;
  for (let k = n; k >= 0; k -= 1) {
    const t = `${k ? ` Its hand-back${s} of ${ids.slice(0, k).join(', ')}${n > k ? ` +${n - k}` : ''}` : ` ${n} hand-back${s}`}${end}`;
    if (Buffer.byteLength(t, 'utf8') <= room) return t;
  }
  return '';
}

// The wakes about stops that `belay task assign` had to make, from the records of the checks they cut (`cut`): one for each worker, naming all its unchecked
// hand-backs, so a record that is written a moment later brings no second one. `handsOf(worker id)`: that worker's hand-backs nothing has checked.
function movedWakes(cut, handsOf, fails, held, pending, max) {
  return [...new Map(cut.map((f) => [f.worker_id, f]))].flatMap(([wid, f]) => {
    const ev = { event: 'evaluated', worker_id: `eval:${f.task_id}`, turn: 0, seq: Number(f.seq) || 0, task_id: f.task_id };
    mark(ev, handsOf(wid), fails, held.get(wid), pending);
    if (!ev.not_checked) return []; // nothing to name: the work has a failure record of its own, which wakes or which the plan acts on
    const said = `belay: worker ${wid} was stopped because the operator moved another task from it.`;
    return { ...ev, text: said + tail(ev.not_checked, max - Buffer.byteLength(said, 'utf8')) };
  });
}

module.exports = { withCut, mark, tail, movedWakes };
