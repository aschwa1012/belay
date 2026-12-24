'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// release-eval.test.cjs — ADR 0058 decision 5: a worker that releases its task with a hand-back has it evaluated by the run
// manager once its turn's row is written, detached from the worker's queue; the run manager's wait and the wakes carry the result as facts,
// and a lifecycle operation cancels an evaluation in flight without waiting on its commands. Real core, real run manager, the fake
// Claude Code substrate held mid-turn by a gate file while the test releases the lease as the worker would.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { wakeText } = require('../../src/run/wake.cjs');
const os = require('node:os');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const RUN = 'release-eval-run';
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const FAIL = { commands: [{ argv: [process.execPath, '-e', 'process.exit(3)'], timeout_ms: 20000 }] };

// Waits for a condition the run manager sets, with a bound; never a fixed sleep.
async function until(fn, ms = 30000) {
  for (const end = Date.now() + ms; ;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// A promise that must settle inside `ms`, or the test fails naming what did not end (never left to the runner's timeout).
function within(p, ms, what) {
  let h;
  return Promise.race([p, new Promise((_, rej) => { h = setTimeout(() => rej(new Error(`${what} did not end within ${ms} ms`)), ms); })]).finally(() => clearTimeout(h));
}

const G = require('../helpers/proc-gone.cjs'); // "gone" by identity: a bare pid may be handed to another process (ADR 0039)

// One turn in which the worker releases its task, then `during(m, w, ctx)` while the evaluation runs. Returns what was seen.
async function releasedTurn(acceptance, result, { stopIdleOnDone = false, during = null, turnWaitMs = 30000, whileHeld = null } = {}) {
  const dir = sandbox();
  const gate = path.join(dir, 'gate').split(path.sep).join('/');
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  const saved = process.env.FAKE_ANSWER_GATE_FILE;
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  let worker = null;
  try {
    await core.run.attach({ adapter_pid: process.pid });
    const task = await core.task.create({ spec: 'do it', acceptance: typeof acceptance === 'function' ? acceptance(dir) : acceptance, files_owned: [] });
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const m = createRunManager({ core: core.harness(), dataDir: dir, runId: RUN, stopIdleOnDone, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    try {
      await m.spawn({ substrate: 'claude-code', worktree: wt.split(path.sep).join('/'), prompt: 'one', worker_id: 'w1', task_id: task.id });
      const lease = (await core.task.get({ task_id: task.id })).lease;
      worker = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
      await worker.lease.release({ lease_id: lease.id, reason: 'done', ...(result ? { result } : {}) });
      fs.writeFileSync(gate, 'go'); // the turn ends only now, after the release
      const pTurn = m.wait({ worker_ids: ['w1'], timeout_ms: turnWaitMs });
      const heldBy = whileHeld ? await whileHeld(m, dir, pTurn) : null; // a call made while the wait holds the turn end for its evaluation
      const atTurnEnd = await within(pTurn, 40000, 'the turn');
      const w = m._worker('w1');
      const ev = result ? await until(() => w.lastEvaluation) : { promise: Promise.resolve(w.lastEvaluation || null) }; // started once the turn's row is written; none without a hand-back
      const wakeAtTurnEnd = wakeText((await RE.enrichWakes(core, RUN, [{ worker_id: 'w1', event: 'turn_end', turn: 1 }], new Map()))[0]);
      const seen = new Map();
      await RE.enrichWakes(core, RUN, [{ worker_id: 'w1', event: 'turn_end', turn: 1 }], seen); // the poll that saw the turn end
      const extra = during ? await during(m, w, dir) : null;
      const out = await within(ev.promise, 60000, 'the release evaluation');
      const followUp = (await RE.enrichWakes(core, RUN, [], seen)).filter((e) => e.event === 'evaluated'); // a later poll
      const waited = await m.wait({ worker_ids: ['w1'], timeout_ms: 5000 }); // already: the turn ended, its evaluation landed
      const row = await core.task.get({ task_id: task.id });
      const exited = stopIdleOnDone ? await m._waitExit('w1', 20000) : null;
      await w.idleStopping; // the stop's own receipt
      return { atTurnEnd, heldBy, out, waited, row, wakeAtTurnEnd, followUp, extra, exited, idleStop: w.idleStop || null, state: w.state };
    } finally { try { await m.shutdown(); } catch { /* best effort */ } }
  } finally {
    if (saved === undefined) delete process.env.FAKE_ANSWER_GATE_FILE; else process.env.FAKE_ANSWER_GATE_FILE = saved;
    if (worker) await worker.close();
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close();
    cleanup(dir);
  }
}

test('a hand-back whose checks pass is evaluated after the turn, off its queue: done, and the run manager\'s wait and one wake say so', { timeout: 90000 }, async () => {
  const r = await releasedTurn(PASS, { branch: 'b', head: 'h' });
  assert.deepStrictEqual([r.atTurnEnd.evaluating, r.atTurnEnd.evaluated], [undefined, [{ task_id: r.row.id, state: 'done', passed: true, executable: true, checks: 1, failing: [] }]], 'the wait holds the turn end for its evaluation and answers both at once');
  assert.deepStrictEqual([r.row.state, r.row.results.trigger], ['done', 'release']);
  assert.deepStrictEqual(r.waited.evaluated, [{ task_id: r.row.id, state: 'done', passed: true, executable: true, checks: 1, failing: [] }]);
  const all = [r.wakeAtTurnEnd, ...r.followUp.map((e) => e.text)].join('\n');
  assert.strictEqual((all.match(new RegExp(`task ${r.row.id} evaluated at release: passed, done`, 'g')) || []).length >= 1, true, all);
  for (const t of [r.wakeAtTurnEnd, ...r.followUp.map((e) => e.text)]) assert.ok(Buffer.byteLength(t, 'utf8') <= RE.WAKE_TEXT_MAX, `${Buffer.byteLength(t, 'utf8')} bytes: ${t}`);
});

test('a hand-back whose checks fail is evaluated and stays released, naming the failing check; no hand-back, no evaluation', { timeout: 90000 }, async () => {
  const r = await releasedTurn(FAIL, { branch: 'b' });
  assert.deepStrictEqual([r.row.state, r.row.results.passed, r.row.results.trigger], ['released', false, 'release']);
  assert.deepStrictEqual(r.waited.evaluated[0].failing, [`command ${process.execPath} -e process.exit(3) exit 3`]);
  const none = await releasedTurn(PASS, null);
  assert.deepStrictEqual([none.row.state, none.row.results, none.out, none.waited.evaluated, none.atTurnEnd.evaluating], ['released', null, null, undefined, undefined], 'a release with no result is the orchestrator\'s to evaluate');
});

test('a stop during the evaluation does not wait for its command: the command is killed by its handle and nothing is written', { timeout: 120000 }, async () => {
  const slow = (dir) => {
    const pidFile = path.join(dir, 'cmd.pid').split(path.sep).join('/');
    return { commands: [{ argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 45000)`], timeout_ms: 300000 }] };
  };
  const r = await releasedTurn(slow, { branch: 'b' }, {
    turnWaitMs: 800, // the evaluation is held by its command: the turn is answered as it stood
    during: async (m, w, dir) => {
      const pidFile = path.join(dir, 'cmd.pid');
      const pid = Number(await until(() => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : null)));
      const cmdId = await G.identify(pid); // while the command sleeps, before the stop kills it
      const t0 = Date.now();
      const stopped = await within(m.stop({ worker_id: 'w1', mode: 'graceful' }), 30000, 'the stop');
      const stopMs = Date.now() - t0;
      assert.ok(await G.waitGone(cmdId, { deadlineMs: 15000 }), `the acceptance command (pid ${pid}) is still alive`);
      return { pid, cmdId, stopMs, stopped };
    },
  });
  assert.ok(r.extra.stopMs < 20000, `the stop took ${r.extra.stopMs} ms: it waited on the command`);
  assert.strictEqual(r.extra.stopped.graceful, true);
  assert.deepStrictEqual(r.extra.stopped.cancelled_evaluation, { task_ids: [r.row.id], by: 'stop of worker w1' }, 'the stop receipt names what it cancelled');
  await G.assertGone(r.extra.cmdId, 'the acceptance command was killed');
  assert.deepStrictEqual(r.out.map((e) => [e.task_id, !!e.cancelled]), [[r.row.id, true]]);
  assert.match(String(r.out[0].by), /stop of worker w1/);
  assert.deepStrictEqual([r.row.state, r.row.results], ['released', null], 'a cancelled evaluation writes nothing');
});

test('a stop while the run manager\'s wait holds the turn end for the evaluation answers the turn as cancelled, naming the stop', { timeout: 120000 }, async () => {
  const slow = (dir) => {
    const pidFile = path.join(dir, 'cmd.pid').split(path.sep).join('/');
    return { commands: [{ argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 45000)`], timeout_ms: 300000 }] };
  };
  const r = await releasedTurn(slow, { branch: 'b' }, {
    whileHeld: async (m, dir, pTurn) => {
      const pidFile = path.join(dir, 'cmd.pid');
      const pid = Number(await until(() => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : null))); // the evaluation is running
      const cmdId = await G.identify(pid); // while the command sleeps, before the stop kills it
      const stopped = await within(m.stop({ worker_id: 'w1', mode: 'graceful' }), 30000, 'the stop');
      assert.ok(await G.waitGone(cmdId, { deadlineMs: 15000 }), `the acceptance command (pid ${pid}) is still alive`);
      return { stopped };
    },
  });
  assert.deepStrictEqual([r.atTurnEnd.event, r.atTurnEnd.evaluation, r.atTurnEnd.evaluating, r.atTurnEnd.evaluated], ['turn_end', 'cancelled', undefined, undefined], 'one answer: the turn, its evaluation cancelled');
  assert.deepStrictEqual(r.heldBy.stopped.cancelled_evaluation.task_ids, [r.row.id]);
  assert.deepStrictEqual([r.row.state, r.row.results], ['released', null], 'a cancelled evaluation writes nothing');
});

test('stop_idle_on_done: a worker whose released task is evaluated done is stopped gracefully once idle; a failing one is left running', { timeout: 120000 }, async () => {
  const done = await releasedTurn(PASS, { branch: 'b' }, { stopIdleOnDone: true });
  assert.strictEqual(done.atTurnEnd.evaluated[0].stop_idle_on_done, true);
  assert.ok(done.exited, 'the worker process exited');
  assert.deepStrictEqual([done.idleStop.stopped, done.idleStop.by, done.idleStop.receipt.graceful, done.state], [true, 'stop_idle_on_done', true, 'stopped']);
  const failed = await releasedTurn(FAIL, { branch: 'b' }, { stopIdleOnDone: true });
  assert.deepStrictEqual([failed.idleStop, failed.atTurnEnd.evaluated[0].stop_idle_on_done, failed.state], [null, undefined, 'running']);
  const off = await releasedTurn(PASS, { branch: 'b' });
  assert.deepStrictEqual([off.idleStop, off.state], [null, 'running'], 'the lever is off by default');
});

test('stop_idle_on_done: the spec lever is a boolean, absent unless on, and reaches the orchestrator adapter argv', () => {
  const { parseLevers } = require('../../src/cli/run-levers.cjs');
  assert.strictEqual(parseLevers({ stop_idle_on_done: true }).stop_idle_on_done, true);
  assert.ok(!('stop_idle_on_done' in parseLevers({})));
  assert.ok(!('stop_idle_on_done' in parseLevers({ stop_idle_on_done: false })));
  assert.match(parseLevers({ stop_idle_on_done: 'yes' }).error, /stop_idle_on_done must be true or false/);
  const L = require('../../src/run/launch.cjs');
  const args = (on) => L.orchestratorMcpConfig({ runId: 'r', dataDir: 'C:/d', mcpPath: 'm.cjs', stopIdleOnDone: on }).mcpServers.belay.args;
  assert.ok(args(true).includes('--stop-idle-on-done'));
  assert.ok(!args(false).includes('--stop-idle-on-done'));
});

test('F: a hand-back released while an earlier one is still being evaluated waits behind it and is evaluated; a stop cancels the whole chain', { timeout: 120000 }, async () => {
  for (const stopMidway of [false, true]) {
    const r = await releasedTurn((dir) => {
      const gate = path.join(dir, 'a-gate').split(path.sep).join('/');
      const pidFile = path.join(dir, 'a.pid').split(path.sep).join('/');
      return { commands: [{ argv: [process.execPath, '-e', `const fs=require('fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(t);process.exit(0);}},20);`], timeout_ms: 60000 }] };
    }, { branch: 'a' }, {
      turnWaitMs: 800,
      during: async (m, w, dir) => {
        await until(() => fs.existsSync(path.join(dir, 'a.pid'))); // A's evaluation is running, held by its gate
        const { openCore: oc } = require('../../src/core/index.cjs');
        const orch = await oc({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
        const wk = await oc({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
        try {
          const b = await orch.task.create({ spec: 'b', acceptance: PASS, files_owned: [] });
          const asg = await orch.task.assign({ task_id: b.id, worker_id: 'w1' });
          await wk.lease.release({ lease_id: asg.new_lease.id, reason: 'done', result: { branch: 'b' } });
          await m.message({ worker_id: 'w1', text: 'next' });
          const turn2 = await within(m.wait({ worker_ids: ['w1'], timeout_ms: 800 }), 40000, 'turn 2');
          const stop = stopMidway ? await within(m.stop({ worker_id: 'w1', mode: 'graceful' }), 30000, 'the stop') : null;
          fs.writeFileSync(path.join(dir, 'a-gate'), 'go');
          return { b: b.id, turn2, stop };
        } finally { await wk.close(); await orch.close(); }
      },
    });
    const { b, turn2, stop } = r.extra;
    assert.ok(turn2.evaluating.includes(b), `turn 2 names B as evaluating: ${JSON.stringify(turn2.evaluating)}`);
    if (!stopMidway) {
      assert.deepStrictEqual(r.out.map((e) => [e.task_id, e.state]), [[r.row.id, 'done'], [b, 'done']], 'A then B, one at a time');
      assert.deepStrictEqual(r.waited.evaluated.map((e) => e.task_id), [r.row.id, b]);
    } else {
      assert.deepStrictEqual(stop.cancelled_evaluation.task_ids, [r.row.id, b], 'the stop cancels A and the B waiting behind it');
      assert.ok(r.out.every((e) => e.cancelled), JSON.stringify(r.out));
    }
  }
});

// ---- release-eval-fix-rounds: a refuted review's wake data names the work task a chain of fixes began from. ----
{
const review = { used: 2, max: 2, fix_hard_cap: null };
const task = (id, extra = {}) => ({ id, repairs: null, ...extra });

test('fix_rounds.work is the root work task for a chain of fixes, with the count unchanged', () => {
  const root = task('work');
  const fix1 = task('fix-1', { repairs: 'work' });
  const fix2 = task('fix-2', { repairs: 'fix-1', review: { fix_rounds_used: review.used, max_fix_rounds: review.max, fix_hard_cap: null } });
  const refuted = { id: 'rev-2', state: 'open', depends_on: ['fix-2'], results: { passed: false, executable: true, checks: [{ kind: 'verdict', passed: false }] } };
  const byId = new Map([root, fix1, fix2, refuted].map((t) => [t.id, t]));
  const s = RE.summaryOf(refuted, byId);
  assert.deepStrictEqual(s.fix_rounds, { work: 'work', used: 2, max: 2, hard: null });
});

test('a run with only a hard cap still prints the used and max (the limit is the hard cap) and the cap', () => {
  const root = task('work', { review: { fix_rounds_used: 0, max_fix_rounds: 3, fix_hard_cap: 3 } });
  const refuted = { id: 'rev-1', state: 'open', depends_on: ['work'], results: { passed: false, executable: true, checks: [{ kind: 'verdict', passed: false }] } };
  const s = RE.summaryOf(refuted, new Map([root, refuted].map((t) => [t.id, t])));
  assert.deepStrictEqual(s.fix_rounds, { work: 'work', used: 0, max: 3, hard: 3 });
});

test('a first-round fix and the work itself name the work', () => {
  const root = task('work', { review: { fix_rounds_used: 1, max_fix_rounds: 2, fix_hard_cap: 5 } });
  const refuted = { id: 'rev-1', state: 'open', depends_on: ['work'], results: { passed: false, executable: true, checks: [{ kind: 'verdict', passed: false }] } };
  const s = RE.summaryOf(refuted, new Map([root, refuted].map((t) => [t.id, t])));
  assert.deepStrictEqual(s.fix_rounds, { work: 'work', used: 1, max: 2, hard: 5 });
});

test('the release evaluation of a hand-back reaches the root through the repairs chain, not just the judged fix', async () => {
  const tasks = new Map([
    ['work', task('work')],
    ['fix-1', task('fix-1', { repairs: 'work' })],
    ['fix-2', task('fix-2', { repairs: 'fix-1', review: { fix_rounds_used: 2, max_fix_rounds: 2, fix_hard_cap: null } })],
  ]);
  const gets = [];
  const core = { task: { get: async ({ task_id }) => { gets.push(task_id); const t = tasks.get(task_id); if (!t) throw new Error('none'); return t; } } };
  const row = { id: 'rev-2', state: 'open', depends_on: ['fix-2'], results: { passed: false, executable: true, checks: [{ kind: 'verdict', passed: false }] } };
  const byId = await RE.workOf(core, row);
  assert.deepStrictEqual([...byId.keys()], ['fix-2', 'fix-1', 'work']);
  assert.strictEqual(RE.summaryOf(row, byId).fix_rounds.work, 'work');
});
}

// ---- release-eval-convention: the commit-convention fact on the release wake. A passed hand-back whose recorded results name ... ----
{
const wt = (id) => ({ repo: '/nowhere', branch: `belay/${id}` });
const released = (id, by = 'w1') => ({ id, run_id: 'r', state: 'released', handoff: { by, at: 10 }, worktree: wt(id), results: null });
const doneWith = (id, extra = {}) => ({ ...released(id), state: 'done', results: { trigger: 'release', evaluated_at: 20, passed: true, executable: true, checks: [], ...extra } });
const BASE = 'belay: worker w1\'s hand-back: task t1 evaluated at release: passed, done.';
const settle = () => new Promise((r) => setImmediate(r));

async function landed(evaluated) {
  const s = { tasks: [released('t1')] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const poll = (events) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster: async () => null });
  await poll([{ worker_id: 'w1', event: 'turn_end', turn: 1, seq: 1 }]); await settle();
  s.tasks = [evaluated];
  return (await poll([])).find((e) => e.event === 'evaluated');
}

test('a passed hand-back with commits that break the convention says how many', async () => {
  const one = await landed(doneWith('t1', { commit_convention: { count: 1, commits: ['abc'] } }));
  assert.strictEqual(one.text, 'belay: worker w1\'s hand-back: task t1 evaluated at release: passed, done; 1 commit breaks the convention.');
  const three = await landed(doneWith('t1', { commit_convention: { count: 3, commits: [] } }));
  assert.match(three.text, /passed, done; 3 commits break the convention\.$/);
  assert.ok(Buffer.byteLength(three.text, 'utf8') <= RE.WAKE_TEXT_MAX);
});

test('a hand-back that changes instruction files names them on the same wake, a count when the names do not fit', async () => {
  const f = (paths) => ({ instruction_files: { paths, count: paths.length } });
  assert.strictEqual((await landed(doneWith('t1', f(['CLAUDE.md', '.mcp.json'])))).text, `${BASE.slice(0, -1)}; changes instruction files "CLAUDE.md", ".mcp.json".`);
  assert.match((await landed(doneWith('t1', f([`${'d/'.repeat(80)}CLAUDE.md`])))).text, /; changes 1 instruction file\.$/);
});

test('no fact, a zero count or an unreadable one adds nothing', async () => {
  for (const cc of [undefined, { count: 0 }, { count: 'x' }, null]) assert.strictEqual((await landed(doneWith('t1', { commit_convention: cc }))).text, BASE);
});

test('the tail gives way when the line has no room for it, and a not-done clause carries none', async () => {
  const id = `task-${'x'.repeat(200)}`;
  const long = { ...doneWith(id, { commit_convention: { count: 2 } }) };
  const s = { tasks: [{ ...released(id) }] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const poll = (events) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster: async () => null });
  await poll([{ worker_id: 'w1', event: 'turn_end', turn: 1, seq: 1 }]); await settle();
  s.tasks = [long];
  const ev = (await poll([])).find((e) => e.event === 'evaluated');
  assert.ok(Buffer.byteLength(ev.text, 'utf8') <= RE.WAKE_TEXT_MAX, ev.text);
  const notDone = await landed({ ...doneWith('t1', { commit_convention: { count: 2 }, passed: false, checks: [{ kind: 'command', argv: ['npm', 'test'], exit_code: 1, passed: false }] }), state: 'open' });
  assert.ok(!/convention/.test(notDone.text), notDone.text);
});
}

// ---- release-eval-queued: a wake's evaluation clause says when a failing command ran beside other evaluations, and when ----
{
const row = (over = {}) => ({ id: 't1', state: 'released', results: { passed: false, executable: true, checks: [{ kind: 'command', argv: ['node', '--test'], exit_code: 1, passed: false, concurrent: [{ task_id: 'a', overlap_ms: 5 }, { task_id: 'b', overlap_ms: 9 }] }], ...over } });

test('a failing check that overlapped other evaluations names how many', () => {
  const s = RE.summaryOf(row());
  assert.deepStrictEqual(s.failing, ['command node --test exit 1 (ran beside 2 other evaluations)']);
  assert.match(RE.clause([s], 400), /failing: command node --test exit 1 \(ran beside 2 other evaluations\)/);
  const alone = RE.summaryOf(row({ checks: [{ kind: 'command', argv: ['node'], exit_code: 1, passed: false }] }));
  assert.deepStrictEqual(alone.failing, ['command node exit 1']);
});

test('an evaluation that waited for a slot says behind how many and for how long', () => {
  const s = RE.summaryOf({ id: 't2', state: 'done', results: { passed: true, executable: true, checks: [], queued: { ahead: 2, waited_ms: 4600 } } });
  assert.deepStrictEqual(s.queued, { ahead: 2, waited_ms: 4600 });
  assert.match(RE.clause([s], 400), /passed, done \(queued behind 2, waited 5 s\)\.$/);
  assert.ok(!/queued/.test(RE.clause([RE.summaryOf({ id: 't3', state: 'done', results: { passed: true, executable: true, checks: [] } })], 400)));
});
}

// ---- release-eval-not-started: A hand-back whose release evaluation never starts (a failed turn-end read, or an operation that ... ----
{
const { test } = require('node:test');

const RUN = 'r1';
const mk = () => ({ id: 't1', run_id: RUN, state: 'released', seq: 5, spec: 's', handoff: { by: 'w1', at: 1000, lease_id: 'l1', result: { summary: 'done' } }, results: null });
const liveRow = { id: 'w1', run_id: RUN, pid_alive: true, state: 'running', mid_turn: 0, turns: 3 };
const idle = () => ({ items: [], stale: false });
const AGED = RE.PENDING_MAX_MS + 1;

async function watched(opts, task = mk()) {
  const core = { task: { list: async () => ({ tasks: [task] }), get: async () => task }, memory: { events: async () => ({ events: [] }), recordEvent: async () => ({}) } };
  const seen = new Map();
  let clock = 0;
  const o = { holdMs: 0, now: () => clock, workers: [liveRow], ...opts };
  const first = await RE.enrichWakes(core, RUN, [{ event: 'turn_end', worker_id: 'w1', turn: 3, seq: 10, text: 'belay: worker w1 ended a turn.' }], seen, o);
  assert.deepStrictEqual(first[0].evaluating, ['t1']);
  return { task, seen, poll: (at) => { clock = at; return RE.enrichWakes(core, RUN, [], seen, o); } };
}

test('an aged hand-back with an idle owner is a wake naming task_evaluate, once; it stays watched, holds the close, and a late result still wakes', async () => {
  const { task, seen, poll } = await watched({ activity: idle });
  assert.deepStrictEqual(await poll(RE.PENDING_MAX_MS), [], 'not before the entry has aged out');
  const out = await poll(AGED);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].event, 'evaluated');
  assert.strictEqual(out[0].task_id, 't1');
  assert.match(out[0].text, /task t1 could not be evaluated at release \(E_NOT_STARTED\); call task_evaluate to run it/);
  assert.deepStrictEqual([...seen.pending.keys()], ['t1'], 'still watched');
  assert.deepStrictEqual(RE.evaluatingHolds(seen, [liveRow], RUN), ['eval:t1'], 'still holds the close');
  assert.deepStrictEqual(await poll(AGED + 60000), [], 'said once');
  // the evaluation was queued after all, gets its slot and lands
  task.state = 'done';
  task.results = { trigger: 'release', evaluated_at: 5000, passed: true, executable: true, checks: [{ kind: 'command', passed: true, executable: true }], queued: { ahead: 2, waited_ms: 950000 } };
  const later = await poll(AGED + 200000);
  assert.strictEqual(later.length, 1);
  assert.match(later[0].text, /task t1 evaluated at release: passed, done/);
  assert.deepStrictEqual([...seen.pending.keys()], []);
  assert.deepStrictEqual(RE.evaluatingHolds(seen, [liveRow], RUN), []);
});

test('a told entry leaves the watch when a called evaluation wrote a result', async () => {
  const { task, seen, poll } = await watched({ activity: idle });
  assert.strictEqual((await poll(AGED)).length, 1);
  task.results = { evaluated_at: 5000, passed: false, executable: true, checks: [] }; // the orchestrator's task_evaluate: its answer is the call's own
  assert.deepStrictEqual(await poll(AGED + 1000), []);
  assert.deepStrictEqual([...seen.pending.keys()], []);
});

test('no wake while the owner runs any check: its own, or another task\'s (a queue for a slot, the worker\'s own chain)', async () => {
  for (const ids of [['t1'], ['other'], ['t0']]) {
    const w = await watched({ activity: () => ({ stale: false, items: [{ kind: 'evaluation_check', task_ids: ids, ms: 300000 }] }) });
    assert.deepStrictEqual(await w.poll(AGED), [], `check of ${ids[0]} running`);
    assert.deepStrictEqual([...w.seen.pending.keys()], ['t1']);
  }
});

test('no wake when the owner\'s activity is unknown: no data dir, a failed read, a stale reading, a stale stamp on disk', async () => {
  const cases = { none: {}, threw: { activity: () => { throw new Error('read failed'); } }, stale: { activity: () => ({ items: [], stale: true }) } };
  for (const [name, opts] of Object.entries(cases)) {
    const w = await watched(opts);
    assert.deepStrictEqual(await w.poll(AGED), [], name);
    assert.deepStrictEqual([...w.seen.pending.keys()], ['t1']);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-started-'));
  try {
    // a check that IS running, in a file a live owner stamped 11 s ago (the set clock is what activity.read compares updated_at with)
    fs.writeFileSync(path.join(dir, 'activity.json'), JSON.stringify({ owner_pid: process.pid, updated_at: AGED - 11000, items: [{ id: 'x', kind: 'evaluation_check', task_ids: ['t1'], argv: ['node', 'slow.js'], since: AGED - 400000 }] }));
    const w = await watched({ dataDir: dir });
    assert.deepStrictEqual(await w.poll(AGED), []);
    assert.deepStrictEqual([...w.seen.pending.keys()], ['t1']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an announced release evaluation kept from starting is recorded at once: a failure for an operation, a cancel for a park or a close', async () => {
  const start = async (hold) => {
    const events = [], task = mk();
    const core = { task: { list: async () => ({ tasks: [task] }), evaluate: async () => { throw new Error('must not run'); }, get: async () => task }, memory: { recordEvent: async (e) => { events.push(e); return {}; } } };
    const ctx = { core, runId: RUN, shutdownFlags: {} };
    const w = { id: 'w1', turns: 3, op: null, substrate: 'claude-code' };
    assert.deepStrictEqual((await RE.notePending(w, ctx)).ids, ['t1']); // the turn's answer says evaluating t1
    hold(w, ctx); // taken between the turn's row and the start
    assert.strictEqual(RE.startRelease(w, ctx), null);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].kind, 'release_failed');
    assert.strictEqual(events[0].task_id, 't1');
    assert.strictEqual(JSON.parse(events[0].message).turn, 3);
    return events[0].code;
  };
  assert.strictEqual(await start((w) => { w.op = { name: 'resume' }; }), 'E_NOT_STARTED');
  assert.strictEqual(await start((w) => { w.stopRequested = true; }), 'E_NOT_STARTED');
  assert.strictEqual(await start((w) => { w.parkRequested = true; }), 'E_CANCELLED');
  assert.strictEqual(await start((w, ctx) => { ctx.shutdownFlags.closing = true; }), 'E_CANCELLED');
});
}
