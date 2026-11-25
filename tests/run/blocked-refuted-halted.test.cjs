'use strict';
// Done work whose review refuted it and whose fix cap is reached is halted: no builder fixes it. task_list's blocked line (row-facts.cjs)
// says what lifts the halt, in explain.cjs's words, not "its builder fixes it first".
const test = require('node:test');
const assert = require('node:assert/strict');
require('../helpers/tmp.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');

for (const seed of ['E2/done', 'E2/done-soft']) {
  test(`${seed}: the blocked line names the halt and its lift`, async () => {
    const e = await M.env({ label: `blocked-${seed.replace('/', '-')}`, attach: C.SEEDS[seed].attach });
    try {
      const made = await C.SEEDS[seed].run(e);
      await e.poll();
      const run = (await e.h.run.get({})).run;
      const call = (m, a) => { const [ns, fn] = m.split('.'); return e.h[ns][fn](a || {}); };
      const f = await require('../../src/run/row-facts.cjs').facts({ call, runId: M.RUN, run });
      const b = f.blocked.get(made.root);
      assert.equal(b.code, 'halted', JSON.stringify(b));
      assert.match(b.text, /halted by E2/);
      assert.match(b.text, /plan amend/);
      assert.doesNotMatch(b.text, /its builder fixes it first/);
    } finally { await e.close(); }
  });
}
