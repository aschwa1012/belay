'use strict';
// run-attention.cjs — what needs a look, for the "needs a look" line at the end of `belay run` and the receipt's `attention` block: the escalations
// and exceptions among the wakes the receipt holds, and the workers whose latest turn ended in an error. The line points at the receipt's wakes and `attention` for the detail.

const QUIET = new Set(['paused', 'pre_close']); // a worker's park (event `paused`, whoever asked for it) and the pre-close check: not counted

// -> the receipt's `attention` block.
function attentionBlock({ wakes, turnErrors }) {
  let escalations = 0; let exceptions = 0;
  const escalated = []; const raised = [];
  for (const w of wakes || []) {
    if (!w) continue;
    const who = w.task_id || w.worker_id || null;
    if (w.exception === 'escalation') { escalations += 1; if (who) escalated.push(who); }
    else if (w.exception && !QUIET.has(w.event)) { exceptions += 1; raised.push(who ? `${w.exception} ${who}` : w.exception); }
  }
  const failed = (turnErrors || []).filter(Boolean);
  return { escalations, exceptions, ...(escalated.length ? { escalated } : {}), ...(raised.length ? { raised } : {}), ...(failed.length ? { turn_errors: failed.length, turn_errored: failed } : {}) };
}

// -> the ids of the run's workers whose latest turn ended in an error (the row's `turn_error`); [] when the read fails.
async function turnErrorWorkers(core, runId) {
  try {
    const { workers } = await core.worker.list({ states: require('../core/schema.cjs').WORKER_STATES });
    return (workers || []).filter((w) => w.run_id === runId && w.turn_error).map((w) => w.task_id || w.id);
  } catch { return []; }
}

// "a, b, c and 2 more": at most three names, so the line stays short.
const named = (ids) => {
  const short = (ids || []).map((x) => (String(x).length > 28 ? `${String(x).slice(0, 25)}...` : String(x)));
  return short.length ? ` (${short.length > 3 ? `${short.slice(0, 3).join(', ')} and ${short.length - 3} more` : short.join(', ')})` : '';
};

function attentionLine(a) {
  if (!a) return null;
  const parts = [];
  if (a.escalations) parts.push(`${a.escalations} escalation${a.escalations === 1 ? '' : 's'}${named(a.escalated)}`);
  if (a.exceptions) parts.push(`${a.exceptions} exception${a.exceptions === 1 ? '' : 's'}${named(a.raised)}`);
  if (a.turn_errors) parts.push(`${a.turn_errors} worker${a.turn_errors === 1 ? '' : 's'} whose last turn failed${named(a.turn_errored)}`);
  if (!parts.length) return null;
  return `needs a look: ${parts.join(', ')}; the detail is in the receipt's wakes and attention`;
}

module.exports = { attentionBlock, attentionLine, turnErrorWorkers };
