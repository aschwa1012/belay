'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// The random-stall preload (tests/helpers/stall-inject.cjs) and its runner (scripts/test-stall.cjs): deterministic
// streams, nothing wrapped when off, stalls within the range and logged with results unchanged, and both preloads together.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseSpec, stream, install, fileKey } = require('../helpers/stall-inject.cjs');
const { specFromEnv, failingFiles, stallsByFile, reproduce, runnerFacts, summaryText, exitFor } = require('../../scripts/test-stall.cjs');

const HELPERS = path.join(__dirname, '..', 'helpers');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-stall-test-'));
const drawN = (seed, name, n) => { const r = stream(seed, name); return Array.from({ length: n }, () => r()); };

test('stall-inject: a spec parses, a bad one is refused, defaults fill the rest', () => {
  const s = parseSpec('seed=7,p=0.5,ms=10-20,kinds=spawn');
  assert.deepStrictEqual([s.seed, s.p, s.min, s.max, [...s.kinds]], [7, 0.5, 10, 20, ['spawn']]);
  const d = parseSpec('seed=1');
  assert.deepStrictEqual([d.p, d.min, d.max, d.kinds.has('spawn'), d.kinds.has('write'), d.kinds.has('rm')], [0.01, 200, 1500, true, true, true]);
  for (const bad of ['', 'p=1', 'seed=x', 'seed=1,p=2', 'seed=1,ms=9-3', 'seed=1,kinds=net', 'seed=1,junk']) assert.strictEqual(parseSpec(bad), null, bad);
});

test('stall-inject: the same seed and file name give the same stream, another seed or file another', () => {
  assert.deepStrictEqual(drawN(5, 'a.test', 20), drawN(5, 'a.test', 20));
  assert.notDeepStrictEqual(drawN(5, 'a.test', 20), drawN(6, 'a.test', 20));
  assert.notDeepStrictEqual(drawN(5, 'a.test', 20), drawN(5, 'b.test', 20));
  for (const x of drawN(9, 'z', 200)) assert.ok(x >= 0 && x < 1);
});

// Stand-ins: the real fs for the log, recording stubs for the calls under test.
function standIns() {
  const calls = [];
  const cp = {};
  for (const fn of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[fn] = (...a) => { calls.push([fn, ...a]); return { fn, a }; };
  cp.exec[Symbol.for('custom')] = 'kept';
  const fsLike = {};
  for (const fn of ['writeFileSync', 'renameSync', 'rmSync', 'unlinkSync']) fsLike[fn] = (...a) => { calls.push([fn, ...a]); return undefined; };
  return { cp, fs: fsLike, calls };
}
const readLog = (dir) => fs.readdirSync(dir).flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('stall-inject: with p=1 every call is delayed inside the range, logged, and returns what the real call returns', () => {
  const dir = tmp();
  const { cp, fs: f, calls } = standIns();
  const slept = [];
  const origExec = cp.exec;
  install(parseSpec('seed=3,p=1,ms=100-200'), { summary: false, cp, fs: f, name: 'x.test', logDir: dir, sleep: (ms) => slept.push(ms), pid: 42 });
  assert.notStrictEqual(cp.exec, origExec);
  assert.strictEqual(cp.exec[Symbol.for('custom')], 'kept', 'extra own properties survive');
  const child = cp.spawn('node.exe', ['-v']);
  assert.deepStrictEqual(child, { fn: 'spawn', a: ['node.exe', ['-v']] });
  assert.deepStrictEqual(f.renameSync('a', 'b'), undefined);
  f.rmSync('gone', { recursive: true });
  f.unlinkSync('also');
  const target = path.join(dir, 'out.json');
  f.writeFileSync(target, '{"a":1}', 'utf8');
  assert.strictEqual(slept.length, 5);
  for (const ms of slept) assert.ok(ms >= 100 && ms <= 200, String(ms));
  // The write is the create-empty then real shape: the real call runs last with the caller's own arguments.
  const writes = calls.filter((c) => c[0] === 'writeFileSync');
  assert.deepStrictEqual(writes, [['writeFileSync', target, ''], ['writeFileSync', target, '{"a":1}', 'utf8']]);
  const log = readLog(dir).filter((o) => o.ev === 'stall');
  assert.deepStrictEqual(log.map((o) => [o.kind, o.fn, o.target]), [['spawn', 'spawn', 'node.exe'], ['rename', 'renameSync', 'a'], ['rm', 'rmSync', 'gone'], ['rm', 'unlinkSync', 'also'], ['write', 'writeFileSync', 'out.json']]);
  assert.deepStrictEqual(log.map((o) => o.ms), slept);
  assert.ok(log.every((o) => o.file === 'x.test' && o.pid === 42));
});

test('stall-inject: an append or descriptor write is delayed before the write, never pre-created', () => {
  const { cp, fs: f, calls } = standIns();
  const slept = [];
  const spawnBefore = cp.spawn;
  install(parseSpec('seed=3,p=1,ms=5-5,kinds=write'), { summary: false, cp, fs: f, sleep: (ms) => slept.push(ms) });
  assert.strictEqual(cp.spawn, spawnBefore, 'kinds=write leaves spawn alone');
  f.writeFileSync('p.txt', 'x', { flag: 'a' });
  f.writeFileSync(7, 'x');
  assert.deepStrictEqual(calls.map((c) => c.slice(0, 2)), [['writeFileSync', 'p.txt'], ['writeFileSync', 7]]);
  assert.strictEqual(slept.length, 2);
});

test('stall-inject: the same seed stalls the same calls, another seed other ones; p=0 never stalls', () => {
  const run = (spec) => {
    const { cp, fs: f } = standIns();
    const slept = [];
    install(parseSpec(spec), { summary: false, cp, fs: f, name: 'f.test', sleep: (ms) => slept.push(ms) });
    for (let i = 0; i < 300; i++) { cp.spawnSync('a'); f.renameSync('a', 'b'); }
    return slept;
  };
  const a = run('seed=11,p=0.1,ms=1-1000');
  assert.ok(a.length > 10 && a.length < 150, String(a.length));
  assert.deepStrictEqual(run('seed=11,p=0.1,ms=1-1000'), a);
  assert.notDeepStrictEqual(run('seed=12,p=0.1,ms=1-1000'), a);
  assert.deepStrictEqual(run('seed=11,p=0'), []);
});

test('stall-inject: a stall really blocks for its time, and a failing stand-in error passes through', () => {
  const { cp, fs: f } = standIns();
  f.renameSync = () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); };
  install(parseSpec('seed=1,p=1,ms=40-40,kinds=rename'), { summary: false, cp, fs: f });
  const t0 = Date.now();
  assert.throws(() => f.renameSync('a', 'b'), { code: 'ENOENT' });
  assert.ok(Date.now() - t0 >= 35);
});

// A child process loads the preloads as the suite does and reports what it saw.
function runChild(env, body) {
  const dir = tmp();
  const script = path.join(dir, 'probe.cjs');
  fs.writeFileSync(script, body);
  const clean = { ...process.env };
  delete clean.BELAY_TEST_STALL; delete clean.BELAY_TEST_SPAWN_TRACE; delete clean.BELAY_TEST_STALL_LOG; delete clean.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--require', path.join(HELPERS, 'tmp.cjs'), ...(env.__req || []), script, ...(env.args || [])], { env: { ...clean, ...env.vars }, encoding: 'utf8' });
  return { r, dir };
}

test('stall-inject: with BELAY_TEST_STALL unset nothing is wrapped', () => {
  const body = `const cp=require('node:child_process'),fs=require('node:fs');
const before=[cp.spawn,cp.execSync,fs.writeFileSync,fs.renameSync,fs.rmSync,fs.unlinkSync];
require(${JSON.stringify(path.join(HELPERS, 'stall-inject.cjs').split('\\').join('/'))});
const after=[cp.spawn,cp.execSync,fs.writeFileSync,fs.renameSync,fs.rmSync,fs.unlinkSync];
console.log(JSON.stringify({same:before.every((f,i)=>f===after[i]),flag:!!globalThis.__belayStall}));`;
  const { r } = runChild({ vars: {} }, body);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { same: true, flag: false });
});

test('stall-inject: loaded with the spawn trace, a delayed child is both stalled and traced', () => {
  const logDir = path.join(tmp(), 'log');
  const traceDir = path.join(tmp(), 'trace');
  const body = `const cp=require('node:child_process');
const r=cp.spawnSync(process.execPath,['-p','6*7'],{encoding:'utf8'});
console.log(JSON.stringify({out:r.stdout.trim(),status:r.status}));`;
  const { r } = runChild({
    __req: ['--require', path.join(HELPERS, 'stall-inject.cjs'), '--require', path.join(HELPERS, 'spawn-trace.cjs')],
    vars: { NODE_TEST_CONTEXT: 'child-v8', BELAY_TEST_STALL: 'seed=1,p=1,ms=30-60,kinds=spawn', BELAY_TEST_STALL_LOG: logDir, BELAY_TEST_SPAWN_TRACE: traceDir },
  }, body);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { out: '42', status: 0 });
  const stalls = readLog(logDir).filter((o) => o.ev === 'stall');
  assert.strictEqual(stalls.length, 1);
  assert.strictEqual(stalls[0].file, 'probe.cjs');
  const trace = readLog(traceDir);
  assert.deepStrictEqual(trace.map((o) => o.ev), ['start', 'end']);
  assert.ok(trace[1].ms >= stalls[0].ms - 5, `the trace (outer) includes the stall: ${trace[1].ms} vs ${stalls[0].ms}`);
});

test('test-stall: spec from the environment, failing files from the output, stalls from the log', () => {
  assert.strictEqual(specFromEnv({ BELAY_TEST_STALL_SEED: '9' }), 'seed=9,p=0.01,ms=200-1500,kinds=spawn+fs');
  assert.strictEqual(specFromEnv({}, () => 77), 'seed=77,p=0.01,ms=200-1500,kinds=spawn+fs');
  assert.throws(() => specFromEnv({ BELAY_TEST_STALL_SEED: 'abc' }), /not usable/);
  assert.deepStrictEqual(failingFiles('tests/core/ok.test.cjs ok\n'), []);
  const out = 'noise tests/core/early.test.cjs\n✖ failing tests:\n\ntest at file:///C:/w/tests/core/a.test.cjs:12:1\n✖ x (3ms)\ntest at tests\\run\\b.test.cjs:5:1\ntest at file:///C:/w/tests/run/b.test.cjs:9:1\n';
  assert.deepStrictEqual(failingFiles(out), ['tests/core/a.test.cjs', 'tests/run/b.test.cjs']);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.test-1.jsonl'), JSON.stringify({ ev: 'stall', file: 'a.test', n: 3, fn: 'spawn', target: 'git', ms: 300 }) + '\n{"torn');
  assert.deepStrictEqual(Object.keys(stallsByFile(dir)), ['a.test']);
  assert.deepStrictEqual(stallsByFile(path.join(dir, 'missing')), {});
});

test('test-runner: BELAY_TEST_PRELOADS adds its preloads before the trace; unset adds nothing', () => {
  const { traceRequire } = require('../../scripts/test.cjs');
  assert.deepStrictEqual(traceRequire({ BELAY_TEST_PRELOADS: '' }), []);
  const on = traceRequire({ BELAY_TEST_PRELOADS: 'a.cjs,b.cjs', BELAY_TEST_SPAWN_TRACE: 'x' });
  assert.deepStrictEqual(on.slice(0, 4), ['--require', 'a.cjs', '--require', 'b.cjs']);
  assert.match(on[5], /spawn-trace\.cjs$/);
  assert.strictEqual(on.length, 6);
});
test('stall-inject: an existing file is not truncated by a stalled write that then fails; a new one is created empty first', () => {
  const dir = tmp();
  const target = path.join(dir, 'keep.txt');
  fs.writeFileSync(target, 'orig');
  const f = { writeFileSync: fs.writeFileSync };
  install(parseSpec('seed=1,p=1,ms=1-1,kinds=write'), { summary: false, cp: {}, fs: f, sleep: () => {} });
  assert.throws(() => f.writeFileSync(target, 5), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'orig');
  const seen = [];
  const f2 = { writeFileSync: (p, d) => seen.push(d) };
  install(parseSpec('seed=1,p=1,ms=1-1,kinds=write'), { summary: false, cp: {}, fs: f2, sleep: () => {} });
  f2.writeFileSync(path.join(dir, 'new.txt'), 'data');
  assert.deepStrictEqual(seen, ['', 'data']);
});

test('stall-inject: exec, which runs execFile inside, is one call and one draw', () => {
  const slept = [];
  const cp = { exec: (...a) => cp.execFile(...a), execFile: () => 'child' };
  install(parseSpec('seed=1,p=1,ms=1-1,kinds=spawn'), { summary: false, cp, fs: {}, sleep: (ms) => slept.push(ms) });
  assert.strictEqual(cp.exec('x'), 'child');
  assert.strictEqual(slept.length, 1);
});

test('stall-inject: writes under the trace and log folders are neither counted nor stalled', () => {
  const dir = tmp();
  const slept = [];
  const f = { writeFileSync: () => {} };
  const state = install(parseSpec('seed=1,p=1,ms=1-1,kinds=write'), { summary: false, cp: {}, fs: f, skipDirs: [path.join(dir, 'trace'), undefined], sleep: (ms) => slept.push(ms) });
  f.writeFileSync(path.join(dir, 'trace', '1-2.jsonl'), 'x');
  f.writeFileSync(path.join(dir, 'TRACE', 'sub', 'a'), 'x');
  assert.deepStrictEqual([state.calls.write, slept.length], [0, 0]);
  f.writeFileSync(path.join(dir, 'tracer', 'a'), 'x');
  f.writeFileSync(path.join(dir, 'other'), 'x');
  assert.deepStrictEqual([state.calls.write, slept.length], [2, 2]);
});

test('stall-inject: a file is keyed by its path in the repository, a script outside by its base name', () => {
  const root = path.join(os.tmpdir(), 'repo');
  assert.strictEqual(fileKey(path.join(root, 'tests', 'core', 'status.test.cjs'), root), 'tests/core/status.test.cjs');
  assert.notStrictEqual(fileKey(path.join(root, 'tests', 'core', 'status.test.cjs'), root), fileKey(path.join(root, 'tests', 'run', 'status.test.cjs'), root));
  assert.strictEqual(fileKey(path.join(os.tmpdir(), 'elsewhere', 'probe.cjs'), root), 'probe.cjs');
  assert.strictEqual(fileKey(undefined, root), 'node');
});

test('stall-inject: with the spawn trace on, three runs of one file stall the same calls and the trace is not counted', () => {
  const body = `const fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path');
const d=process.argv[2];
for(let i=0;i<6;i++) fs.writeFileSync(path.join(d,'f'+i),'x');
for(let i=0;i<3;i++) cp.spawnSync(process.execPath,['-e','0']);
for(let i=0;i<3;i++) cp.spawn(process.execPath,['-e','0']).on('exit',()=>fs.writeFileSync(path.join(d,'g'),'y'));`;
  const once = () => {
    const base = tmp();
    const logDir = path.join(base, 'log');
    const { r } = runChild({
      __req: ['--require', path.join(HELPERS, 'stall-inject.cjs'), '--require', path.join(HELPERS, 'spawn-trace.cjs')],
      args: [base],
      vars: { NODE_TEST_CONTEXT: 'child-v8', BELAY_TEST_STALL: 'seed=4,p=0.3,ms=1-2', BELAY_TEST_STALL_LOG: logDir, BELAY_TEST_SPAWN_TRACE: path.join(base, 'trace') },
    }, body);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = readLog(logDir);
    assert.ok(fs.readdirSync(path.join(base, 'trace')).length > 0, 'the trace was written');
    const sum = lines.find((o) => o.ev === 'summary');
    assert.deepStrictEqual([sum.calls.spawn, sum.calls.write], [6, 9], 'only the body\'s own calls are counted');
    return lines.filter((o) => o.ev === 'stall').map((o) => [o.n, o.kind, o.fn, o.fn === 'rmSync' ? '(random temp name)' : o.target, o.ms]); // tmp.cjs removes randomly named folders at exit
  };
  const first = once();
  assert.ok(first.length > 0);
  assert.deepStrictEqual(once(), first);
  assert.deepStrictEqual(once(), first);
});

test('stall-inject: only a test file process (NODE_TEST_CONTEXT set) is stalled, never the runner', () => {
  const body = `const fs=require('node:fs');const w=fs.writeFileSync;
require(${JSON.stringify(path.join(HELPERS, 'stall-inject.cjs').split('\\').join('/'))});
console.log(JSON.stringify({wrapped:fs.writeFileSync!==w,flag:!!globalThis.__belayStall}));`;
  const run = (vars) => JSON.parse(runChild({ vars: { BELAY_TEST_STALL: 'seed=1', ...vars } }, body).r.stdout);
  assert.deepStrictEqual(run({}), { wrapped: false, flag: false });
  assert.deepStrictEqual(run({ NODE_TEST_CONTEXT: 'child-v8' }), { wrapped: true, flag: true });
});

test('test-stall: the repeat command loads what the run loaded, restores the shell and names no CI path', () => {
  const c = reproduce('tests/core/a.test.cjs', 'seed=1,p=0.01,ms=200-1500,kinds=spawn+fs');
  assert.match(c, /--test-timeout=60000 --require \.\/tests\/helpers\/tmp\.cjs --require \.\/tests\/helpers\/stall-inject\.cjs --require \.\/tests\/helpers\/spawn-trace\.cjs tests\/core\/a\.test\.cjs/);
  for (const v of ['BELAY_TEST_SPAWN_TRACE', 'BELAY_TEST_STALL_LOG', 'BELAY_MODEL_CACHE']) assert.match(c, new RegExp(`\\$env:${v} = "\\$d/`));
  assert.match(c, /\$env:BELAY_PHASE_EMPTY_CACHE = '1'/);
  assert.match(c, /SetEnvironmentVariable\(\$n, \$saved\[\$n\]\)/);
  assert.doesNotMatch(c, /NODE_OPTIONS|[A-Z]:\/a\/|runner/i);
});

test('test-stall: the repeat command sets the run\'s environment, then restores what the shell had and leaves no folder', () => {
  const work = tmp();
  const temp = path.join(work, 'temp');
  fs.mkdirSync(temp);
  const out = path.join(work, 'seen.json');
  const file = path.join(work, 'probe.test.cjs');
  fs.writeFileSync(file, `const fs = require('node:fs');
const cache = process.env.BELAY_MODEL_CACHE;
fs.writeFileSync(process.env.PROBE_OUT, JSON.stringify({ stall: process.env.BELAY_TEST_STALL, empty: process.env.BELAY_PHASE_EMPTY_CACHE, cacheEmpty: fs.readdirSync(cache).length === 0, installed: !!globalThis.__belayStall, trace: !!process.env.BELAY_TEST_SPAWN_TRACE }));`);
  const cmd = `${reproduce(file.split('\\').join('/'), 'seed=2,p=0,ms=1-1')}; Write-Output ("AFTER " + $env:BELAY_MODEL_CACHE + "|" + $env:BELAY_TEST_STALL + "|" + [bool]$env:BELAY_TEST_STALL_LOG)`;
  const clean = { ...process.env };
  for (const k of ['BELAY_TEST_STALL', 'BELAY_TEST_STALL_LOG', 'BELAY_TEST_SPAWN_TRACE', 'BELAY_PHASE_EMPTY_CACHE', 'NODE_TEST_CONTEXT']) delete clean[k];
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8', env: { ...clean, TEMP: temp, TMP: temp, BELAY_MODEL_CACHE: 'user-value', PROBE_OUT: out } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { stall: 'seed=2,p=0,ms=1-1', empty: '1', cacheEmpty: true, installed: true, trace: true });
  assert.match(r.stdout, /AFTER user-value\|\|False/, 'the shell\'s own value is back and the others are gone');
  assert.deepStrictEqual(fs.readdirSync(temp), [], 'the repeat removed its folder');
});

const phaseEnd = (tests, phase = 'phase 1: exit 1', extra = '') => `${extra}ℹ tests ${tests}\nℹ pass 0\nℹ duration_ms 5\n${phase}\nphase 2: not run (BELAY_TEST_PHASES=1)\ntmp guard: 0 top-level entries left in the suite's temp dir\n`;

test('test-stall: the runner\'s own result decides an infrastructure error, not words in the test output', () => {
  const files = ['tests/core/a.test.cjs'];
  const talk = 'cleanup stop failed: x\nsecond stop failed with 1\nphase 1: TIMEOUT after 5 ms, tree NOT confirmed stopped\nphase 1: exit 124 (stop failed)\n';
  assert.strictEqual(exitFor(1, phaseEnd(5, 'phase 1: exit 1', talk), files, true), 0, 'those words inside test text do not make the night red');
  assert.strictEqual(exitFor(1, phaseEnd(5, 'phase 1: exit 124'), files, true), 1);
  assert.strictEqual(exitFor(1, phaseEnd(5, 'phase 1: exit 124 (stop failed)'), files, true), 1);
  assert.strictEqual(exitFor(1, phaseEnd(5, 'phase 1: exit 1'), [], true), 1, 'a failure the report cannot name is not hidden');
  assert.strictEqual(exitFor(1, 'no runner lines', files, true), 1, 'a missing result line is not read as clean');
  assert.strictEqual(exitFor(1, phaseEnd(5), files, false), 1, 'a local run stays red');
  assert.strictEqual(exitFor(0, phaseEnd(5, 'phase 1: exit 0'), [], true), 0);
});

test('test-stall: a night in which no test ran is not clean in report-only mode', () => {
  assert.strictEqual(exitFor(0, phaseEnd(0, 'phase 1: exit 0'), [], true), 1);
  assert.strictEqual(exitFor(0, 'phase 1: exit 0\n', [], true), 1, 'no test count at all');
  assert.strictEqual(exitFor(0, 'phase 1: exit 0\n', [], false), 0, 'a local run keeps the runner\'s own answer');
});

test('test-stall: phase lines that tests print are not the runner\'s result when the runner printed none', () => {
  const nested = 'phase 1: exit 124 (stop failed)\nphase 1: exit 0\nℹ tests 3\nℹ duration_ms 9\nphase 1: exit 0\ntmp guard: 3 top-level entries left\n';
  const node = 'ℹ tests 12\nℹ pass 11\nℹ fail 1\nℹ duration_ms 4000\n\n✖ failing tests:\n\ntest at tests\\core\\a.test.cjs:1:1\n';
  const files = failingFiles(nested + node);
  assert.deepStrictEqual(files, ['tests/core/a.test.cjs']);
  const facts = runnerFacts(nested + node);
  assert.deepStrictEqual([facts.phase1, facts.stopFailed, facts.leaks], [null, false, []]);
  assert.strictEqual(exitFor(1, nested + node, files, true), 1, 'a runner that died after node is not read as a clean result');
  assert.strictEqual(exitFor(1, nested + node + 'phase 1: exit 1\nphase 2: not run\n', files, true), 0, 'with the runner\'s own line it is');
});
test('test-stall: a temp-guard leak or a folder that could not be removed is picked out of the runner\'s lines', () => {
  assert.deepStrictEqual(runnerFacts(phaseEnd(3, 'phase 1: exit 0')).leaks, []);
  const out = phaseEnd(3, 'phase 1: exit 1').replace('tmp guard: 0 top-level entries left in the suite\'s temp dir', 'tmp guard: 2 top-level entries left in the suite\'s temp dir (possibly held by a surviving child): a, b\ntmp guard: could not remove the suite\'s temp dir X');
  const f = runnerFacts(out);
  assert.strictEqual(f.leaks.length, 2);
  assert.match(f.leaks[0], /2 top-level entries left/);
  assert.match(f.leaks[1], /could not remove/);
  assert.deepStrictEqual([f.phase1, f.tests, f.stopFailed], [1, 3, false]);
});

test('test-stall: the job summary is a fenced block', () => {
  assert.strictEqual(summaryText(['a', 'b']), '```\na\nb\n```\n');
});