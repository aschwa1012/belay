'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// wake-fit.test.cjs — a policy wake with its delivery ref is at most 221 bytes, its ids whole and its remedy present; only the quoted middle
// (a worker's reason, an error's detail) gives way, cut with an ellipsis. Ids of real length, long reasons.

const { test } = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');
const WR = require('../../src/run/wake-ref.cjs');

const ID40 = 'billing-export-pipeline-stage-two-fix-1x';
const LONG = 'x'.repeat(5) + ' the second mutation run on a scratch copy in scratch/mut could not finish because the shared build folder was locked by another process again and again '.repeat(3);
const trig = (id, seq = 367) => ({ table: 'task', id, seq });
const ex = (exception, task_id, field, detail, trigger = trig(task_id)) => ({ exception, task_id, field, detail, trigger, seq: 1, key: 'k' });
const wake = (e) => { const text = PW.textOf(e); const line = WR.withRef(text, WR.shortRef('uid')); return { text, line }; };
const fits = (e, { ids = [], remedy = [] }) => {
  const { text, line } = wake(e);
  assert.ok(Buffer.byteLength(line) <= 221, `${Buffer.byteLength(line)} bytes: ${line}`);
  assert.ok(text.length > 0 && !text.includes('\uFFFD'));
  assert.ok(line.endsWith(')') && / \(ref [0-9a-f]{8}\)$/.test(line), 'the ref is whole');
  for (const id of ids) assert.ok(new RegExp(`(^|[^A-Za-z0-9._-])${id}(?![A-Za-z0-9_-])`).test(text), `id ${id} whole in: ${text}`);
  for (const r of remedy) assert.ok(text.includes(r), `remedy "${r}" in: ${text}`);
  return text;
};
const EXIT = 'while handed back'; // every tier of the exit words has it (explain.cjs escalationExits)
const EXIT_FULL = 'Halted: a plan amend of t1 lifts it in any state; while handed back, so do re-assign, cancel, evaluate to done or acceptance amend.';

test('escalation: the live text, a task of its own, a fix with two ids, a review', () => {
  const t1 = fits(ex('escalation', 't2-tests', 'none', { task: 't2-tests', by: 'bld-fcb00845', kind: 'blocked', reason: 'A command (second mutation run on a scratch copy in scratch/mut, ' + LONG, planned: true }), { ids: ['t2-tests', 'bld-fcb00845'], remedy: [EXIT] });
  assert.match(t1, /\.\.\.".*Halted/, 'the reason is cut in the middle with an ellipsis');
  for (const [task, work] of [['bs-core-followup-1-review', 'bs-core-followup-1'], ['t4-stale-fix-1-review', 't4-stale-fix-1'], [ID40, `${ID40}-review`], [`${ID40}-review`, ID40]]) {
    fits(ex('escalation', work, 'none', { task, by: 'bld-fcb00845', kind: 'question', reason: LONG, planned: true }), { ids: [task], remedy: ['while handed back'] });
  }
  fits(ex('escalation', 'a'.repeat(64), 'none', { task: 'b'.repeat(64), by: 'bld-fcb00845', kind: 'conflict', reason: LONG, planned: true }), { remedy: ['while handed back'] });
  fits(ex('escalation', ID40, 'none', { task: ID40, by: 'bld-fcb00845', kind: 'spec', reason: LONG, planned: false }), { ids: [ID40], remedy: ['No plan: answer as you see fit.'] });
});

test('escalation: a short reason is quoted whole', () => {
  const t = fits(ex('escalation', 't1', 'none', { task: 't1', by: 'w', kind: 'question', reason: 'which branch?', planned: true }), { ids: ['t1'], remedy: [EXIT_FULL] });
  assert.ok(t.includes('"which branch?"'));
});

test('escalation: the exit names the task whose plan to amend: a follow-up itself, the root work of a review', () => {
  for (const [task, work] of [['h-orders-followup-1', 'h-orders-followup-1'], ['h-orders-review', 'h-orders']]) {
    fits(ex('escalation', work, 'none', { task, by: 'bld-fcb00845', kind: 'question', reason: LONG, planned: true }), { ids: [task], remedy: [`plan amend of ${work}`, EXIT] });
  }
});

test('E8: the live text keeps its code and its remedy; the middle of the error gives way', () => {
  const err = 'E_SELF_REVIEW: task t4-stale-fix-1 was built by the worker that would review it, and the plan gives the review to that worker, so give the review to a different worker';
  const t = fits(ex('E8', 't4-stale', 're_review', { step: 're_review', error: err }, trig('t4-stale-fix-1')), { ids: ['t4-stale', 't4-stale-fix-1'], remedy: ['E_SELF_REVIEW', 'another reviewer', 'then integrate', 'Halted.'] });
  assert.match(t, /\.\.\./);
  fits(ex('E8', ID40, 'integrate', { step: 'integrate', error: `E_GIT: ${'the integration worktree cannot be written '.repeat(8)}Filename too long` }, trig(`${ID40}-review`)), { ids: [ID40], remedy: ['E_GIT', 'Filename too long'] });
});

test('every other exception, with long ids and long details', () => {
  const T = `${ID40}-review`, W = ID40, tr = trig(T);
  fits(ex('E1', W, 'fix', { review: T }, tr), { ids: [W], remedy: ['fix_from_review makes the fix; assign it.', 'Halted.'] });
  fits(ex('E1', W, 're_review', { unreviewed: true }, tr), { ids: [W], remedy: ['review it (depends_on it) or merge', 'Halted.'] });
  fits(ex('E1', W, 'review', { merged: true, review: T }, tr), { ids: [W], remedy: ['fix_from_review with worker_id makes one', 'Halted.'] });
  fits(ex('E2', W, 'fix', { review: T, used: 2, max: 2, hard: 4, hard_left: 2, titles: [LONG.slice(0, 60), 'second finding title here'] }, trig(T)), { ids: [W], remedy: ['fix_from_review adds one', 'Halted.'] });
  fits(ex('E2', W, 'fix', { cause: 'E_GIT', used: 2, max: 2, last: LONG, task: W }, trig(T)), { ids: [W], remedy: ['Halted.'] });
  fits(ex('E3', W, 'integrate', { files: 3, task: T }, { table: 'integration', id: 'integration-id-of-real-length-aaaaaaaa', seq: 21 }), { ids: [W], remedy: ['Halted.'] });
  fits(ex('E5', W, 'review', { task: T, error: 'E_CHECKS', failing: ['npm test --silent', LONG.slice(0, 60)] }, tr), { ids: [W], remedy: ['Halted.'] });
  fits(ex('E6', W, 'none', { task: T, concurrent: [{ name: LONG.slice(0, 50), n: 3 }] }, tr), { ids: [W] });
  fits(ex('E7', W, 'none', { review: T, n: 3, titles: [LONG.slice(0, 80), 'another finding'] }, tr), { ids: [W] });
  fits(ex('E9', W, 'fix', { step: 'fix', error: LONG }, tr), { ids: [W] });
  fits(ex('E13', W, 'none', { task: T, commands: [LONG.slice(0, 80), 'npm test'] }, tr), { ids: [W], remedy: ['Not a halt'] });
  // The merge form says the head is unchecked and what to do at every id length, and never says "halts nothing" (later work waits behind an unchecked head).
  for (const again of [false, true]) for (const n of [8, 36, 64]) for (const m of [8, 40, 64]) {
    const id = 'a'.repeat(n), tid = 'i'.repeat(m);
    const t = fits(ex('E13', id, 'merge', { merge: true, again, task: id, commands: [LONG.slice(0, 80), 'npm test', 'npm run lint'] }, { table: 'integration', id: tid, seq: 99999 }), { ids: [id], remedy: ['nchecked', 'integrate again'] });
    assert.ok(!/narrow|[Hh]alts nothing|Not a halt/.test(t), t);
    if (again) assert.match(t, /split/, `a check cut twice is told to be split: ${t}`);
  }
});

test('multi-byte characters at the cut never leave a broken character', () => {
  const t = fits(ex('escalation', 't1', 'none', { task: 't1', by: 'w', kind: 'question', reason: 'é漢字😀'.repeat(60), planned: true }), { ids: ['t1'], remedy: [EXIT] });
  assert.ok(!/\uFFFD/.test(t));
});

const UU = (n) => `${String(n).padStart(8, '0')}-1111-2222-3333-444455556666`;

test('E8 of a self-review at uuid ids, with the delivery ref: says "cannot judge", never "judged"; a re_review still says integrate', () => {
  const W = 'rev-1a2b3c4d', err = `E_SELF_REVIEW: worker ${W} held a lease on ${UU(1)}, which the review judges; a worker cannot judge its own work or the fixes of it, so give the review to a different worker (${W} was not restarted)`;
  for (const field of ['review', 're_review']) {
    const t = fits(ex('E8', UU(1), field, { step: field, error: err }, trig(UU(2))), { ids: [UU(1)], remedy: ['E_SELF_REVIEW', W, 'cannot judge', 'another reviewer', 'Halted.'] });
    assert.ok(!/judged/.test(t), t);
    assert.strictEqual(/then integrate/.test(t), field === 're_review', t);
  }
});

test('E8 stop wake at uuid ids keeps its way out; the id of the stopped worker takes what is left', () => {
  const t = fits(ex('E8', UU(1), 'build', { step: 'build', error: `builder ${UU(7)} stopped by orchestrator; task_assign the task` }, trig(UU(2))), { ids: [UU(1)], remedy: ['task_assign the task', 'Halted.'] });
  assert.ok(!/\(\S*\.\.\.\S*\)/.test(t) || t.includes('task_assign the task'));
});

test('E5 could not judge keeps its count and its pointer at uuid ids', () => {
  const left = `6/7 no usable verdict (task_list): ${[1, 2, 3, 4, 5, 6].map(UU).join(', ')}`;
  const t = fits(ex('E5', UU(1), 'null', { executable: false, task: UU(99), left_out: left }, trig(UU(99))), { ids: [UU(99)], remedy: ['Halted.'] });
  assert.match(t, /could not judge: \d\/7 [a-z ]+ \(task_list\)/);
});

test('an error text in accented and CJK characters keeps its final clause', () => {
  const err = `E_GIT: ${'échec de l’écriture 漢字 '.repeat(12)}Filename too long`;
  fits(ex('E8', 't1', 'integrate', { step: 'integrate', error: err }, trig('t1-review')), { ids: ['t1'], remedy: ['E_GIT', 'Filename too long'] });
  fits(ex('E8', UU(1), 'integrate', { step: 'integrate', error: err }, trig(UU(2))), { ids: [UU(1)], remedy: ['E_GIT', 'Filename too long'] });
});

test('E1 merged work keeps its facts at 64-character ids, naming the ids only when they fit', () => {
  const w = 'w'.repeat(64);
  fits(ex('E1', w, 'fix', { review: 'r'.repeat(36), merged: true }, trig(w)), { remedy: ['Merged work refuted', 'no fix made or planned', 'fix_from_review with worker_id', 'review and merge it.', 'Halted.'] });
});

test('an error that ends in a long id keeps that id whole or leaves it out, never a fragment', () => {
  const id = `${ID40}-fix-1-review`;
  const err = `E_SELF_REVIEW: the task could not be assigned because the plan gives this review to the builder that made the work for task ${id}`;
  const t = fits(ex('E8', 't4-stale', 're_review', { step: 're_review', error: err }, trig('t4-stale-fix-1')), { ids: ['t4-stale'], remedy: ['E_SELF_REVIEW', 'Halted.'] });
  assert.ok(t.includes(id) || !/billing|export|pipeline|stage/.test(t.replace('t4-stale', '')), `no fragment of the id: ${t}`);
  const left = `7/7 no usable verdict (task_list): ${[1, 2, 3].map(UU).join(', ')}`;
  const t5 = fits(ex('E5', ID40, 'review', { executable: false, task: id, left_out: left }, trig(id)), { remedy: ['Halted.'] });
  assert.match(t5, /could not judge: 7\/7 [a-z ]+ \(task_list\)/);
});

// ---- The enumeration: every text-building branch of textOf, every id-bearing field at 8, 30, 40, 53 and 64 characters (all long at once, and
// each alone), a 400-character or multibyte reason or error, the ref appended. The line is at most 221 bytes, valid UTF-8, holds every id whole or
// not at all (no prefix and no suffix of an id stands alone), and holds its exit or remedy words.
const ID_FIELDS = ['task', 'trig', 'dt', 'rev', 'by', 'wk', 'shar'];
const mkId = (field, n) => { const mark = `-e${field}`; return (`zq${field}-` + '0123456789'.repeat(8)).slice(0, Math.max(n, 8) - mark.length) + mark; }; // a unique start and a unique end, so a fragment of either is recognised
const WIDE = 'é漢字😀 a long reason with words and more words that keep going and going '.repeat(8);
const PLAIN = 'the second mutation run could not finish because the shared folder stayed locked '.repeat(6);
const EXITW = 'while handed back'; // every tier of an escalation's exit words, whatever the ids (explain.cjs escalationExits)
const VARIANTS = [
  ['escalation own task', (i) => ex('escalation', i.task, 'none', { task: i.task, by: i.by, kind: 'blocked', reason: PLAIN, planned: true }), [EXITW]],
  ['escalation fix with two ids', (i) => ex('escalation', i.task, 'none', { task: i.dt, by: i.by, kind: 'question', reason: WIDE, planned: true }), [EXITW]],
  ['escalation unplanned', (i) => ex('escalation', i.task, 'none', { task: i.dt, by: i.by, kind: 'spec', reason: PLAIN, planned: false }), ['No plan: answer as you see fit.']],
  ['E1 unreviewed', (i) => ex('E1', i.task, 'review', { unreviewed: true }, trig(i.trig)), ['review it (depends_on it) or merge']],
  ['E1 outside plan', (i) => ex('E1', i.task, 'outside_plan', {}, trig(i.trig)), ['review and merge it yourself']],
  ['E1 merged', (i) => ex('E1', i.task, 'fix', { merged: true, review: i.rev }, trig(i.trig)), ['no fix made or planned', 'review and merge it.']],
  ['E1 no step, fix', (i) => ex('E1', i.task, 'fix', { review: i.rev }, trig(i.trig)), ['fix_from_review makes the fix; assign it.']],
  ['E1 no step, re_review', (i) => ex('E1', i.task, 're_review', { review: i.rev }, trig(i.trig)), ['The plan has no re_review step']],
  ['E2 cap', (i) => ex('E2', i.task, 'fix', { review: i.trig, used: 2, max: 2, hard: 4, hard_left: 2, titles: [WIDE.slice(0, 60), PLAIN.slice(0, 50)] }, trig(i.trig)), ['Fix cap reached', 'fix_from_review adds one']],
  ['E2 hard spent', (i) => ex('E2', i.task, 'fix', { review: i.rev, used: 2, max: 2, hard: 4, hard_left: 0, titles: [] }, trig(i.trig)), ['no further fix is possible']],
  ['E2 cause', (i) => ex('E2', i.task, 'fix', { cause: 'E_GIT', used: 2, max: 2, last: `${PLAIN} ${i.dt}`, task: i.dt }, trig(i.trig)), ['Fix cap']],
  ['E2 conflict cause', (i) => ex('E2', i.task, 'integrate', { cause: 'conflict', conflict: true, used: 3, max: 3, last: PLAIN, task: i.dt }, trig(i.trig)), ['Conflict bound']],
  ['E3', (i) => ex('E3', i.task, 'integrate', { files: 3, task: i.dt }, { table: 'integration', id: i.trig, seq: 21 }), ['Integrate conflict']],
  ['E5 could not judge', (i) => ex('E5', i.task, 'review', { executable: false, task: i.dt, left_out: `7/7 no usable verdict (task_list): ${i.rev}, ${i.wk}, ${i.shar}, ${i.by}` }, trig(i.trig)), ['(task_list)']],
  ['E5 failed', (i) => ex('E5', i.task, 'review', { task: i.dt, error: 'E_CHECKS', failing: [PLAIN.slice(0, 40), i.rev] }, trig(i.trig)), ['evaluation failed']],
  ['E5 cannot start', (i) => ex('E5', i.task, 'none', { task: i.dt, no_start: 'pnpm', run_level: true }, trig(i.trig)), ['"pnpm"', 'cannot start', 'Replace merge_checks', 'then task_evaluate.']],
  ['E6 flaky', (i) => ex('E6', i.task, 'none', { task: i.dt, flaky: true }, trig(i.trig)), ['passed on a retry (flaky)']],
  ['E6 concurrent', (i) => ex('E6', i.task, 'none', { task: i.dt, concurrent: [{ name: PLAIN.slice(0, 50), n: 3 }] }, trig(i.trig)), ['failed beside other evaluations']],
  ['E7', (i) => ex('E7', i.task, 'none', { review: i.rev, n: 3, titles: [WIDE.slice(0, 80), PLAIN.slice(0, 40)] }, trig(i.trig)), ['holds with 3 should-fix']],
  ['E9', (i) => ex('E9', i.task, 'fix', { step: 'fix', error: `${PLAIN} ${i.dt}` }, trig(i.trig)), ['Step fix not taken']],
  ['E13', (i) => ex('E13', i.task, 'none', { task: i.dt, commands: [PLAIN.slice(0, 80), 'npm test', 'npm run lint'] }, trig(i.trig)), ['Not a halt']], // the statement stays at every id length
  ['E14', (i) => ex('E14', i.task, 'merge', { merge: i.trig, commands: [PLAIN.slice(0, 40), 'npm test'] }, { table: 'integration', id: i.trig, seq: 367 }), ['and merge', 'task_create tree_of this task, task_assign, integrate.']],
  ['E8 stop', (i) => ex('E8', i.task, 'build', { step: 'build', error: `builder ${i.wk} stopped by orchestrator; task_assign the task` }, trig(i.trig)), ['task_assign the task']],
  ['E8 sharer', (i) => ex('E8', i.task, 'integrate', { step: 'integrate', error: `E_SHARER: a task the work shares a tree with is not held; sharer ${i.shar}` }, trig(i.trig)), ['not held']],
  ['E8 fix_checks', (i) => ex('E8', i.task, 'fix_checks', { step: 'fix_checks', error: `${PLAIN} ${i.dt}` }, trig(i.trig)), ['fix_checks:']],
  ['E8 generic', (i) => ex('E8', i.task, 're_review', { step: 're_review', error: `E_SELF_REVIEW: task ${i.dt} ${WIDE} so give the review to a different worker` }, trig(i.trig)), ['E_SELF_REVIEW']],
];
const LENGTHS = [8, 30, 40, 53, 64];

// A line's words, with every known id (whole) and the ref taken out, punctuation stripped from each end.
const wordsOf = (line, ids) => {
  let t = line.replace(/ \(ref [0-9a-f]{8}\)$/, '');
  for (const id of [...Object.values(ids)].sort((a, b) => b.length - a.length)) t = t.split(id).join(' ');
  return t.split(/\s+/).map((w) => w.replace(/^[("';:,.]+|[)"';:,.]+$/g, '').replace(/\.\.\.$/, '')).filter(Boolean);
};
const MIDDLE_WORDS = new Set([PLAIN, WIDE, 'so give the review to a different worker', 'the second mutation run could not finish', 'task'].join(' ').split(/\s+/).map((w) => w.replace(/^[("';:,.]+|[)"';:,.]+$/g, '')));
const VOCAB = new Set(); // every word the builders themselves place, from builds with a one-word middle at every id length: the fixed words and their shorter tiers
function learn() {
  // An escalation's longest exit wordings fit only beside ids shorter than the 8 characters learned from below, so their fixed words are read from their builder.
  for (const nonself of [false, true]) for (const t of require('../../src/run/explain.cjs').escalationExits(nonself, 'zz')) for (const w of wordsOf(t, { task: 'zz' })) VOCAB.add(w);
  const ok = { ...Object.fromEntries(ID_FIELDS.map((f) => [f, mkId(f, 8)])) };
  for (const [, build] of VARIANTS) {
    for (const L of LENGTHS) {
      for (const mode of ['all', ...ID_FIELDS.map((f) => `only ${f}`)]) {
        const ids = Object.fromEntries(ID_FIELDS.map((f) => [f, mode === 'all' || mode === `only ${f}` ? mkId(f, L) : ok[f]]));
        for (const w of wordsOf(PW.textOf(build(ids)), ids)) VOCAB.add(w);
      }
    }
  }
}

function checkLine(name, L, mode, e, ids, musts, plainWords = false) {
  const text = PW.textOf(e);
  const line = WR.withRef(text, WR.shortRef('uid'));
  const where = `${name} len ${L} ${mode}: ${line}`;
  assert.ok(Buffer.byteLength(line) <= 221, `${Buffer.byteLength(line)} bytes, ${where}`);
  assert.ok(!line.includes('�') && Buffer.from(line, 'utf8').toString('utf8') === line, `valid UTF-8, ${where}`);
  assert.ok(/ \(ref [0-9a-f]{8}\)$/.test(line), `ref whole, ${where}`);
  const all = Object.values(ids);
  for (const id of all) {
    const kmin = plainWords ? (id.includes('-') ? id.indexOf('-') + 2 : id.length) : 6; // an id made of ordinary words has ordinary words as its starts
    for (let k = kmin; k < id.length; k += 1) {
      const p = id.slice(0, k);
      for (let at = line.indexOf(p); at >= 0; at = line.indexOf(p, at + 1)) assert.ok(all.some((o) => line.startsWith(o, at)), `a prefix of ${id} stands alone, ${where}`);
    }
    if (!plainWords) {
      const sfx = id.slice(id.lastIndexOf('-e')); // the unique end mark
      for (let at = line.indexOf(sfx); at >= 0; at = line.indexOf(sfx, at + 1)) assert.ok(line.startsWith(id, at - (id.length - sfx.length)), `a suffix of ${id} stands alone, ${where}`);
    }
  }
  for (const m of [...musts, ...(PW.HALTING.has(e.exception) && e.exception !== 'escalation' ? ['Halted.'] : [])]) assert.ok(text.includes(m), `"${m}" missing, ${where}`);
  // Nothing outside the one middle is altered: every word that is not an id, the ref or part of the middle is a word a builder places.
  for (const w of wordsOf(line, ids)) assert.ok(VOCAB.has(w) || MIDDLE_WORDS.has(w), `altered or foreign word "${w}", ${where}`);
}

test('enumeration: every text-building branch, every id field at 8 to 64 characters, all long and each alone', () => {
  learn();
  let combos = 0;
  const failures = [];
  for (const [name, build, musts] of VARIANTS) {
    for (const L of LENGTHS) {
      for (const mode of ['all', ...ID_FIELDS.map((f) => `only ${f}`)]) {
        if (mode !== 'all' && L === 8) continue;
        const ids = Object.fromEntries(ID_FIELDS.map((f) => [f, mkId(f, mode === 'all' || mode === `only ${f}` ? L : 8)]));
        combos += 1;
        try { checkLine(name, L, mode, build(ids), ids, musts); } catch (err) { failures.push(String(err.message).slice(0, 400)); }
      }
    }
  }
  console.log(`# enumeration combinations: ${combos}, failing: ${failures.length}`);
  assert.ok(combos > 500, `combinations covered: ${combos}`);
  assert.deepStrictEqual(failures.slice(0, 60), []);
});

// Ids that are ordinary words of the wake's own vocabulary, and sibling ids that share a prefix (one inside the error text beside the task's).
const WORD_IDS = ['review-cleanup', 'worker-pool', 'evaluate-all', 'fix-from-review', 'task-assign', 'halted', 'amend-it', 'worker_id', 'fix_from_review'];
test('enumeration: ids that are words of the wake vocabulary, and sibling ids, leave every fixed word unaltered', () => {
  let combos = 0;
  const failures = [];
  const sets = [];
  for (let n = 0; n < WORD_IDS.length; n += 1) sets.push(Object.fromEntries(ID_FIELDS.map((f, k) => [f, WORD_IDS[(n + k) % WORD_IDS.length]]))); // rotations, every id in every field
  for (const w of WORD_IDS) sets.push(Object.fromEntries(ID_FIELDS.map((f) => [f, w]))); // one word in every field
  sets.push({ task: 't4-stale-fix-1', trig: 't4-stale-fix-1', dt: 't4-stale-fix-2', rev: 't4-stale-fix-3', by: 'bld-fcb00845', wk: 't4-stale-fix-12', shar: 't4-stale-fix-1-review' });
  for (const [name, build, musts] of VARIANTS) {
    for (const ids of sets) {
      combos += 1;
      try { checkLine(name, 0, JSON.stringify(Object.values(ids)), build(ids), ids, musts, true); } catch (err) { failures.push(String(err.message).slice(0, 400)); }
    }
  }
  console.log(`# word-id combinations: ${combos}, failing: ${failures.length}`);
  assert.deepStrictEqual(failures.slice(0, 40), []);
});

test('the review probes, exactly: an id that is a word of the wake leaves every fixed word whole; a sibling id is whole or absent', () => {
  const line = (e) => PW.textOf(e);
  const rc = 'review-cleanup';
  assert.match(line(ex('E1', rc, 'fix', { review: 'rv' }, trig('rv'))), /fix_from_review makes the fix; assign it\./);
  assert.match(line(ex('E1', rc, 're_review', { unreviewed: true }, trig(rc))), /field re_review\. Unreviewed fix: review it \(depends_on it\) or merge\./);
  assert.match(line(ex('E8', 'worker-pool', 'build', { step: 'build', error: 'builder worker-pool stopped by orchestrator; task_assign the task' }, trig('worker-pool'))), /task_assign the task/);
  assert.match(line(ex('escalation', 't1', 'none', { task: 't1', by: 'worker-12', kind: 'question', reason: 'which worker_id should the build use?', planned: true })), /which worker_id should the build use\?/);
  assert.match(line(ex('E9', 'evaluate-all', 'fix', { step: 'fix', error: 'evaluate it again' }, trig('evaluate-all'))), /Step fix not taken: evaluate it again/);
  const t = line(ex('E8', 't4-stale-fix-1', 're_review', { step: 're_review', error: 'E_SELF_REVIEW: task t4-stale-fix-2 was built by the worker that would review it, so give the review to a different worker' }, trig('t4-stale-fix-1')));
  assert.ok(t.includes('t4-stale-fix-2'), `the sibling stays whole: ${t}`);
  const t2 = line(ex('E8', 't4-stale-fix-1', 're_review', { step: 're_review', error: `E_SELF_REVIEW: ${'a long cause of the failure '.repeat(8)}task t4-stale-fix-2 was built by the worker, so give the review to a different worker` }, trig('t4-stale-fix-1')));
  assert.ok(!/t4-stale-fix-2/.test(t2) || t2.includes('task t4-stale-fix-2'), t2);
  assert.ok(!/fix-2\b/.test(t2.replace('t4-stale-fix-2', '')), t2);
});
