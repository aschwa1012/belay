'use strict';
// failure-words.cjs — why a hand-back did not pass, in the words a fix round gives its builder (policy-rounds.cjs fix_eval). It says which files
// lie outside the task's owned paths, and tells a check belay itself cut at its time limit from one that failed. A file name, a line of output and
// a start error are not belay's own text: they pass through the shared cleaner and stand between double quotes (review-wake.cjs), so they read as
// data. Pure: the failing checks of a results row in, text out.

const RW = require('./review-wake.cjs');
const { ACCEPTANCE_BUDGET_MS } = require('../core/evaluate.cjs');

const FILES_SHOWN = 5, FILES_ROOM = 200; // names are shown whole while they fit; the first is always shown, cut to the room
const CAUSE_ROOM = 120;

const detailOf = (c) => c.detail || {};
// A command stopped at belay's default limit, because it states none of its own.
const byDefault = (c) => c.kind === 'command' && detailOf(c).timed_out === true && detailOf(c).default_timeout === true;
// What a limit of belay's own did to a command, the evaluation's shared one or the default one: 'stopped' it, left it 'not run', or null.
const limited = (c) => (c.kind !== 'command' ? null : detailOf(c).budget_ms != null ? 'not run' : byDefault(c) || (detailOf(c).budget_capped_ms != null && detailOf(c).timed_out) ? 'stopped' : null);
// The attempt of a stopped command that ran to its end and failed before the retry belay stopped, or null. Nothing else is read as a failure of a
// stopped command: its output is kept in part only, so neither a failure in it nor the absence of one can be told from what is left.
const failedAttempt = (c) => (detailOf(c).attempts || []).find((a) => !a.timed_out && a.exit_code !== 0) || null;

function pathList(paths, most, room) {
  const shown = [];
  for (const p of paths.slice(0, most)) {
    const s = RW.qPath(p, room);
    if (shown.length && shown.join(', ').length + s.length > room) break;
    shown.push(s);
  }
  return `${shown.join(', ')}${paths.length > shown.length ? `, and ${paths.length - shown.length} more` : ''}`;
}

function howOf(c) {
  const d = detailOf(c), cut = limited(c), before = cut && failedAttempt(c);
  if (before) return `${before.exit_code != null ? `exit ${before.exit_code}` : 'failed'}, then stopped on a retry`;
  if (cut) return byDefault(c) ? `stopped at ${Math.round(d.timeout_ms / 1000)} s (no timeout_ms set)` : cut;
  const cause = c.executable === false && (d.spawn_error || d.reason);
  if (cause) return `could not start: ${RW.q(cause, CAUSE_ROOM)}`;
  return endOf(c);
}
// How a command that ran ended: the limit that stopped it (the exit code of a stopped process says nothing), else its exit code. For a merge's checks too.
const endOf = (c) => require('../core/failing-check.cjs').limitWords(c) || (c.exit_code != null ? `exit ${c.exit_code}` : '');

function checkName(c) {
  if (c.kind === 'command') {
    const how = howOf(c);
    return `command ${Array.isArray(c.argv) ? require('../core/check-dedup.cjs').label(c.argv, 90) : '?'}${how ? ` ${how}` : ''}${c.run_level ? ' (a merge check of the run)' : ''}`;
  }
  const outside = c.kind === 'files_within_owned' && Array.isArray(detailOf(c).outside) ? detailOf(c).outside : [];
  if (outside.length) return `${outside.length} changed file${outside.length === 1 ? '' : 's'} outside the task's owned paths: ${pathList(outside, FILES_SHOWN, FILES_ROOM)}`;
  return c.kind || '?';
}

function limitLine(bad) {
  const own = bad.filter(byDefault), cut = bad.filter((c) => limited(c) && !byDefault(c));
  const ms = cut.map((c) => detailOf(c).budget_ms).find((n) => n != null) || ACCEPTANCE_BUDGET_MS;
  return [
    cut.length ? `belay stopped the checks at its own ${Math.round(ms / 60000)} minute limit for all checks of a hand-back` : '',
    own.length ? `belay stopped ${own.length === 1 ? 'a check' : `${own.length} checks`} at its default limit of ${Math.round(detailOf(own[0]).timeout_ms / 1000)} s, which holds when a check sets no timeout_ms` : '',
  ].filter(Boolean).join('; ');
}

// The last line of output of the first command that ran to its end and failed; for one belay stopped on a retry, that of the attempt before.
function lastOutput(bad) {
  const outputOf = (c) => { const from = limited(c) ? failedAttempt(c) || {} : detailOf(c); return String(from.stderr_tail || from.stdout_tail || ''); };
  const text = bad.map(outputOf).find((t) => t.trim()) || '';
  return text.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
}

// The limit first, then the owned-paths check, then the commands, then the last output in the room that is left: what a cut takes is the least of it.
function whyFailed(bad, max) {
  const names = [...bad].sort((a, b) => (a.kind === 'command') - (b.kind === 'command')).map(checkName).join(', ') || 'no executable check ran';
  const head = RW.qcut([limitLine(bad), names].filter(Boolean).join(': ').replace(/[\x00-\x1f\x7f]+/g, ' '), max); // a command's own arguments can hold a control character
  const last = lastOutput(bad), room = max - Buffer.byteLength(head) - 2;
  return last && room > 20 ? `${head}: ${RW.q(last, room)}` : head;
}

// The short cause the cap's wake carries: the last output, else what stopped or failed.
const lastWord = (bad) => lastOutput(bad) || limitLine(bad) || bad.map(checkName).join(', ') || 'no executable check ran';

// The whole sentence a fix round opens with. When belay's own limit is the only thing that stood in the way, belay has no result: it says neither that something
// failed nor that nothing did, and leaves it to the builder to look. Every release runs every check again under the same limit, so one with nothing changed would
// spend the rounds for nothing: it goes to the orchestrator, whose answer an escalation waits for (policy-wakes.cjs), because the checks are not the builder's to change.
const onlyLimit = (bad) => bad.length > 0 && bad.every((c) => limited(c) && !failedAttempt(c));
function sentBack(taskId, bad, max) {
  const why = whyFailed(bad, max);
  if (!onlyLimit(bad)) return `belay: your hand-back of task ${taskId} failed belay's own evaluation (${why}). Fix it in your worktree, commit, and release the task again.`;
  return `belay: the checks of your hand-back of task ${taskId} did not finish (${why}). belay has no result for these checks, so it cannot say whether anything is wrong: run them in your worktree. If one fails, or your change made them slow, fix that, commit, and release the task again. If neither, the same limit would stop them again: release the task with ${escalate(bad.every(byDefault) ? MORE_TIME : "the checks need longer than belay's limit")} in the result, and the orchestrator decides.`;
}
const MORE_TIME = 'a check needs a longer timeout_ms';
const escalate = (reason) => `"escalate": { "kind": "blocked", "reason": "${reason}" }`;

// Whether belay's default limit is all that failed on a merged head (an integration row's checks).
const onlyDefault = (checks) => { const bad = (checks || []).filter((c) => c && c.passed === false); return bad.length > 0 && bad.every((c) => c.default_timeout === true); };
// Whose check needs the longer limit then, null when more than the default limit failed: `task` (the task that states it is done, so its acceptance cannot change; the
// `checks` of an integrate give it more time) or `run` (one of the run's own merge checks is among them: the run's entry is kept over the call's, so it is raised
// first). Either way the integrate must name the check: one that names none is answered with the merge the plan made, and runs nothing.
const moreTime = (checks) => (!onlyDefault(checks) ? null : checks.some((c) => c && c.passed === false && c.run_level === true) ? 'run' : 'task');
const TIME_WAY = { task: 'a longer timeout_ms in integrate checks', run: 'a longer timeout_ms in merge_checks, then in integrate checks' }; // the one wording of the wakes, the lifts and the fix; short: a lift must fit the stall wake beside a uuid
// What a merge-side fix is told then: the check may only need more time, which the builder cannot give it. The reason names where the orchestrator can. '' otherwise.
const mergeLimit = (checks) => (onlyDefault(checks) ? ` If the check passes when it may run longer, change nothing: release this task with ${escalate(`set ${TIME_WAY[moreTime(checks)]}`)} in the result, and the orchestrator decides.` : '');

module.exports = { checkName, pathList, sentBack, lastWord, endOf, onlyDefault, moreTime, TIME_WAY, mergeLimit };
