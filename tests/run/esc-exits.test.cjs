'use strict';
require('../helpers/tmp.cjs');
// esc-exits.test.cjs — the escalation wake names only exits that work. The wake is written when the hand-back lands; seconds later the release evaluation
// passes and the task is done, and then re-assign, cancel, evaluate and acceptance amend are refused. So the words must hold whichever way it goes: the lift that
// works in every state (a plan amend; of the root work's plan for a fix or a review) unconditionally, the others only as holding while the task is handed back.
// Through the real core (explain-cells.cjs seeds), the real derive and textOf.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const WR = require('../../src/run/wake-ref.cjs');

const test = guarded(nodeTest);
const ACT_WORDS = { reassign: /re-assign/, cancel: /cancel/, evaluate: /evaluate/, amend_acceptance: /acceptance amend/, amend_plan: /plan amend|amend of the root work's plan/ };
const actsIn = (clause) => Object.keys(ACT_WORDS).filter((a) => ACT_WORDS[a].test(clause));

// The wake the escalation makes, as derive and textOf build it for the seed.
async function wakeOf(seed) {
  const s = C.SEEDS[seed];
  const e = await M.env({ label: `esc-${seed}`.replace('/', '-'), attach: s.attach || {} });
  try {
    const c = await s.run(e);
    await e.poll();
    const snap = e.watcher.snapshot();
    const x = M.PW.derive({ ...snap, failures: snap.failures || [] }).find((o) => o.exception === 'escalation' && o.task_id === c.root);
    assert.ok(x, `${seed} made no escalation`);
    return PW.textOf(x);
  } finally { await e.close(); }
}
// What the wake says: the acts named as working whatever the state, and the acts named as holding while handed back.
function readWords(text) {
  const m = /^(.*?)Halted: (.*?)(?:\. A message alone lifts nothing)?\.$/.exec(text);
  assert.ok(m, `the exit words are present: ${text}`);
  const [any, held] = m[2].split(/; while handed back,|, or while handed back /);
  return { any: actsIn(any), held: held ? actsIn(held) : [] };
}

for (const [label, released, done] of [['own task', 'escalation/released', 'escalation/done'], ['a fix', 'escalation-on-fix/released', 'escalation-on-fix/done'], ['a review', 'escalation-on-review/released', 'escalation-on-review/done']]) {
  test(`${label}: the wake's words hold in the state it is written in and in the done state the evaluation leaves`, async () => {
    const text = await wakeOf(released);
    assert.doesNotMatch(text, /Halted until you re-assign, cancel, amend or evaluate it/, 'the old sentence');
    const { any, held } = readWords(text);
    assert.deepStrictEqual(any, ['amend_plan'], `only the plan amend is named unconditionally: ${text}`);
    assert.ok(held.length >= 2 && !held.includes('amend_plan'), `others are named as holding while handed back: ${text}`);
    const [rel, dn] = [await C.observeAll(released), await C.observeAll(done)];
    for (const [state, obs] of [['released', rel], ['done', dn]]) {
      for (const a of any) assert.ok(obs.acts[a].accepted && obs.acts[a].lifted, `${a} named for any state fails when ${state}: ${JSON.stringify(obs.acts[a])} in ${text}`);
    }
    for (const a of held) assert.ok(rel.acts[a].accepted && rel.acts[a].lifted, `${a} named as holding while handed back fails then: ${JSON.stringify(rel.acts[a])} in ${text}`);
  });
}

test('an exit that works once done is not named as the only one, nor an act that is refused then named without its condition', () => {
  for (const nonself of [false, true]) {
    for (const t of require('../../src/run/explain.cjs').escalationExits(nonself)) {
      const m = /while handed back/.exec(t);
      assert.ok(m, t);
      assert.deepStrictEqual(actsIn(t.slice(0, m.index)), ['amend_plan'], t);
    }
  }
});

test('long ids (53 and 64 characters) keep the exit words, with the ref inside 221 bytes', () => {
  for (const n of [53, 64]) {
    const task = `${'t'.repeat(n - 4)}-fix`, work = 'w'.repeat(n);
    for (const [t, w] of [[work, work], [task, work]]) {
      const x = { exception: 'escalation', task_id: w, field: 'none', seq: 1, key: 'k', trigger: { table: 'task', id: t, seq: 1 }, detail: { task: t, by: 'bld-fcb00845', kind: 'conflict', reason: 'the shared build folder was locked by another process again and again', planned: true } };
      const line = WR.withRef(PW.textOf(x), WR.shortRef('uid'));
      assert.ok(Buffer.byteLength(line) <= 221, `${Buffer.byteLength(line)}: ${line}`);
      assert.match(line, /plan amend(?: lifts it;|, or) while handed back/, line);
      assert.ok(line.includes(t), `the task id whole: ${line}`);
    }
  }
});

test('evaluate is named only as an evaluation to done: a bare "evaluate" lifts nothing when the gate still fails', () => {
  for (const nonself of [false, true]) for (const t of require('../../src/run/explain.cjs').escalationExits(nonself)) assert.ok(!/evaluate(?! to done)/.test(t), t);
});

test('a quoted reason keeps 40 bytes when a shorter wording gives them, with uuid ids too', () => {
  const id = '254010a3-1932-4c5a-bca6-8a0bed3bb46c', reason = "Should the 'retry' keep the old timeout? Please say which";
  for (const [t, w] of [[id, id], ['bbbbbbbb-1932-4c5a-bca6-8a0bed3bb46c', id]]) {
    const x = { exception: 'escalation', task_id: w, field: 'none', seq: 1, key: 'k', trigger: { table: 'task', id: t, seq: 1 }, detail: { task: t, by: 'builder-1', kind: 'question', reason, planned: true } };
    const text = PW.textOf(x);
    assert.ok(text.includes(reason.slice(0, 40)), `the first 40 bytes of the reason: ${text}`);
    assert.ok(Buffer.byteLength(WR.withRef(text, WR.shortRef('uid'))) <= 221);
  }
});
