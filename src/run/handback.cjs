'use strict';
// handback.cjs — what belay itself ends a worker's task message with: the hand-back rule (the lease id and the shape of the
// `lease_release` result) and, for a verdict task, the Review standard. The orchestrator no longer writes either into its
// prompts. One module for the spawn's first message and for `task_assign`, so the two cannot say different things.
// `assigned` is the core's `task.assign` answer: { task, new_lease }. Pure but for reading the standard once.

const fs = require('node:fs');
const path = require('node:path');
const CD = require('../core/check-dedup.cjs');

const STANDARD_FILE = path.join(__dirname, 'prompts', 'review-standard.md');
let standard = null;

// The Review standard section, from its one source file (CRLF in a checkout is read as LF).
function reviewStandard() {
  if (standard === null) standard = fs.readFileSync(STANDARD_FILE, 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  return standard;
}

const isVerdict = (task) => !!(task && task.acceptance && task.acceptance.verdict === true);

// One fact line per task a verdict task depends on: belay's own acceptance result from that task's latest results, at the head
// they were judged on. A result marked stale (judged under an acceptance since amended) is not stated. A fact only.
// `getTask(id)` reads a task row; a task that cannot be read, or has no results, adds nothing.
// A command is named in the builder's form (checksLine): up to LINE_MAX characters, a longer one cut in the middle with a mark, and the folder it ran in when
// that is one below the task's tree (a check records the full path, which is left out when it is not under the tree).
const SHOWN = 3;
function namesOf(checks, tree) {
  const isCommand = (c) => c.kind === 'command' && Array.isArray(c.argv);
  const labels = CD.labels(checks.filter(isCommand), LINE_MAX);
  return checks.map((c) => {
    if (!isCommand(c)) return String(c.kind || '');
    const cwd = tree && c.detail && c.detail.cwd ? path.relative(tree, c.detail.cwd).replace(/\\/g, '/') : '';
    return `${labels.shift()}${cwd && !cwd.startsWith('..') && !path.isAbsolute(cwd) ? ` (cwd ${cwd})` : ''}`;
  });
}
// A builder in its own tree is also told the run's merge checks: belay runs them on the merged integration head at every integrate, and adds them to the
// hand-back's evaluation when the tree holds that head (a conflict, checks or merge-fix round merges it in). They can be run in the tree before the hand-back either way. `getRun` reads the run row; a failed read, or a run without merge checks, adds nothing.
async function runChecksLine(getRun, task) {
  if (typeof getRun !== 'function' || !task || !task.run_id || !(task.worktree && task.worktree.path && !task.worktree.removed_at)) return '';
  let list = [];
  try { const run = ((await getRun()) || {}).run; const v = run && run.merge_checks; list = v == null ? [] : (typeof v === 'string' ? JSON.parse(v) : v); } catch { list = []; }
  list = (Array.isArray(list) ? list : []).filter((c) => c && Array.isArray(c.argv) && c.argv.length);
  if (!list.length) return '';
  const names = CD.labels(list, LINE_MAX).map((s, i) => `${s}${list[i].cwd ? ` (cwd ${list[i].cwd})` : ''}`);
  const more = names.length > CHECKS_SHOWN ? `; and ${names.length - CHECKS_SHOWN} more, not shown here (belay runs every one at integrate)` : '';
  // Facts: what belay runs and where, that each must exit 0 there, that the builder may run them first for an early answer (belay neither requires nor checks that),
  // that a check can be slow, and that in a tree without the merged head one can fail on work not merged into it yet (to be reported, not fixed outside the task's own area).
  return `\n\nThe run's merge checks are commands belay runs on the merged integration head (belay/integrate/${task.run_id}) at every integrate, and again when you hand back if your tree holds that head; each must exit 0 there. You can run them in your own tree first for an early answer (some may be slow). In a tree without that head one can fail on work not merged into it yet: report that in your findings rather than change what your task does not own: ${names.slice(0, CHECKS_SHOWN).map((s, i) => `${i + 1}) ${s}`).join('; ')}${more}.`;
}

async function facts(getTask, assigned, getRun) {
  const task = assigned && assigned.task;
  if (task && !isVerdict(task)) return runChecksLine(getRun, task);
  if (!isVerdict(task) || !Array.isArray(task.depends_on) || typeof getTask !== 'function') return '';
  const lines = [];
  const current = assigned.new_lease && assigned.new_lease.tree && assigned.new_lease.tree.head; // the reviewed tree's head when the lease was granted
  for (const id of task.depends_on) {
    let t = null;
    try { t = await getTask(id); } catch { t = null; }
    const r = t && t.results;
    if (!r || typeof r !== 'object' || r.stale || !Array.isArray(r.checks) || !r.checks.length || !r.head_sha) continue; // no head, no fact: it cannot be said what the result was judged at
    const names = namesOf(r.checks.slice(0, SHOWN), t.worktree && t.worktree.path).join('; ') + (r.checks.length > SHOWN ? `; and ${r.checks.length - SHOWN} more` : '');
    const judged = String(r.head_sha), now = current ? String(current) : '';
    const moved = now && !now.startsWith(judged) && !judged.startsWith(now) ? `; the tree is now at ${now.slice(0, 12)}` : ''; // the reviewer judges the tree as it is now
    lines.push(`belay's acceptance checks for ${id} ${r.passed === true ? 'passed' : 'did not pass'} at ${judged.slice(0, 12)}${moved} (${names}).`);
  }
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

// The fields the task's acceptance requires in the hand-back's result, as one short true line, or ''.
function requiredLine(task) {
  const req = task && task.acceptance && task.acceptance.handoff && task.acceptance.handoff.required;
  return Array.isArray(req) && req.length ? ` The result must carry ${req.join(', ')}, each non-empty; lease_release refuses it otherwise.` : '';
}

// The checks the task is judged by, as one short true paragraph, or ''. belay runs each command when the worker hands back (in the task's
// worktree when it has one) and the task is done only when every one exits 0; `files_within_owned` adds the owned-paths check. A command line
// is shown whole up to LINE_MAX characters (cut in the middle beyond that), at most SHOWN of them, the rest counted. The same text rides a fix task
// (it carries its work's acceptance), so a fixer is told what its fix is judged by.
const LINE_MAX = 160, CHECKS_SHOWN = 6;
const OWNED_SHOWN = 12, OWNED_ROOM = 1200; // the owned paths are named too, whole, the rest counted: a worker cannot keep inside paths it was never told
function checksLine(task, inTree) {
  const acc = (task && task.acceptance) || {};
  const cmds = (Array.isArray(acc.commands) ? acc.commands : []).filter((c) => c && Array.isArray(c.argv) && c.argv.length && c.argv.every((a) => typeof a === 'string'));
  const owned = acc.files_within_owned === true;
  if (!cmds.length && !owned) return '';
  const names = CD.labels(cmds, LINE_MAX).map((s, i) => `${s}${cmds[i].cwd ? ` (cwd ${cmds[i].cwd})` : ''}`);
  const list = names.slice(0, CHECKS_SHOWN).map((s, i) => `${i + 1}) ${s}`).join('; ') + (names.length > CHECKS_SHOWN ? `; and ${names.length - CHECKS_SHOWN} more` : '');
  const parts = [];
  if (cmds.length) parts.push(`${cmds.length === 1 ? 'this command, which must' : 'these commands, each of which must'} exit 0: ${list}`);
  const paths = owned && Array.isArray(task.files_owned) ? task.files_owned : [];
  if (owned) parts.push(`every file you change must be within the task's owned paths${paths.length ? `: ${require('./failure-words.cjs').pathList(paths, OWNED_SHOWN, OWNED_ROOM)}` : ''}`);
  const back = (Array.isArray(acc.covered_by_run_checks) ? acc.covered_by_run_checks : []).filter((c) => c && Array.isArray(c.argv));
  if (back.length) parts.push(`these commands are covered by the run's merge checks, and run for you again if those stop covering them: ${CD.labels(back, LINE_MAX).slice(0, CHECKS_SHOWN).join('; ')}${back.length > CHECKS_SHOWN ? `; and ${back.length - CHECKS_SHOWN} more` : ''}`);
  return `\n\nbelay judges your hand-back${inTree ? ' in your worktree' : ''} by ${parts.join('; and ')}.`;
}

// The rule for the task in this assign answer, or '' when there is no lease to name. A coder or fixer in the task's own belay
// worktree commits before it hands back (integrate merges a commit of what was judged); a reviewer never commits in the tree it
// judges, and hands back a verdict.
// ADR 0074 amendment 4: a worker that needs the orchestrator says so in its hand-back, and that always wakes it, planned task or not.
const ESCALATE_LINE = ' If you need the orchestrator (a question, blocked, a scope or plan change, a conflict, an unclear spec), add "escalate": { "kind": "question|blocked|scope|conflict|spec", "reason": "..." } to the result: it is woken with your reason.';

// The commit convention for a coder in its own tree. belay does not know a repository's scopes: it points at the repository's own rule in the
// instruction file the worker has and names the minimum it reports to the orchestrator (a fact on the hand-back's results, never a failure).
const COMMIT_LINE = ' Commits: follow the commit convention your instruction file (CLAUDE.md) states, if it states one. belay reports to the orchestrator each commit you add with a subject over 72 characters or no body, so give each commit one change, a short imperative subject and a body that says why.';
const COMMIT_LINE_CODEX = " belay's commit takes the first line of your summary as its subject: make it a short imperative subject of 72 characters at most, in the convention the repository's instruction file (CLAUDE.md or AGENTS.md in your worktree) states, if it has one; belay cuts a longer one to 72 characters.";

// A Codex worker's sandbox cannot commit, so belay commits its worktree changes when it hands back: its rule says so and does not ask for a commit.
function rule(assigned, fact = '', substrate = null) {
  const lease = assigned && assigned.new_lease ? assigned.new_lease.id : null;
  if (!lease) return '';
  const task = assigned.task || {};
  if (isVerdict(task)) {
    const covered = Array.isArray(task.depends_on) ? task.depends_on : [];
    if (covered.length > 1) { // one verdict for each task under review (core/review-verdicts.cjs)
      return `\n\nWhen you are finished, call lease_release with lease_id ${lease} and result: { "summary": "...", "verdicts": { "<task id>": { "verdict": "holds" | "refuted", "findings": [{ "severity": "blocking|should-fix|note", "title": "...", ... }] }, ... } }, one entry for each of the ${covered.length} tasks (${covered.join(', ')}), each judged on its own; leaving one out, or naming a task that is not under review, leaves the whole review unjudged.${ESCALATE_LINE}${requiredLine(task)}${fact}\n\n${reviewStandard()}`;
    }
    return `\n\nWhen you are finished, call lease_release with lease_id ${lease} and result: { "verdict": "holds" | "refuted", "summary": "...", "findings": [{ "severity": "blocking|should-fix|note", "title": "...", ... }] }.${ESCALATE_LINE}${requiredLine(task)}${fact}\n\n${reviewStandard()}`;
  }
  const commits = !!(task.worktree && task.worktree.path && !task.worktree.removed_at);
  const judged = checksLine(task, commits) + (fact || ''); // the work shape's `fact` is the run's merge-check line (facts), '' when none
  if (commits && substrate === 'codex') return `${judged}\n\nWhen you are finished, call lease_release with lease_id ${lease} and a result object (summary, tests, findings). Do not run git commit: belay commits your changes in your worktree when you hand back.${COMMIT_LINE_CODEX}${ESCALATE_LINE}${requiredLine(task)}`;
  return `${judged}\n\nWhen you are finished, ${commits ? 'commit your work in your worktree, then ' : ''}call lease_release with lease_id ${lease} and a result object (branch, head, tests, findings).${commits ? COMMIT_LINE : ''}${ESCALATE_LINE}${requiredLine(task)}`;
}

module.exports = { rule, facts, reviewStandard, isVerdict, STANDARD_FILE, ESCALATE_LINE, COMMIT_LINE, COMMIT_LINE_CODEX };
