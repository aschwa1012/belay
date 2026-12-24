'use strict';
// failure-words.cjs — why a hand-back did not pass, in the words a fix round gives its builder (policy-rounds.cjs fix_eval). It says which files
// lie outside the task's owned paths, and tells a check belay itself cut at its time limit from one that failed. A file name and a line of output are
// a worker's text: they pass through the shared cleaner and stand between double quotes (review-wake.cjs), so they read as data. Pure: the
// failing checks of a results row in, text out.

const RW = require('./review-wake.cjs');
const { ACCEPTANCE_BUDGET_MS } = require('../core/evaluate.cjs');

const FILES_SHOWN = 5, FILES_ROOM = 200; // names are shown whole while they fit; the first is always shown, cut to the room
const TELLTALE = /^\s*(✖|✗|×|not ok\b|FAIL\b)/m; // a test runner's own mark of a failure, in the output of a command that never finished

const detailOf = (c) => c.detail || {};
const outputOf = (c) => String(detailOf(c).stderr_tail || detailOf(c).stdout_tail || '');
// What the evaluation's shared time limit did to a command: 'stopped' it, left it 'not run', or null.
const limited = (c) => (c.kind !== 'command' ? null : detailOf(c).budget_ms != null ? 'not run' : detailOf(c).budget_capped_ms != null && detailOf(c).timed_out ? 'stopped' : null);
// A cut command can still have failed: an earlier attempt ran to its end, or it printed a failure before it was stopped.
const failedBefore = (c) => (detailOf(c).attempts || []).some((a) => !a.timed_out && a.exit_code !== 0) || TELLTALE.test(`${detailOf(c).stdout_tail || ''}\n${detailOf(c).stderr_tail || ''}`);

function pathList(paths, most, room) {
  const shown = [];
  for (const p of paths.slice(0, most)) {
    const s = RW.qPath(p, room);
    if (shown.length && shown.join(', ').length + s.length > room) break;
    shown.push(s);
  }
  return `${shown.join(', ')}${paths.length > shown.length ? `, and ${paths.length - shown.length} more` : ''}`;
}

function checkName(c) {
  if (c.kind === 'command') {
    const cut = limited(c);
    const how = cut || `${c.exit_code != null ? `exit ${c.exit_code}` : ''}${detailOf(c).timed_out ? ' timed out' : ''}`.trim();
    return `command ${Array.isArray(c.argv) ? require('../core/check-dedup.cjs').label(c.argv, 90) : '?'}${how ? ` ${how}` : ''}${c.run_level ? ' (a merge check of the run)' : ''}`;
  }
  const outside = c.kind === 'files_within_owned' && Array.isArray(detailOf(c).outside) ? detailOf(c).outside : [];
  if (outside.length) return `${outside.length} changed file${outside.length === 1 ? '' : 's'} outside the task's owned paths: ${pathList(outside, FILES_SHOWN, FILES_ROOM)}`;
  return c.kind || '?';
}

function limitLine(bad) {
  const cut = bad.filter(limited);
  if (!cut.length) return '';
  const ms = cut.map((c) => detailOf(c).budget_ms).find((n) => n != null) || ACCEPTANCE_BUDGET_MS;
  const clear = bad.every((c) => c.kind !== 'command' || (limited(c) && !failedBefore(c)));
  return `belay stopped the checks at its own ${Math.round(ms / 60000)} minute limit for all checks of a hand-back${clear ? '; no test is known to have failed' : ''}`;
}

// The last line of output of a failing command: one that ran to its end before one belay cut.
function lastOutput(bad) {
  const c = bad.find((k) => !limited(k) && outputOf(k)) || bad.find((k) => outputOf(k) && failedBefore(k));
  return c ? outputOf(c).split('\n').map((l) => l.trim()).filter(Boolean).pop() || '' : '';
}

// The limit first, then the owned-paths check, then the commands, then the last output in the room that is left: what a cut takes is the least of it.
function whyFailed(bad, max) {
  const names = [...bad].sort((a, b) => (a.kind === 'command') - (b.kind === 'command')).map(checkName).join(', ') || 'no executable check ran';
  const head = RW.qcut([limitLine(bad), names].filter(Boolean).join(': '), max);
  const last = lastOutput(bad), room = max - Buffer.byteLength(head) - 2;
  return last && room > 20 ? `${head}: ${RW.q(last, room)}` : head;
}

// The short cause the cap's wake carries: the last output, else what stopped or failed.
const lastWord = (bad) => lastOutput(bad) || limitLine(bad) || bad.map(checkName).join(', ') || 'no executable check ran';

// The whole sentence a fix round opens with. When belay's own limit is the only thing that stood in the way, no fault is known, so none is to be fixed. Every
// release runs every check again under the same limit, so one with nothing changed would spend the rounds for nothing: it goes to the orchestrator, whose
// answer an escalation waits for (policy-wakes.cjs), because the checks are not the builder's to change.
const onlyLimit = (bad) => bad.length > 0 && bad.every((c) => limited(c) && !failedBefore(c));
function sentBack(taskId, bad, max) {
  const why = whyFailed(bad, max);
  if (!onlyLimit(bad)) return `belay: your hand-back of task ${taskId} failed belay's own evaluation (${why}). Fix it in your worktree, commit, and release the task again.`;
  return `belay: the checks of your hand-back of task ${taskId} did not finish (${why}). No fault is known. If your change made the checks slow, make them faster, commit, and release the task again. If not, the same limit would stop them again: release the task with "escalate": { "kind": "blocked", "reason": "the checks need longer than belay's limit" } in the result, and the orchestrator decides.`;
}

module.exports = { checkName, pathList, sentBack, lastWord };
