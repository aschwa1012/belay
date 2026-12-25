'use strict';
// run-merge-end.cjs — `belay run`'s close stops the checks of a merge that still runs (core/merge-cancel.cjs), so that the terminal is
// free when the receipt is printed and the merge's row is written while the store is open. Called once the adapter and the workers are
// closed, so nothing can start another merge, and before run.end, so the task trees are closed on a settled merge.

// -> a promise that resolves once every merge has written its row; it never rejects. `say(line)`: one line for the user when there was one.
function endMerges({ core, say = () => {} }) {
  let r;
  try { r = require('../core/merge-cancel.cjs').endAll(core && core.owner); } catch { return Promise.resolve(); } // the owner's shutdown still bounds its own wait
  if (r.cut) { try { say(`belay: stopped the checks of ${r.cut === 1 ? 'a merge that was' : `${r.cut} merges that were`} still running; what was merged stays on its branch, not fully checked`); } catch { /* a closed terminal changes nothing */ } }
  return r.done;
}

module.exports = { endMerges };
