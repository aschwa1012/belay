'use strict';
require('../helpers/tmp.cjs');
// review-state-strict.test.cjs — a work with several reviews may only be held LESS often than before: for a work W with two reviews (every verdict, every order of
// creation and decision, on the work or on its fix, with no fix, a done fix, a cancelled fix and a fix that answers nothing), no case that the rule before the change
// did not hold is held now. The rule before is kept as a fixture (tests/fixtures/review-state-base.cjs). Pure: a hand-built index, as review-state.test.cjs does.

const { test } = require('node:test');
const assert = require('node:assert');
const NEW = require('../../src/core/review-state.cjs');
const OLD = require('../fixtures/review-state-base.cjs');

const V = ['H', 'X', 'P', 'S']; // holds, refuted, pending (undecided), stale (judged then amended)
function perms(a) { if (a.length <= 1) return [a]; const out = []; a.forEach((x, i) => perms(a.slice(0, i).concat(a.slice(i + 1))).forEach((p) => out.push([x, ...p]))); return out; }

function rowOf(id, v, on, at, by) {
  const base = { id, acceptance: { verdict: true }, depends_on: [on], run_id: 'r', handoff: { by, at } };
  if (v === 'H') return { ...base, state: 'done', results: { evaluated_at: at, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  if (v === 'X') return { ...base, state: 'released', results: { evaluated_at: at, checks: [{ kind: 'verdict', executable: true, passed: false }] } };
  if (v === 'S') return { ...base, state: 'released', results: { stale: true, evaluated_at: at, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  return { ...base, state: 'assigned', results: null, handoff: null };
}
const index = (tasks, born, fixes) => {
  const reviewsOf = new Map();
  for (const r of tasks.filter((t) => t.acceptance)) reviewsOf.set(r.depends_on[0], (reviewsOf.get(r.depends_on[0]) || []).concat(r));
  return { byId: new Map(tasks.map((t) => [t.id, t])), born, rootOf: (t) => t.repairs || t.id, reviewsOf, fixesOf: new Map(fixes.length ? [['W', fixes]] : []), caps: new Map(), notice: new Map() };
};
const both = (W, ix) => ({ o: OLD.ofTask(W, ix), n: NEW.ofTask(W, ix) });

test('two reviews of a work, every verdict and order: nothing is held now that was not held before', () => {
  let cases = 0, stricter = 0;
  for (const fixKind of ['none', 'F', 'Fcancel', 'Fbare']) for (const v1 of V) for (const v2 of V) {
    for (const t1 of fixKind === 'none' ? ['W'] : ['W', 'F']) for (const t2 of fixKind === 'none' ? ['W'] : ['W', 'F']) {
      const ev = ['b1', 'b2'];
      if (v1 !== 'P') ev.push('d1');
      if (v2 !== 'P') ev.push('d2');
      if (fixKind !== 'none') ev.push('bF');
      for (const p of perms(ev)) {
        const at = (e) => p.indexOf(e) + 1;
        if ((v1 !== 'P' && at('d1') < at('b1')) || (v2 !== 'P' && at('d2') < at('b2')) || (t1 === 'F' && at('b1') < at('bF')) || (t2 === 'F' && at('b2') < at('bF'))) continue;
        const W = { id: 'W', state: 'done', run_id: 'r', depends_on: [] };
        const r1 = rowOf('R1', v1, t1, v1 === 'P' ? null : at('d1') * 10, 'rv1'), r2 = rowOf('R2', v2, t2, v2 === 'P' ? null : at('d2') * 10, 'rv2');
        const tasks = [W, r1, r2];
        let F = null;
        if (fixKind !== 'none') {
          const answers = fixKind === 'Fbare' ? [] : [r1, r2].filter((r) => r.depends_on[0] === 'W' && r.state === 'released' && !r.results.stale && r.results.evaluated_at < at('bF') * 10).map((r) => r.id);
          F = { id: 'F', state: fixKind === 'Fcancel' ? 'cancelled' : 'done', repairs: 'W', depends_on: ['W'], run_id: 'r', answers };
          tasks.push(F);
        }
        const born = new Map([['W', { s: 0, at: 0 }], ['R1', { s: at('b1'), at: at('b1') * 10 }], ['R2', { s: at('b2'), at: at('b2') * 10 }]]);
        if (F) born.set('F', { s: at('bF'), at: at('bF') * 10 });
        const { o, n } = both(W, index(tasks, born, F ? [F] : []));
        cases += 1;
        assert.ok(!(n.state === 'holds' && o.state !== 'holds'), `held now, not before: ${fixKind} R1=${v1}@${t1} R2=${v2}@${t2} ${p.join('<')} old ${o.state} new ${n.state}`);
        if (o.state === 'holds' && n.state !== 'holds') stricter += 1;
      }
    }
  }
  assert.ok(cases > 2000, `${cases} cases`);
  assert.ok(stricter > 0, 'and some are held less');
});

test('three reviews: a review of the work made after a fix, or a conflict fix, is still waited for', () => {
  const W = { id: 'W', state: 'done', run_id: 'r', depends_on: [] };
  const R1 = rowOf('R1', 'X', 'W', 20, 'rv1'), RR = rowOf('RR', 'H', 'F', 40, 'rv1'), R3 = rowOf('R3', 'P', 'W', null, 'rv3');
  const F = { id: 'F', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r', answers: ['R1'] };
  const born = new Map([['W', { s: 0, at: 0 }], ['R1', { s: 1, at: 10 }], ['F', { s: 2, at: 30 }], ['RR', { s: 3, at: 35 }], ['R3', { s: 4, at: 50 }]]);
  const { o, n } = both(W, index([W, R1, RR, R3, F], born, [F]));
  assert.deepStrictEqual([o.state, n.state], ['pending', 'pending']);
  assert.deepStrictEqual(n.panel, { of: 2, holds: 1, pending: ['R3'] });
});

test('the panel stands for one reviewer who is re-reviewing, and for a hold on the work beside a pending review of its fix', () => {
  const W = { id: 'W', state: 'done', run_id: 'r', depends_on: [] };
  const F = { id: 'F', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r', answers: ['R1'] };
  const R1 = rowOf('R1', 'X', 'W', 20, 'rv1'), RR = rowOf('RR', 'P', 'F', null, 'rv1');
  const one = NEW.ofTask(W, index([W, R1, RR, F], new Map([['W', { s: 0, at: 0 }], ['R1', { s: 1, at: 10 }], ['F', { s: 2, at: 30 }], ['RR', { s: 3, at: 35 }]]), [F]));
  assert.strictEqual(one.panel, undefined, 'one reviewer re-reviewing is not a panel');
  const R2 = rowOf('R2', 'H', 'W', 15, 'rv2'), RP = rowOf('RP', 'P', 'F', null, 'rv3');
  const F2 = { ...F, answers: [] };
  const two = NEW.ofTask(W, index([W, R2, RP, F2], new Map([['W', { s: 0, at: 0 }], ['R2', { s: 1, at: 5 }], ['F', { s: 2, at: 30 }], ['RP', { s: 3, at: 35 }]]), [F2]));
  assert.deepStrictEqual([two.state, two.panel], ['pending', { of: 2, holds: 1, pending: ['RP'] }]);
});
