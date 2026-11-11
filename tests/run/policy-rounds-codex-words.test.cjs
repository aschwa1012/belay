'use strict';
require('../helpers/tmp.cjs');
// policy-rounds-codex-words.test.cjs — a round's text to a Codex worker does not ask it to commit (belay commits its worktree at hand-back),
// and the same text to a Claude Code worker is as it was. Stubbed core around the real step runners.

const test = require('node:test');
const assert = require('node:assert');
const RR = require('../../src/run/policy-rounds-run.cjs');

const RUN = 'r1';
const SENT = {
  fix_eval: "belay: your hand-back of task T1 failed belay's own evaluation (x). Fix it in your worktree, commit, and release the task again.",
  fix_run: 'belay: belay could not evaluate your hand-back of task T1 (E_X), here or on a second try. Make sure your work is committed, and release the task again.',
};

function stubEnv(substrate, sent) {
  const task = { id: 'T1', run_id: RUN, state: 'released', handoff: { by: 'bld' }, lease: null };
  return {
    runId: RUN,
    core: {
      task: { get: async () => task, list: async () => ({ tasks: [task] }) },
      worker: { list: async () => ({ workers: [{ id: 'bld', substrate, state: 'idle', pid_alive: true }] }) },
      run: { get: async () => ({ run: { paused_at: null } }) },
    },
    assign: async (a) => { sent.push(a); return { delivered: { sent: true }, new_lease: { id: 'L1' } }; },
  };
}

for (const [step, text] of Object.entries(SENT)) {
  test(`${step}: the text sent to a Codex worker asks for no commit; to a Claude Code worker it is unchanged`, async () => {
    const codexSent = [], claudeSent = [];
    await RR.RUNNERS[step]({ step, task_id: 'T1', worker: 'bld', prompt: text, build: null }, stubEnv('codex', codexSent));
    await RR.RUNNERS[step]({ step, task_id: 'T1', worker: 'bld', prompt: text, build: null }, stubEnv('claude-code', claudeSent));
    assert.strictEqual(claudeSent[0].prompt, text);
    assert.ok(!/commit/.test(codexSent[0].prompt.replace(/hand-back|commits/g, '')), codexSent[0].prompt);
    assert.match(codexSent[0].prompt, /release the task again\.$/);
  });
}

// A conflict or checks fix needs git writes a Codex sandbox denies: it goes to a fresh Claude Code coder in the same tree, recorded as the step's worker_id.
function mergeEnv(substrate, { spawn = true } = {}) {
  const calls = [];
  const work = { id: 'W', state: 'done', acceptance: { commands: [] }, files_owned: [], worktree: { path: 'C:/wt/W' } };
  let made = null;
  const e = {
    runId: RUN, calls,
    core: {
      task: {
        get: async ({ task_id }) => (task_id === 'W' ? work : task_id === 'F1' ? { id: 'F1', lease: made ? { id: 'L9', holder: made } : null } : { id: task_id, lease: null }),
        list: async () => ({ tasks: [] }),
        create: async (a) => { calls.push({ create: a }); return { id: 'F1' }; },
      },
      worker: { list: async () => ({ workers: [{ id: 'cx1', substrate, state: 'idle', pid_alive: substrate !== 'codex' }] }) },
      run: { get: async () => ({ run: { paused_at: null } }) },
    },
    assign: async (a) => { calls.push({ assign: a }); return { delivered: { sent: true } }; },
  };
  if (spawn) e.spawn = async (a) => { calls.push({ spawn: a }); made = a.worker_id; return { id: a.worker_id }; };
  return e;
}
const SPEC = 'Integrate conflict: task W conflicts with belay/integrate/r1. In your worktree, merge or rebase belay/integrate/r1 into your branch and resolve the conflicts, run your checks, commit, and release.';

for (const step of ['fix_conflict', 'fix_checks']) {
  test(`${step} whose builder is Codex goes to a fresh Claude Code coder in the same tree, recorded as worker_id`, async () => {
    const e = mergeEnv('codex');
    const res = await RR.RUNNERS[step]({ step, task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e);
    assert.strictEqual(res.outcome, 'done', JSON.stringify(res));
    const sp = e.calls.find((x) => x.spawn).spawn;
    assert.deepStrictEqual([sp.substrate, sp.agent_type, sp.worktree], ['claude-code', 'coder', 'C:/wt/W']);
    assert.match(res.worker_id, /^bld-/);
    assert.strictEqual(res.spawned, res.worker_id);
    assert.ok(!e.calls.some((x) => x.assign), 'Codex was sent nothing');
    assert.strictEqual(e.calls.find((x) => x.create).create.spec, SPEC, 'the text to a Claude Code coder is unchanged');
  });
}

test('a conflict fix for a Codex builder with no way to start a Claude Code coder is an exception: nothing is written or sent', async () => {
  const e = mergeEnv('codex', { spawn: false });
  const res = await RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e);
  assert.strictEqual(res.outcome, 'exception');
  assert.match(res.error, /Codex worker, whose sandbox cannot merge or rebase.*no spawn path.*not sent/);
  assert.deepStrictEqual(e.calls, []);
});

test('a conflict fix for a Claude Code builder still goes back to that builder', async () => {
  const e = mergeEnv('claude-code');
  const res = await RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e);
  assert.strictEqual(res.outcome, 'done', JSON.stringify(res));
  assert.deepStrictEqual(e.calls.map((x) => Object.keys(x)[0]), ['create', 'assign']);
});

// A merge-side fix task carries the original ask in full when a FRESH coder takes it (it never saw the work's spec); the builder that holds the work
// already has it, and is not sent it twice. A fix of a fix quotes the root's spec, once.
test('a conflict or checks fix: a fresh coder gets the root\'s whole spec once, the original builder gets belay\'s text only', async () => {
  const RULES = 'RULES: no Co-Authored-By line on any commit.';
  const spec = `Rework the parser.\n\n${'Background. '.repeat(200)}\n\n${RULES}`;
  const setup = (substrate, over) => {
    const e = mergeEnv(substrate);
    const orig = { id: 'ORIG', state: 'done', spec, acceptance: { commands: [] }, files_owned: [], worktree: { path: 'C:/wt/W' } };
    const get = e.core.task.get;
    e.core.task.get = async (a) => (a.task_id === 'ORIG' ? orig : a.task_id === 'W' ? { ...(await get(a)), ...over } : get(a));
    return e;
  };
  // Codex builder -> a fresh Claude Code coder; W is the work itself.
  const e1 = setup('codex', { spec });
  assert.strictEqual((await RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e1)).outcome, 'done');
  const made = e1.calls.find((x) => x.create).create.spec;
  assert.ok(made.startsWith(SPEC) && made.endsWith(spec) && made.includes(RULES));
  assert.strictEqual(Buffer.byteLength(made), Buffer.byteLength(SPEC) + Buffer.byteLength(spec) + Buffer.byteLength('\n\nThe original ask, task W, in full:\n'), 'once');
  // W is itself a fix of ORIG and a fresh coder takes it: the root's spec, not W's own text.
  const e2 = setup('codex', { spec: 'belay merge text only', repairs: 'ORIG' });
  await RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e2);
  const made2 = e2.calls.find((x) => x.create).create.spec;
  assert.ok(made2.startsWith(SPEC) && made2.endsWith(spec) && !made2.includes('belay merge text only'));
  // The builder that holds the work: nothing added, for the work and for a fix of a fix.
  for (const over of [{ spec }, { spec: 'x', repairs: 'ORIG' }]) {
    const e3 = setup('claude-code', over);
    await RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e3);
    assert.strictEqual(e3.calls.find((x) => x.create).create.spec, SPEC);
  }
});

// Two workers never write in one tree. Who is in the tree is decided by the worker rows (their recorded directory and a state that runs or resumes), not by leases.
const WT = 'C:/wt/W';
function crowded(others, tasks = [], codexBusy = false) {
  const e = mergeEnv('codex');
  const cx = { id: 'cx1', substrate: 'codex', state: 'idle', pid_alive: false, worktree: WT };
  e.core.worker.list = async () => ({ workers: [cx, ...others] });
  e.core.task.list = async () => ({ tasks: codexBusy ? [{ id: 'T0', state: 'assigned', lease: { id: 'L0', holder: 'cx1', expired: false } }, ...tasks] : tasks });
  return e;
}
const w2 = (over) => ({ id: 'w2', substrate: 'claude-code', state: 'running', pid_alive: true, worktree: WT, ...over });
const run = (e) => RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e);

for (const [name, other, tasks] of [
  ['a live worker whose lease has expired in a long tool call', w2({}), [{ id: 'T9', state: 'assigned', lease: { id: 'L9', holder: 'w2', expired: true } }]],
  ['a worker a hand spawn started with a prompt and no lease', w2({ state: 'idle' }), []],
  ['a parked worker a resume relaunches there', w2({ state: 'paused', pid_alive: false }), []],
  ['a worker stopping', w2({ state: 'stopping' }), []],
  ['a reviewer of this work itself', w2({ id: 'r1' }), [{ id: 'RV', state: 'assigned', acceptance: { verdict: true }, depends_on: ['W'], lease: { id: 'LR', holder: 'r1', expired: false } }, { id: 'W', state: 'done', worktree: { path: WT } }]],
  ['a worker whose directory contains the tree', w2({ worktree: 'C:/wt' }), []],
]) {
  test(`no Claude Code coder is started in the tree of ${name}`, async () => {
    const e = crowded([other], tasks);
    const res = await run(e);
    assert.strictEqual(res.outcome, 'exception');
    assert.match(res.error, new RegExp(`${other.id} is working in C:/wt/W|${other.id} is in C:/wt/W`));
    assert.deepStrictEqual(e.calls, [], 'nothing was spawned, created or sent');
  });
}

test('a reviewer living in the tree whose only lease is a review of a task elsewhere does not block recovery; a Codex builder mid-turn on another task does', async () => {
  const review = { id: 'RV', state: 'assigned', acceptance: { verdict: true }, depends_on: ['Y'], lease: { id: 'LR', holder: 'r1', expired: false } };
  const y = { id: 'Y', state: 'done', worktree: { path: 'C:/wt/Y' } };
  const e = crowded([w2({ id: 'r1' })], [review, y]);
  const res = await run(e);
  assert.strictEqual(res.outcome, 'done', JSON.stringify(res));
  assert.ok(e.calls.some((x) => x.spawn), 'a Claude Code coder was started');
  const busy = crowded([], [], true);
  const r2 = await run(busy);
  assert.strictEqual(r2.outcome, 'exception');
  assert.match(r2.error, /cx1 is in C:\/wt\/W|cx1 is working in C:\/wt\/W/);
});

// Repair's revive brings a stopped builder back into its own directory, so it is behind the same guard as a fresh worker.
test('a retired builder is not restarted into a tree where another worker is running; with nobody there it is', async () => {
  const mk = (others) => {
    const e = mergeEnv('claude-code');
    e.core.worker.list = async () => ({ workers: [{ id: 'cx1', substrate: 'claude-code', state: 'stopped', stopped_by: 'retire', pid_alive: false, worktree: WT }, ...others] });
    e.core.task.list = async () => ({ tasks: [{ id: 'T3', state: 'assigned', lease: { id: 'L3', holder: 'w2', expired: false } }] });
    e.restart = async (id) => { e.calls.push({ restart: id }); return {}; };
    return e;
  };
  const blocked = mk([w2({})]);
  const res = await run(blocked);
  assert.strictEqual(res.outcome, 'exception');
  assert.match(res.error, /cx1 is stopped, and w2 is in C:\/wt\/W, so it is not restarted into the same tree/);
  assert.ok(!blocked.calls.some((x) => x.restart), 'not restarted');
  const free = mk([]);
  await run(free);
  assert.ok(free.calls.some((x) => x.restart === 'cx1'), 'with nobody in the tree it is restarted');
});

// Before a fresh coder starts, the work's own idle workers in the tree are stopped gracefully (as the plan retires them); a stop that fails ends the step.
test('the idle worker of the work in the tree is stopped before the fresh coder starts, and a failed stop means no fresh coder', async () => {
  const mk = (stop) => {
    const e = crowded([w2({ id: 'kin1', state: 'idle' })]);
    e.core.task.list = async () => ({ tasks: [{ id: 'K', state: 'done', depends_on: ['W'], handoff: { by: 'kin1' } }] });
    e.stop = stop;
    return e;
  };
  const stopped = [];
  const ok = mk(async (id) => { stopped.push(id); });
  const res = await run(ok);
  assert.strictEqual(res.outcome, 'done', JSON.stringify(res));
  assert.deepStrictEqual(stopped, ['kin1'], 'stopped first');
  assert.ok(ok.calls.findIndex((x) => x.spawn) >= 0, 'then the fresh coder');
  const bad = mk(async () => { throw new Error('stop refused'); });
  const r2 = await run(bad);
  assert.strictEqual(r2.outcome, 'exception');
  assert.match(r2.error, /kin1 is idle in C:\/wt\/W and could not be stopped/);
  assert.ok(!bad.calls.some((x) => x.spawn), 'no fresh coder');
  const none = mk(undefined);
  assert.match((await run(none)).error, /kin1 is idle in C:\/wt\/W and this run has no way to stop it/);
});

// The revive path settles the work's idle workers in the tree as the fresh path does, so exactly one worker is live there afterwards.
test('a retired builder is revived only after the work\'s idle fresh coder in the tree is stopped; a failed stop means no restart; a reviewer of the work working there blocks it', async () => {
  const mk = (others, tasks, stop) => {
    const e = mergeEnv('claude-code');
    e.core.worker.list = async () => ({ workers: [{ id: 'cx1', substrate: 'claude-code', state: 'stopped', stopped_by: 'retire', pid_alive: false, worktree: WT }, ...others] });
    e.core.task.list = async () => ({ tasks });
    e.restart = async (id) => { e.calls.push({ restart: id }); return {}; };
    e.stop = stop;
    return e;
  };
  const fixTask = { id: 'F1', state: 'done', repairs: 'W', handoff: { by: 'c1' } }; // c1 is the fresh coder of an earlier round, idle with no lease
  const c1 = w2({ id: 'c1', state: 'idle' });
  const order = [];
  const ok = mk([c1], [fixTask], async (id) => { order.push(`stop ${id}`); });
  ok.restart = async (id) => { order.push(`restart ${id}`); return {}; };
  await run(ok);
  assert.deepStrictEqual(order, ['stop c1', 'restart cx1'], 'the idle one is stopped, then the retired builder is revived');
  const bad = mk([c1], [fixTask], async () => { throw new Error('stop refused'); });
  const res = await run(bad);
  assert.strictEqual(res.outcome, 'exception');
  assert.match(res.error, /c1 is idle in C:\/wt\/W and could not be stopped/);
  assert.ok(!bad.calls.some((x) => x.restart), 'not restarted');
  const reviewer = mk([w2({ id: 'r1' })], [{ id: 'RV', state: 'assigned', acceptance: { verdict: true }, depends_on: ['W'], lease: { id: 'LR', holder: 'r1', expired: false } }, { id: 'W', state: 'done', worktree: { path: WT } }], async () => {});
  const r2 = await run(reviewer);
  assert.strictEqual(r2.outcome, 'exception');
  assert.match(r2.error, /r1 is in C:\/wt\/W, so it is not restarted into the same tree/);
  assert.ok(!reviewer.calls.some((x) => x.restart));
});
