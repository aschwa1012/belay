'use strict';
require('../helpers/tmp.cjs');
// An E2 a merge made (the conflict bound reached; merge checks that failed with no fix round left) stays halted until a later merge answers it: a plan amend lifts
// nothing. The words name the repair and the merge that do, and doing exactly that on the real core lifts the halt. Where the core refuses the repair they say so.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const T = require('../../src/mcp/tools.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const fs = require('node:fs');
const EX = require('../../src/run/explain.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const test = guarded(nodeTest);
const BRANCH = `belay/integrate/${M.RUN}`;
const REPAIR = 'lifted by task_create repairs+tree_of, task_assign, integrate task + done fixes';
const REPAIR_NO_TREE = 'lifted by task_create repairs+worktree=run branch, assign, integrate it+done fixes';
const TREE_GONE = 'its tree is removed, so the conflict fix (tree_of) is refused';
const ASK = "the user's fix_hard_cap is spent: ask the user";
const TASK_TIME = 'lifted by a longer timeout_ms in integrate checks';
const RUN_TIME = 'lifted by a longer timeout_ms in merge_checks, then in integrate checks';
const HARD_CAP ={ fix_hard_cap: 0, fix_hard_cap_source: 'run spec' };
const idle = () => [{ id: 'nobody', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
const nextMs = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
const e2 = (e, id) => e.watcher.active().some((x) => x.exception === 'E2' && x.task_id === id && !x.lifted);
const lifts = (e, id) => SQ.haltedOf(e.watcher.snapshot(), idle(), new Map()).filter((h) => h.kind === 'E2' && h.task === id).map((h) => h.lift);

// The stall wake carries the words whole, inside its cap, beside a task id of real length.
function wakeHas(e, words) {
  let now = 1000000; const snap = e.watcher.snapshot(), seen = new Map();
  const w = createStallWatcher({ core: {}, runId: M.RUN, now: () => now, reminders: false });
  w.poll(seen, snap, idle()); now += 120000;
  const [out] = w.poll(seen, snap, idle());
  assert.ok(out && out.text.includes(words) && Buffer.byteLength(out.text) <= PW.WAKE_TEXT_MAX, out && out.text);
}
const conflictFiles = { a: { 'a.txt': 'from a\n' }, b: { 'a.txt': 'from b\n' } };
const redFiles = { a: { 'bad.txt': 'x\n' }, b: { 'check.cjs': "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);\n" } };
// Works a and b, built, held and merged by the plan: b conflicts, or b's check (or the run's, `mergeChecks`) fails once both are on the head. No round is left; with `round`
// the plan's one fix was made, handed back and merged (or merged in vain) before. -> b, with that fix's id
async function halted(e, files, attach, { removeTree = false, round = false, mergeChecks = null, check = { argv: [process.execPath, 'check.cjs'], timeout_ms: 20000 }, beforeMerge = () => {} } = {}) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
  if (mergeChecks) await e.orch.run.setMergeChecks({ merge_checks: mergeChecks });
  let b;
  for (const label of ['a', 'b']) {
    const acceptance = files[label]['check.cjs'] ? { commands: [check] } : M.PASS;
    const t = await e.orch.task.create({ spec: label, acceptance, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    for (const [f, text] of Object.entries(files[label])) write(wt, f, text);
    commit(wt, `task ${t.id}`);
    await M.handBack(e, `build-${label}`, t, undefined, wt);
    await M.reviewed(e, t, label, 'holds');
    b = { id: t.id, wt, repo };
  }
  beforeMerge();
  await e.tick();
  if (round) {
    await e.tick();
    b.fix = M.fixesOf(e, b.id)[0].id;
    const l = M.leaseOf(e, b.fix);
    write(b.wt, 'try.txt', '1\n'); commit(b.wt, 'first try');
    await (await e.worker(l.holder, b.wt)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: git(b.wt, 'rev-parse', 'HEAD') } });
    assert.equal((await M.evaluate(e, b.fix, b.wt)).state, 'done');
    await e.tick(); await e.tick();
  }
  if (removeTree) {
    await e.orch.worker.write({ id: 'build-b', substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: 's-build-b', last_event_at: Date.now(), worktree: e.dir });
    await e.op.task.worktreeRemove({ task_id: b.id });
  }
  await e.poll();
  assert.equal(e2(e, b.id), true, `b is halted by an E2: ${JSON.stringify(M.stepsOf(e))}`);
  return b;
}
const inEnv = async (label, attach, fn) => { const e = await M.env({ label, attach }); try { await fn(e, attach); } finally { await e.close(); } };
// The repair, assigned and handed back from its tree after `work(tree)`; then integrate of the halted task, its earlier fixes and the repair.
async function repaired(e, id, fix, worker, tree, work, earlier = []) {
  const a = await e.orch.task.assign({ task_id: fix.id, worker_id: worker });
  work(tree);
  await (await e.worker(worker, tree)).lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: git(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), head: git(tree, 'rev-parse', 'HEAD') } });
  assert.equal((await M.evaluate(e, fix.id, tree)).state, 'done');
  const m = await e.orch.integration.merge({ task_ids: [id, ...earlier, fix.id] });
  assert.equal(m.passed, true, JSON.stringify(m.checks));
  await e.poll();
}

const resolve = (wt) => { spawnSync('git', ['merge', '--no-edit', BRANCH], { cwd: wt, windowsHide: true }); write(wt, 'a.txt', 'from a\nfrom b\n'); commit(wt, 'resolve'); };
for (const [kind, files, attach, work] of [
  ['the conflict bound', conflictFiles, { max_conflict_rounds: 0 }, resolve],
  ['failed merge checks', redFiles, { max_fix_rounds: 0 }, (wt) => { git(wt, 'merge', '-q', '--no-edit', BRANCH); git(wt, 'rm', '-q', 'bad.txt'); commit(wt, 'remove the file the check refuses'); }],
]) test(`${kind}: a plan amend leaves the halt, the words name the repair in the task's tree and the merge, and doing it lifts the halt`, () => inEnv(`mc-${attach.max_fix_rounds === 0 ? 'checks' : 'conflict'}`, attach, async (e) => {
  const b = await halted(e, files, attach);
  assert.deepEqual(lifts(e, b.id), [REPAIR]);
  wakeHas(e, REPAIR);
  await nextMs();
  await e.orch.task.create({ id: b.id, amend: true, policy: M.PLAN });
  await e.poll();
  assert.equal(e2(e, b.id), true, 'the amend lifts nothing');
  const fix = await e.orch.task.create({ spec: 'repair', acceptance: M.PASS, repairs: b.id, depends_on: [b.id], tree_of: b.id });
  await repaired(e, b.id, fix, 'build-b', b.wt, work);
  assert.equal(e2(e, b.id), false, 'the merge lifts the halt');
}));

test('failed merge checks on work whose tree is removed: the words name a repair cut from the run\'s branch, and doing it lifts the halt', () => inEnv('mc-checks-no-tree', { max_fix_rounds: 0 }, async (e, attach) => {
  const b = await halted(e, redFiles, attach, { removeTree: true });
  assert.deepEqual(lifts(e, b.id), [REPAIR_NO_TREE]);
  wakeHas(e, REPAIR_NO_TREE);
  const c = createCompose({ callCore: (m, a) => { const [ns, fn] = m.split('.'); return e.orch[ns][fn](a); }, manager: () => null, dataDir: e.dir, runId: M.RUN });
  const fix = await c.create(T.validateArgs('task_create', { spec: 'repair', acceptance: M.PASS, repairs: b.id, depends_on: [b.id], worktree: BRANCH }, { role: 'orchestrator' }));
  await e.worker('build-c', fix.worktree.path);
  await repaired(e, b.id, fix, 'build-c', fix.worktree.path, (wt) => { git(wt, 'rm', '-q', 'bad.txt'); commit(wt, 'remove the file the check refuses'); });
  assert.equal(e2(e, b.id), false, 'the merge lifts the halt');
}));

// A repair would be stopped by the same limit, so none is named, and what lifts the halt works with the hard cap spent and the tree removed. A stand-in for the one command decides that it runs out of time.
for (const [kind, words, attach, opts] of [
  ['the task\'s check, no round allowed', TASK_TIME, HARD_CAP, { removeTree: true }],
  ['the task\'s check, after a spent round', TASK_TIME, { max_fix_rounds: 1 }, { round: true }],
  ['a check of the run, after a spent round', RUN_TIME, { max_fix_rounds: 1 }, { round: true }],
]) test(`merge checks that only the default time limit stopped (${kind}): the words name where a longer limit goes, and doing it lifts the halt`, () => inEnv('mc-time', attach, async (e) => {
  const CB = require('../../src/core/check-bash.cjs'), real = CB.runCheck, argv = [process.execPath, 'check.cjs'], run = words === RUN_TIME;
  CB.runCheck = async (a, cwd, ms, o) => (a[1] === argv[1] && cwd.includes('integrate-') && fs.existsSync(`${cwd}/check.cjs`) && ms < 200000 ? { executable: true, exit_code: 1, ms, timed_out: true, stdout: '', stderr: '' } : a[1] === argv[1] ? { executable: true, exit_code: 0, ms: 1, timed_out: false, stdout: '', stderr: '' } : real(a, cwd, ms, o)); // on the head with b it needs 200 s
  try {
    const files = { a: { 'a.txt': 'a\n' }, b: { 'check.cjs': 'process.exit(0);\n' } };
    const b = await halted(e, files, attach, { ...opts, ...(run ? { mergeChecks: [{ argv }], check: M.PASS.commands[0] } : { check: { argv } }) });
    assert.deepEqual(lifts(e, b.id), [words]);
    wakeHas(e, words);
    if (run) await e.orch.run.setMergeChecks({ merge_checks: [{ argv, timeout_ms: 300000 }], reason: 'it needs more time' });
    const m = await e.orch.integration.merge({ task_ids: [b.id], checks: [{ argv, timeout_ms: 300000 }] });
    assert.equal(m.passed, true, JSON.stringify(m.checks));
    await e.poll();
    assert.equal(e2(e, b.id), false, 'the longer limit lifts the halt');
  } finally { CB.runCheck = real; }
}));

// The cap reached the ordinary way, after a spent round. A check of the run (no task's own) that is red again is held against the plan's earlier fix, the last id of that merge.
const ON_HEAD = [process.execPath, '-e', "const f = require('fs').existsSync; process.exit(process.cwd().includes('integrate-') && f('b.txt') && !f('repaired.txt') ? 1 : 0)"];
for (const [kind, files, attach, mergeChecks, work] of [
  ['a conflict', conflictFiles, { max_conflict_rounds: 1 }, null, resolve],
  ['a failed check of the run', { a: { 'a.txt': 'a\n' }, b: { 'b.txt': 'b\n' } }, { max_fix_rounds: 1 }, [{ argv: ON_HEAD, timeout_ms: 20000 }], (wt) => { write(wt, 'repaired.txt', '1\n'); commit(wt, 'repair'); }],
]) test(`${kind} after a spent round: the merge the words name, with the earlier fix, lifts the halt`, () => inEnv('mc-round', attach, async (e) => {
  const b = await halted(e, files, attach, { round: true, mergeChecks });
  const made = (spec, x = {}) => e.orch.task.create({ spec, acceptance: M.PASS, repairs: b.id, depends_on: [b.id], ...x });
  const named = [b.id, b.fix];
  if (mergeChecks) { // beside the plan's fix: one of a tree of its own, merged and red too; a cancelled and an unfinished one, which integrate refuses
    const own = await made('own tree'), tree = (await e.op.task.worktreeCreate({ task_id: own.id, repo: b.repo })).worktree.path;
    write(tree, 'own.txt', '1\n'); commit(tree, 'own');
    await M.handBack(e, 'build-own', own, undefined, tree);
    assert.equal((await e.orch.integration.merge({ task_ids: [b.id, own.id] })).passed, false);
    await e.orch.task.cancel({ task_id: (await made('cancelled')).id, reason: 'not needed' });
    await made('unfinished');
    named.push(own.id);
    await e.poll();
  }
  assert.deepEqual(lifts(e, b.id), [REPAIR]);
  const said = /integrate (.*) and the repair$/.exec(EX.liftWords(SQ.haltedOf(e.watcher.snapshot(), idle(), new Map()), true))[1].split(', '); // where there is room the words name the tasks
  assert.deepEqual([...said].sort(), named.sort());
  const fix = await made('repair', { tree_of: b.id });
  await repaired(e, b.id, fix, 'build-b', b.wt, work, said.slice(1));
  assert.equal(e2(e, b.id), false, 'the merge lifts the halt');
}));

test('a conflict on work whose tree is removed: tree_of is refused, and the words say so', () => inEnv('mc-conflict-no-tree', { max_conflict_rounds: 0 }, async (e, attach) => {
  const b = await halted(e, conflictFiles, attach, { removeTree: true });
  assert.deepEqual(lifts(e, b.id), [TREE_GONE]);
  await assert.rejects(e.orch.task.create({ spec: 'repair', acceptance: M.PASS, repairs: b.id, depends_on: [b.id], tree_of: b.id }), (x) => x.code === 'E_PRECONDITION');
}));

test('a declared hard cap spent: the core refuses the repair, and the words send the question to the user', () => inEnv('mc-hard-cap', HARD_CAP, async (e, attach) => {
  const b = await halted(e, redFiles, attach);
  assert.deepEqual(lifts(e, b.id), [ASK]);
  await assert.rejects(e.orch.task.create({ spec: 'repair', acceptance: M.PASS, repairs: b.id, depends_on: [b.id], tree_of: b.id }), (x) => x.code === 'E_FIX_ROUNDS');
}));
