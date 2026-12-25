'use strict';
require('../helpers/tmp.cjs');
// policy-red-other-task.test.cjs: a plan merges work b, and the merged head fails the own check of an EARLIER task a that landed before (merged by hand and
// under no plan, or under a plan with no fix step). Nothing fixes that red. The plan's integrate step used to end done (it judged "fixable" by b's plan, while
// the round belongs to a's plan), so nothing was due, no wake came, no done wake came, and a headless run closed in silence. Now the step ends in an
// exception that wakes the orchestrator naming the task, the merge and the head, and names a way out that works. The normal red flows are unchanged.
// The real core, git, executor, policy watcher, stall watcher and idle close (the run manager is not needed: no process runs).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const SW = require('../../src/run/stall-wake.cjs');
const { idleClose } = require('../../src/run/orchestrator-idle-close.cjs');
const { createPreCloseNotice } = require('../../src/run/pre-close-wake.cjs');

const test = guarded(nodeTest);
const node = process.execPath;
const check = (file) => ({ commands: [{ argv: [node, file], timeout_ms: 20000 }] });
const bytes = (s) => Buffer.byteLength(s);

async function work(e, repo, label, files, acceptance, plan) {
  const t = await e.orch.task.create({ spec: label, acceptance, ...(plan ? { policy: plan } : {}) });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  for (const [f, text] of Object.entries(files)) write(wt, f, text);
  commit(wt, `task ${t.id}`);
  const row = await M.handBack(e, `build-${label}`, t, undefined, wt);
  assert.strictEqual(row.state, 'done', `${label}: ${JSON.stringify(row.results)}`);
  if (plan) await M.reviewed(e, t, label, 'holds');
  return { t, wt };
}

// a: an earlier task merged green by the orchestrator's own integrate, whose check fails once b's file is on the head; b: work under the full plan.
async function redOfEarlier(e, { planA = null, planB = M.PLAN, attach = {} } = {}) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
  const a = await work(e, repo, 'a', { 'checka.cjs': "process.exit(require('node:fs').existsSync('b.txt') ? 1 : 0);\n" }, check('checka.cjs'), planA);
  const m = await e.orch.integration.merge({ task_ids: [a.t.id] });
  assert.strictEqual(m.passed, true, 'a merged green by hand');
  const b = await work(e, repo, 'b', { 'b.txt': 'b\n' }, M.PASS, planB);
  return { a, b, repo };
}
const stepNames = (out) => out.steps.map((s) => [s.step, s.outcome]);

for (const [label, planA, attach] of [['a has no plan', null, {}], ['a has a plan with no fix step', M.without(M.PLAN, 'fix'), {}], ['a has no plan and max_fix_rounds is 0', null, { max_fix_rounds: 0 }]]) {
  test(`${label}: the plan's merge of b ends in an exception that names a, the merge and the head, and the remedy works`, async () => {
    const e = await M.env({ label: `red-other-${planA ? 'nofix' : 'noplan'}${attach.max_fix_rounds === 0 ? '-0' : ''}`, attach });
    try {
      const { a, b } = await redOfEarlier(e, { planA, attach });
      const out = await e.tick();
      assert.deepStrictEqual(stepNames(out), [['integrate', 'exception']], 'not done-and-silent');
      const int = (await e.h.integration.list({})).integrations.find((i) => i.acted_by === 'policy' && i.passed === false);
      assert.ok(int, 'the plan\'s merge is red');
      const wakes = (await e.poll()).filter((w) => w.exception === 'E8');
      assert.strictEqual(wakes.length, 1, JSON.stringify(wakes.map((w) => w.text)));
      const text = wakes[0].text;
      assert.ok(text.includes(a.t.id), `names the task whose check failed: ${text}`);
      assert.match(text, /fails the head|which nothing fixes/, `says the merged head fails a check: ${text}`);
      assert.match(text, /task_create tree_of this task, task_assign, (then )?integrate\. Halted\.$/);
      assert.ok(bytes(text) <= 206, `${bytes(text)} bytes`); // 221 less the delivery ref
      assert.ok((await M.halted(e)).has(b.t.id), 'b is halted until the orchestrator acts');
      assert.deepStrictEqual(await e.poll(), [], 'sent once');
      // the remedy, run in this state: a plain task in this task's tree (b), given to b's builder, merged by hand with b: the head is green and the halt lifts.
      // (A task that `repairs` b would be a fix of reviewed work and wait for its own review; the wake does not send the orchestrator there.)
      require('node:fs').unlinkSync(`${b.wt}/b.txt`); // b's change is what broke a's check: the task takes it out
      const fix = await e.orch.task.create({ spec: 'make the head pass a\'s check again', acceptance: M.PASS, tree_of: b.t.id });
      const lease = await e.orch.task.assign({ task_id: fix.id, worker_id: 'build-b' });
      commit(b.wt, `task ${fix.id}`);
      await (await e.worker('build-b', b.wt)).lease.release({ lease_id: lease.new_lease.id, reason: 'done', result: { branch: 'b', head: 'fixed' } });
      assert.strictEqual((await e.h.task.evaluate({ task_id: fix.id, trigger: 'release' })).state, 'done');
      const merged = await e.orch.integration.merge({ task_ids: [b.t.id, fix.id] });
      assert.strictEqual(merged.passed, true, `the head is green again: ${JSON.stringify(merged.checks)}`);
      assert.deepStrictEqual((await e.poll()).map((w) => w.event), ['policy_done'], 'the remedy clears the red: the only wake left is the run\'s done wake');
      assert.ok(!(await M.halted(e)).has(b.t.id), 'the halt lifted with the passing merge');
      assert.deepStrictEqual(e.watcher.active().filter((x) => !x.lifted), [], 'nothing is left active');
    } finally { await e.close(); }
  });
}

// A second plan work c merged by the plan onto the red head nothing owns is halted with E_RED_HEAD too. The head, not the work, is what failed: one later merge that
// passes and carries the task answers every such halt; a later merge that is still red answers none. The close then says only what is true.
async function twoOnRed(e) {
  const { a, b, repo } = await redOfEarlier(e);
  const c = await work(e, repo, 'c', { 'c.txt': 'c\n' }, M.PASS, M.PLAN);
  const wakes = [];
  for (let n = 0; n < 4 && wakes.filter((w) => w.exception === 'E8').length < 2; n += 1) { await e.tick(); wakes.push(...(await e.poll())); }
  const e8 = wakes.filter((w) => w.exception === 'E8');
  assert.deepStrictEqual(e8.map((w) => w.task_id).sort(), [b.t.id, c.t.id].sort(), JSON.stringify(wakes.map((w) => w.text)));
  assert.ok((await M.halted(e)).has(b.t.id) && (await M.halted(e)).has(c.t.id), 'both are halted on the red head');
  return { a, b, c };
}
// The headless idle close as the run drives it: the real stall watcher and pre-close notice; nobody is mid-turn.
async function closePasses(e) {
  const workers = (await e.h.worker.list({})).workers.map((w) => ({ ...w, run_id: M.RUN }));
  const stall = SW.createStallWatcher({ core: e.h, runId: M.RUN, planned: () => true, dataDir: `${e.dir}/data` });
  const state = { pendingWrites: [], evalSeen: new Map(), finishing: false, idle: true };
  const preClose = createPreCloseNotice({ core: e.h, runId: M.RUN });
  const passes = [];
  for (let p = 0; p < 6; p++) {
    let closed = null; const written = [];
    await e.poll();
    await idleClose({ state, rows: workers, runId: M.RUN, pending_deaths: [], turnAtCall: p + 1, hold: { isPaused: () => false }, awaitingWakeIds: () => [], callWatcher: { holds: () => [] },
      recordHold: () => {}, preClose, writeWake: (w) => written.push(w.text), closeThenKillOnDeadline: (why) => { closed = why; }, policyWatcher: e.watcher, stall });
    passes.push({ closed, written });
    if (closed) break;
  }
  return { passes, stall };
}
const fixInTree = async (e, w, file) => {
  if (file) require('node:fs').unlinkSync(`${w.wt}/${file}`);
  else write(w.wt, 'other.txt', 'x\n');
  const fix = await e.orch.task.create({ spec: 'fix the head', acceptance: M.PASS, tree_of: w.t.id });
  const lease = await e.orch.task.assign({ task_id: fix.id, worker_id: `build-${w.t.spec}` });
  commit(w.wt, `task ${fix.id}`);
  await (await e.worker(`build-${w.t.spec}`, w.wt)).lease.release({ lease_id: lease.new_lease.id, reason: 'done', result: { branch: 'b', head: 'fixed' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: fix.id, trigger: 'release' })).state, 'done');
  return fix;
};

test('two plan works on a red head nothing owns: one later passing merge lifts both halts, the done wake follows and the close is clean', async () => {
  const e = await M.env({ label: 'red-two-lift' });
  try {
    const { b, c } = await twoOnRed(e);
    const fix = await fixInTree(e, b, 'b.txt');
    const merged = await e.orch.integration.merge({ task_ids: [b.t.id, fix.id] });
    assert.strictEqual(merged.passed, true, JSON.stringify(merged.checks));
    assert.ok(merged.task_ids.includes(c.t.id), 'the merge carries c');
    assert.deepStrictEqual((await e.poll()).map((w) => w.event), ['policy_done'], 'both halts lifted: the run\'s done wake follows');
    assert.deepStrictEqual([...(await M.halted(e))], [], 'nothing is halted');
    const { passes, stall } = await closePasses(e);
    assert.ok(passes.every((p) => p.written.length === 0), `a clean close writes nothing: ${JSON.stringify(passes)}`);
    assert.ok(passes[passes.length - 1].closed, 'and closes');
    assert.strictEqual(stall.record().closed_open, null, 'nothing is left open');
  } finally { await e.close(); }
});

test('a later merge that is still red lifts nothing, and the close words name what lifts it, not "a review"', async () => {
  const e = await M.env({ label: 'red-two-still' });
  try {
    const { b, c } = await twoOnRed(e);
    const harmless = await fixInTree(e, b, null); // leaves b.txt on the head: a's check still fails
    const merged = await e.orch.integration.merge({ task_ids: [b.t.id, harmless.id] });
    assert.strictEqual(merged.passed, false, 'still red');
    await e.poll();
    const halted = await M.halted(e);
    assert.ok(halted.has(b.t.id) && halted.has(c.t.id), 'a red merge answers nothing');
    const words = require('../../src/run/explain.cjs').liftWords(require('../../src/run/explain.cjs').halts(e.watcher.active(), await M.rowsOf(e), M.RUN));
    const said = JSON.stringify(words);
    assert.match(said, /lifted by an integrate that passes with it/);
    assert.doesNotMatch(said, /or a review/);
    const { passes } = await closePasses(e);
    const close = passes.flatMap((p) => p.written).join(' ');
    assert.match(close, /halted, unanswered/, close); // with two halts the close names them and a count; it never gives a lift that is false
    assert.doesNotMatch(close, /lifted by integrate, or a review/);
  } finally { await e.close(); }
});

test('headless: the run does not close in silence: the idle close names the red head\'s task and the receipt keeps it open', async () => {
  const e = await M.env({ label: 'red-other-close' });
  try {
    const { b } = await redOfEarlier(e);
    await e.tick(); await e.poll();
    const { passes, stall } = await closePasses(e);
    assert.ok(passes.some((p) => p.written.some((t) => /stalled at the close/.test(t) && t.includes(b.t.id))), `the close says it is stalled and names b: ${JSON.stringify(passes)}`);
    assert.deepStrictEqual(stall.record().closed_open, [b.t.id], 'the receipt names the work the close left open');
  } finally { await e.close(); }
});

// The normal flows are the line's own: b's own check red with a fix step is a fix round; max_fix_rounds 0 is the cap's E2; a conflict is a fix_conflict step.
test('the red a plan does carry is unchanged: b\'s own check with a fix step is a fix round, and the cap and no-fix-step wakes are the same', async () => {
  const redOwn = async (label, { attach = {}, plan = M.PLAN } = {}) => {
    const e = await M.env({ label, attach });
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
    await work(e, repo, 'a', { 'bad.txt': 'x\n' }, M.PASS, plan);
    await work(e, repo, 'b', { 'check.cjs': "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);\n" }, check('check.cjs'), plan);
    return e;
  };
  let e = await redOwn('red-own-fix');
  try {
    assert.deepStrictEqual(stepNames(await e.tick()), [['integrate', 'done'], ['integrate', 'done']]);
    assert.deepStrictEqual(stepNames(await e.tick()), [['fix_checks', 'done']], 'a fix round, as before');
    assert.deepStrictEqual((await e.poll()).filter((w) => w.exception === 'E8'), []);
  } finally { await e.close(); }
  e = await redOwn('red-own-cap', { attach: { max_fix_rounds: 0 } });
  try {
    await e.tick();
    const w = await e.poll();
    assert.deepStrictEqual(w.map((x) => x.exception), ['E2'], 'the cap: the same wake as before');
    assert.ok(!w.some((x) => /E_RED_HEAD|nothing fixes/.test(x.text)));
  } finally { await e.close(); }
  e = await redOwn('red-own-nofix', { plan: M.without(M.PLAN, 'fix') });
  try {
    const out = await e.tick();
    assert.ok(stepNames(out).some(([s, o]) => s === 'integrate' && o === 'exception'));
    const w = (await e.poll()).filter((x) => x.exception === 'E8');
    assert.ok(w.length >= 1 && w.every((x) => /Step integrate failed: integration \S+ checks failed\. Halted\.$/.test(x.text)), JSON.stringify(w.map((x) => x.text)));
  } finally { await e.close(); }
});

// The orchestrator's way out when a merge check only needed more time: an integrate that runs it again on the same head, with a longer limit. Whether the check runs out
// of time is decided by a stand-in for the one command, so nothing waits; all else is the real core and git.
const CB = require('../../src/core/check-bash.cjs');
for (const fixState of ['done', 'cancelled']) test(`a check that a time limit cut and that passes with a longer one frees the other held work, with the plan's fix ${fixState}`, async () => {
  const e = await M.env({ label: `red-rerun-${fixState}` });
  const real = CB.runCheck, argv = [node, '-e', '"suite"'];
  let slow = false; // it needs 30 s
  CB.runCheck = async (a, cwd, ms, o) => (slow && a[2] === argv[2] && ms < 30000 ? { executable: true, exit_code: 1, ms, timed_out: true, stdout: '', stderr: '' } : real(a, cwd, ms, o));
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const w = await work(e, repo, 'w', { 'w.txt': 'w\n' }, { commands: [{ argv, timeout_ms: 20000 }] }, M.PLAN);
    slow = true;
    await e.tick();
    const red = (await e.h.integration.list({})).integrations.find((i) => i.passed === false);
    assert.ok(red, 'the plan\'s merge is red');
    await e.tick();
    const fix = M.fixesOf(e, w.t.id)[0].id;
    slow = false; // in a task's own tree the check is quick
    const x = await work(e, repo, 'x', { 'x.txt': 'x\n' }, M.PASS, M.PLAN);
    const landed = async () => { const i = (await M.rowOf(e, x.t.id)).integration; return !!i && i.state === 'merged'; };
    if (fixState === 'done') { // handed back with nothing changed, as the builder is told to
      await (await e.worker('build-w', w.wt)).lease.release({ lease_id: M.leaseOf(e, fix).id, reason: 'done', result: { branch: 'b', head: 'h' } });
      assert.strictEqual((await e.h.task.evaluate({ task_id: fix, trigger: 'release' })).state, 'done');
      await e.tick();
      assert.strictEqual(await landed(), false, 'x is held while the head is red');
    } else await e.orch.task.cancel({ task_id: fix, reason: 'the check only needs more time' });
    slow = true;
    const again = await e.orch.integration.merge({ task_ids: [w.t.id, ...(fixState === 'done' ? [fix] : [])], checks: [{ argv, timeout_ms: 60000 }] });
    assert.deepStrictEqual([again.passed, again.head_sha], [true, red.head_sha], JSON.stringify(again.checks));
    slow = false; // as with the longer limit in merge_checks too
    await e.tick();
    assert.strictEqual(await landed(), true, 'x is merged');
  } finally { CB.runCheck = real; await e.close(); }
});

// The printed way out, followed to the letter: merge_checks when the words name it, then the check in the integrate's checks. `call`: the orchestrator's own first try
// adds a check that states no limit either, so its merge is red for a check of the call.
for (const kind of ['run', 'task', 'both', 'call']) test(`the words of a halt that only the default time limit made lift it: ${{ run: 'a merge check of the run', task: 'a task\'s check', both: 'a command both state', call: 'a check of the orchestrator\'s own call beside a task\'s' }[kind]}`, async () => {
  const argv = [node, '-e', '"suite"'], mine = [node, '-e', '"mine"'], real = CB.runCheck;
  CB.runCheck = async (a, cwd, ms, o) => ([argv[2], mine[2]].includes(a[2]) && String(cwd).includes('integrate-') && ms <= 120000 ? { executable: true, exit_code: 1, ms, timed_out: true, stdout: '', stderr: '' } : real(a, cwd, ms, o)); // it needs more than the default
  const e = await M.env({ label: `red-words-${kind}` });
  try {
    const repo = makeRepo(e.dir), own = kind === 'run' ? M.PASS : { commands: [{ argv }] };
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    if (kind === 'run' || kind === 'both') await e.orch.run.setMergeChecks({ merge_checks: [{ argv }] });
    const w = await work(e, repo, 'w', { 'w.txt': 'w\n' }, own, M.without(M.PLAN, 'fix'));
    await e.tick();
    const [wake] = (await e.poll()).filter((x) => x.exception === 'E8');
    const EX = require('../../src/run/explain.cjs');
    const lift = async () => EX.liftWords(EX.halts(e.watcher.active(), await M.rowsOf(e), M.RUN));
    const long = (a) => ({ argv: a, timeout_ms: 600000 });
    if (kind === 'call') assert.strictEqual((await e.orch.integration.merge({ task_ids: [w.t.id], checks: [long(argv), { argv: mine }] })).passed, false);
    await e.poll();
    const said = await lift();
    for (const text of [wake.text, said]) {
      assert.match(text, /a longer timeout_ms in .*integrate checks/);
      assert.strictEqual(/merge_checks, then/.test(text), kind === 'run' || kind === 'both', text);
    }
    let now = 1000000;
    const idle = [{ id: 'nobody', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }], stall = SW.createStallWatcher({ core: {}, runId: M.RUN, now: () => now, reminders: false }), seen = new Map();
    stall.poll(seen, e.watcher.snapshot(), idle); now += 120000;
    const [stalled] = stall.poll(seen, e.watcher.snapshot(), idle);
    assert.ok(stalled && stalled.text.includes(said) && bytes(stalled.text) <= PW.WAKE_TEXT_MAX, `whole in the stall wake beside a uuid: ${stalled && stalled.text}`);
    if (/in merge_checks, then/.test(said)) await e.orch.run.setMergeChecks({ merge_checks: [long(argv)], reason: 'it needs more time' });
    const m = await e.orch.integration.merge({ task_ids: [w.t.id], checks: [long(argv), ...(kind === 'call' ? [long(mine)] : [])] });
    assert.strictEqual(m.passed, true, JSON.stringify(m.checks));
    await e.poll();
    assert.deepStrictEqual([...(await M.halted(e))], []);
  } finally { CB.runCheck = real; await e.close(); }
});

test('a head that only the default time limit made red is told as that, with the way to a longer one, at any id length', () => {
  for (const run of ['', ' run']) for (const n of [8, 36, 64]) {
    const text = PW.textOf({ exception: 'E8', task_id: 'b'.repeat(n), field: 'integrate', trigger: { table: 'policy_step', id: 's1', seq: 5 }, detail: { step: 'integrate', error: `E_RED_HEAD: ${'m'.repeat(n)} 1a2b3c4 ${'a'.repeat(n)} default_timeout${run}` }, seq: 1, key: 'k' });
    assert.ok(bytes(text) <= 206, text);
    assert.match(text, run ? /default 120 s.*timeout_ms in merge_checks, then in integrate checks/ : /default 120 s.*timeout_ms in integrate checks/);
    assert.doesNotMatch(text, /tree_of/);
  }
});

test('the red-head wake keeps the task, the way out and, as long as there is room, the merge and the head, at uuid-length ids', () => {
  const U = (c) => `${c.repeat(8)}-1111-2222-3333-444455556666`;
  const mk = (task, err) => ({ exception: 'E8', task_id: task, field: 'integrate', trigger: { table: 'policy_step', id: 's1', seq: 5 }, detail: { step: 'integrate', error: err }, seq: 1, key: 'k' });
  for (const [n, m] of [[8, 8], [36, 36], [64, 36], [64, 64]]) {
    const b = 'b'.repeat(n), a = 'a'.repeat(n), merge = 'm'.repeat(m);
    const text = PW.textOf(mk(b, `E_RED_HEAD: ${merge} 1a2b3c4 ${a}`));
    assert.ok(bytes(text) <= 206, `${bytes(text)} bytes at ${n}/${m}: ${text}`);
    // an id is named whole or not at all; the way out is never cut
    assert.ok(text.includes(a) || !/a{8}/.test(text), `the failing task is whole or absent at ${n}/${m}: ${text}`);
    if (n <= 36) assert.ok(text.includes(a), `at uuid length the failing task is named: ${text}`);
    assert.match(text, /fails the head|fails a check|fails the (own )?check/, `the wake says the merged head fails its checks at ${n}/${m}: ${text}`);
    assert.ok(text.includes(b), 'the head names the work b whole');
    assert.match(text, /task_create tree_of this task, task_assign, (then )?integrate\. Halted\.$/);
  }
  const roomy = PW.textOf(mk('b', `E_RED_HEAD: m1 1a2b3c4 a1`));
  assert.match(roomy, /(Merge m1 \(head 1a2b3c4\)|Head 1a2b3c4)/, 'with room, the head (and the merge) are named');
  const full = PW.textOf({ ...mk('b', 'E_RED_HEAD: m1 1a2b3c4 a1'), trigger: { table: 'policy_step', id: 's', seq: 1 } });
  assert.ok(bytes(full) <= 206);
});
