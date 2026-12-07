'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// Build step H1: scripts/test.cjs runs each phase under a
// wall-clock bound and, on expiry, stops that phase's exact child pid with its tree.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// CI sets this for the run (the recorded retry, scripts/test-retry.cjs); the runner checks below decide for themselves, in tests/run/test-runner-retry.test.cjs.
delete process.env.BELAY_TEST_RETRY_FAILED;

const P = require('../../src/run/process.cjs');
// A hang guard, not a budget: the runner's 60 s cap leaves this test little room on a slow host (worktree-helpers' guarded).
const HANG_GUARD_MS = 240000;
const { UP_DEADLINE, waitFor, waitJson } = require('../helpers/wait.cjs');
const G = require('../helpers/proc-gone.cjs'); // "gone" by identity: a bare pid may be handed to another process (ADR 0039)
const { runPhase, runPhases, concurrencyFromEnv } = require('../../scripts/test.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const HANG = fwd(path.resolve(__dirname, 'fixtures', 'hang-fixture.cjs'));
const PASS = fwd(path.resolve(__dirname, 'fixtures', 'pass-fixture.cjs'));
const PROBE = fwd(path.resolve(__dirname, 'fixtures', 'runphase-probe.cjs'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A nested phase over the hang fixture fails on purpose; its output is discarded, so that failure line does not show among
// the suite's own results. Every check reads runPhase's returned facts, never that output.
const quiet = (cmd, args, o) => spawn(cmd, args, { ...o, stdio: 'ignore' });

// The phase runs a nested `node --test`; inside this test file that would see NODE_TEST_CONTEXT and act
// as a reporting child of ours, so the variable is removed for the nested run and restored after.
async function withNestedEnv(extra, fn) {
  const saved = {};
  for (const k of ['NODE_TEST_CONTEXT', ...Object.keys(extra)]) saved[k] = process.env[k];
  delete process.env.NODE_TEST_CONTEXT;
  Object.assign(process.env, extra);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

// runPhase starts its bound at the spawn call, so a bound of 1.5 or 2 s would also have to cover the node start of
// the nested node --test, the fixture's own start, its detached grandchild and (for the identities) its first process snapshot: none of
// that is the step under test. This spawn seam starts the phase, then holds the call until the fixture has written its pids (with their
// creation times when `created`), so the bound starts when the fixture is up. `started.at` is the moment the bound began.
function quietOnceUp(pidsFile, { created = false } = {}) {
  const started = { at: null };
  const spawnImpl = (cmd, args, o) => {
    const child = quiet(cmd, args, o);
    const t0 = Date.now();
    while (Date.now() - t0 < UP_DEADLINE) {
      try { const p = JSON.parse(fs.readFileSync(pidsFile, 'utf8')); if (!created || p.child_created !== undefined) break; } catch { /* not written yet, or written half */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    started.at = Date.now();
    return child;
  };
  return { spawnImpl, started };
}

// The fixture's two processes, gone by identity. `pids` is the fixture's file: the creation times are in it once its snapshot landed, and
// until then a pid that is still held cannot be told from a reused number, which fails rather than counts as gone.
const waitDead = (pid, created, ms) => G.waitGone(G.recorded(pid, created), { deadlineMs: ms, intervalMs: 100 });

// Whatever runPhase did, the fixture's two pids are stopped by exact pid (the fixture also ends itself
// after 30 s), so a broken runPhase cannot leave this test file hanging.
function stopFixturePids(pidsFile) {
  let pids = null;
  try { pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8')); } catch { return null; }
  try { require('../crash.cjs').crashDescendants([pids.child, pids.grandchild].filter((p) => P.pidAlive(p))); } catch { /* best effort */ }
  return pids;
}

test('test-runner: a hung phase is stopped by exact pid, its tree included, within the bound', async () => {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-h1-runner-')));
  const pidsFile = `${dir}/pids.json`;
  let pids = null;
  try {
    const up = quietOnceUp(pidsFile, { created: true });
    const r = await withNestedEnv({ H1_PIDS_FILE: pidsFile }, () => runPhase([HANG], { timeoutMs: 2000, spawnImpl: up.spawnImpl }));
    const took = Date.now() - up.started.at;
    assert.strictEqual(r.timed_out, true, `the hung phase must report timed_out: ${JSON.stringify(r)}`);
    assert.strictEqual(r.status, 124);
    assert.ok(!r.stop_failed, `the tree must be confirmed stopped: ${JSON.stringify(r)}`);
    // timeoutMs is 2000. A phase that was not stopped runs until the fixture ends itself at 30 s, so 20,000 separates the two; the
    // old 10,000 left a loaded runner (7.2 s for this whole test) under 3 s of room.
    assert.ok(took < 20000, `runPhase took ${took} ms, over the 20,000 ms bound`);
    // The phase is over and the fixture stopped, so nothing will write the file again: a complete document is there or it never was.
    pids = await waitJson(pidsFile, { deadlineMs: 2000 }).catch(() => null);
    assert.ok(pids, 'the fixture never wrote its pids: it was stopped before it started, so the tree claim is unchecked');
    assert.ok(await waitDead(pids.child, pids.child_created, 5000), `fixture child pid ${pids.child} is still alive`);
    assert.ok(await waitDead(pids.grandchild, pids.grandchild_created, 5000), `fixture grandchild pid ${pids.grandchild} is still alive: the tree was not stopped`);
  } finally {
    stopFixturePids(pidsFile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test-runner: a passing phase returns its status and leaves no timer', async () => {
  // The probe runs one passing phase under a 120,000 ms bound and then lets its event loop drain. A
  // timer left pending would keep it alive far past the 45 s allowed here.
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const probe = spawn(process.execPath, [PROBE, PASS], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; probe.stdout.on('data', (d) => { out += d; });
  const t0 = Date.now();
  const exited = await new Promise((resolve) => {
    const guard = setTimeout(() => resolve(false), 45000);
    probe.once('exit', () => { clearTimeout(guard); resolve(true); });
  });
  try {
    assert.ok(exited, 'the probe process was still alive 45 s after its passing phase returned: a timer is pending');
    const m = out.match(/^RESULT (.+)$/m);
    assert.ok(m, `no RESULT line: ${out.slice(-500)}`);
    const r = JSON.parse(m[1]);
    assert.strictEqual(r.status, 0, JSON.stringify(r));
    assert.strictEqual(r.timed_out, false);
    assert.ok(Date.now() - t0 < 45000);
  } finally {
    if (probe.exitCode === null && probe.signalCode === null) { try { require('../crash.cjs').crash(probe); } catch { /* best effort */ } }
  }
});

test('test-runner: a phase whose tree could not be stopped reports stop_failed and phase 2 is not started', { timeout: HANG_GUARD_MS }, async () => {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-h1-runner-')));
  const pidsFile = `${dir}/pids.json`;
  const seen = [];
  const stub = async (target) => { seen.push(target); return { ok: false, error: 'stubbed killTree failure' }; };
  try {
    const r = await withNestedEnv({ H1_PIDS_FILE: pidsFile }, () => runPhase([HANG], { timeoutMs: 1500, killTreeImpl: stub, spawnImpl: quietOnceUp(pidsFile).spawnImpl }));
    assert.strictEqual(r.timed_out, true, JSON.stringify(r));
    assert.strictEqual(r.status, 124);
    assert.strictEqual(r.stop_failed, true, `a failed killTree must be reported: ${JSON.stringify(r)}`);
    assert.strictEqual(typeof seen[0], 'object', 'ADR 0039: the runner hands the kill its live child handle, never a bare pid');
    assert.strictEqual(seen[0].exitCode, null);
    // The stub stopped nothing, so both fixtures are alive: take their identities before ending them.
    // the fixture restates the file in place once its snapshot lands, so a read can catch it half written: wait for one that parses
    const live = await waitJson(pidsFile, { label: 'the fixture to write its pids' }).catch(() => null);
    assert.ok(live, 'the fixture never wrote its pids');
    const [childId, grandchildId] = await G.identifyAll([live.child, live.grandchild]);
    const stopped = stopFixturePids(pidsFile); // end the fixture (and so the dispatcher) by its place in this test's own process tree
    assert.ok(stopped && await G.waitGone(childId, { deadlineMs: 8000, intervalMs: 100 }) && await G.waitGone(grandchildId, { deadlineMs: 8000, intervalMs: 100 }), 'ADR 0039: stopFixturePids really stopped the fixtures');

    const dir2 = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-h1-runner-')));
    try {
      const all = await withNestedEnv({ H1_PIDS_FILE: `${dir2}/pids.json` }, () => runPhases({ shard: null, phases: 'both', globs1: [HANG], glob2: PASS, timeout1: 1500, timeout2: 60000, killTreeImpl: stub, spawnImpl: quietOnceUp(`${dir2}/pids.json`).spawnImpl }));
      stopFixturePids(`${dir2}/pids.json`);
      assert.strictEqual(all.p1.stop_failed, true);
      assert.strictEqual(all.p2, null, 'phase 2 must not start when phase 1 could not be stopped');
      assert.strictEqual(all.code, 1);
    } finally { stopFixturePids(`${dir2}/pids.json`); fs.rmSync(dir2, { recursive: true, force: true }); }
  } finally {
    stopFixturePids(pidsFile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopFixturePids really stops a live fixture and its detached grandchild (ADR 0039: by place in this process\'s own tree)', async (t) => {
  if (process.platform !== 'win32') return t.skip('the process tree comes from the CIM snapshot');
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-h1-stopfix-')));
  const pidsFile = `${dir}/pids.json`;
  const env = { ...process.env, H1_PIDS_FILE: pidsFile }; delete env.NODE_TEST_CONTEXT;
  const holder = spawn(process.execPath, [HANG], { env, stdio: 'ignore', windowsHide: true });
  try {
    // The fixture writes the file in place, so it can exist before its content does: wait for a parseable file.
    let pids = null;
    for (let i = 0; i < 200 && !pids; i++) { try { pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8')); } catch { await sleep(50); } }
    assert.ok(pids, 'the fixture never wrote its pids');
    await sleep(300);
    assert.ok(P.pidAlive(pids.child) && P.pidAlive(pids.grandchild), 'both fixture pids start alive');
    const [childId, grandchildId] = await G.identifyAll([pids.child, pids.grandchild]); // alive, as asserted above
    stopFixturePids(pidsFile);
    assert.ok(await G.waitGone(childId, { deadlineMs: 5000, intervalMs: 100 }), 'the fixture child is still alive');
    assert.ok(await G.waitGone(grandchildId, { deadlineMs: 5000, intervalMs: 100 }), 'the fixture grandchild is still alive');
  } finally { if (holder.exitCode === null) holder.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// A test directory that no phase glob names is a suite that never runs (the panel's tests were in none for a time).
test('every tests/<dir> that holds a *.test.cjs file is named by a phase glob', () => {
  const { PHASE1_GLOBS, PHASE2_GLOB } = require('../../scripts/test.cjs');
  const named = new Set([...PHASE1_GLOBS, PHASE2_GLOB].map((g) => g.split('/')[1]));
  const root = path.resolve(__dirname, '..');
  const holds = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((e) => (e.isFile() && /\.test\.cjs$/.test(e.name)) || (e.isDirectory() && e.name !== 'fixtures' && holds(path.join(dir, e.name))));
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && holds(path.join(root, e.name))).map((e) => e.name);
  assert.ok(dirs.includes('mod') && dirs.includes('core'), 'the scan sees the directories');
  // the acceptance rows and the release tooling tests, where present, run by their own npm scripts, not by a glob
  if (dirs.includes('release')) assert.match(require('../../package.json').scripts['test:release'] || '', /tests\/release\//, 'test:release runs tests/release');
  assert.deepStrictEqual(dirs.filter((d) => !named.has(d) && d !== 'acceptance' && d !== 'release'), []);
});

// BELAY_TEST_CONCURRENCY: a fake spawn captures each phase's argv; no real test phase runs.
function fakeSpawn(argvs) {
  const { EventEmitter } = require('node:events');
  return (_exe, argv) => { argvs.push(argv); const c = new EventEmitter(); c.pid = 0; c.exitCode = null; c.signalCode = null; setImmediate(() => { c.exitCode = 0; c.emit('exit', 0, null); c.emit('close', 0); }); return c; };
}
const flagOf = (argv) => argv.filter((a) => a.startsWith('--test-concurrency'));

test('test-runner: a valid concurrency is passed to phase 1; phase 2 always gets 1', async () => {
  const argvs = [];
  await runPhases({ shard: null, phases: 'both', globs1: ['a'], glob2: 'b', guard: false, concurrency: 3, spawnImpl: fakeSpawn(argvs) });
  assert.strictEqual(argvs.length, 2);
  assert.deepStrictEqual(flagOf(argvs[0]), ['--test-concurrency=3']);
  assert.deepStrictEqual(flagOf(argvs[1]), ['--test-concurrency=1'], 'the budget files run one at a time (invariant 9)');
});

test('test-runner: the phase-2 runner bound passed to runPhase is 900000 ms by default', async () => {
  const saved = process.env.BELAY_TEST_PHASE2_TIMEOUT_MS;
  delete process.env.BELAY_TEST_PHASE2_TIMEOUT_MS;
  const delays = [];
  const realSet = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return realSet(fn, ms, ...rest); };
  try {
    await runPhases({ shard: null, phases: 'both', globs1: ['a'], glob2: 'b', guard: false, timeout1: 111111, spawnImpl: fakeSpawn([]) });
  } finally {
    global.setTimeout = realSet;
    if (saved !== undefined) process.env.BELAY_TEST_PHASE2_TIMEOUT_MS = saved;
  }
  assert.ok(delays.includes(111111), 'phase 1 got the bound it was given');
  assert.ok(delays.includes(900000), `phase 2 got 900000 ms, saw ${JSON.stringify(delays)}`);
});

test('test-runner: no concurrency means no flag on phase 1, and phase 2 still gets 1', async () => {
  const argvs = [];
  await runPhases({ shard: null, phases: 'both', globs1: ['a'], glob2: 'b', guard: false, concurrency: null, spawnImpl: fakeSpawn(argvs) });
  assert.strictEqual(argvs.length, 2);
  assert.deepStrictEqual(flagOf(argvs[0]), []);
  assert.deepStrictEqual(flagOf(argvs[1]), ['--test-concurrency=1']);
});

test('test-runner: BELAY_TEST_CONCURRENCY is read as a positive integer; anything else is ignored with a log line', () => {
  const run = (v) => { const lines = []; const n = concurrencyFromEnv(v === undefined ? {} : { BELAY_TEST_CONCURRENCY: v }, (l) => lines.push(l)); return { n, lines }; };
  assert.deepStrictEqual(run('4'), { n: 4, lines: [] });
  assert.deepStrictEqual(run(undefined), { n: null, lines: [] });
  for (const bad of ['0', '-1', 'abc', '1.5']) {
    const r = run(bad);
    assert.strictEqual(r.n, null, bad);
    assert.strictEqual(r.lines.length, 1, bad);
    assert.match(r.lines[0], /BELAY_TEST_CONCURRENCY.*ignored/, bad);
  }
});

// Sharding: the CI shards must together run every phase-1 file exactly once. No test runs here; the lists are computed.
const { listFiles, shardFiles, parseShard, shardFromEnv, phasesFromEnv, PHASE1_GLOBS } = require('../../scripts/test.cjs');

// The shard count CI uses: the length of the matrix list in ci.yml; null in a tree without the workflow (an export).
function ciShardCount() {
  const file = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'ci.yml');
  if (!fs.existsSync(file)) return null;
  const m = /shard:\s*\[([0-9,\s]+)\]/.exec(fs.readFileSync(file, 'utf8'));
  assert.ok(m, 'ci.yml has a shard matrix list');
  return m[1].split(',').length;
}

test('test-runner: shards of every size together cover each phase-1 file exactly once', () => {
  const all = listFiles(PHASE1_GLOBS);
  assert.ok(all.length > 500 && all.includes('tests/run/test-runner.test.cjs'), `the glob listing sees the suite (${all.length} files)`);
  assert.deepStrictEqual(all, [...new Set(all)].sort(), 'the listing is sorted and has no duplicates');
  const ci = ciShardCount();
  for (const count of [...new Set([1, 2, 3, 4, 5, 7, 16, ...(ci ? [ci] : [])])]) { // the fixed counts are extra cases; the CI count always runs
    const slices = Array.from({ length: count }, (_, i) => shardFiles(all, { index: i + 1, count }));
    const seen = slices.flat();
    assert.strictEqual(seen.length, all.length, `${count} shards: ${seen.length} file runs for ${all.length} files`);
    assert.deepStrictEqual([...seen].sort(), all, `${count} shards: some file ran twice or not at all`);
  }
});

test('test-runner: files are dealt by recorded time; an unrecorded file counts as the median and a gone one is ignored', () => {
  const { dealFiles, loadTimings } = require('../../scripts/test-deal.cjs');
  const timings = { 'a.cjs': 100, 'b.cjs': 60, 'c.cjs': 50, 'd.cjs': 40, 'e.cjs': 10, 'gone.cjs': 999 };
  const files = ['a.cjs', 'b.cjs', 'c.cjs', 'd.cjs', 'e.cjs', 'new.cjs'];
  const deal = dealFiles(files, 2, timings);
  assert.deepStrictEqual(deal, [['a.cjs', 'e.cjs', 'new.cjs'], ['b.cjs', 'c.cjs', 'd.cjs']], 'longest first into the lighter shard; new.cjs counts 50, the median');
  assert.deepStrictEqual(dealFiles([...files].reverse(), 2, timings), deal, 'the same shards whatever order the files are listed in');
  assert.deepStrictEqual(dealFiles(files, 2, {}).flat().sort(), files, 'no timings at all still deals every file once');
  const real = listFiles(PHASE1_GLOBS);
  const recorded = loadTimings();
  const loads = dealFiles(real, 7).map((s) => s.reduce((n, f) => n + (recorded[f] || 1), 0));
  assert.ok(Math.max(...loads) / (loads.reduce((a, b) => a + b, 0) / 7) < 1.05, `the shards carry about equal recorded time: ${loads}`);
});

test('test-runner: the shard count in ci.yml is the matrix list, and the runner is given exactly that many shards', () => {
  const file = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'ci.yml');
  if (!fs.existsSync(file)) return; // a tree without the workflow (an export) has nothing to check
  const yml = fs.readFileSync(file, 'utf8');
  const m = /shard:\s*\[([0-9,\s]+)\]/.exec(yml);
  assert.ok(m, 'ci.yml has a shard matrix list');
  const ids = m[1].split(',').map((s) => Number(s.trim()));
  assert.deepStrictEqual(ids, ids.map((_, i) => i + 1), 'the matrix lists shards 1..N once each');
  assert.match(yml, /BELAY_TEST_SHARD:\s*\$\{\{\s*matrix\.shard\s*\}\}\/\$\{\{\s*strategy\.job-total\s*\}\}/, 'the total is the matrix size, written nowhere else');
  const all = listFiles(PHASE1_GLOBS);
  const argvLen = Math.max(...ids.map((i) => shardFiles(all, { index: i, count: ids.length }).join(' ').length));
  assert.ok(argvLen < 24000, `the longest shard's file list is ${argvLen} characters; a Windows command line holds 32,767`);
});

test('test-runner: BELAY_TEST_SHARD and BELAY_TEST_PHASES accept their forms and refuse the rest', () => {
  assert.deepStrictEqual(parseShard('2/4'), { index: 2, count: 4 });
  assert.strictEqual(shardFromEnv({}), null);
  assert.strictEqual(shardFromEnv({ BELAY_TEST_SHARD: '' }), null);
  for (const bad of ['0/4', '5/4', '1/0', 'a/b', '2', '1/2/3', '-1/4']) assert.throws(() => parseShard(bad), /BELAY_TEST_SHARD/, bad);
  assert.strictEqual(phasesFromEnv({}), 'both');
  assert.strictEqual(phasesFromEnv({ BELAY_TEST_PHASES: '2' }), '2');
  assert.throws(() => phasesFromEnv({ BELAY_TEST_PHASES: '3' }), /BELAY_TEST_PHASES/);
});

test('test-runner: a shard run hands node its own explicit files; the phase selector runs one phase or both', async () => {
  const all = listFiles(PHASE1_GLOBS);
  const run = async (o) => { const argvs = []; const r = await runPhases({ globs1: PHASE1_GLOBS, glob2: 'b', guard: false, concurrency: null, spawnImpl: fakeSpawn(argvs), ...o }); return { argvs, r }; };
  const tail = (argv) => argv.slice(argv.lastIndexOf('--require') + 2); // after the last preload, whether or not spawn tracing adds one
  const a = await run({ shard: { index: 2, count: 4 }, phases: '1' });
  assert.strictEqual(a.argvs.length, 1, 'phases 1 runs no budgets');
  assert.deepStrictEqual(tail(a.argvs[0]), shardFiles(all, { index: 2, count: 4 }));
  assert.strictEqual(a.r.p2, null);
  assert.strictEqual(a.r.code, 0, 'a phase not asked for is not a failure');
  const b = await run({ shard: null, phases: '2' });
  assert.strictEqual(b.argvs.length, 1);
  assert.deepStrictEqual(tail(b.argvs[0]), ['b']);
  assert.deepStrictEqual(flagOf(b.argvs[0]), ['--test-concurrency=1']);
  assert.strictEqual(b.r.p1, null);
  assert.strictEqual(b.r.code, 0);
  const c = await run({ shard: null, phases: 'both' });
  assert.strictEqual(c.argvs.length, 2, 'both phases, as before sharding existed');
  assert.deepStrictEqual(tail(c.argvs[0]), PHASE1_GLOBS, 'no shard: node is handed the globs unchanged');
  const d = await run({ shard: { index: 399999, count: 400000 }, phases: '1' }); // more shards than files: an empty slice must not make node discover every file
  assert.strictEqual(d.argvs.length, 0, 'an empty slice starts no node process');
  assert.strictEqual(d.r.code, 0);
});

test('test-runner: BELAY_TEST_SPAWN_TRACE adds the trace preload after the temp helper; unset adds nothing', async () => {
  const { traceRequire } = require('../../scripts/test.cjs');
  assert.deepStrictEqual(traceRequire({}), []);
  assert.deepStrictEqual(traceRequire({ BELAY_TEST_SPAWN_TRACE: '' }), []);
  const on = traceRequire({ BELAY_TEST_SPAWN_TRACE: 'x' });
  assert.strictEqual(on[0], '--require');
  assert.match(on[1], /tests\/helpers\/spawn-trace\.cjs$/);
  const saved = process.env.BELAY_TEST_SPAWN_TRACE;
  const savedPre = process.env.BELAY_TEST_PRELOADS;
  const run = async () => { const argvs = []; await runPhases({ shard: null, phases: '1', globs1: ['a'], glob2: 'b', guard: false, concurrency: null, spawnImpl: fakeSpawn(argvs) }); return argvs[0]; };
  try {
    delete process.env.BELAY_TEST_PRELOADS;
    delete process.env.BELAY_TEST_SPAWN_TRACE;
    const off = await run();
    assert.strictEqual(off.filter((a) => a === '--require').length, 1, 'tracing off: only the temp helper');
    process.env.BELAY_TEST_SPAWN_TRACE = 'x';
    const argv = await run();
    const at = argv.indexOf('--require');
    assert.match(argv[at + 1], /tmp\.cjs$/);
    assert.deepStrictEqual(argv.slice(at + 2, at + 4), on, 'the trace preload follows the temp helper');
    assert.strictEqual(argv[argv.length - 1], 'a');
  } finally {
    if (saved === undefined) delete process.env.BELAY_TEST_SPAWN_TRACE; else process.env.BELAY_TEST_SPAWN_TRACE = saved;
    if (savedPre === undefined) delete process.env.BELAY_TEST_PRELOADS; else process.env.BELAY_TEST_PRELOADS = savedPre;
  }
});
