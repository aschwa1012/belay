'use strict';
// run-attention.cjs — what needs a look, for the "needs a look" line at the end of `belay run` and the receipt's `attention` block: the orchestrator's
// own failure, the unfinished tasks however the run ended, the escalations and exceptions among the wakes the receipt holds, the workers whose latest turn ended in an error, the finished tasks whose work is not on the run's branch (run-unmerged.cjs), and a red integration head at the end of the run. The line points at the receipt's wakes and `attention` for the detail.

const QUIET = new Set(['paused', 'pre_close']); // a worker's park (event `paused`, whoever asked for it) and the pre-close check: not counted

// -> the receipt's `attention` block.
function attentionBlock({ wakes, turnErrors, redHead, unmerged, failedTurn = null, endedEarly = null, left = null, expired = 0 }) {
  let escalations = 0; let exceptions = 0;
  const escalated = []; const raised = [];
  for (const w of wakes || []) {
    if (!w) continue;
    const who = w.task_id || w.worker_id || null;
    if (w.exception === 'escalation') { escalations += 1; if (who) escalated.push(who); }
    else if (w.exception && !QUIET.has(w.event)) { exceptions += 1; raised.push(who ? `${w.exception} ${who}` : w.exception); }
  }
  const failed = (turnErrors || []).filter(Boolean);
  return { ...(failedTurn ? { orchestrator_turn_failed: failedTurn.text } : {}), ...(endedEarly && endedEarly !== 'failed_turn' ? { orchestrator_ended: endedEarly } : {}), ...(endedEarly || (left && (left.unfinished.length || (unmerged && unmerged.named.length) || expired)) ? { left } : {}), ...(expired ? { merges_expired: expired } : {}), escalations, exceptions, ...(escalated.length ? { escalated } : {}), ...(raised.length ? { raised } : {}), ...(failed.length ? { turn_errors: failed.length, turn_errored: failed } : {}), ...(unmerged && unmerged.named.length ? { not_on_run_branch: unmerged.named } : {}), ...(unmerged && (unmerged.unchecked === true || unmerged.unchecked.length) ? { run_branch_unchecked: unmerged.unchecked } : {}), ...(redHead ? { red_head: redHead } : {}) };
}

// -> { integration, task } when the newest merge that moved the run's branch ran its checks and they failed, and nothing green landed after it
// (`task`: the work belay blames, or null); null otherwise, and when the read fails.
async function redHeadOf(core, runId) {
  try {
    const RF = require('../run/policy-rounds.cjs');
    const { tasks } = await core.task.list({});
    const { integrations } = await core.integration.list({ run_id: runId });
    const rf = RF.ctxOf({ runId, tasks, integrations });
    const head = RF.headRow(rf);
    if (head && head.state === 'evaluated' && head.passed === true) { // lifted by hand: a merge that passed without the failed check running again is still red (lifted-halt.cjs)
      const left = require('../run/lifted-halt.cjs').unrerun(integrations, runId);
      return left.length ? { integration: head.id, task: left[0].task ? RF.rootIdOf(rf, left[0].task) : null, lifted: true } : null;
    }
    if (!head || head.state !== 'evaluated' || head.passed !== false) return null;
    return { integration: head.id, task: RF.blamedOf(rf) };
  } catch { return null; }
}

// -> the ids of the run's workers whose latest turn ended in an error (the row's `turn_error`); [] when the read fails.
async function turnErrorWorkers(core, runId) {
  try {
    const { workers } = await core.worker.list({ states: require('../core/schema.cjs').WORKER_STATES });
    return (workers || []).filter((w) => w.run_id === runId && w.turn_error).map((w) => w.task_id || w.id);
  } catch { return []; }
}

// -> the receipt's `attention` block, reading the failed turns, the head and the work left off the run's branch unless the console is closing
// (the work is then `run_branch_unchecked: true`, since silence would read as nothing missing). `landedOn`: the user's landed_on ref, or null.
// `failedTurn`: the headless loop's failed last turn (orchestrator-turn-error.cjs), or null; `endedEarly`: how the orchestrator failed the run (failed_turn, exited, silent), or null.
async function attentionFor({ core, runId, wakes, ce, within, landedOn = null, failedTurn = null, endedEarly = null, expired = 0 }) { // expired: the merges that waited for the user's approval when the run ended
  const closing = !!(ce && ce.hupSeen());
  const turnErrors = closing ? [] : await within(ce, turnErrorWorkers(core, runId), 'the turn-error read', [], () => {}).catch(() => []);
  const redHead = closing ? null : await within(ce, redHeadOf(core, runId), 'the red-head read', null, () => {}).catch(() => null);
  const cut = { named: [], unchecked: true };
  const unmerged = closing ? cut : await within(ce, require('./run-unmerged.cjs').unmergedOf(core, runId, { landedOn }), 'the unmerged-work read', cut, () => {}).catch(() => cut);
  const left = closing ? null : await within(ce, require('./run-continue.cjs').leftOf(core, runId), 'the unfinished-task read', null, () => {}).catch(() => null);
  // Done work without a review is not called unfinished when the orchestrator ended the run by itself: the user may have landed it, or wanted no review. It is
  // when its review was under way, and `not_on_run_branch` names the work that was to be merged.
  if (left && !endedEarly) left.unfinished = left.unfinished.filter((x) => x.why !== 'not reviewed' || (left.in_review.includes(x.task) && !unmerged.named.some((u) => u.task === x.task)));
  return attentionBlock({ wakes, turnErrors, redHead, unmerged, failedTurn, endedEarly, left, expired });
}

// "a, b, c and 2 more": at most `max` names (three), so the line stays short.
const named = (ids, max = 3) => {
  const short = (ids || []).map((x) => (String(x).length > 28 ? `${String(x).slice(0, 25)}...` : String(x)));
  return short.length ? ` (${short.length > max ? `${short.slice(0, max).join(', ')} and ${short.length - max} more` : short.join(', ')})` : '';
};

function attentionLine(a) {
  if (!a) return null;
  const parts = [];
  if (a.orchestrator_turn_failed) parts.push(`the orchestrator's last turn failed ("${a.orchestrator_turn_failed}")`);
  if (a.orchestrator_ended === 'silent' || (a.orchestrator_ended && !a.orchestrator_turn_failed)) parts.push(a.orchestrator_ended === 'silent' ? "the orchestrator's turn went silent" : 'the orchestrator exited on its own');
  const open = a.left ? a.left.unfinished : [];
  if (open.length) parts.push(`${open.length} unfinished task${open.length === 1 ? '' : 's'}${named(open.map((x) => x.task), 10)}`);
  if (a.escalations) parts.push(`${a.escalations} escalation${a.escalations === 1 ? '' : 's'}${named(a.escalated)}`);
  if (a.exceptions) parts.push(`${a.exceptions} exception${a.exceptions === 1 ? '' : 's'}${named(a.raised)}`);
  if (a.turn_errors) parts.push(`${a.turn_errors} worker${a.turn_errors === 1 ? '' : 's'} whose last turn failed${named(a.turn_errored)}`);
  const left = a.not_on_run_branch || [];
  if (left.length) parts.push(`${left.length} finished task${left.length === 1 ? '' : 's'} not on the run's branch${named(left.map((x) => x.task))}`);
  const un = a.run_branch_unchecked;
  if (un) parts.push(un === true ? "not checked: whether all finished work is on the run's branch" : `not checked: whether ${un.length} finished task${un.length === 1 ? ' is' : 's are'} on the run's branch${named(un)}`);
  if (a.red_head) parts.push(`the run ended on a red head${a.red_head.task ? ` (task ${String(a.red_head.task).slice(0, 40)})` : ''}`);
  if (!parts.length) return null;
  return `needs a look: ${parts.join(', ')}; the detail is in the receipt's wakes and attention`;
}

module.exports = { attentionBlock, attentionLine, turnErrorWorkers, redHeadOf, attentionFor };
