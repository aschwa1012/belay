'use strict';
require('../helpers/tmp.cjs');
// digest-follow-up-text.test.cjs — the display of task ids that belay shortens for a human (src/run/display-id.cjs): a uuid is cut to 8 characters, a
// readable id (<work>-followup-1, <work>-fix-2, <work>-review) is kept whole, an id that starts with a uuid keeps its suffix. It is used by the digest
// line of a follow_up step, by task_list's `belay` line (row-facts) and by the done wake (idsText stays the rule for what fits). Cutting every id to 8
// characters made "session-refresh-followup-1" read as "session-", the name of nothing.

const test = require('node:test');
const assert = require('node:assert');
const { displayId } = require('../../src/run/display-id.cjs');
const { resultOf } = require('../../src/run/digest-result.cjs');
const RF = require('../../src/run/row-facts.cjs');
const DS = require('../../src/run/done-summary.cjs');
const RD = require('../../src/run/run-digest.cjs');

const WORK = 'session-refresh-for-the-admin-console'; // 15+ characters (here 37)
const IDS = { work: WORK, followup: `${WORK}-followup-1`, fix: `${WORK}-fix-2`, review: `${WORK}-review`, conflict: `${WORK}-conflict-1` };
const UUID_WORK = '0b6f4a9e-3c1d-4f7a-9e2b-8d5c6a7f1e30';

test('displayId: a uuid is cut to 8, a readable id is whole, a uuid-prefixed derived id keeps its suffix', () => {
  assert.strictEqual(displayId(UUID_WORK), '0b6f4a9e');
  for (const id of Object.values(IDS)) assert.strictEqual(displayId(id), id);
  assert.strictEqual(displayId(`${UUID_WORK}-fix-1`), '0b6f4a9e-fix-1');
  assert.strictEqual(displayId(`${UUID_WORK}-review`), '0b6f4a9e-review');
  assert.strictEqual(displayId('continue'), 'continue');
  assert.strictEqual(displayId(null), '-');
});

test('the digest line of a follow-up names the follow-up whole (the line already names the work)', async () => {
  const step = (taskId, rowRef) => ({ step: 'follow_up', outcome: 'done', task_id: taskId, row_ref: rowRef });
  assert.strictEqual(await resultOf({}, step(WORK, `task:${IDS.followup}`)), `made follow-up ${IDS.followup}`);
  assert.strictEqual(await resultOf({}, step('continue', 'task:continue-followup-1')), 'made follow-up continue-followup-1');
  assert.strictEqual(await resultOf({}, step(UUID_WORK, 'task:9a1c2d3e-5f60-4718-8a9b-0c1d2e3f4a5b')), 'made follow-up 9a1c2d3e');
  const line = RD.lineOf({ seq: 8, step: 'follow_up', task_id: WORK, outcome: 'done', result: await resultOf({}, step(WORK, `task:${IDS.followup}`)), row_ref: `task:${IDS.followup}` });
  assert.match(line, /^#8 follow_up session-refresh-for-the-admin-console: made follow-up session-refresh-for-the-admin-console-followup-1 -> task:/, line);
});

test('the digest scrub still bounds a line: a result of ids 64 characters long is cut at 160 (70 in the short form) and the task id at 40', () => {
  const long = (s) => `${s}-${'x'.repeat(64 - s.length - 1)}`;
  const ids = [long('followup'), long('fix'), long('review')];
  assert.ok(ids.every((id) => id.length === 64));
  const row = { seq: 9, step: 'follow_up', task_id: long('work'), outcome: 'done', result: `made follow-up ${ids.join(' ')} ${ids.join(' ')}`, row_ref: `task:${ids[0]}` };
  const full = RD.lineOf(row), short = RD.lineOf(row, true);
  assert.ok(!full.includes(long('work')), 'the task id is cut at 40');
  const resultOnly = (l) => l.slice(l.indexOf(': ') + 2).replace(/ -> task:.*$/, '');
  assert.ok(resultOnly(full).length <= 160, `result ${resultOnly(full).length}`);
  assert.ok(resultOnly(short).length <= 70, `short result ${resultOnly(short).length}`);
});

test('task_list belay line: step names a readable id whole and a uuid cut', () => {
  assert.strictEqual(RF.short(IDS.followup), IDS.followup);
  assert.strictEqual(RF.short(UUID_WORK), '0b6f4a9e');
  const now = Date.now();
  const snap = { runId: 'r', now, tasks: [], integrations: [], steps: [
    { run_id: 'r', seq: 1, step: 'build', task_id: IDS.followup, outcome: 'started', at: now - 1000, claimant_pid: process.pid },
    { run_id: 'r', seq: 2, step: 'build', task_id: `${UUID_WORK}-fix-1`, outcome: 'started', at: now - 1000, claimant_pid: process.pid },
  ] };
  const line = RF.belayNow(snap, { items: [] }, null).line;
  assert.ok(line.includes(`step build for task ${IDS.followup} `), line);
  assert.ok(line.includes('step build for task 0b6f4a9e-fix-1 '), line);
});

test('the done wake: readable ids are named whole when they fit, the counts win when they do not, 64-character ids fit the 206-byte body', () => {
  const ids = [`${'a'.repeat(56)}-fix-1`, `${'a'.repeat(56)}-fix-2`, `${'a'.repeat(56)}-review`, `${'b'.repeat(56)}-fix-1`];
  assert.ok(ids.every((id) => id.length <= 64));
  const s = { works: 40, planned_works: 40, merged: { total: 40, planned: 30, follow_ups: 5, other: 5, via_fix: 3, via_conflict_fix: 2 }, follow_ups: [], fix_tasks: { fix: 7, conflict: 2 }, reviews: { held: 40, refuted: 3, unjudged: 0 },
    should_fix_open: { findings: 0, tasks: [] }, not_merged: ids.map((id) => ({ id, why: 'no plan' })), agents: { builders: 9, reviewers: 4, spawned: 14 }, workers_cost_usd: 12.5, plan_merges: true };
  const text = DS.textOf(s, { own: 'belay/integrate/a-long-run-name-here', sha: '01234567', checks: 'checks passed', integrates: true, ref: 'abc123' });
  assert.ok(Buffer.byteLength(text) <= 206, Buffer.byteLength(text) + ': ' + text);
  assert.match(text, /Unmerged 4 /, 'the count is never dropped');
  const shown = /Ids: unmerged ([^.]*)\./.exec(text);
  if (shown) { const parts = shown[1].split(', ').map((p) => p.replace(/ \+\d+$/, '')); assert.strictEqual(new Set(parts).size, parts.length, text); }
  assert.deepStrictEqual(DS.idsText([IDS.followup, IDS.fix], 3, 'full'), `${IDS.followup}, ${IDS.fix}`, 'whole when the clause fits');
});
