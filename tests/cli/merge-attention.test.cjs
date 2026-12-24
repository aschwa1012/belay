'use strict';
require('../helpers/tmp.cjs');
// merge-attention.test.cjs: which merges of a run are still open, over integration rows in the core's own shapes. A settled one must not read as news.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mark } = require('../../src/cli/merge-attention.cjs');
const { mergeEvents } = require('../../src/cli/notices-merges.cjs');

const RUN = 'run-a';
const entry = (task, extra = {}) => ({ task_id: task, branch: `belay/${task}`, sha: `sha-${task}`, already: false, empty: false, judged_by: task, covers: [task], ...extra });
let n = 0;
const row = (id, o) => ({ id, run_id: RUN, repo: 'C:/none', into_branch: 'main', state: 'evaluated', task_ids: [], merged: [], checks: null, began_seq: (n += 1), written_at: n, ...o });
const conflict = (id, task) => row(id, { state: 'conflict', task_ids: [task], conflict: { task_id: task, files: ['a.js'] } });
const landed = (id, task, o = {}) => row(id, { task_ids: [task], merged: [entry(task)], ...o });
const prepared = (id, task, o = {}) => row(id, { applied: 'prepared', task_ids: [task], prepared: { sha: `p-${id}`, task_ids: [task], ff_command: 'git merge --ff-only x' }, ...o });
const open = (rows, tasks = []) => mark(mergeEvents(rows, RUN), rows, tasks).filter((e) => e.attention).map((e) => `${e.integration_id}:${e.attention}`);

test('a failed merge stays open until a later merge into the same branch lands or retries its task', () => {
  const c = conflict('c', 't1');
  assert.deepStrictEqual(open([c]), ['c:failed']);
  assert.deepStrictEqual(open([c, landed('l', 't1')]), []);
  assert.deepStrictEqual(open([c, conflict('c2', 't1')]), ['c2:failed'], 'the retry speaks for itself');
  assert.deepStrictEqual(open([c, landed('o', 't1', { into_branch: 'dev' }), landed('u', 't2')]), ['c:failed'], 'another branch or another task settles nothing');
  assert.deepStrictEqual(open([c, row('k', { task_ids: ['t2', 't1'], merged: [entry('t2'), entry('t1', { carried_from: 'old' })] })]), ['c:failed'], 'an older landing carried along is not a new one');
  const shared = [{ id: 't1', worktree: { branch: 'b' } }, { id: 'fix', worktree: { branch: 'b' } }];
  assert.deepStrictEqual(open([c, landed('f', 'fix')], shared), [], 'its fix landed the branch they share');
  assert.deepStrictEqual(open([c], [{ id: 't1', state: 'cancelled' }]), []);
});

test('failed checks on a merged head are said once, until a later merge ran its checks', () => {
  const check = (passed) => [{ argv: ['npm', 'test'], passed }];
  const bad = row('b', { task_ids: ['t1', 't2'], merged: [entry('t1'), entry('t2')], checks: check(false) });
  assert.deepStrictEqual(open([bad]), ['b:failed']);
  assert.deepStrictEqual(open([bad, landed('x', 't3')]), ['b:failed'], 'a merge that ran no check proves nothing');
  assert.deepStrictEqual(open([bad, landed('g', 't3', { checks: check(true) })]), []);
});

test('the branch log says whether a prepared merge was taken, whether that was undone, and which command works now', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-attention-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git/logs/refs/heads'), { recursive: true });
  const p = prepared('p', 't1', { repo });
  p.prepared.into_head = 'base';
  const look = (...entries) => {
    let old = '0';
    fs.writeFileSync(path.join(repo, '.git/logs/refs/heads/main'), entries.map(([now, what]) => { const l = `${old} ${now} T <t@example.invalid> 1 +0000\t${what}\n`; old = now; return l; }).join(''));
    const [e] = mark(mergeEvents([p], RUN), [p], []);
    return e.attention ? e.take_command : e.state;
  };
  const base = ['base', 'commit: base'], mine = ['mine', 'commit: mine'];
  assert.strictEqual(look(base), 'git merge --ff-only x');
  assert.strictEqual(look(base, mine), 'git merge p-p');
  assert.strictEqual(look(base, ['p-p', 'merge p-p: Fast-forward'], mine), 'prepared_taken');
  assert.strictEqual(look(base, mine, ['m', "merge p-p: Merge made by the 'ort' strategy."]), 'prepared_taken');
  assert.strictEqual(look(base, mine, ['m', "commit (merge): Merge commit 'p-p'"]), 'prepared_taken', 'after a conflict');
  assert.strictEqual(look(base, mine, ['m', 'merge p-p: x'], ['mine', 'reset: moving to HEAD~1']), 'git merge p-p', 'undone');
  const took = [base, ['p-p', 'merge p-p: Fast-forward'], mine];
  for (const [now, what] of [['up', 'reset: moving to origin/main'], ['older', 'reset: moving to base~1'], ['up', 'branch: Reset to origin/main']]) {
    assert.strictEqual(look(...took, [now, what]), 'git merge p-p', `${what}: an id the branch has not had since`);
  }
  assert.strictEqual(look(...took, ['more', 'commit: more'], ['mine', 'reset: moving to HEAD~1']), 'prepared_taken', 'a reset that keeps the merge');
});

test('a prepared merge is open until a later one lands or prepares its task; a later failure leaves it on offer', () => {
  const p = prepared('p', 't1');
  assert.deepStrictEqual(open([p, conflict('c', 't1')]), ['p:waiting', 'c:failed']);
  assert.deepStrictEqual(open([p, prepared('q', 't1')]), ['q:waiting']);
  assert.deepStrictEqual(open([p, landed('l', 't1')]), []);
});
