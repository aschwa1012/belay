'use strict';
// acceptance-scope.test.cjs — (1) a fix, follow-up or merge-fix task drops the parent's commands the run's merge checks cover, keeps a floor, and says what
// it dropped; (2) the run's merge checks run when a task is evaluated in a tree that holds the integration head, and only then.
// Real core, sandbox stores and throwaway repositories (worktree-helpers.cjs).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, git, guarded } = require('./worktree-helpers.cjs');
const SC = require('../../src/core/acceptance-scope.cjs');

const { openCore } = core('index.cjs');
const slow = guarded(test);
const node = (...a) => ({ argv: [process.execPath, ...a] });

test('scope: a covered command is dropped and named; the floor keeps the narrowest; nothing changes without merge checks', () => {
  const t = (...f) => node('--test', ...f);
  const acc = { commands: [t('a.test.cjs'), t('a.test.cjs', 'b.test.cjs', 'c.test.cjs'), node('-e', '0')], files_within_owned: true };
  assert.strictEqual(SC.scope(acc, []), acc, 'no merge checks: the same object');
  const some = SC.scope(acc, [t('a.test.cjs', 'b.test.cjs', 'c.test.cjs', 'd.test.cjs')]);
  assert.deepStrictEqual(some.commands, [node('-e', '0')], 'both node --test commands are covered');
  assert.deepStrictEqual(some.covered_by_run_checks, [{ argv: t('a.test.cjs').argv }, { argv: t('a.test.cjs', 'b.test.cjs', 'c.test.cjs').argv }]);
  assert.strictEqual(some.files_within_owned, true, 'the owned-paths check stays');
  const all = SC.scope({ commands: [t('a.test.cjs'), t('a.test.cjs', 'b.test.cjs')] }, [t('a.test.cjs', 'b.test.cjs')]);
  assert.deepStrictEqual(all.commands, [t('a.test.cjs')], 'everything covered: the narrowest command stays, so the task is never unproven');
  assert.deepStrictEqual(all.covered_by_run_checks, [{ argv: t('a.test.cjs', 'b.test.cjs').argv }]);
  assert.strictEqual(SC.scope({ commands: [t('a.test.cjs')] }, [t('z.test.cjs')]).covered_by_run_checks, undefined, 'a check that covers nothing drops nothing');
  assert.strictEqual(SC.scope({ commands: [{ ...t('a.test.cjs'), cwd: 'pkg' }] }, [t('a.test.cjs')]).covered_by_run_checks, undefined, 'another directory is another check');
  const review = { verdict: true };
  assert.strictEqual(SC.scope(review, [t('a.test.cjs')]), review);
});

let dir, orch, op;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
});
after(async () => { await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

slow('a follow-up and a fix made while the run has merge checks carry the parent acceptance less what they cover, and say so', async () => {
  const repo = makeRepo(dir);
  const first = node('-e', 'process.exit(0)'), second = node('-e', '0');
  const workers = [];
  let k = 0;
  const handBack = async (taskId, result) => {
    const id = `w-${++k}`;
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
    const w = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    workers.push(w);
    const a = await orch.task.assign({ task_id: taskId, worker_id: id });
    return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  };
  const work = async (spec) => {
    const t = await orch.task.create({ spec, acceptance: { commands: [first, second] } });
    await handBack(t.id, { branch: 'b' });
    const e = await orch.task.evaluate({ task_id: t.id, worktree: dir });
    assert.strictEqual(e.state, 'done');
    return t;
  };
  const review = async (w, verdict, findings) => {
    const r = await orch.task.create({ spec: `review ${w.id}`, depends_on: [w.id], acceptance: { verdict: true } });
    await handBack(r.id, { verdict, summary: 's', findings });
    await orch.task.evaluate({ task_id: r.id, worktree: dir });
    return r;
  };
  try {
    const none = await work('no merge checks');
    const r0 = await review(none, 'holds', [{ severity: 'should-fix', title: 'gap', note: 'n' }]);
    const f0 = await orch.task.fixFromReview({ review_id: r0.id, follow_up: true });
    assert.deepStrictEqual(f0.acceptance.commands, [first, second], 'no merge checks: copied whole, as before');
    assert.strictEqual(f0.acceptance.covered_by_run_checks, undefined);
    const set = await orch.run.setMergeChecks({ merge_checks: [first] });
    assert.deepStrictEqual(set.merge_checks, [first]);
    const w = await work('with merge checks');
    const r1 = await review(w, 'holds', [{ severity: 'should-fix', title: 'gap', note: 'n' }]);
    const f1 = await orch.task.fixFromReview({ review_id: r1.id, follow_up: true });
    assert.deepStrictEqual(f1.acceptance.commands, [second]);
    assert.deepStrictEqual(f1.acceptance.covered_by_run_checks, [{ argv: first.argv }]);
    assert.deepStrictEqual((await orch.task.get({ task_id: f1.id })).acceptance.covered_by_run_checks, [{ argv: first.argv }], 'stored on the row, not only in the answer');
    const w2 = await work('to be refuted');
    const r2 = await review(w2, 'refuted', [{ severity: 'blocking', title: 'bad', note: 'n' }]);
    const fx = await orch.task.fixFromReview({ review_id: r2.id });
    assert.deepStrictEqual([fx.acceptance.commands, fx.acceptance.covered_by_run_checks], [[second], [{ argv: first.argv }]]);
    const explicit = await orch.task.create({ spec: 'hand-made', acceptance: { commands: [first, second] } });
    assert.deepStrictEqual(explicit.acceptance.commands, [first, second], 'an acceptance the orchestrator writes is never scoped');
    await orch.run.setMergeChecks({ merge_checks: [] });
  } finally { for (const c of workers) await c.close(); }
});

slow('the run\'s merge checks run when a task is evaluated in a tree holding the integration head, and not in a tree cut before it', async () => {
  const repo = makeRepo(dir), counter = path.join(dir, 'rl-counter.txt');
  const probe = { argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, 'ran\\n'); process.exit(require('fs').existsSync('missing.txt') ? 0 : 1)`] };
  const TRIVIAL = node('-e', '0');
  const tree = async (spec, file) => {
    const t = await orch.task.create({ spec, acceptance: { commands: [TRIVIAL] } });
    const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(w.path, file, `${file}\n`);
    commit(w.path, `task ${t.id}`);
    return { id: t.id, path: w.path };
  };
  const a = await tree('first', 'a.txt');
  const b1 = await tree('ordinary', 'b1.txt'), b2 = await tree('after the merge', 'b2.txt');
  const ea = await orch.task.evaluate({ task_id: a.id });
  assert.strictEqual(ea.state, 'done');
  const merged = await orch.integration.merge({ task_ids: [a.id] });
  assert.strictEqual(merged.state, 'evaluated');
  git(b2.path, 'merge', '--no-edit', `belay/integrate/${callerFor('orchestrator').run_id}`); // the builder merges the integration head into its tree
  await orch.run.setMergeChecks({ merge_checks: [probe] });
  const ordinary = await orch.task.evaluate({ task_id: b1.id });
  assert.strictEqual(ordinary.state, 'done', 'a tree cut before the merge is evaluated as before');
  assert.ok(!fs.existsSync(counter), 'the merge check did not run there');
  assert.ok(ordinary.results.checks.every((c) => !c.run_level));
  const after = await orch.task.evaluate({ task_id: b2.id });
  assert.notStrictEqual(after.state, 'done', 'the failing merge check is a failed evaluation for this builder');
  const rl = after.results.checks.filter((c) => c.run_level);
  assert.deepStrictEqual([rl.length, rl[0].passed, rl[0].exit_code], [1, false, 1]);
  assert.deepStrictEqual(fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean), ['ran'], 'it ran once, in the one tree that held the head');
  await orch.run.setMergeChecks({ merge_checks: [] });
});

test('inheritVia: reads the run\'s merge checks through the core client, and a failed read drops nothing', async () => {
  const first = node('-e', '1'), second = node('-e', '2');
  const acc = { commands: [first, second] };
  const ok = await SC.inheritVia({ run: { get: async () => ({ run: { merge_checks: JSON.stringify([first]) } }) } }, acc);
  assert.deepStrictEqual([ok.commands, ok.covered_by_run_checks], [[second], [{ argv: first.argv }]]);
  assert.strictEqual(await SC.inheritVia({ run: { get: async () => { throw new Error('down'); } } }, acc), acc);
  assert.strictEqual(await SC.inheritVia({}, acc), acc);
});

slow('a command a derived task dropped is run again at integrate when the run\'s merge checks no longer cover it (a red head is not passed green)', async () => {
  const repo = makeRepo(dir);
  const P1 = node('-e', "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"), P2 = node('-e', '0');
  const workers = [];
  let k = 0;
  const handBack = async (taskId, result, tree) => {
    const id = `w-b1-${++k}`;
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: tree || dir });
    const w = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    workers.push(w);
    const a = await orch.task.assign({ task_id: taskId, worker_id: id });
    return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  };
  try {
    await op.run.attach({ adapter_pid: process.pid, project_dir: repo }); // a follow-up in a tree of its own needs the repository
    await orch.run.setMergeChecks({ merge_checks: [P1] });
    const t = await orch.task.create({ spec: 'work', acceptance: { commands: [P1, P2] }, files_owned: ['ok.txt'] });
    const wt = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(wt.path, 'ok.txt', 'ok\n');
    commit(wt.path, 'work');
    await handBack(t.id, { branch: 'b' }, wt.path);
    assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
    const r = await orch.task.create({ spec: 'review', depends_on: [t.id], acceptance: { verdict: true } });
    await handBack(r.id, { verdict: 'holds', summary: 's', findings: [{ severity: 'should-fix', title: 'gap', note: 'n' }] });
    await orch.task.evaluate({ task_id: r.id, worktree: dir });
    const f = await orch.task.fixFromReview({ review_id: r.id, follow_up: true });
    assert.deepStrictEqual([f.acceptance.commands, f.acceptance.covered_by_run_checks], [[P2], [P1]], 'dropped while the run\'s checks cover it');
    fs.rmSync(path.join(f.worktree.path, 'ok.txt')); // the follow-up breaks what P1 checks
    commit(f.worktree.path, 'break');
    await handBack(f.id, { branch: 'b' }, f.worktree.path);
    assert.strictEqual((await orch.task.evaluate({ task_id: f.id })).state, 'done', 'its own remaining command passes');
    await orch.run.setMergeChecks({ merge_checks: [] }); // the list changes after the drop
    const red = await orch.integration.merge({ task_ids: [f.id], base: 'main' }); // the follow-up alone: its parent's own commands are not in this merge
    assert.strictEqual(red.passed, false, 'P1 ran at the merge and the head is red');
    assert.ok(red.checks.some((c) => !c.passed && c.argv.join(' ') === P1.argv.join(' ')));
    // The same merge while the run's checks still cover P1 runs it once, as the run's check, and is red too.
    await orch.run.setMergeChecks({ merge_checks: [P1] });
    const still = await orch.integration.merge({ task_ids: [f.id], base: 'main' }); // the follow-up alone: its parent's own commands are not in this merge
    assert.strictEqual(still.passed, false);
    assert.strictEqual(still.checks.filter((c) => c.argv.join(' ') === P1.argv.join(' ')).length, 1, 'once');
    await orch.run.setMergeChecks({ merge_checks: [] });
  } finally { for (const c of workers) await c.close(); }
});

test('one clock: the run\'s merge checks share the evaluation budget, a miss is not the builder\'s failure, and the whole stays inside the bound', async () => {
  const { runAcceptance } = core('evaluate.cjs');
  const hang = node('-e', 'setInterval(() => {}, 1e6)');
  const t0 = Date.now();
  const out = await runAcceptance({ commands: [{ ...hang, timeout_ms: 60000 }, { ...node('-e', '0'), run_level: true }, { ...hang, timeout_ms: 400, run_level: true }] }, dir, null, { budgetMs: 1200 });
  assert.ok(Date.now() - t0 < 1200 + 4000, 'the total is the budget, not twice it');
  assert.deepStrictEqual(out.map((c) => [c.run_level === true, c.passed, c.not_finished === true]), [[false, false, false], [true, false, true], [true, false, true]], 'both run-level commands did not finish in the budget');
  assert.ok(out[1].detail.reason.includes('not run'));
  // A run-level command that has time and fails on its own is a failure, and one cut by the budget while running is not finished, not failed.
  // The budget starts at the call, so it must cover the first command's node start: measure one run of it now and add that to the floor.
  const exits = node('-e', 'process.exit(1)');
  const t1 = Date.now();
  await new Promise((r) => require('node:child_process').spawn(exits.argv[0], exits.argv.slice(1), { stdio: 'ignore', windowsHide: true }).once('close', r));
  const rl = await runAcceptance({ commands: [{ ...exits, run_level: true }, { ...hang, timeout_ms: 60000, run_level: true }] }, dir, null, { budgetMs: 1500 + 3 * (Date.now() - t1) });
  assert.deepStrictEqual(rl.map((c) => [c.passed, c.not_finished === true]), [[false, false], [false, true]]);
  const PR = require('../../src/run/policy-rounds.cjs');
  assert.match(PR.checkName(rl[0]), /\(a merge check of the run\)$/);
});

test('scope carries the parent\'s earlier drops forward: a task derived from a derived task keeps every recorded command (pure, two generations)', () => {
  const t = (...f) => node('--test', ...f);
  const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((n) => t(`${n}.test.cjs`));
  const fix1 = SC.scope({ commands: [A, B, C, D] }, [A, B]);
  assert.deepStrictEqual([fix1.commands, fix1.covered_by_run_checks], [[C, D], [A, B]]);
  const fix2 = SC.scope(fix1, [C]); // the list was replaced by one that covers C
  assert.deepStrictEqual([fix2.commands, fix2.covered_by_run_checks], [[D], [A, B, C]], 'A and B are still recorded');
  assert.deepStrictEqual(SC.scope(fix2, [C]).covered_by_run_checks, [A, B, C], 'nothing new to drop: unchanged');
  assert.deepStrictEqual(SC.scope(fix1, [A, B, C]).covered_by_run_checks, [A, B, C], 'no duplicates when a command is dropped again');
});

slow('a task derived from a derived task keeps the earlier drops: the list changes between generations, the second follow-up is merged alone, the head is red', async () => {
  const repo = makeRepo(dir);
  const P1 = node('-e', "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"), P2 = node('-e', '0'), P3 = node('-e', '0;');
  const workers = [];
  let k = 0;
  const handBack = async (taskId, result, tree) => {
    const id = `w-b1b-${++k}`;
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: tree || dir });
    const w = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    workers.push(w);
    const a = await orch.task.assign({ task_id: taskId, worker_id: id });
    return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  };
  const holdReview = async (task) => {
    const r = await orch.task.create({ spec: `review ${task.id}`, depends_on: [task.id], acceptance: { verdict: true } });
    await handBack(r.id, { verdict: 'holds', summary: 's', findings: [{ severity: 'should-fix', title: 'gap', note: 'n' }] });
    await orch.task.evaluate({ task_id: r.id, worktree: dir });
    return r;
  };
  try {
    await op.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 5 });
    await orch.run.setMergeChecks({ merge_checks: [P1] });
    const t = await orch.task.create({ spec: 'work', acceptance: { commands: [P1, P2, P3] }, files_owned: ['ok.txt'] });
    const wt = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(wt.path, 'ok.txt', 'ok\n');
    commit(wt.path, 'work');
    await handBack(t.id, { branch: 'b' }, wt.path);
    assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
    const f1 = await orch.task.fixFromReview({ review_id: (await holdReview(t)).id, follow_up: true });
    assert.deepStrictEqual([f1.acceptance.commands, f1.acceptance.covered_by_run_checks], [[P2, P3], [P1]]);
    await handBack(f1.id, { branch: 'b' }, f1.worktree.path);
    const e1 = await orch.task.evaluate({ task_id: f1.id }); assert.strictEqual(e1.state, 'done', JSON.stringify(e1.results.checks.map((c) => [c.argv, c.passed, c.detail && c.detail.reason])));
    await orch.run.setMergeChecks({ merge_checks: [P2] }); // the list is replaced by one that covers P2, not P1
    const f2 = await orch.task.fixFromReview({ review_id: (await holdReview(f1)).id, follow_up: true });
    assert.deepStrictEqual([f2.acceptance.commands, f2.acceptance.covered_by_run_checks], [[P3], [P1, P2]], 'P1 is still recorded beside P2');
    fs.rmSync(path.join(f2.worktree.path, 'ok.txt'));
    commit(f2.worktree.path, 'break');
    await handBack(f2.id, { branch: 'b' }, f2.worktree.path);
    const e2 = await orch.task.evaluate({ task_id: f2.id });
    const p1 = e2.results.checks.find((c) => c.argv.join(' ') === P1.argv.join(' '));
    assert.ok(p1 && p1.passed === false && e2.state !== 'done', 'P1, covered earlier and not by the current list, runs at the hand-back of the second generation and fails there');
    await orch.run.setMergeChecks({ merge_checks: [] });
    const red = await orch.integration.merge({ task_ids: [f2.id], base: 'main', force: true, reason: 'to see the merge run P1' });
    assert.strictEqual(red.passed, false, 'P1 ran at the merge too');
    assert.ok(red.checks.some((c) => !c.passed && c.argv.join(' ') === P1.argv.join(' ')));
    await orch.run.setMergeChecks({ merge_checks: [] });
  } finally { for (const c of workers) await c.close(); }
});

slow('an amend keeps the derived task\'s covered commands unless the caller names its own, and says which; the list then changes and the head is red', async () => {
  const repo = makeRepo(dir);
  const P1 = node('-e', "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"), P2 = node('-e', '0'), P3 = node('-e', '0;');
  const workers = [];
  let k = 0;
  const handBack = async (taskId, result, tree) => {
    const id = `w-am-${++k}`;
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: tree || dir });
    const w = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    workers.push(w);
    const a = await orch.task.assign({ task_id: taskId, worker_id: id });
    return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  };
  try {
    await op.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 5 });
    await orch.run.setMergeChecks({ merge_checks: [P1] });
    const t = await orch.task.create({ spec: 'work', acceptance: { commands: [P1, P2] }, files_owned: ['ok.txt'] });
    const wt = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(wt.path, 'ok.txt', 'ok\n');
    commit(wt.path, 'work');
    await handBack(t.id, { branch: 'b' }, wt.path);
    assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
    const r = await orch.task.create({ spec: 'review', depends_on: [t.id], acceptance: { verdict: true } });
    await handBack(r.id, { verdict: 'holds', summary: 's', findings: [{ severity: 'should-fix', title: 'gap', note: 'n' }] });
    await orch.task.evaluate({ task_id: r.id, worktree: dir });
    const f = await orch.task.fixFromReview({ review_id: r.id, follow_up: true });
    assert.deepStrictEqual([f.acceptance.commands, f.acceptance.covered_by_run_checks], [[P2], [P1]]);
    const kept = await orch.task.create({ id: f.id, amend: true, acceptance: { commands: [P3] } }); // the orchestrator rewrites the commands and says nothing of the covered ones
    assert.deepStrictEqual([kept.acceptance.commands, kept.acceptance.covered_by_run_checks], [[P3], [P1]], 'the covered command stays on the task');
    assert.strictEqual(kept.covered_by_run_checks_kept.length, 1, 'and the answer says it kept one');
    assert.strictEqual(kept.covered_by_run_checks_discarded, undefined);
    fs.rmSync(path.join(f.worktree.path, 'ok.txt'));
    commit(f.worktree.path, 'break');
    await handBack(f.id, { branch: 'b' }, f.worktree.path);
    await orch.run.setMergeChecks({ merge_checks: [] });
    const e = await orch.task.evaluate({ task_id: f.id });
    assert.ok(e.results.checks.some((c) => c.argv.join(' ') === P1.argv.join(' ') && c.passed === false) && e.state !== 'done', 'the kept command runs at the hand-back once the list no longer covers it');
    const red = await orch.integration.merge({ task_ids: [f.id], base: 'main', force: true, reason: 'to see the merge run P1' });
    assert.strictEqual(red.passed, false);
    // A caller who names its own list takes it, and the answer says what it discarded.
    const g = await orch.task.create({ spec: 'other', acceptance: { commands: [P1, P2], covered_by_run_checks: [P3] } });
    const own = await orch.task.create({ id: g.id, amend: true, acceptance: { commands: [P2], covered_by_run_checks: [] } });
    assert.deepStrictEqual(own.acceptance.covered_by_run_checks, [], 'the caller\'s own list');
    assert.strictEqual(own.covered_by_run_checks_discarded.length, 1);
    await orch.run.setMergeChecks({ merge_checks: [] });
  } finally { for (const c of workers) await c.close(); }
});
