'use strict';
// close-line.cjs - the line the worker adapter prints when it closes the run manager: how many workers were stopped, the workers the final
// sweep had to end (`swept_workers`, a different word from the temp folders' `swept=`), how long it took, a cut-off verdict drain, and
// what became of the workers' temp folders.

function closeLine(res) {
  const stopped = (res && res.stopped) || [];
  // A verdict drain that was cut off or failed is named here (the review tasks still pending and what became of the receipt), never dropped.
  const vd = res && res.verdict_drain;
  const drainText = vd ? ` verdict_drain=[pending ${(vd.pending || []).join(', ') || 'none'}; receipt ${vd.receipt === 'written' ? 'written' : (vd.receipt && vd.receipt.error) || 'none'}${vd.error ? `; error ${vd.error}` : ''}]` : '';
  const swept = (res && res.swept) || [];
  const sweptText = swept.length ? ` swept_workers=[${swept.map((s) => s.worker_id).join(', ')}]` : '';
  return `shutdown stopped=${stopped.length}${stopped.length ? ` [${stopped.join(', ')}]` : ''}${sweptText} ms=${res && res.ms}${drainText} ${require('./worker-temp.cjs').describe(res && res.worker_temp)}`.trimEnd();
}

module.exports = { closeLine };
