'use strict';
// budget-close.cjs — a finished headless run ends, also when its last turn reaches the budget. When a turn of the orchestrator takes the run past the budget's threshold,
// the budget guard (budget-guard.cjs) asks the idle close first: if that would end the run now and no task is unfinished or waits to land, the run ends; in every other
// case it is paused. From the turn's end until that is decided no wake is written (`defer`), so the orchestrator gets no new turn before the pause; a wake found meanwhile is
// something the run still owes, so it brings the pause, which holds it until the resume.

const PW = require('./policy-wakes.cjs');
const { answeredReview } = require('./stall-quiet.cjs');

// Whether a task of the run is unfinished or waits to land: open, assigned, handed back or halted, or done and not merged as its plan wants. A refuted review whose work has
// been answered since stays handed back for good and does not count. `exceptions`: the plan's exceptions nobody has answered (the policy watcher's).
function owesOf(tasks, runId, exceptions = []) {
  const own = tasks.filter((t) => t.run_id === runId && t.state !== 'cancelled'), byId = new Map(tasks.map((t) => [t.id, t]));
  const halted = new Set(PW.haltedIds(exceptions.filter((e) => !PW.finishedE1(e, byId.get(e.task_id), tasks)), tasks));
  const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
  return own.some((t) => halted.has(t.id) || (t.state !== 'done' ? !answeredReview(t, own) : !isReview(t) && !!(PW.policyOf(t, byId) || {}).integrate && !PW.mergedOk(t)));
}

// `budget`: the guard, or null for a run started without one. `exceptions()`: as above. `getWriteWake()`: the loop's own writeWake (made with this file's `defer`).
function createBudgetClose({ budget, core, runId, state, exceptions, getWriteWake }) {
  const waiting = []; // the wakes found while a turn end was not decided
  const owes = async () => owesOf(((await core.task.list({})) || {}).tasks || [], runId, exceptions());
  if (budget) budget.askAtTurnEnd(owes);
  const flush = () => { for (const ev of waiting.splice(0)) getWriteWake()(ev); };
  return {
    defer(ev) { if (!budget || !budget.undecided()) return false; waiting.push(ev); return true; },
    // Before the pass decides on the idle close: the breach to answer for, or null (the wakes that waited are written).
    async over() { const over = budget ? await budget.overAtTurnEnd() : null; if (!over) flush(); return over; },
    // The idle close found nothing that holds the run: may it end though it is over the threshold?
    async mayEnd() { const left = waiting.length > 0 || await owes().catch(() => true); return !left && state.idle; },
    // The pass did not end the run. `again`: the close only wants one more pass on fresh rows (pre-close-wake.cjs).
    async notEnded(over, again) { if (over && !again) { await over.pause(); flush(); } },
    flush,
  };
}

module.exports = { createBudgetClose, owesOf };
