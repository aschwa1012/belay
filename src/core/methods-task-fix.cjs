'use strict';
// methods-task-fix.cjs — task.fixFromReview (ADR 0058 decision 3): the fix task a refuted review calls for, with the fields
// the orchestrator prompt used to spell out inferred from the store. The fix depends on the task the review judged (ADR 0030:
// the work it fixes, never the review), repairs the original work task (a fix of a fix repairs the same work, so the rounds
// count against one cap, ADR 0031 decision 6), and is written by task.create, which refuses past fix_hard_cap (E_FIX_ROUNDS) and returns a fix_notice past max_fix_rounds.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const PS = require('./policy-stamp.cjs');

const SPEC_FINDINGS_MAX = 2000; // bytes of findings quoted into the default spec

function verdictDetail(review) {
  const checks = review.results && Array.isArray(review.results.checks) ? review.results.checks : [];
  const v = checks.find((c) => c && c.kind === 'verdict');
  return v && v.detail ? v.detail : {};
}

// A finding as one plain line: where (file:line), its severity and clause, then what. The core does not fix a finding's shape, so
// the text is the first of the usual fields a reviewer writes (note, what, text, ...), followed by every other field (evidence, where, ...)
// as key: value pairs. A finding that is a bare string is that string.
const WHAT = ['title', 'note', 'what', 'text', 'description', 'detail', 'message', 'summary', 'issue', 'finding'];
const WHERE = ['file', 'path', 'location'];
const scalar = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && String(v).trim() !== '';
function findingLine(f) {
  if (typeof f === 'string') return f.trim();
  if (!f || typeof f !== 'object' || Array.isArray(f)) return JSON.stringify(f);
  const used = new Set();
  const pick = (keys) => { const k = keys.find((x) => scalar(f[x])); if (k) used.add(k); return k ? String(f[k]).trim() : ''; };
  const file = pick(WHERE);
  const line = scalar(f.line) ? (used.add('line'), String(f.line)) : '';
  const tag = ['severity', 'clause'].filter((k) => scalar(f[k])).map((k) => (used.add(k), k === 'clause' ? `clause ${f[k]}` : String(f[k]))).join(', ');
  const text = pick(WHAT);
  // Every other field the reviewer gave (evidence, where, a probe) follows the text: none of it is dropped.
  const rest = Object.keys(f).filter((k) => !used.has(k) && f[k] != null && f[k] !== '').map((k) => `${k}: ${scalar(f[k]) ? String(f[k]).trim() : JSON.stringify(f[k])}`).join('; ');
  const what = text ? (rest ? `${text} -- ${rest}` : text) : rest;
  return [file ? `${file}${line ? `:${line}` : ''}` : '', tag ? `[${tag}]` : '', what].filter(Boolean).join(' ');
}

const ASK_MAX = 300; // characters of the original ask quoted: the fix names the task, the coder in its tree has the whole of it
const brief = (t) => (typeof t === 'string' && t.length > ASK_MAX ? `${t.slice(0, ASK_MAX - 3)}...` : t);
// The original ask in full, after the findings: the rules a task's spec states (often in its last paragraph) bind its fix and its follow-up
// as they bound the work, and a worker's first message carries the whole spec. Once, never nested: a fix's own spec is not quoted.
const inFull = (task) => (typeof task.spec === 'string' && task.spec.trim() ? `\n\nThe original ask, task ${task.id}, in full:\n${task.spec}` : '');

// The work as first specified (the original task's spec, never a fix's, which would quote an earlier round) and the findings of
// the refutations this fix answers, all of them current (ADR 0060 decision 5): a fix of a fix carries no earlier round's spec or
// findings, and the spec does not grow with the rounds. Plain text: the ask in a line naming its task, then each review's summary
// and its findings one to a line. The findings share one byte cap.
function defaultSpec(refs, judged, original, E) {
  const room = Math.floor(SPEC_FINDINGS_MAX / refs.length);
  const said = refs.map((r) => {
    const detail = verdictDetail(r);
    const NL = '\n';
    // A review that judged several tasks speaks about all of them: this task gets the findings that concern it (finding-scope.cjs), and is told so.
    const FS = require('./finding-scope.cjs');
    const covered = (Array.isArray(r.depends_on) ? r.depends_on : []).map((id) => rows.current(E.store, 'task', id)).filter(Boolean);
    const sc = FS.scope(detail.findings, covered, judged);
    let lines = sc.findings.map(findingLine).filter(Boolean).map((l) => `- ${l}`).join(NL);
    if (Buffer.byteLength(lines, 'utf8') > room) lines = `${Buffer.from(lines, 'utf8').subarray(0, room).toString('utf8')}...`;
    return `${refs.length > 1 ? `Review ${r.id} said` : 'The reviewer said'}: ${detail.summary || '(no summary)'}${NL}${FS.header(r, covered, judged, sc)}${lines ? `Findings:${NL}${lines}` : ''}`.replace(/\n+$/, '');
  });
  const ask = `original ask, task ${original.id}, quoted in full below`;
  const work = original.id === judged.id ? `(${ask})` : `(a fix of task ${original.id}; ${ask})`;
  return `Fix the blocking findings of review ${refs.map((r) => r.id).join(', ')} on task ${judged.id} ${work}.\n${said.join('\n')}${inFull(original)}`;
}

// ADR 0060 decision 5: the refutations of the judged task that no fix answers yet (a fix not cancelled whose answers name it),
// oldest decision first, with the one asked for always among them; and whether a live fix of this run already answers it.
function unanswered(E, caller, judged, review, repairs) {
  const RS = require('./review-state.cjs');
  const all = rows.currentAll(E.store, 'task');
  const ix = RS.index(E.store, all);
  const fixes = all.filter((t) => !RS.isReview(t) && t.repairs === repairs);
  const live = new Set(['open', 'assigned', 'released']);
  const existing = fixes.find((f) => f.run_id === caller.run_id && live.has(f.state) && RS.answersOf(f, ix).includes(review.id));
  const covered = new Set(fixes.flatMap((f) => RS.answersOf(f, ix)));
  const at = (r) => Number(r.results && r.results.evaluated_at) || 0;
  const refs = (ix.reviewsOf.get(judged.id) || []).filter((r) => RS.verdictOf(r) === 'refuted' && (r.id === review.id || !covered.has(r.id))).sort((a, b) => at(a) - at(b));
  return { refs, existing };
}

// The fix is worked in the judged task's tree, on its branch, from its base: the coder that did the work, idle in that tree,
// can take the fix by task.assign, and the fix's files check judges the whole branch against the work's base. A removed tree
// is not inherited. task.worktreeRemove records the removal on every task that shares the tree.
function inheritedTree(judged) {
  const rec = require('./methods-worktree.cjs').inheritable(judged);
  return rec ? { ...rec, inherited_from: rec.inherited_from || judged.id } : null;
}

// The fix's files_owned: the judged task's by default. In a shared tree the files check judges the whole branch from the work's
// base, so the work's files are changed files of the fix too: a set the caller names is joined to the judged task's, never
// narrower (a narrower set would always fail files_within_owned). A malformed set is left for task.create to refuse.
function ownedSet(given, judged, tree) {
  if (given === undefined) return judged.files_owned;
  if (!tree || !Array.isArray(given) || !Array.isArray(judged.files_owned)) return given;
  return [...new Set([...judged.files_owned, ...given])];
}

async function fixFromReview(E, caller, args) {
  const T = require('./methods-task.cjs');
  if (args.follow_up !== undefined && typeof args.follow_up !== 'boolean') throw err('E_ARGS', 'task.fixFromReview follow_up must be a boolean');
  if (args.follow_up === true) return require('./methods-follow-up.cjs').followUp(E, caller, args); // ADR 0064: a held review's should-fix findings, not a fix round
  if (!args.review_id || typeof args.review_id !== 'string') throw err('E_ARGS', 'task.fixFromReview needs the review_id of a refuted review task');
  const claim = PS.openClaim(E, caller); // a policy step's claim must be open before anything is read or written for it (ADR 0072 decision 3)
  if (claim && claim.trigger_table === 'task' && claim.trigger_id !== args.review_id && args.repairs === undefined) throw err('E_ARGS', `policy step ${claim.seq} was claimed on review ${claim.trigger_id}, not ${args.review_id}`, { policy_step: claim.seq, review_id: args.review_id });
  const review = rows.current(E.store, 'task', args.review_id);
  if (!review) throw err('E_NOT_FOUND', `no task row exists for ${args.review_id}`, { review_id: args.review_id });
  require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, review); // a live run's review is that run's to answer
  if (!review.acceptance || review.acceptance.verdict !== true) throw err('E_ARGS', `task ${review.id} is not a review task (its acceptance has no verdict: true); pass the id of the review task that judged the work`, { review_id: review.id });
  if (!T.refutedReview(review)) {
    throw err('E_PRECONDITION', `review ${review.id} was not last evaluated refuted (an executable verdict check that failed); evaluate it first, and fix only after a refuted review`, { review_id: review.id, state: review.state });
  }
  const under = Array.isArray(review.depends_on) ? review.depends_on : [];
  const judgedId = under.length === 1 ? under[0] : args.repairs;
  if (!judgedId || !under.includes(judgedId)) {
    throw err('E_ARGS', `review ${review.id} judged ${under.length} tasks (${under.join(', ')}); name the one to fix as repairs`, { review_id: review.id, depends_on: under });
  }
  const judged = rows.current(E.store, 'task', judgedId);
  if (!judged) throw err('E_NOT_FOUND', `review ${review.id} depends on ${judgedId}, which has no row in this store`, { review_id: review.id, missing: judgedId });
  require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, judged); // and so is the work it judged, with its tree and branch
  // The work a chain of fixes began from, however many hand-made fixes of fixes lie between it and the judged task.
  let original = judged;
  for (let n = 0; original.repairs && n < 100; n++) { const up = rows.current(E.store, 'task', original.repairs); if (!up) break; original = up; }
  const repairs = original.id;
  // A review over several tasks is claimed once per covered work: the claim is on the work at the review's seq (run/review-trigger.cjs), and the fix must be for that work.
  if (claim && claim.trigger_table === 'task' && claim.trigger_id !== review.id && !(claim.trigger_id === repairs && Number(claim.trigger_seq) === Number(review.seq))) throw err('E_ARGS', `policy step ${claim.seq} was claimed on ${claim.trigger_id}:${claim.trigger_seq}, not on review ${review.id} or on a task it judged`, { policy_step: claim.seq, review_id: review.id, repairs });
  // Called again for a review an open fix of this run already answers (the same review, or another refutation that fix took in),
  // that fix is returned, and no fix round is spent. A refutation decided after the fix was made is not in it: it gets its own.
  // One trigger, one step (ADR 0072 decision 2): the fix already standing answers whoever asks second.
  const standing = (fix) => PS.duplicate(E, caller, 'task', fix.id, { ...fix, from_review: review.id, existing: true });
  let { refs, existing } = unanswered(E, caller, judged, review, repairs);
  if (existing) return standing(existing);
  await require('./methods-worktree.cjs').assertTreeListed(judged);
  await PS.pause('fix.beforeWrite', { review_id: review.id, policy_step: PS.stepOf(caller) });
  // The await let other calls run: another fix for this review may have been written, and the judged row's tree may have been
  // removed. Read both again; nothing awaits between here and the task row's write.
  const judgedNow = rows.current(E.store, 'task', judgedId) || judged;
  ({ refs, existing } = unanswered(E, caller, judgedNow, review, repairs));
  if (existing) return standing(existing);
  const tree = inheritedTree(judgedNow);
  const row = await T.create(E, caller, {
    spec: typeof args.spec === 'string' && args.spec.trim() ? args.spec : defaultSpec(refs, judged, original, E),
    acceptance: args.acceptance !== undefined ? args.acceptance : require('./acceptance-scope.cjs').inherit(E, caller.run_id, judged.acceptance), // the parent's, less what the run's merge checks cover
    files_owned: ownedSet(args.files_owned, judged, tree),
    depends_on: [judged.id],
    repairs,
    ...(judged.memory_queries ? { memory_queries: judged.memory_queries } : {}), // the judged work's search lines
    ...(judged.base ? { base: judged.base } : {}), // the same branch is judged from the same base
    ...(args.id ? { id: args.id } : {}),
  }, { worktree: tree, answers: refs.map((r) => r.id) });
  return { ...row, from_review: review.id };
}

module.exports = { fixFromReview, findingLine, verdictDetail, inheritedTree, ownedSet, brief, inFull };
