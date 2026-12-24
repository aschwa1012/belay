'use strict';
// run-paused-line.cjs — the one line a headless `belay run` prints when the run is paused, whatever paused it: that it is paused, why, and
// the command that resumes it. A pause has no end of its own and stops the run's time limit, so a window that says nothing waits for ever.
// `by` is the run row's `paused_by`: `operator:<pid>`, with ` [<reason>]` after it when belay itself paused the run (the budget guard and
// the embedder guard write the reason; run-pause.cjs doPause).

const { argOf, pathArgOf } = require('./shell-arg.cjs'); // what may stand in a command the user pastes
const { SOFT_THRESHOLD } = require('../core/run-budget.cjs');

// `budget` is the run's budget as `status.get` gives it, null for a run that has no limit now, undefined when it is not known.
// A run budget whose limit is no longer reached (raised or removed in the spec before --continue) resumes plainly: budget-guard.cjs.
const isUnderNow = (budget) => budget === null || (!!budget && (budget.state === 'overridden' || budget.spent_usd < SOFT_THRESHOLD * budget.limit_usd));

function pausedLine({ runId, by, dataDir = null, budget }) {
  const folder = dataDir ? pathArgOf(dataDir) : null;
  const line = lineOf(runId, String(by || ''), folder ? ` --data ${folder}` : '', isUnderNow(budget)); // the run was started with --data: the resume needs it too
  return dataDir && !folder ? `${line} (add --data and the data folder the run was started with)` : line;
}

function lineOf(runId, text, data, underNow) {
  const resume = `belay resume ${runId}`;
  const budget = /\[budget \((?:run|task ([^]+)), ([^,]*)\)\]$/.exec(text); // a task id is free text and may hold a comma; the amount never does
  if (budget) {
    const [, task, amount] = budget;
    if (!task && underNow) return `belay: run ${runId} is paused: it reached its budget (${amount}), and the limit it has now is not reached. Resume it: ${resume}${data}`;
    const arg = task ? argOf(task) : null;
    const over = `${resume} --over-budget${data}`;
    const how = task && arg === null ? `with no limit (its id has characters that are not safe in a pasted command, so none is given to raise its own limit): ${over}`
      : `with a higher limit: ${resume} ${task ? `--task-budget ${arg}` : '--budget'} <usd>${data}, or with no limit: ${over}`;
    return `belay: run ${runId} is paused: ${task ? `task ${task.replace(/[^\p{L}\p{N} .,_-]/gu, '?')}` : 'it'} reached its budget (${amount}). Resume it ${how}`;
  }
  const embedder = /\[embedder-failure \((.*)\)\]$/.exec(text);
  if (embedder) return `belay: run ${runId} is paused: the model that searches notes failed (${embedder[1]}). Resume it and load the model again: ${resume}${data}, or go on with keyword search only, which is also saved for later runs: ${resume} --embedder keyword${data}`;
  return `belay: run ${runId} is paused by belay pause (${text || 'unknown'}). Resume it: ${resume}${data}`;
}

// A parked worker of a run started again with --continue that could not be brought back (src/run/carried-pause.cjs).
const leftLine = (workerId, why) => `belay: worker ${workerId} is still parked, and holds the run open: it could not be relaunched after the pause (${why}). Try again: belay resume ${workerId}`;

// A worker that was paused by itself, not by the run's own pause, when the run ended: it stays paused until the user says otherwise, and holds the run open.
function stillPausedLine(workerId, by, dataDir = null) {
  const folder = dataDir ? pathArgOf(dataDir) : null;
  return `belay: worker ${workerId} is still paused from before the run ended (by ${by || 'unknown'}), and holds the run open. Bring it back: belay resume ${workerId}${folder ? ` --data ${folder}` : dataDir ? ' (add --data and the data folder the run was started with)' : ''}`;
}

module.exports = { pausedLine, leftLine, stillPausedLine };
