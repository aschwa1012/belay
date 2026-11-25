'use strict';
require('../helpers/git-env.cjs');
// commit-convention.test.cjs — what can be read mechanically about the commits a task added is a FACT on the hand-back's results
// (`results.commit_convention`), never a check: a long subject or a missing body changes neither the evaluation nor the task's state.
// The text a worker is sent about commits, and the count the orchestrator's listing and a review's digest line carry, are pinned here too.

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git } = require('./worktree-helpers.cjs');
const CC = require('../../src/core/commit-convention.cjs');
const HB = require('../../src/run/handback.cjs');
const RD = require('../../src/run/digest-result.cjs');
const V = require('../../src/mcp/views.cjs');

const { openCore } = core('index.cjs');
const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const L72 = 'core: ' + 'a'.repeat(66), L73 = 'core: ' + 'a'.repeat(67);
const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
async function run(attach = {}) {
  const dir = sandbox();
  const repo = makeRepo(dir);
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
  cleanups.push(async () => { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } });
  return { orch, repo, dir };
}
async function work(orch, id, messages) {
  const t = await orch.task.create({ id, spec: `work ${id}`, acceptance: OK });
  const w = (await orch.task.worktreeCreate({ task_id: t.id, repo: orch.repo })).worktree;
  messages.forEach((m, i) => {
    fs.writeFileSync(`${w.path}/${id}-${i}.txt`, 'x\n');
    git(w.path, 'add', '-A');
    git(w.path, 'commit', '-q', '-m', m);
  });
  return w;
}

test('the rules: 72 characters is allowed, 73 is not; a subject alone has no body; a merge is not judged; belay\'s own commit is judged on its subject only', () => {
  const rec = (sha, message, parents = 1) => ({ sha, parents, message });
  const r = CC.evaluate([rec('a1', `${L72}\n\nwhy`), rec('b2', `${L73}\n\nwhy`), rec('c3', 'core: short'), rec('d4', 'Merge x\n\n', 2), rec('e5', 'core: by belay'), rec('f6', 'core: a\n\n   \n\n')], 'e5');
  assert.deepStrictEqual(r.commits.map((c) => [c.sha, c.breaks]), [['b2', ['subject_over_72']], ['c3', ['no_body']], ['f6', ['no_body']]]);
  assert.deepStrictEqual([r.judged, r.count, r.merges_not_judged, r.belay_commit_subject_only], [5, 3, 1, 1]);
  assert.ok(CC.evaluate([rec('x', `${L73}`)], 'x').commits[0].breaks.includes('subject_over_72'), 'belay\'s commit keeps the subject rule');
  assert.deepStrictEqual(Object.keys(CC.evaluate([])), ['judged', 'count', 'rules']);
  const many = CC.evaluate(Array.from({ length: 9 }, (_, i) => rec(`s${i}`, 'x')));
  assert.deepStrictEqual([many.count, many.commits.length, many.more], [9, 5, 4]);
});

test('a long subject and a missing body are recorded on the results; the evaluation still passes and the task is done', async () => {
  const { orch, repo } = await run();
  orch.repo = repo;
  const w = await work(orch, 'cv1', [L73, 'core: short subject', 'core: a clean commit\n\nWhy: the body says it.']);
  const e = await orch.task.evaluate({ task_id: 'cv1' });
  assert.strictEqual(e.state, 'done', JSON.stringify(e.results.checks));
  assert.strictEqual(e.results.passed, true);
  assert.ok(!e.results.checks.some((k) => k.kind === 'commit_messages'), 'never a check');
  const cc = e.results.commit_convention;
  assert.deepStrictEqual([cc.judged, cc.count], [3, 2]);
  const short = git(w.path, 'log', '--format=%H', '-3').split('\n');
  assert.deepStrictEqual(cc.commits.map((c) => [c.sha, c.breaks.join()]).sort(), [[short[2], 'subject_over_72,no_body'], [short[1], 'no_body']].sort());
  assert.deepStrictEqual(e.results.commit_messages && Object.keys(e.results.commit_messages).includes('checked'), true, 'the attribution fact is as it was');
});

test('a clean commit adds no breaking commit; a merge commit is counted and not judged', async () => {
  const { orch, repo } = await run();
  orch.repo = repo;
  const w = await work(orch, 'cv2', ['core: clean\n\nWhy: so.']);
  git(w.path, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  fs.writeFileSync(`${w.path}/side.txt`, 's\n');
  git(w.path, 'add', '-A'); git(w.path, 'commit', '-q', '-m', 'core: side\n\nWhy: so.');
  git(w.path, 'checkout', '-q', w.branch);
  git(w.path, 'merge', '--no-ff', '-q', 'side', '-m', 'Merge side');
  const e = await orch.task.evaluate({ task_id: 'cv2' });
  assert.strictEqual(e.state, 'done', JSON.stringify(e.results.checks));
  assert.deepStrictEqual([e.results.commit_convention.count, e.results.commit_convention.merges_not_judged], [0, 1]);
  assert.ok(!('commits' in e.results.commit_convention));
});

test('a run that allows attribution lines still gets the fact, and no attribution fact', async () => {
  const { orch, repo } = await run({ allow_commit_attribution: true });
  orch.repo = repo;
  await work(orch, 'cv3', [L73]);
  const e = await orch.task.evaluate({ task_id: 'cv3' });
  assert.strictEqual(e.state, 'done');
  assert.strictEqual(e.results.commit_convention.count, 1);
  assert.ok(!('commit_messages' in e.results));
});

test('a failing attribution check is unchanged, and the fact rides beside it', async () => {
  const { orch, repo } = await run();
  orch.repo = repo;
  await work(orch, 'cv4', ['core: x\n\nCo-Authored-By: A <a@b.c>']);
  const e = await orch.task.evaluate({ task_id: 'cv4' });
  assert.notStrictEqual(e.state, 'done');
  assert.ok(e.results.checks.some((k) => k.kind === 'commit_messages' && k.passed === false));
  assert.strictEqual(e.results.commit_convention.count, 0);
});

test('the commit belay made for a Codex worker is not charged for having no body', async () => {
  const { orch, repo } = await run();
  orch.repo = repo;
  const w = await work(orch, 'cv5', ['core: made by belay']);
  const head = git(w.path, 'rev-parse', 'HEAD');
  const e = await orch.task.evaluate({ task_id: 'cv5' }); // not handed back by belay: judged as any commit
  assert.strictEqual(e.results.commit_convention.count, 1);
  assert.strictEqual(CC.evaluate([{ sha: head, parents: 1, message: 'core: made by belay' }], head).count, 0);
});

test('the count reaches the orchestrator: a listing row carries it, counted; none, nothing; a review\'s digest line says it', async () => {
  const r = (n) => ({ passed: true, executable: true, checks: [], commit_convention: { judged: 3, count: n, rules: CC.RULES, ...(n ? { commits: [{ sha: 'a', subject: 's', breaks: ['no_body'] }] } : {}) } });
  assert.strictEqual(V.compactTask({ id: 't', state: 'done', results: r(2) }).results.commit_convention, 2);
  assert.ok(!('commit_convention' in V.compactTask({ id: 't', state: 'done', results: r(0) }).results));
  assert.strictEqual(V.compactTask({ id: 't', state: 'done', results: r(2) }, { detail: true }).results.commit_convention.commits.length, 1, 'the task\'s own detail names them');
  const rows = { rv: { id: 'rv', depends_on: ['w'], results: {} }, w: { id: 'w', results: r(2) } };
  const core = { task: { get: async ({ task_id }) => rows[task_id] } };
  assert.match(await RD.resultOf(core, { outcome: 'done', step: 'review', row_ref: 'task:rv' }), /no verdict recorded yet; 2 commits break the convention$/);
  rows.w = { id: 'w', results: r(1) };
  assert.match(await RD.resultOf(core, { outcome: 'done', step: 'review', row_ref: 'task:rv' }), /; 1 commit breaks the convention$/);
  rows.w = { id: 'w', results: r(0) };
  assert.doesNotMatch(await RD.resultOf(core, { outcome: 'done', step: 'review', row_ref: 'task:rv' }), /convention/);
});

test('the text a worker receives: a coder in its tree is pointed at the repository\'s own rule and told the minimum; no tree and a reviewer get nothing', () => {
  const as = (task) => ({ task, new_lease: { id: 'L1' } });
  const tree = { path: 'C:/r.worktrees/t1', branch: 'belay/t1' };
  const claude = HB.rule(as({ id: 't1', worktree: tree }), '', 'claude-code');
  assert.ok(claude.includes(HB.COMMIT_LINE));
  assert.match(HB.COMMIT_LINE, /instruction file \(CLAUDE\.md\)/);
  assert.match(HB.COMMIT_LINE, /over 72 characters or no body/);
  assert.doesNotMatch(HB.COMMIT_LINE + HB.COMMIT_LINE_CODEX, /core:|cli:|mcp:|run:/, 'no scope of this repository is hard-coded');
  const codex = HB.rule(as({ id: 't1', worktree: tree }), '', 'codex');
  assert.ok(codex.includes(HB.COMMIT_LINE_CODEX) && /first line of your summary as its subject/.test(codex));
  assert.ok(!codex.includes(HB.COMMIT_LINE));
  assert.ok(!HB.rule(as({ id: 't1' })).includes('Commits:'), 'a task with no tree of its own: no commit line');
  assert.ok(!HB.rule(as({ id: 'r1', worktree: tree, acceptance: { verdict: true } })).includes('Commits:'), 'a reviewer commits nothing');
  assert.ok(HB.COMMIT_LINE.length < 400 && HB.COMMIT_LINE_CODEX.length < 400);
});

test('a run that allows attribution is never failed by a commit log that cannot be read whole; the fact says it was not judged', async () => {
  const { orch, repo } = await run({ allow_commit_attribution: true });
  orch.repo = repo;
  await work(orch, 'cv6', [`core: x\n\n${'y'.repeat(600)}`]);
  const keep = [process.env.BELAY_TEST_SEAMS, process.env.BELAY_COMMIT_LOG_TAIL];
  process.env.BELAY_TEST_SEAMS = '1'; process.env.BELAY_COMMIT_LOG_TAIL = '200';
  try {
    const e = await orch.task.evaluate({ task_id: 'cv6' });
    assert.strictEqual(e.state, 'done', JSON.stringify(e.results.checks));
    assert.ok(!e.results.checks.some((k) => k.kind === 'commit_messages'));
    assert.match(e.results.commit_convention.not_judged, /not known whole/);
  } finally { [process.env.BELAY_TEST_SEAMS, process.env.BELAY_COMMIT_LOG_TAIL] = keep; if (keep[0] === undefined) delete process.env.BELAY_TEST_SEAMS; if (keep[1] === undefined) delete process.env.BELAY_COMMIT_LOG_TAIL; }
});

test('belay\'s commit for a Codex worker, recorded on the hand-back, is not charged for a body: through task.evaluate, and for every hand-back of the task', async () => {
  const { orch, repo, dir } = await run();
  orch.repo = repo;
  const t = await orch.task.create({ id: 'cv7', spec: 'work', acceptance: { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] } });
  const w = (await orch.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  await orch.worker.write({ id: 'cx1', substrate: 'codex', pid: process.pid, state: 'idle', session_id: 's-cx1', last_event_at: Date.now(), worktree: w.path });
  const wc = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: 'cx1' }), embed: false });
  cleanups.push(() => wc.close());
  const handBack = async (n) => {
    const a = await orch.task.assign({ task_id: 'cv7', worker_id: 'cx1' });
    fs.writeFileSync(`${w.path}/f${n}.txt`, 'x\n'); git(w.path, 'add', '-A'); git(w.path, 'commit', '-q', '-m', `core: belay commit ${n}`);
    const head = git(w.path, 'rev-parse', 'HEAD');
    await wc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { summary: 'x' } });
    await orch.task.recordCommit({ task_id: 'cv7', worker_id: 'cx1', lease_id: a.new_lease.id, commit: { made: true, head, branch: w.branch, files: 1 } });
    return head;
  };
  await handBack(1);
  const first = await orch.task.evaluate({ task_id: 'cv7', trigger: 'release' });
  assert.strictEqual(first.results.commit_convention.count, 0, JSON.stringify(first.results.commit_convention));
  assert.strictEqual(first.results.commit_convention.belay_commit_subject_only, 1);
  await handBack(2); // a second hand-back: the first belay commit is still in the range and still belay's
  const second = await orch.task.evaluate({ task_id: 'cv7', trigger: 'release' });
  assert.deepStrictEqual([second.results.commit_convention.count, second.results.commit_convention.belay_commit_subject_only], [0, 2]);
});

test('belay\'s commits are taken from every task that shares the tree: a second fix is not charged for the first fix\'s belay commit', () => {
  const rows = require('../../src/core/rows.cjs');
  const sha = (c) => c.repeat(40);
  const by = (head) => ({ committed_by: 'belay', commit: { made: true, head } });
  const tasks = {
    root: { id: 'root', worktree: { path: 'p' }, handoff: by(sha('a')) },
    fix1: { id: 'fix1', worktree: { path: 'p', inherited_from: 'root' }, handoff: by(sha('b')) },
    fix2: { id: 'fix2', worktree: { path: 'p', inherited_from: 'root' }, handoff: null },
    other: { id: 'other', worktree: { path: 'q' }, handoff: by(sha('c')) },
  };
  const real = [rows.currentAll, rows.history];
  rows.currentAll = () => Object.values(tasks);
  rows.history = (_s, _t, id) => [tasks[id]];
  try {
    assert.deepStrictEqual(CC.belayHeads({}, tasks.fix2).sort(), [sha('a'), sha('b')]);
    assert.deepStrictEqual(CC.belayHeads({}, tasks.root).sort(), [sha('a'), sha('b')], 'the root sees its fixes\' commits too');
    assert.deepStrictEqual(CC.belayHeads({}, tasks.other), [sha('c')], 'another tree is not mixed in');
  } finally { [rows.currentAll, rows.history] = real; }
});
