'use strict';
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// run-close-stages.test.cjs — `belay run` and the run-close stages: what cmd-run hands the stages (through the closeStagesModule seam, so
// nothing is spawned), when it does so (after the worker close, before run.end), that a stage can never change the exit code, and that
// a console closing (SIGHUP) tells the stages to spawn nothing. Headless and interactive, both in this process.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const H = require('./stop-helpers.cjs');
const cmdRun = require('../../src/cli/cmd-run.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { start, withRun } = require('./run-interactive-helpers.cjs');
const G = require('../helpers/proc-gone.cjs'); // a child the test holds is gone when its handle says it exited, never by a bare pid (ADR 0039)
const { ROOT, sandbox, cleanup, makeSpec, waitUntil, releaseCore, currentRunRow } = H;

const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const NOTES = { project: 'p', notes: true };

async function headless(over, module) {
  const dir = sandbox();
  const saved = process.env.BELAY_CLAUDE_EXE;
  process.env.BELAY_CLAUDE_EXE = FAKE;
  try {
    const { specPath, wt } = makeSpec(dir, { timeout_ms: 4000, ...over });
    const res = await cmdRun.run({ argv: [specPath], cwd: ROOT, dataDir: `${dir}/.belay`, json: true, closeStagesModule: module });
    return { res, wt, dir };
  } finally { if (saved === undefined) delete process.env.BELAY_CLAUDE_EXE; else process.env.BELAY_CLAUDE_EXE = saved; }
}

test('headless: the stages get the harness core, the worktree, the goal and the notes levers, before run.end, and the receipt carries what they returned', async () => {
  const seen = [];
  const mod = { closeStages: async (a) => { seen.push({ runId: a.runId, worktree: a.worktree, goal: a.goal, notes: a.levers.notes, fast: a.fast(), log: typeof a.log, ended: (await a.core.run.get()).run.ended_at, who: a.core.caller }); return { scrub: { ran: false, reason: 'seam' }, review: null }; } };
  const { res, wt, dir } = await headless({ memory: NOTES }, mod);
  try {
    assert.strictEqual(res.code, 0, res.json.ended_by);
    assert.strictEqual(seen.length, 1);
    const s = seen[0];
    assert.deepStrictEqual([s.runId, s.worktree, s.goal, s.notes, s.fast, s.log, s.ended], [res.json.run_id, wt, 'line one of the prompt\nline two of the prompt\n', true, false, 'function', null], 'the run row is still open when the stages run');
    assert.strictEqual(s.who.channel, 'harness');
    assert.deepStrictEqual(res.json.close_stages, { scrub: { ran: false, reason: 'seam' }, review: null });
    assert.ok(res.json.store.ended, 'run.end followed');
  } finally { cleanup(dir); }
});

test('headless: a stage that throws, or a child that survived its kill, never turns a clean run into a crash; the survivor is named', async () => {
  const thrown = await headless({ memory: NOTES }, { closeStages: async () => { throw new Error('the stage blew up'); } });
  try {
    assert.strictEqual(thrown.res.code, 0, 'a stage failure is not the run\'s failure');
    assert.match(thrown.res.json.close_stages.error, /stage blew up/);
  } finally { cleanup(thrown.dir); }
  const alive = await headless({ memory: NOTES }, { closeStages: async () => ({ scrub: { ran: true, survivor: 4242 }, review: null }) });
  try {
    assert.strictEqual(alive.res.code, 1);
    assert.match(alive.res.json.ended_by, /run-close stage child \(pid 4242\) is still alive/);
  } finally { cleanup(alive.dir); }
});

test('headless: with notes off the stages are not even asked, and the receipt has no close_stages', async () => {
  const mod = { closeStages: async () => assert.fail('no stage with notes off') };
  const { res, dir } = await headless({ memory: { notes: false } }, mod);
  try {
    assert.strictEqual(res.code, 0);
    assert.ok(!('close_stages' in res.json));
  } finally { cleanup(dir); }
});

test('headless: a run that names no memory block has notes on with a derived project, so the stages are asked', async () => {
  const seen = [];
  const mod = { closeStages: async (a) => { seen.push({ notes: a.levers.notes, project: a.levers.project, auto: a.levers.archive_review_auto }); return { scrub: null, review: null }; } };
  const { res, dir } = await headless({}, mod);
  try {
    assert.strictEqual(res.code, 0, res.json.ended_by);
    assert.strictEqual(seen.length, 1, 'the close stages run for a default run');
    assert.deepStrictEqual([seen[0].notes, typeof seen[0].project, seen[0].auto], [true, 'string', false]);
    assert.strictEqual(res.json.levers.memory_project.derived, true);
    assert.strictEqual(res.json.levers.memory_project.name, seen[0].project);
    assert.strictEqual(currentRunRow(`${dir}/.belay`, res.json.run_id).project, seen[0].project, 'the run row records the project');
  } finally { cleanup(dir); }
});

test('interactive: the same call, with fast() false at a normal exit', async (t) => withRun(t, async (dir) => {
  const seen = [];
  const mod = { closeStages: async (a) => { seen.push({ worktree: a.worktree, fast: a.fast && a.fast(), ended: (await a.core.run.get()).run.ended_at }); return { scrub: null, review: null }; } };
  const r = start(dir, { specOverrides: { memory: NOTES }, ctxExtra: { closeStagesModule: mod } });
  const res = await r.done;
  assert.strictEqual(res.code, 0, res.json.ended_by);
  assert.deepStrictEqual(seen.map((x) => [x.worktree, x.fast, x.ended]), [[r.wt, false, null]]);
  assert.deepStrictEqual(res.json.close_stages, { scrub: null, review: null });
}));

test('interactive fast close: after a SIGHUP the stages are told so (fast() true), and a stage that returns at once is not a fast-close failure', async (t) => withRun(t, async (dir) => {
  const seen = [];
  const mod = { closeStages: async (a) => { seen.push(a.fast && a.fast()); return { scrub: { ran: false, reason: 'fast close' }, review: { ran: false, reason: 'fast close' } }; } };
  const r = start(dir, { env: { FAKE_EXIT_FILE: `${dir}/quit` }, specOverrides: { memory: NOTES }, ctxExtra: { closeStagesModule: mod } });
  let core;
  try {
    assert.ok(await waitUntil(() => r.record(), 15000));
    core = await require('../helpers/bound-orchestrator.cjs').connectBoundOrchestrator(r.dataDir, r.runId, { waitMs: 15000 });
    assert.ok(await waitUntil(async () => (await core.run.get()).run, 15000));
    process.emit('SIGHUP');
    fs.writeFileSync(`${dir}/quit`, ''); // the console closing ends claude; the stub quits on this file (the owner's bind and check took longer than any fixed hold)
    const res = await r.done;
    assert.deepStrictEqual(seen, [true]);
    assert.strictEqual(res.json.ended_by, 'console closed (fast close)', 'no "deadline passed during the run-close stages" was chained on');
    const row = currentRunRow(r.dataDir, r.runId);
    assert.ok(row.ended_at != null);
    assert.ok(!fs.existsSync(`${r.dataDir}/owner.lock`));
  } finally { await releaseCore(core); }
}));

test('Ctrl-C during the stages (SIGINT, SIGBREAK) is a console close: fast() turns true, the listeners go away afterwards, and the run still ends', async () => {
  for (const sig of ['SIGINT', 'SIGBREAK']) {
    const before = process.listenerCount(sig);
    const seen = [];
    const mod = { closeStages: async (a) => { seen.push(a.fast()); process.emit(sig); seen.push(a.fast()); return { scrub: null, review: null }; } };
    const { res, dir } = await headless({ memory: NOTES }, mod);
    try {
      assert.deepStrictEqual(seen, [false, true], sig);
      assert.strictEqual(res.code, 0, res.json.ended_by);
      assert.ok(res.json.store.ended, 'run.end followed');
      assert.strictEqual(process.listenerCount(sig), before, 'the listener is removed');
    } finally { cleanup(dir); }
  }
});

test('a stage cut off by the fast close deadline still names the children that survived', async () => {
  const { runCloseStages } = require('../../src/cli/run-close-stages.cjs');
  const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');
  const ce = { hupSeen: () => true, bound: async () => TIMED_OUT };
  const late = [];
  const out = await runCloseStages({ core: {}, runId: 'r', levers: { memory_levers: { notes: true } }, dataDir: 'd', ce, late: (m) => late.push(m), stages: { closeStages: (a) => { a.sink.survivors.push(4321); return new Promise(() => {}); } } });
  assert.deepStrictEqual(out, { cut: true, survivors: [4321] });
  assert.match(late[0], /run-close stages/);
});

// The two reap cases below were real children against a wall clock (a killed child still read alive under load). They are driven through the
// reapSeam now: a table of pids stands for the OS, the killer deletes from it, and the clock only moves when the wait loop sleeps.
function fakeOs(pids) {
  const procs = new Map(pids.map((p) => [p, { created: p, image: 'node.exe' }]));
  let clock = 0;
  const seam = {
    alive: (p) => procs.has(p), now: () => clock, sleep: async (ms) => { clock += ms; }, cutoff: () => new Promise(() => {}),
    snapshot: async () => new Map([...procs].map(([pid, e]) => [pid, { pid, ...e }])),
    targets: async (core, recs) => recs.map((r) => ({ pid: r.pid, created: r.pid, image: ['node.exe'] })),
  };
  return { procs, seam, clock: () => clock };
}
const cutRun = (os, pids, killPid, ce) => require('../../src/cli/run-close-stages.cjs').runCloseStages({ core: {}, runId: 'r', levers: { memory_levers: { notes: true } }, dataDir: 'd', ce, late: () => {}, killPid, reapSeam: os.seam,
  stages: { closeStages: (x) => { x.sink.pids.push(...pids.map((pid, i) => ({ worker_id: `scrub-r-${i}`, pid }))); return new Promise(() => {}); } } });

test('a stage cut off while a child is starting: its pid, recorded at spawn, is found, killed by pid, and a survivor is named', async () => {
  const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');
  const os = fakeOs([101, 102]);
  const killed = [];
  const killPid = async (core, recs) => { for (const rec of recs) { killed.push(rec.pid); if (rec.pid === 101) os.procs.delete(101); } }; // 102 resists
  for (let round = 0; round < 20; round++) {
    killed.length = 0; os.procs.set(101, { created: 101, image: 'node.exe' });
    const out = await cutRun(os, [101, 102], killPid, { hupSeen: () => true, bound: async () => TIMED_OUT });
    assert.deepStrictEqual(killed.sort(), [101, 102], 'every recorded child that was alive was killed by its pid');
    assert.deepStrictEqual(out, { cut: true, survivors: [102], survivor_identities: [{ pid: 102, created: 102, image: 'node.exe' }] }, 'only the one still alive is named');
  }
});

test('the reap after a cut is one batch, bounded by what the fast close has left, and never waits past it', async () => {
  const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');
  const os = fakeOs([201, 202, 203, 204]);
  const batches = [];
  // 500 ms are left once the stages are cut (leftMs is the budget the console reports, less the reserve); the killer takes the first three.
  const ce = { hupSeen: () => true, bound: async () => TIMED_OUT, leftMs: (reserve = 0) => 600 - reserve, snapshot: () => null };
  const killPid = async (core, recs) => { batches.push(recs.map((r) => r.pid)); for (const r of recs.slice(0, 3)) os.procs.delete(r.pid); };
  const out = await cutRun(os, [201, 202, 203, 204], killPid, ce);
  assert.strictEqual(batches.length, 1, 'one batch (one snapshot) for every recorded pid');
  assert.deepStrictEqual(batches[0].sort(), [201, 202, 203, 204]);
  assert.ok(os.clock() <= 600, `the reap's clock moved ${os.clock()} ms, past what the close had left`);
  assert.deepStrictEqual(out.survivors, [204], 'only the one still alive when the time ran out is named');
});

test('the reap never awaits its final identity answer past the budget: an unanswered snapshot leaves the resisting child a survivor', async () => {
  const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');
  const os = fakeOs([301]);
  let calls = 0;
  os.seam.snapshot = () => (++calls === 1 ? Promise.resolve(new Map([[301, { pid: 301, created: 301, image: 'node.exe' }]])) : new Promise(() => {})); // the second never answers
  os.seam.cutoff = () => new Promise((r) => setImmediate(r)); // the cutoff fires at once
  os.seam.sleep = () => new Promise(() => {}); // the wait loop never ends by itself
  const out = await cutRun(os, [301], async () => {}, { hupSeen: () => true, bound: async () => TIMED_OUT });
  assert.deepStrictEqual(out.survivors, [301]);
});

test('an older snapshot that lacks a live recorded child does not make it "not ours": the reap asks for a fresh one', async () => {
  const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');
  const os = fakeOs([401]);
  const stale = new Map(); // the console close's snapshot, from before the child started
  let used = 0;
  const ce = { hupSeen: () => true, bound: async () => TIMED_OUT, snapshot: () => { used++; return stale; } };
  delete os.seam.snapshot; // the default snapshot source, with the gate's fresh snapshot standing in below
  const PR = require('../../src/core/process.cjs');
  const real = PR.snapshotShared;
  PR.snapshotShared = async () => ({ snap: new Map([[401, { pid: 401, created: 401, image: 'node.exe' }]]) });
  try {
    const out = await cutRun(os, [401], async () => {}, ce);
    assert.deepStrictEqual(out.survivors, [401]);
    assert.strictEqual(out.refused, undefined);
    assert.strictEqual(used, 0, "the reap does not judge by, or start, the console close's snapshot");
  } finally { PR.snapshotShared = real; }
});
