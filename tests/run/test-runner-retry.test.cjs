'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// The recorded retry of scripts/test.cjs (scripts/test-retry.cjs): a failed phase-1 file is run once more, alone, and recorded as a
// flake. The stand-in test files are written at run time into a temp folder, never into tests/, so no glob ever runs them. The
// runner under test is a real `node scripts/test.cjs` process whose working directory is that folder, so its globs find only them.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const { runPhases } = require('../../scripts/test.cjs');
const R = require('../../scripts/test-retry.cjs');
const F = require('../../scripts/flake-report.cjs');

const RUNNER = path.resolve(__dirname, '..', '..', 'scripts', 'test.cjs');

// A project folder with stand-in test files under tests/core, plus a run log: every run of a stand-in appends one line to it.
function project(t, files, sub = '') { // `sub`: a folder name inside the temp folder to work in (a name with glob characters, for example)
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-retry-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const dir = sub ? path.join(top, sub) : top;
  fs.mkdirSync(path.join(dir, 'tests', 'core'), { recursive: true });
  const log = path.join(dir, 'runs.log');
  const marker = (name) => path.join(dir, name + '.marker');
  for (const [name, kind] of Object.entries(files)) {
    const head = `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + '\\n');\nconst { test } = require('node:test');\n`;
    const body = {
      stable: "test('stable case', () => {});",
      always: "test('always case', () => { throw new Error('always broken'); });",
      // fails on its first run (the marker does not exist yet), passes on every later run; the message carries a long tail and an environment value
      // first run: a top-level crash; second run: registers no test at all (node then reports the file itself as one passing test)
      crashnone: `if (!fs.existsSync(${JSON.stringify(marker(name))})) { fs.writeFileSync(${JSON.stringify(marker(name))}, 'x'); throw new Error('top-level crash'); }`,
      // first run: a crash; second run: only an empty suite
      crashempty: `const { describe } = require('node:test'); if (!fs.existsSync(${JSON.stringify(marker(name))})) { fs.writeFileSync(${JSON.stringify(marker(name))}, 'x'); throw new Error('top-level crash'); } describe('empty', () => {});`,
      // describe A > x fails the first time; the second time A > x is skipped while describe B > x passes
      dupskip: `const { describe } = require('node:test'); const again = fs.existsSync(${JSON.stringify(marker(name))}); fs.writeFileSync(${JSON.stringify(marker(name))}, 'x');\ndescribe('A', () => { test('x', { skip: again }, () => { throw new Error('A x broken'); }); });\ndescribe('B', () => { test('x', () => {}); });`,
      // describe A > x fails the first time; the second time it is not registered at all while describe B > x passes
      dupabsent: `const { describe } = require('node:test'); const again = fs.existsSync(${JSON.stringify(marker(name))}); fs.writeFileSync(${JSON.stringify(marker(name))}, 'x');\ndescribe('A', () => { if (!again) test('x', () => { throw new Error('A x broken'); }); });\ndescribe('B', () => { test('x', () => {}); });`,
      // control: a test inside a suite, with a same-named test beside it, fails once and then passes: a real flake, kept green
      nestedflaky: `const { describe } = require('node:test'); const again = fs.existsSync(${JSON.stringify(marker(name))}); fs.writeFileSync(${JSON.stringify(marker(name))}, 'x');\ndescribe('A', () => { test('x', () => { if (!again) throw new Error('A x once'); }); });\ndescribe('B', () => { test('x', () => {}); });`,
      // the failing test turns itself into a todo (and so does not run) the second time
      todolater: `const again = fs.existsSync(${JSON.stringify(marker(name))}); fs.writeFileSync(${JSON.stringify(marker(name))}, 'x');\ntest('t', (t) => { if (again) { t.todo('later'); return; } throw new Error('t broken'); });`,
      // a loop registers one place and name twice; the first of the two fails the first time, and on the second run only the second passes
      loop: `const again = fs.existsSync(${JSON.stringify(marker(name))}); fs.writeFileSync(${JSON.stringify(marker(name))}, 'x');\nlet i = 0; for (const n of ['same', 'same']) { const mine = i++; test(n, { skip: again && mine === 0 }, () => { if (!again && mine === 0) throw new Error('loop broken'); }); }`,
      // its failing test is GONE on the second run, which passes a different test instead
      vanish: `if (!fs.existsSync(${JSON.stringify(marker(name))})) { fs.writeFileSync(${JSON.stringify(marker(name))}, 'x'); test('first only', () => { throw new Error('gone next time'); }); } else test('something else', () => {});`,
      flaky: `test('flaky case', () => { if (!fs.existsSync(${JSON.stringify(marker(name))})) { fs.writeFileSync(${JSON.stringify(marker(name))}, 'x'); throw new Error('boom once ' + process.env.RETRY_PROBE_SECRET + ' ' + 'z'.repeat(400) + '\\nsecond line'); } });`,
    }[kind];
    fs.writeFileSync(path.join(dir, 'tests', 'core', `${name}.test.cjs`), head + body + '\n');
  }
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { dir, runs };
}

// Run the real runner over a project. `extra` is merged over a clean environment (no shard, no trace, no concurrency pin).
function runRunner(dir, extra) {
  const env = { ...process.env, BELAY_TEST_PHASES: '1', RETRY_PROBE_SECRET: 'secret-value-12345' };
  for (const k of ['NODE_TEST_CONTEXT', 'BELAY_TEST_SHARD', 'BELAY_TEST_SPAWN_TRACE', 'BELAY_TEST_CONCURRENCY', 'BELAY_TEST_RETRY_FAILED', 'BELAY_TEST_FLAKE_DIR', 'BELAY_MODEL_CACHE']) delete env[k];
  const r = spawnSync(process.execPath, [RUNNER], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120000 });
  return { status: r.status, out: r.stdout + r.stderr };
}
const readRecords = (flakeDir) => (fs.existsSync(flakeDir) ? fs.readdirSync(flakeDir).sort().map((n) => ({ name: n, ...JSON.parse(fs.readFileSync(path.join(flakeDir, n), 'utf8')) })) : []);
const flakeLines = (out) => out.split(/\r?\n/).filter((l) => l.startsWith('flake: '));

test('retry: a file that fails once and passes alone makes the phase green and is recorded as a flake', (t) => {
  const p = project(t, { flaky: 'flaky', stable: 'stable' });
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 0, r.out);
  assert.deepStrictEqual(p.runs().sort(), ['flaky', 'flaky', 'stable'], 'the flaky file ran twice, the stable one once');
  const lines = flakeLines(r.out);
  assert.strictEqual(lines.length, 1, r.out);
  assert.match(lines[0], /^flake: tests\/core\/flaky\.test\.cjs :: flaky case :: boom once /);
  assert.ok(lines[0].split(' :: ')[2].length <= 200, 'the first line is capped');
  assert.ok(!lines[0].includes('secret-value-12345'), 'an environment value is never in the flake line (node\'s own failure report above it is its own)');
  assert.match(r.out, /passed ONLY after a retry/);
  assert.match(r.out, /phase 1: exit 0 \(passed ONLY after a retry/);
  const recs = readRecords(flakeDir);
  assert.deepStrictEqual(recs.map((x) => x.name), ['flakes.json']);
  const rec = recs[0];
  assert.strictEqual(rec.outcome, 'passed_after_retry');
  assert.strictEqual(rec.node, process.version);
  assert.strictEqual(rec.shard, null);
  assert.deepStrictEqual(rec.still_failing, []);
  assert.strictEqual(rec.flakes.length, 1);
  const f = rec.flakes[0];
  assert.strictEqual(f.file, 'tests/core/flaky.test.cjs');
  assert.strictEqual(f.tests[0].name, 'flaky case');
  assert.match(f.tests[0].first_line, /^boom once \$RETRY_PROBE_SECRET z+/, 'the environment value is replaced by its name');
  assert.ok(f.tests[0].first_line.length <= 200);
  assert.ok(typeof f.first_attempt_ms === 'number' && f.first_attempt_ms >= 0 && typeof f.retry_ms === 'number' && f.retry_ms > 0, JSON.stringify(f));
  assert.ok(!JSON.stringify(rec).includes('secret-value-12345'));
});

test('retry: with the variable unset nothing changes: the first failure fails the phase, nothing is re-run or recorded', (t) => {
  const p = project(t, { flaky: 'flaky', stable: 'stable' });
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 1, r.out);
  assert.deepStrictEqual(p.runs().sort(), ['flaky', 'stable']);
  assert.deepStrictEqual(flakeLines(r.out), []);
  assert.ok(!/^retry:|FLAKE RECORDED|failed again on retry|flake record:/m.test(r.out), r.out);
  assert.ok(!fs.existsSync(flakeDir));
  const zero = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '0', BELAY_TEST_FLAKE_DIR: flakeDir }); // only the value 1 turns it on; the marker now exists, so this run passes anyway
  assert.strictEqual(zero.status, 0, zero.out);
  assert.deepStrictEqual(p.runs().sort(), ['flaky', 'flaky', 'stable', 'stable']);
});

test('retry: a file that fails again on retry keeps the phase red; a flake beside it is still recorded', (t) => {
  const p = project(t, { flaky: 'flaky', always: 'always', stable: 'stable' });
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 1, r.out);
  assert.deepStrictEqual(p.runs().sort(), ['always', 'always', 'flaky', 'flaky', 'stable'], 'each failed file ran exactly twice');
  assert.strictEqual(flakeLines(r.out).length, 1);
  assert.match(r.out, /failed again on retry: tests\/core\/always\.test\.cjs/);
  assert.match(r.out, /phase 1: exit 1/);
  const rec = readRecords(flakeDir)[0];
  assert.strictEqual(rec.name, 'flakes.json', 'no shard: one record named flakes.json');
  assert.strictEqual(rec.outcome, 'failed');
  assert.deepStrictEqual(rec.flakes.map((x) => x.file), ['tests/core/flaky.test.cjs']);
  assert.deepStrictEqual(rec.still_failing.map((x) => x.file), ['tests/core/always.test.cjs']);
  assert.strictEqual(rec.still_failing[0].retry_failures[0].first_line, 'always broken');
});

test('retry: a file that always fails alone is retried once, stays red, and nothing is called a flake', (t) => {
  const p = project(t, { always: 'always', stable: 'stable' });
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 1, r.out);
  assert.deepStrictEqual(p.runs().sort(), ['always', 'always', 'stable']);
  assert.deepStrictEqual(flakeLines(r.out), []);
  assert.ok(!/passed ONLY after a retry/.test(r.out));
  assert.deepStrictEqual(readRecords(flakeDir).map((x) => [x.outcome, x.flakes.length, x.still_failing.length]), [['failed', 0, 1]]);
});

test('retry: more than five failed files is not flake: nothing is re-run and the phase fails as before', (t) => {
  const files = {};
  for (let i = 1; i <= 6; i++) files['bad' + i] = 'always';
  const p = project(t, files);
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 1, r.out);
  assert.strictEqual(p.runs().length, 6, 'each file ran once');
  assert.match(r.out, /retry: not attempted: 6 test files failed \(more than 5\)/);
  assert.deepStrictEqual(flakeLines(r.out), []);
  assert.ok(!fs.existsSync(flakeDir), 'no retry, no record');
});

test('retry: five failed files are still retried', (t) => {
  const files = {};
  for (let i = 1; i <= 5; i++) files['flaky' + i] = 'flaky';
  const p = project(t, files);
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1' });
  assert.strictEqual(r.status, 0, r.out);
  assert.strictEqual(p.runs().length, 10);
  assert.strictEqual(flakeLines(r.out).length, 5);
});

test('retry: a re-run that runs zero tests is not a pass (a path node reads as a glob that matches nothing exits 0)', (t) => {
  const p = project(t, { always: 'always' }, 'proj@(x)');
  fs.mkdirSync(p.dir, { recursive: true });
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 1, r.out);
  assert.deepStrictEqual(flakeLines(r.out), []);
  assert.ok(!/passed ONLY after a retry/.test(r.out), r.out);
  assert.match(r.out, /failed again on retry: .*always\.test\.cjs \((no readable report of the re-run|the re-run ran no passing test)\)/);
  const rec = readRecords(flakeDir);
  assert.deepStrictEqual(rec.map((x) => [x.outcome, x.flakes.length, x.still_failing.length]), [['failed', 0, 1]]);
});

test('retry: a re-run in which the test that failed before is absent is not a pass', (t) => {
  const p = project(t, { vanish: 'vanish' });
  const flakeDir = path.join(p.dir, 'flake-out');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
  assert.strictEqual(r.status, 1, r.out);
  assert.deepStrictEqual(p.runs(), ['vanish', 'vanish']);
  assert.match(r.out, /a test that failed before did not run and pass: first only/);
  assert.deepStrictEqual(flakeLines(r.out), []);
  assert.strictEqual(readRecords(flakeDir)[0].outcome, 'failed');
});

test('retry: a flaky test inside a suite, beside a same-named test, is still a recorded flake and green', (t) => {
  const p = project(t, { nested: 'nestedflaky' });
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1' });
  assert.strictEqual(r.status, 0, r.out);
  assert.strictEqual(flakeLines(r.out).length, 1, r.out);
});

// A re-run that exits 0 without the failed test having run and passed must leave the phase red and be recorded as failed.
for (const [kind, why] of [
  ['crashnone', /the re-run ran no passing test/],
  ['crashempty', /the re-run ran no passing test/],
  ['dupskip', /did not run and pass: x \(line \d+\)/],
  ['dupabsent', /did not run and pass: x \(line \d+\)/],
  ['todolater', /the re-run ran no passing test/],
  ['loop', /did not run and pass: same \(line \d+\)/],
]) {
  test(`retry: ${kind}: a re-run that exits 0 without the failed test passing is red and not recorded as a flake`, (t) => {
    const p = project(t, { [kind]: kind });
    const flakeDir = path.join(p.dir, 'flake-out');
    const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: flakeDir });
    assert.strictEqual(r.status, 1, r.out);
    assert.deepStrictEqual(p.runs(), [kind, kind], 'it was re-run once');
    assert.deepStrictEqual(flakeLines(r.out), []);
    assert.ok(!/passed ONLY after a retry/.test(r.out));
    assert.match(r.out, why);
    assert.deepStrictEqual(readRecords(flakeDir).map((x) => [x.outcome, x.flakes.length]), [['failed', 0]]);
  });
}

test('retry: a record that cannot be written leaves the phase red, and the runner still cleans up after itself', (t) => {
  const p = project(t, { flaky: 'flaky' });
  const notADir = path.join(p.dir, 'a-file');
  fs.writeFileSync(notADir, 'x');
  const r = runRunner(p.dir, { BELAY_TEST_RETRY_FAILED: '1', BELAY_TEST_FLAKE_DIR: path.join(notADir, 'inside') });
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /flake record NOT written/);
  assert.match(r.out, /tmp guard: 0 top-level entries/, 'the runner reached its own clean-up');
  assert.ok(!/UnhandledPromiseRejection|unhandled/i.test(r.out));
});

test('retry: a re-run whose tree could not be stopped stops further re-runs and is reported as stop_failed', async () => {
  const p1 = { status: 1, timed_out: false, ms: 5 };
  const mk = (n) => ({ file: `/x/${n}.test.cjs`, rel: `${n}.test.cjs`, duration_ms: 1, tests: [], must_pass: [] });
  const ran = [];
  const res = await R.retryFailed({
    p1, report: { ok: true, files: [mk('a'), mk('b')] }, boundMs: 600000, log: () => {},
    run: async (file) => { ran.push(file); return { status: 124, timed_out: true, stop_failed: true, ms: 1, tests: [], report: { ok: false, passed: 0, passed_keys: [], files: [] } }; },
  });
  assert.deepStrictEqual(ran, ['/x/a.test.cjs'], 'nothing is started beside a tree that could not be stopped');
  assert.strictEqual(res.stop_failed, true);
  assert.strictEqual(res.outcome, 'failed');
  assert.strictEqual(res.still_failing.length, 2);
});

test('retry: retryVerdict passes only a re-run whose own report shows a pass and every earlier failure passing', () => {
  const [k1, k2, other] = ['3:1:t1#1', '4:1:t2#1', '9:1:other#1'];
  const f = { must_pass: [k1, k2] };
  const rep = (passed, keys, ok = true) => ({ ok, passed, passed_keys: keys, files: [] });
  assert.strictEqual(R.retryVerdict(f, { status: 0, report: rep(2, [k1, k2, other]) }), null);
  assert.match(R.retryVerdict(f, { status: 0, report: rep(0, []) }), /ran no passing test/);
  assert.match(R.retryVerdict(f, { status: 0, report: rep(1, [k1]) }), /did not run and pass: t2 \(line 4\)/);
  assert.match(R.retryVerdict(f, { status: 0, report: rep(2, [k1, '8:1:t2#1']) }), /did not run and pass: t2/, 'a test of the same name at another place is another test');
  assert.match(R.retryVerdict(f, { status: 0, report: rep(2, [k1, '4:1:t2#2']) }), /did not run and pass: t2/, 'the second run of a looped place is not the first');
  assert.match(R.retryVerdict(f, { status: 0, report: rep(1, [k1], false) }), /no readable report/);
  assert.match(R.retryVerdict(f, { status: 0 }), /no readable report/);
  assert.match(R.retryVerdict(f, { status: 1, report: rep(2, [k1, k2]) }), /exit 1/);
  assert.match(R.retryVerdict(f, { status: 124, timed_out: true, report: rep(2, [k1, k2]) }), /timed out/);
  assert.strictEqual(R.retryVerdict({ must_pass: [] }, { status: 0, report: rep(1, [other]) }), null, 'a file that failed as a whole needs one passing test');
});

// ---- the pieces, without a real run ----

function fakeSpawn(argvs, status) {
  return (_exe, argv) => { argvs.push(argv); const c = new EventEmitter(); c.pid = 0; c.exitCode = null; c.signalCode = null; setImmediate(() => { c.exitCode = status; c.emit('exit', status, null); c.emit('close', status); }); return c; };
}

test('retry: a phase that hit its time bound, or could not be stopped, is never retried', async () => {
  for (const p1 of [{ status: 124, timed_out: true, ms: 5 }, { status: 124, timed_out: true, ms: 5, stop_failed: true }]) {
    let called = 0;
    const res = await R.retryFailed({ p1, report: { ok: true, files: [{ file: 'a', rel: 'a', tests: [], duration_ms: 1 }] }, run: async () => { called++; return { status: 0, ms: 1 }; }, boundMs: 600000, log: () => {} });
    assert.strictEqual(res.outcome, 'none');
    assert.strictEqual(res.status, 124);
    assert.strictEqual(called, 0);
  }
});

test('retry: no readable report, an unnamed failure, or too little of the bound left means no retry', async () => {
  const p1 = { status: 1, timed_out: false, ms: 5 };
  const run = async () => { throw new Error('must not run'); };
  const logs = [];
  const log = (l) => logs.push(l);
  assert.strictEqual((await R.retryFailed({ p1, report: { ok: false, files: [] }, run, boundMs: 600000, log })).outcome, 'none');
  assert.strictEqual((await R.retryFailed({ p1, report: { ok: true, files: [] }, run, boundMs: 600000, log })).outcome, 'none');
  assert.strictEqual((await R.retryFailed({ p1, report: { ok: true, files: [{ file: 'a', rel: 'a', tests: [] }] }, run, boundMs: 1000, log })).outcome, 'none');
  assert.strictEqual(logs.length, 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-retry-report-'));
  try {
    const f = path.join(dir, 'r.json');
    assert.strictEqual(R.readReport(path.join(dir, 'missing.json')).ok, false);
    fs.writeFileSync(f, 'not json');
    assert.strictEqual(R.readReport(f).ok, false);
    fs.writeFileSync(f, JSON.stringify({ files: { '': { failures: [{ name: 'x', message: 'y' }] } } }));
    assert.strictEqual(R.readReport(f).ok, false, 'a failure that names no file is not retried');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('retry: the budgets phase is never retried, and the retry preloads are only added when asked for', async () => {
  const argvs = [];
  const r = await runPhases({ shard: null, phases: '2', globs1: ['a'], glob2: 'b', guard: false, concurrency: null, spawnImpl: fakeSpawn(argvs, 1), retry: true });
  assert.strictEqual(r.code, 1);
  assert.strictEqual(argvs.length, 1, 'one run of the budgets, no second');
  assert.ok(!argvs[0].some((a) => a.includes('test-failure-reporter')), 'phase 2 gets no failure reporter');
  const off = [];
  await runPhases({ shard: null, phases: '1', globs1: ['a'], glob2: 'b', guard: false, concurrency: null, spawnImpl: fakeSpawn(off, 1), retry: false });
  assert.strictEqual(off.length, 1);
  assert.ok(!off[0].some((a) => a.startsWith('--test-reporter')), 'retry off: no reporter flags at all');
  const on = [];
  const r1 = await runPhases({ shard: null, phases: '1', globs1: ['a'], glob2: 'b', guard: false, concurrency: null, spawnImpl: fakeSpawn(on, 1), retry: true });
  assert.strictEqual(on.length, 1, 'a failure the report cannot name is not retried');
  assert.ok(on[0].some((a) => a.startsWith('--test-reporter=file:')) && on[0].includes('--test-reporter=spec'));
  assert.strictEqual(r1.code, 1);
});

test('retry: the record of a sharded job is named by its shard, and nothing is written when no folder is named or no retry was made', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-retry-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const res = { outcome: 'passed_after_retry', flakes: [{ file: 'tests/core/a.test.cjs', tests: [], first_attempt_ms: 1, retry_ms: 1 }], still_failing: [] };
  const file = R.writeRecord(res, { env: { BELAY_TEST_FLAKE_DIR: path.join(dir, 'f') }, shard: { index: 3, count: 6 }, log: () => {} });
  assert.strictEqual(path.basename(file), 'flakes-shard-3-of-6.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).shard, { index: 3, count: 6 });
  assert.strictEqual(R.writeRecord(res, { env: {}, log: () => {} }), null);
  assert.strictEqual(R.writeRecord({ ...res, outcome: 'none' }, { env: { BELAY_TEST_FLAKE_DIR: path.join(dir, 'g') }, log: () => {} }), null);
  assert.ok(!fs.existsSync(path.join(dir, 'g')));
});

test('retry: the first line is one line, capped at 200 characters, with environment values replaced by their names', () => {
  const env = { LONG_ONE: 'abcdefgh-ijkl', SHORT: 'abc' };
  assert.strictEqual(R.oneLine('\n  first abcdefgh-ijkl here\nsecond', env), 'first $LONG_ONE here');
  assert.strictEqual(R.oneLine('keeps abc as is', env), 'keeps abc as is', 'values under 8 characters are left alone');
  const long = R.oneLine('x'.repeat(500), {});
  assert.strictEqual(long.length, 200);
  assert.ok(long.endsWith('...'));
  assert.strictEqual(R.oneLine(undefined, {}), '');
});

test('flake-report: one annotation and one table row per flaky file; an empty folder prints nothing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-flake-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepStrictEqual(F.render([]), { annotations: [], markdown: '' });
  fs.writeFileSync(path.join(dir, 'flakes-shard-2-of-6.json'), JSON.stringify({ shard: { index: 2, count: 6 }, flakes: [{ file: 'tests/core/a.test.cjs', tests: [{ name: 'a | b', first_line: '100% bad, really: yes' }], first_attempt_ms: 12, retry_ms: 9 }], still_failing: [] }));
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  const { annotations, markdown } = F.render(F.readRecords(dir));
  assert.deepStrictEqual(annotations, ['::warning file=tests/core/a.test.cjs,title=Flaky test (passed only on retry)::a | b: 100%25 bad, really: yes']);
  assert.match(markdown, /\| 2\/6 \| `tests\/core\/a\.test\.cjs` \| a \\\| b \| 100% bad, really: yes \| 12 \/ 9 \|/);
  const summary = path.join(dir, 'summary.md');
  const output = path.join(dir, 'output.txt');
  // main prints the annotation with console.log; a raw workflow command on this process's stdout would become a real
  // annotation on the job, so the lines are captured here and checked instead.
  const printed = [];
  const realLog = console.log;
  console.log = (...a) => { printed.push(a.join(' ')); };
  try {
    assert.strictEqual(F.main([dir], { GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output }), 0);
    assert.deepStrictEqual(printed, annotations, 'main prints exactly the annotations');
    assert.strictEqual(fs.readFileSync(output, 'utf8'), 'flaky=true\n', 'the workflow keeps the spawn trace when this is set');
    const quiet = path.join(dir, 'quiet');
    fs.mkdirSync(quiet);
    const output2 = path.join(dir, 'output2.txt');
    printed.length = 0;
    assert.strictEqual(F.main([quiet], { GITHUB_OUTPUT: output2 }), 0);
    assert.deepStrictEqual(printed, [], 'no flake, nothing printed');
    assert.ok(!fs.existsSync(output2), 'no flake, no output');
    assert.match(fs.readFileSync(summary, 'utf8'), /Flaky tests/);
    assert.strictEqual(F.main([path.join(dir, 'nope')], { GITHUB_STEP_SUMMARY: summary }), 0);
    assert.deepStrictEqual(printed, [], 'a missing folder prints nothing');
  } finally {
    console.log = realLog;
  }
});
