'use strict';
require('../helpers/tmp.cjs');
// A stall wake that names a halted task keeps the words that lift it (the remedy) as long as it names the halted id, even when crowded with uuid ids,
// and open work is named or counted by kind. Every text stays within the cap.

const test = require('node:test');
const assert = require('node:assert');
const ST = require('../../src/run/stall-text.cjs');
const EX = require('../../src/run/explain.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const U = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
test('a halted uuid task named beside n open uuid tasks keeps its lift words', () => {
  const rows = [];
  for (const n of [0, 1, 2, 3, 5]) {
    const h = { task: U(99), kind: 'E8', state: 'done', merged: false, refuted: false, on: null, via: null }; // a cell explain.cjs has words for
    const halts = [{ ...h, lift: EX.phrase(h) }];
    const st = { ...ST.NONE, open: Array.from({ length: n }, (_, i) => U(i + 1)) };
    const text = ST.compose({ st, halts, lead: 'belay: stalled 120s' });
    rows.push({ n, bytes: Buffer.byteLength(text), names: text.includes(U(99)), remedy: /lifted by/.test(text), text });
    assert.ok(Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX);
  }
  const lost = rows.filter((r) => r.n > 0 && !/open or handed back/.test(r.text));
  assert.deepStrictEqual(lost.map((r) => r.n), [], 'open work neither named nor counted by kind');
  const bad = rows.filter((r) => r.names && !r.remedy);
  assert.deepStrictEqual(bad.map((r) => r.n), [], `named the halted id without its remedy: ${JSON.stringify(bad.map((r) => r.text))}`);
});

const halted = (task) => { const h = { task, kind: 'E8', state: 'done', merged: false, refuted: false, on: null, via: null }; return [{ ...h, lift: EX.phrase(h) }]; };
const fits = (text) => assert.ok(Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(text)} bytes: ${text}`);

test('the close: one halted task and three done-not-merged tasks with short ids name the halted id, its remedy and all three ids', () => {
  const st = { ...ST.NONE, unmerged: ['u0', 'u1', 'u2'] };
  const text = ST.compose({ st, halts: halted('H1'), lead: 'belay: stalled at the close', tail: ' The run closes when you next end a turn.', everyKind: true });
  fits(text);
  assert.match(text, /H1 \(E8/);
  assert.match(text, /lifted by/);
  for (const id of ['u0', 'u1', 'u2']) assert.ok(text.includes(id), `${id} in ${text}`);
});

test('the time wake: one halted task, one open and one unmerged task with short ids name both other ids beside the remedy', () => {
  const st = { ...ST.NONE, open: ['open-xxxxx'], unmerged: ['merge-xxxxx'] };
  const text = ST.compose({ st, halts: halted('task-halted-0001'), lead: 'belay: stalled 120s' });
  fits(text);
  assert.match(text, /lifted by/);
  assert.ok(text.includes('open-xxxxx') && text.includes('merge-xxxxx'), text);
});

test('uuid ids: the remedy is kept and the other kinds stay counts when no id fits beside it; no text, the close included, is over the cap', () => {
  for (const [open, unmerged] of [[[U(1)], []], [[U(1), U(2), U(3)], []], [[U(1)], [U(2)]], [[], [U(1), U(2)]]]) {
    const st = { ...ST.NONE, open, unmerged };
    const text = ST.compose({ st, halts: halted(U(99)), lead: 'belay: stalled 120s' });
    fits(text);
    assert.match(text, /lifted by/, text);
    if (open.length) assert.match(text, new RegExp(open.length + ' open or handed back'), text);
    if (unmerged.length) assert.match(text, new RegExp(unmerged.length + ' done, not merged'), text);
    for (const id of open.concat(unmerged)) assert.ok(!text.includes(id), `no uuid fits beside the remedy: ${text}`);
    fits(ST.compose({ st, halts: halted(U(99)), lead: 'belay: stalled 120s', tail: ' The run closes when you next end a turn.', everyKind: true }));
  }
});
