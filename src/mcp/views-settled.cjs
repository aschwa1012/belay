'use strict';
// views-settled.cjs — what the orchestrator's default task_list does so that a long run's answer stays small (Claude Code refuses a tool
// answer past a limit). All of it works on the viewed rows, pure, and every cut is one `task_ids` call from being undone:
//  - bound: a row that still needs the orchestrator keeps what it acts on and loses long free text and repeats: the spec head is cut to
//    40 characters, the words of a blocked_by on a dependency repeat what depends_on says, a status sentence is cut, and the hand-back's time, the
//    always-true executable and holds_files flags go.
//  - collapse: a finished task that needs nothing (done and merged with a holding review, done with no branch to merge, or cancelled) is one
//    short row: id, state, merged, review state, and how many instruction files its work changes when it changes any. A fix round that is over
//    (its newest fix done) does not keep the row long.
//  - fit: when the answer is still over the budget, the oldest finished rows are left out and named by id in `settled_left_out`, but only if
//    that brings the answer under the budget. Otherwise rows that still need a look are cut to a stub (id, state, what holds or blocks it),
//    marked `stub: true`, until it fits: those blocked only by a dependency first, then open unblocked ones, released and assigned last,
//    the oldest first inside each; no row is ever left out of the answer without its id being in it.

const BUDGET = 9000; // bytes of the answer, under the 10 KB the orchestrator is shown beside the other tool answers
const SPEC_HEAD = 40;
const LEFT_OUT_NOTE = 140; // what the settled_left_out wrapper costs beside the ids
// A row with any other key is not settled: a field the core adds later is a fact to show, never to hide.
const BENIGN = new Set(['id', 'state', 'policy', 'integration', 'review', 'spec_head', 'branch', 'handoff', 'results', 'depends_on', 'repairs', 'answers', 'amended', 'holds_files', 'fix_round']);
const REVIEW_BENIGN = new Set(['state', 'id', 'fix', 'conflict', 'follow_ups_left']);
const cut = (s, n) => (typeof s !== 'string' || s.length <= n ? s : `${s.slice(0, n - 3)}...`);
const size = (x) => Buffer.byteLength(JSON.stringify(x));

function bound(t) {
  if (!t || typeof t !== 'object') return t;
  const out = { ...t };
  if (typeof out.spec_head === 'string') out.spec_head = cut(out.spec_head, SPEC_HEAD);
  if (out.holds_files === true) delete out.holds_files; // the common case of a task not yet merged; task_ids shows it
  if (out.blocked_by && typeof out.blocked_by === 'object') {
    const { text, ...b } = out.blocked_by;
    out.blocked_by = b.code === 'dep_not_done' && Array.isArray(out.depends_on) ? b : { ...b, ...(text !== undefined ? { text: cut(text, 80) } : {}) }; // the text of a dependency repeats depends_on and the states of its rows
  }
  if (out.handoff && typeof out.handoff === 'object') { const { at: _a, ...h } = out.handoff; out.handoff = h; }
  if (out.results && typeof out.results === 'object') {
    const { executable, ...r } = out.results;
    if (Array.isArray(r.failing)) r.failing = r.failing.map((f) => cut(f, 60));
    out.results = executable === false ? { executable, ...r } : r;
  }
  for (const k of ['evaluating', 'merging']) if (out[k] && typeof out[k] === 'object' && typeof out[k].text === 'string') out[k] = { ...out[k], text: cut(out[k].text, 60) };
  return out;
}

function settled(t) {
  if (!t || typeof t !== 'object') return false;
  if (t.fix_round && !(t.fix_round.fix && t.fix_round.fix.state === 'done')) return false; // its newest fix is still open; whether the refutation was answered is the review's state, below
  if (t.state === 'cancelled') return Object.keys(t).every((k) => BENIGN.has(k));
  if (t.state !== 'done' || !Object.keys(t).every((k) => BENIGN.has(k))) return false;
  if (t.results && (t.results.passed === false || t.results.flaky || t.results.timed_out || t.results.stale || t.results.uncommitted || (t.results.commit_convention || 0) > 0)) return false;
  if (t.review && (typeof t.review !== 'object' || t.review.state !== 'holds' || !Object.keys(t.review).every((k) => REVIEW_BENIGN.has(k)))) return false;
  if (t.branch) { const i = t.integration; return !!i && i.state === 'merged' && i.passed !== false && i.checks_passed !== false; }
  return !t.integration || t.integration.state === 'merged';
}

const short = (t) => ({ id: t.id, state: t.state, ...(t.integration && t.integration.state === 'merged' ? { merged: true } : {}), ...(t.review ? { review: t.review.state } : {}), ...(t.results && t.results.instruction_files > 0 ? { instruction_files: t.results.instruction_files } : {}) });
const stub = (t) => ({ id: t.id, state: t.state, stub: true, ...(t.lease && t.lease.holder ? { holder: t.lease.holder } : {}), ...(t.blocked_by && t.blocked_by.code ? { blocked_by: t.blocked_by.code } : {}), ...(t.review && typeof t.review === 'object' ? { review: t.review.state } : {}) });

// Leave out the oldest finished rows (by id) while that gains bytes; null when it cannot bring `total` under the budget.
function leaveOut(rows, total, budget) {
  const gone = [];
  const keep = rows.slice();
  let left = total + LEFT_OUT_NOTE;
  for (let i = 0; i < keep.length && left > budget; i++) {
    if (!keep[i].s) continue;
    const gain = size(keep[i].t) + 1 - (Buffer.byteLength(JSON.stringify(keep[i].t.id)) + 1);
    if (gain <= 0) continue;
    gone.push(keep[i].t.id);
    keep[i] = null;
    left -= gain;
  }
  return left > budget || !gone.length ? null : { rows: keep.filter(Boolean), gone };
}

function collapse(answer, { budget = BUDGET } = {}) {
  if (!answer || !Array.isArray(answer.tasks)) return answer;
  const rows = answer.tasks.map((t) => (settled(t) ? { s: true, t: short(t) } : { s: false, t: bound(t), raw: t }));
  const note = 'rows with only id, state, merged, review and instruction_files are finished (done or cancelled) and need nothing; task_ids gives one in full';
  const withNote = (r) => ({ ...answer, tasks: r.map((x) => x.t), ...(r.some((x) => x.s) ? { settled: note } : {}) });
  const out = (r, gone, stubs) => ({ ...withNote(r), ...(gone ? { settled_left_out: { count: gone.length, ids: gone, how: 'finished tasks, oldest first; task_ids gives each in full' } } : {}), ...(stubs ? { stubs: `${stubs} rows are cut to id, state and what holds them (stub: true); task_ids gives each in full` } : {}) });
  const base = withNote(rows);
  const total = size(base);
  if (total <= budget) return base;
  const lo = leaveOut(rows, total, budget);
  if (lo) return out(lo.rows, lo.gone, 0);
  // Leaving finished rows out is not enough: cut the oldest rows that still need a look to a stub, one at a time, until it fits.
  const cur = rows.slice();
  let now = total;
  let stubs = 0;
  // The rows the orchestrator can do least about go first, oldest first inside each kind: blocked only by a dependency, then open and
  // unblocked, then every other (released, assigned: a hand-back to read, a check that failed, a review in flight) last.
  const rank = (t) => (t.blocked_by && t.blocked_by.code === 'dep_not_done' ? 0 : t.state === 'open' && !t.blocked_by ? 1 : 2);
  const order = cur.map((_, i) => i).filter((i) => !cur[i].s).sort((a, b) => rank(cur[a].raw) - rank(cur[b].raw) || a - b);
  for (const i of order) {
    if (now <= budget) break;
    const s = stub(cur[i].raw);
    if (size(s) >= size(cur[i].t)) continue;
    now += size(s) - size(cur[i].t);
    cur[i] = { s: false, t: s };
    stubs += 1;
  }
  const again = now > budget ? leaveOut(cur, now, budget) : null;
  return again ? out(again.rows, again.gone, stubs) : out(cur, null, stubs);
}

module.exports = { collapse, settled, bound, BUDGET };
