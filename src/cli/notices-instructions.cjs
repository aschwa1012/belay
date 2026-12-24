'use strict';
// notices-instructions.cjs: the changes a run's work makes to files that steer an agent, as notices. Derived on read from the task and integration rows
// (src/core/instruction-changes.cjs says which are shown, and once each): nothing is written and nothing wakes.
//
//   instructions_changed  one per branch and content: task_id, worker_id, branch, paths (at most 20), removed, count, merged_into (null while belay has not
//                         merged it), review_held (whether its review held at that merge; null when not recorded), command (the git diff that shows it)

const P = require('./panel-common.cjs');

const SHOWN = 5;
const COMMAND_MAX = 600; // a longer command names no paths, so it is never cut
const SAFE = /^[\p{L}\p{N}_./@+ -]+$/u; // a file name is a worker's words: one with any other character is never put in a command for the user to paste

function commandOf(c) {
  const diff = `git diff ${String(c.base).slice(0, 12)} ${String(c.head).slice(0, 12)}`;
  const whole = `${diff} -- ${c.paths.map((p) => (p.includes(' ') ? `"${p}"` : p)).join(' ')}`;
  return c.count > SHOWN || whole.length > COMMAND_MAX || !c.paths.every((p) => SAFE.test(p)) ? diff : whole;
}

function instructionEvents(tasks, integrations, runId) {
  return require('../core/instruction-changes.cjs').changesOf(tasks, integrations, runId).map((c) => ({
    kind: 'instructions_changed', run_id: runId, ...c, command: commandOf(c), source: `task ${c.task_id}, instruction_files`,
  }));
}

function summaryOf(e) {
  const files = e.paths.slice(0, SHOWN).map((p) => `${P.v(p, 160)}${e.removed.includes(p) ? ' (removed)' : ''}`).join(', ') + (e.count > SHOWN ? `, +${e.count - SHOWN} more` : '');
  const where = !e.merged_into ? 'Not merged yet.' : `Merged into ${P.v(e.merged_into, 100)}${e.review_held === null ? '.' : e.review_held ? ', review holds.' : ' without a review that holds.'}`;
  const who = `task ${P.v(e.task_id, 64)}${e.worker_id ? `, worker ${P.v(e.worker_id, 64)}` : ''}`;
  return `${e.branch ? `${P.v(e.branch, 100)} (${who})` : who} changes instruction files: ${files}. ${where} See them: ${P.clean(e.command, COMMAND_MAX)}`;
}

module.exports = { instructionEvents, summaryOf };
