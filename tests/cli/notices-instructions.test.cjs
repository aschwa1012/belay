'use strict';
require('../helpers/tmp.cjs');
// notices-instructions.test.cjs: which instruction changes `belay notices` shows, once each, over rows in the core's own shapes.

const { test } = require('node:test');
const assert = require('node:assert');
const { instructionEvents, summaryOf } = require('../../src/cli/notices-instructions.cjs');

const RUN = 'r1';
const rec = (digest, at, paths = ['CLAUDE.md']) => ({ paths, count: paths.length, digest, base: 'a'.repeat(40), head: 'b'.repeat(40), at });
const task = (id, at, instr, over = {}) => ({ id, run_id: RUN, state: 'done', worktree: { repo: 'C:/r', branch: 'belay/w' }, handoff: { by: 'c1' }, results: { evaluated_at: at, ...(instr ? { instruction_files: instr } : {}) }, ...over });
const landing = (id, state) => ({ id: `i-${id}`, run_id: RUN, into_branch: 'belay/integrate/r1', merged: [{ task_id: 'w', judged_by: id, review_at_merge: { state, review_id: 'rv' } }] });

test('work and its fix with the same content are one notice, at the first time; it says whether it is merged and its review held', () => {
  const rows = [task('w', 10, rec('d1', 10)), task('f', 20, rec('d1', 20), { repairs: 'w' })];
  const [e, ...rest] = instructionEvents(rows, [], RUN);
  assert.deepStrictEqual([rest.length, e.task_id, e.ts, e.merged_into], [0, 'w', 10, null]);
  assert.match(summaryOf(e), /changes instruction files: CLAUDE\.md\. Not merged yet\..*git diff a{12} b{12} -- CLAUDE\.md$/);
  assert.match(summaryOf(instructionEvents(rows, [landing('f', 'holds')], RUN)[0]), /Merged into belay\/integrate\/r1, review holds\./);
  assert.match(summaryOf(instructionEvents(rows, [landing('f', 'refuted')], RUN)[0]), /without a review that holds/);
});

test('a fix that undoes the change before the merge takes the notice away; a change that landed stays', () => {
  const rows = [task('w', 10, rec('d1', 10)), task('f', 20, null, { repairs: 'w' })];
  assert.deepStrictEqual(instructionEvents(rows, [landing('f', 'holds')], RUN), []);
  assert.strictEqual(instructionEvents(rows, [landing('w', 'holds')], RUN).length, 1);
});

test('a file name that a shell could run is not put in the command', () => {
  const [e] = instructionEvents([task('w', 10, rec('d1', 10, ['$(calc)/CLAUDE.md']))], [], RUN);
  assert.strictEqual(e.command, `git diff ${'a'.repeat(12)} ${'b'.repeat(12)}`);
});
