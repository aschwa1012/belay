'use strict';
require('../helpers/tmp.cjs');
// digest-long-ids.test.cjs — a readable id may run to 64 characters, and a digest line has bounds (the task column 40, a result 70 in the short form
// and 160 in the full one, a row ref 60). An id too long for its place is cut from the MIDDLE, so its end (-followup-1, -fix-2: what the task is)
// survives, with a few characters of its start and four hex characters of the whole id so two long ids never read alike.

const test = require('node:test');
const assert = require('node:assert');
const { midCut, fitIds } = require('../../src/run/display-id.cjs');
const RD = require('../../src/run/run-digest.cjs');

const WORK = 'quarterly-statements-export-pipeline-for-the-billing-console-v2-final'.slice(0, 64);
const FU = `${WORK.slice(0, 64 - '-followup-1'.length)}-followup-1`;
const FIX = `${WORK.slice(0, 64 - '-fix-2'.length)}-fix-2`;

test('midCut: exactly n characters, the end and the start kept, different ids differ, a short id whole', () => {
  assert.ok(WORK.length === 64 && FU.length === 64 && FIX.length === 64);
  const m = midCut(FU, 40);
  assert.strictEqual(m.length, 40);
  assert.ok(m.endsWith('-followup-1') && m.startsWith(WORK.slice(0, 10)), m);
  assert.notStrictEqual(midCut(FU, 40), midCut(FIX, 40));
  assert.strictEqual(midCut(WORK.slice(0, 30), 40), WORK.slice(0, 30));
  assert.strictEqual(fitIds(`made follow-up ${FU}`, 40), `made follow-up ${m}`);
  assert.strictEqual(midCut(FU, 54).length, 54);
  assert.strictEqual(fitIds('a plain sentence with short words', 40), 'a plain sentence with short words');
});

test('the short form keeps the end of a long follow-up or fix id, and both forms stay inside their bounds', () => {
  for (const id of [FU, FIX]) {
    const end = id.endsWith('-1') ? '-followup-1' : '-fix-2';
    const row = { seq: 8, step: 'follow_up', task_id: WORK, outcome: 'done', result: `made follow-up ${id}`, row_ref: `task:${id}` };
    const short = RD.lineOf(row, true), full = RD.lineOf(row);
    assert.ok(short.endsWith(end), `the short form keeps the end: ${short}`);
    assert.ok(short.length <= '#8 follow_up '.length + 40 + ': '.length + 70, `short ${short.length}`);
    assert.ok(full.includes(`task:${midCut(id, 54)}`) && full.includes(`made follow-up ${midCut(id, 54)}`), full);
    assert.ok(full.length <= '#8 follow_up '.length + 40 + ': '.length + 160 + ' -> '.length + 60, `full ${full.length}`);
  }
});

test('the task column keeps the end of a long id too, and two long ids give two texts', () => {
  const a = RD.lineOf({ seq: 1, step: 'review', task_id: FU, outcome: 'done', result: 'held' }, true);
  const b = RD.lineOf({ seq: 1, step: 'review', task_id: FIX, outcome: 'done', result: 'held' }, true);
  assert.ok(a.includes('-followup-1: held') && b.includes('-fix-2: held'), `${a} | ${b}`);
  assert.notStrictEqual(a, b);
  // two ids that share their start and their end and differ only in the middle still differ (the four hex characters)
  const x = `${WORK.slice(0, 20)}-AAAAAAAA-${WORK.slice(0, 20)}-fix-2`, y = `${WORK.slice(0, 20)}-BBBBBBBB-${WORK.slice(0, 20)}-fix-2`;
  assert.notStrictEqual(midCut(x, 40), midCut(y, 40));
});

test('ids that fit are written as before', () => {
  const l = RD.lineOf({ seq: 3, step: 'build', task_id: 'continue-followup-1', outcome: 'done', result: 'given to w1', row_ref: 'task:continue-followup-1' });
  assert.strictEqual(l, '#3 build continue-followup-1: given to w1 -> task:continue-followup-1');
});
