'use strict';
// run-paused-line.cjs — the one line a headless `belay run` prints when the run is paused, whatever paused it: that it is paused, why, and
// the command that resumes it. A pause has no end of its own and stops the run's time limit, so a window that says nothing waits for ever.
// `by` is the run row's `paused_by`: `operator:<pid>`, with ` [<reason>]` after it when belay itself paused the run (the budget guard and
// the embedder guard write the reason; run-pause.cjs doPause).

const { argOf, pathArgOf } = require('./shell-arg.cjs'); // what may stand in a command the user pastes

function pausedLine({ runId, by, dataDir = null }) {
  const folder = dataDir ? pathArgOf(dataDir) : null;
  const line = lineOf(runId, String(by || ''), folder ? ` --data ${folder}` : ''); // the run was started with --data: the resume needs it too
  return dataDir && !folder ? `${line} (add --data and the data folder the run was started with)` : line;
}

function lineOf(runId, text, data) {
  const resume = `belay resume ${runId}`;
  const budget = /\[budget \((?:run|task ([^]+)), ([^,]*)\)\]$/.exec(text); // a task id is free text and may hold a comma; the amount never does
  if (budget) {
    const [, task, amount] = budget;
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

module.exports = { pausedLine };
