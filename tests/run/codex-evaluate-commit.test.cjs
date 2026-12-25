'use strict';
require('../helpers/tmp.cjs');
// codex-evaluate-commit.test.cjs — task_evaluate on a Codex worker's hand-back that belay has not committed (a crash or a stop came before the
// evaluation at its turn's end): the work is committed first, so a task that is done has its work on its branch. Real git and the real core.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo, write, git } = require('../core/worktree-helpers.cjs');
const HC = require('../../src/run/handback-commit.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const { env, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);

async function handedBack(label, { substrate = 'codex', live = null, acceptance = PASS } = {}) {
  const e = await env(label);
  const repo = makeRepo(e.dir);
  const t = await e.orch.task.create({ spec: 'write a.txt', acceptance, policy: null });
  const tree = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  const w = await e.worker('cx1', tree);
  await e.orch.worker.write({ id: 'cx1', substrate, state: 'idle', pid: process.pid });
  const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'cx1' });
  write(tree, 'a.txt', 'a\n');
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { summary: 'write a.txt' } });
  const broken = new Set(); // core methods that fail
  const callCore = async (dotted, args) => { if (broken.has(dotted)) throw Object.assign(new Error('the store is busy'), { code: 'E_BUSY' }); const [ns, fn] = dotted.split('.'); return e.orch[ns][fn](args); };
  const record = live && { id: 'cx1', substrate, worktree: tree, ...live };
  const C = createCompose({ callCore, manager: () => (record ? { _worker: (id) => (id === 'cx1' ? record : null) } : null) });
  return { e, tree, id: t.id, record, broken, evaluate: () => C.evaluate({ task_id: t.id }), row: () => e.orch.task.get({ task_id: t.id }), base: git(tree, 'rev-parse', 'HEAD') };
}

test('task_evaluate commits a Codex hand-back before it judges it', async () => {
  const r = await handedBack('ce-commit');
  try {
    assert.strictEqual((await r.evaluate()).state, 'done');
    const head = git(r.tree, 'rev-parse', 'HEAD'), t = await r.row();
    assert.notStrictEqual(head, r.base);
    assert.strictEqual(git(r.tree, 'show', '--name-only', '--format=', 'HEAD').trim(), 'a.txt');
    assert.deepStrictEqual([t.handoff.commit.head, t.results.head_sha], [head, head]);
  } finally { await r.e.close(); }
});

test('after a check failed, a second task_evaluate does not commit what the check left behind', async () => {
  const r = await handedBack('ce-again', { acceptance: { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] } });
  try {
    assert.strictEqual((await r.evaluate()).state, 'released');
    const head = git(r.tree, 'rev-parse', 'HEAD');
    assert.notStrictEqual(head, r.base);
    write(r.tree, 'left-by-a-check.txt', 'x\n');
    await r.evaluate();
    assert.strictEqual(git(r.tree, 'rev-parse', 'HEAD'), head);
  } finally { await r.e.close(); }
});

test('a commit that cannot be made refuses the evaluation, and the next call tries it again', async () => {
  const r = await handedBack('ce-lock');
  try {
    const lock = git(r.tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
    fs.writeFileSync(lock, '');
    await assert.rejects(r.evaluate(), (x) => x.code === 'E_PRECONDITION' && /index\.lock/.test(x.message));
    const t = await r.row();
    assert.deepStrictEqual([t.state, t.results], ['released', null], 'nothing was judged');
    fs.unlinkSync(lock);
    assert.strictEqual((await r.evaluate()).state, 'done');
  } finally { await r.e.close(); }
});

test('a commit whose record could not be written refuses the evaluation; the next call goes through', async () => {
  const r = await handedBack('ce-record');
  try {
    r.broken.add('task.recordCommit');
    await assert.rejects(r.evaluate(), (x) => x.code === 'E_PRECONDITION' && /the store is busy/.test(x.message));
    assert.strictEqual((await r.row()).state, 'released');
    r.broken.clear();
    assert.strictEqual((await r.evaluate()).state, 'done');
  } finally { await r.e.close(); }
});

test('while the worker\'s turn is open nothing is committed or judged; once it has ended the call goes through', async () => {
  const r = await handedBack('ce-turn', { live: { turnEnded: false, settled: false } });
  try {
    await assert.rejects(r.evaluate(), { code: 'E_BUSY' });
    assert.strictEqual(git(r.tree, 'rev-parse', 'HEAD'), r.base);
    r.record.turnEnded = true;
    assert.strictEqual((await r.evaluate()).state, 'done');
  } finally { await r.e.close(); }
});

test('the evaluation at the turn\'s end and a task_evaluate at the same moment make one commit, and its record stays', async () => {
  const r = await handedBack('ce-both');
  try {
    const w = { id: 'cx1', substrate: 'codex', worktree: r.tree };
    const [a, b] = await Promise.all([HC.handBack(w, { core: r.e.h }, r.id), HC.handBack({ ...w }, { core: r.e.h }, r.id)]);
    assert.deepStrictEqual([a.made, b.made, b.head], [true, true, a.head]);
    assert.strictEqual((await r.row()).handoff.committed_by, 'belay');
    assert.strictEqual(git(r.tree, 'rev-list', '--count', `${r.base}..HEAD`), '1');
  } finally { await r.e.close(); }
});

test('a Claude Code worker\'s hand-back is evaluated as before: belay commits nothing for it', async () => {
  const r = await handedBack('ce-claude', { substrate: 'claude-code' });
  try {
    await r.evaluate();
    assert.strictEqual(git(r.tree, 'rev-parse', 'HEAD'), r.base);
    assert.strictEqual((await r.row()).handoff.commit, undefined);
  } finally { await r.e.close(); }
});
