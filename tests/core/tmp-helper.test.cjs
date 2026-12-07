'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// tests/helpers/tmp.cjs leaves a directory a surviving child still holds, does not stall the exit waiting for
// it, and scripts/test.cjs's guard names it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { leaked, leakFacts, snapshotResidue } = require('../../scripts/test.cjs');

const { deadPid } = require('../helpers/dead-pid.cjs');

const HELPER = path.join(__dirname, '..', 'helpers', 'tmp.cjs');

test('tmp helper: a directory held by a surviving child is left for the guard, and exit does not stall', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-tmphelper-'));
  const script = path.join(scratch, 'driver.cjs');
  fs.writeFileSync(script, [
    "const fs = require('fs'), os = require('os'), path = require('path'), { spawn } = require('child_process');",
    "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-held-'));",
    "const c = spawn(process.execPath, ['-e', \"require('fs').writeFileSync('ready', '1'); setTimeout(() => {}, 20000)\"], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });",
    "c.unref();",
    "const t0 = Date.now(); while (!fs.existsSync(path.join(dir, 'ready')) && Date.now() - t0 < 10000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
    "console.log(c.pid + ' ' + Date.now());",
  ].join('\n'));
  const tmp = path.join(scratch, 'tmp');
  fs.mkdirSync(tmp);
  let pid = null, created = null;
  try {
    const r = spawnSync(process.execPath, ['--require', HELPER, script], { encoding: 'utf8', env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, BELAY_TEST_TMP_ISOLATE: '0' } });
    const doneAt = Date.now();
    const [pidText, mainDoneAt] = r.stdout.trim().split(' ');
    pid = Number(pidText);
    assert.ok(Number.isInteger(pid) && pid > 0, r.stdout + r.stderr);
    // The child outlives the driver that started it (it holds for 20 s): its creation time, read now, is what the finally ends it by.
    const seen = (require('../../src/core/proc-identity.cjs').processSnapshotSync() || new Map()).get(pid);
    created = seen ? seen.created : null;
    // Measured from the moment the driver's main was done, not from the spawn: node start-up and the child's launch
    // are the machine's. The stall this catches is the exit waiting out the cleanup budget (3 s) or the child's 20 s.
    const ms = doneAt - Number(mainDoneAt);
    assert.ok(ms < 2500, `exit stalled ${ms} ms`);
    const left = leaked(tmp);
    assert.strictEqual(left.length, 1, JSON.stringify(left));
    assert.match(left[0], /^belay-held-/);
  } finally {
    if (pid) require('../crash.cjs').crash(pid, created); // by pid and creation time: a pid nobody holds now may be another process's
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* held until the child is gone */ }
      if (!fs.existsSync(scratch)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
});

test('guard: probe files in belay-snapshot are counted apart, anything else in it is a leak', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-guardsnap-'));
  try {
    fs.mkdirSync(path.join(tmp, 'belay-snapshot'));
    for (const n of ['__PSScriptPolicyTest_a.b.ps1', '__PSScriptPolicyTest_c.d.psm1']) fs.writeFileSync(path.join(tmp, 'belay-snapshot', n), '');
    assert.deepStrictEqual(leaked(tmp), []);
    assert.strictEqual(snapshotResidue(tmp), 2);
    fs.writeFileSync(path.join(tmp, 'belay-snapshot', 'stray.txt'), '');
    assert.deepStrictEqual(leaked(tmp), ['belay-snapshot/stray.txt']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('guard facts: a leftover read copy is reported with its age, its pid, whether the pid is alive and its files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-guardfacts-'));
  try {
    const ro = path.join(tmp, 'belay-ro');
    const dead = deadPid(); // a pid no process holds and none will be handed; an exited child's pid is reused on Windows
    const liveDir = path.join(ro, `${process.pid}-x`);
    const deadDir = path.join(ro, `${dead}-y`);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.mkdirSync(deadDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'memory.db'), 'x'.repeat(10));
    fs.writeFileSync(path.join(deadDir, 'memory.db'), 'abc');
    fs.writeFileSync(path.join(deadDir, 'memory.db-wal'), '');
    for (let i = 0; i < 22; i++) fs.writeFileSync(path.join(deadDir, `more-${String(i).padStart(2, '0')}`), '');
    fs.writeFileSync(path.join(tmp, 'stray.txt'), '12345');
    const names = leaked(tmp);
    const mtime = fs.statSync(liveDir).mtimeMs;
    const snapshot = () => new Map([[process.pid, { ppid: 1, created: 1700000000000, image: 'node.exe' }]]);
    const alive = (pid) => pid === process.pid;
    const lines = leakFacts(tmp, names, { now: mtime + 42000, alive, snapshot });
    assert.strictEqual(lines.length, names.length);
    const forLive = lines.find((l) => l.includes(`${process.pid}-x:`));
    const born = new Date(fs.statSync(liveDir).birthtimeMs).toISOString();
    assert.ok(forLive.includes(`created ${born}, modified `), forLive);
    assert.match(forLive, new RegExp(`\\(age 42 s\\); pid ${process.pid} alive true \\(image node\\.exe, created 2023-11-14T22:13:20\\.000Z\\); files: memory\\.db \\(10 bytes\\)$`));
    const forDead = lines.find((l) => l.includes(`${dead}-y:`));
    assert.match(forDead, new RegExp(`created \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z, modified \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\(age \\d+ s\\); pid ${dead} alive false; files: memory\\.db \\(3 bytes\\), memory\\.db-wal \\(0 bytes\\), more-00 \\(0 bytes\\), more-01`));
    assert.match(forDead, /, and 4 more$/, 'the file list is bounded at 20 names and then counted');
    assert.strictEqual(forDead.split(' bytes)').length - 1, 20, 'exactly 20 names are listed, the other 4 only counted');
    assert.ok(!/more-1[89]|more-2/.test(forDead), 'a name past the 20th is not listed');
    assert.ok(/more-17 \(0 bytes\)/.test(forDead), 'the 20th name is listed');
    assert.ok(!/image/.test(forDead));
    assert.match(lines.find((l) => l.includes('stray.txt')), /a file of 5 bytes$/);
    assert.match(leakFacts(tmp, ['belay-ro/9-gone'], { alive })[0], /^tmp guard:   belay-ro\/9-gone: could not be read \(ENOENT\)$/, 'a failed stat is printed as such');
    assert.deepStrictEqual(leakFacts(path.join(tmp, 'nowhere'), []), []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('guard facts: the real pid check reads this process alive and a never-issued pid dead', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-guardalive-'));
  try {
    const dead = deadPid();
    fs.mkdirSync(path.join(tmp, `${process.pid}-live`));
    fs.mkdirSync(path.join(tmp, `${dead}-dead`));
    const snapshot = () => new Map(); // no alive entry has a row: the line says so, and no real snapshot is read
    const lines = leakFacts(tmp, [`${process.pid}-live`, `${dead}-dead`], { snapshot }); // no `alive` seam: the real check
    assert.match(lines[0], new RegExp(`; pid ${process.pid} alive true \\(image and creation time not read\\); files: none$`), lines[0]);
    assert.match(lines[1], new RegExp(`; pid ${dead} alive false; files: none$`), lines[1]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('guard facts: the guard prints them under its first line for a leftover the phase left', async () => {
  const { runPhases } = require('../../scripts/test.cjs');
  const { EventEmitter } = require('node:events');
  const dead = deadPid();
  const planted = `${dead}-planted`;
  const spawnImpl = (_exe, _argv, o) => { // a phase that leaves one entry with one file in the suite's temp dir
    const dir = path.join(o.env.TEMP, planted);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'left.db'), 'abcd');
    const c = new EventEmitter(); c.pid = 0; c.exitCode = null; c.signalCode = null;
    setImmediate(() => { c.exitCode = 0; c.emit('exit', 0, null); c.emit('close', 0); });
    return c;
  };
  const lines = [];
  const realLog = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  let r;
  try { r = await runPhases({ shard: null, phases: '1', globs1: ['a'], glob2: 'b', concurrency: null, spawnImpl, retry: false }); } finally { console.log = realLog; }
  assert.strictEqual(r.code, 1, 'a leftover still fails the guard');
  const at = lines.findIndex((l) => l.startsWith('tmp guard: 1 top-level entries left'));
  assert.ok(at >= 0, lines.join('\n'));
  assert.match(lines[at + 1], new RegExp(`^tmp guard:   ${planted}/\\{left\\.db\\}: created .*; pid ${dead} alive false; files: left\\.db \\(4 bytes\\)$`), lines.join('\n'));
});

test('a targeted run of a temp-making test file leaves the temp dir it was given empty', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-targeted-'));
  try {
    const file = path.join(__dirname, '..', 'run', 'exe-discovery.test.cjs');
    const env = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    delete env.BELAY_TEST_TMP_ISOLATE;
    delete env.BELAY_SPAWN_REGISTRY;
    delete env.BELAY_TEST_SPAWN_REGISTRY_MADE_BY;
    for (const args of [['--test', file], ['--test', '--require', HELPER, file]]) {
      const r = spawnSync(process.execPath, args, { encoding: 'utf8', env });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.deepStrictEqual(fs.readdirSync(tmp), [], `left behind by node ${args.join(' ')}`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
