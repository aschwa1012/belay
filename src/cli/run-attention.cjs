'use strict';
// run-attention.cjs — what needs a look, for the "needs a look" line at the end of `belay run` and the receipt's `attention` block: the escalations
// and exceptions among the wakes the receipt holds. The line points at the receipt's `wakes` for the detail.

const QUIET = new Set(['paused', 'pre_close']); // a worker's park (event `paused`, whoever asked for it) and the pre-close check: not counted

// -> the receipt's `attention` block.
function attentionBlock({ wakes }) {
  let escalations = 0; let exceptions = 0;
  const escalated = []; const raised = [];
  for (const w of wakes || []) {
    if (!w) continue;
    const who = w.task_id || w.worker_id || null;
    if (w.exception === 'escalation') { escalations += 1; if (who) escalated.push(who); }
    else if (w.exception && !QUIET.has(w.event)) { exceptions += 1; raised.push(who ? `${w.exception} ${who}` : w.exception); }
  }
  return { escalations, exceptions, ...(escalated.length ? { escalated } : {}), ...(raised.length ? { raised } : {}) };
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
  if (!parts.length) return null;
  return `needs a look: ${parts.join(', ')}; they are in the receipt's wakes`;
}

module.exports = { attentionBlock, attentionLine };
