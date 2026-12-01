'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// copy-read-exit.test.cjs — a process that exits while it still holds a read's temp copy removes it in an exit handler. Each case runs a real
// child process (tests/helpers/copy-exit-child.cjs) with its temp folder pointed at a scratch folder of the test, waits for the child's real
// exit, and then lists `belay-ro` in that folder: nothing may be left. The last case is the control: with the exit listeners taken off the
// same child does leave its copy, so an empty folder in the other cases is a result and not an accident of the check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CHILD = path.join(__dirname, '..', 'helpers', 'copy-exit-child.cjs');
const SRC = path.join(__dirname, '..', '..', 'src', 'core');

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-copy-exit-')).split('\\').join('/');
  const store = `${base}/store`, temp = `${base}/tmp`;
  fs.mkdirSync(store); fs.mkdirSync(temp);
  const db = new DatabaseSync(`${store}/memory.db`);
  db.exec('CREATE TABLE t(a); INSERT INTO t VALUES (1), (2);');
  db.close();
  return { base, store, temp, left: () => { try { return fs.readdirSync(`${temp}/belay-ro`); } catch { return []; } }, close() { fs.rmSync(base, { recursive: true, force: true }); } };
}

// Run the child to its real exit. A guard of 60 s kills it by its own pid if it never ends.
function run(s, mode) { return runNode(s, [CHILD, mode, s.store, SRC]); }

function runNode(s, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, TEMP: s.temp, TMP: s.temp, TMPDIR: s.temp, BELAY_RO_TMP_ROOT: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    const guard = setTimeout(() => { try { child.kill(); } catch { /* gone */ } reject(new Error(`the child never exited; stdout ${stdout}; stderr ${stderr}`)); }, 60000);
    child.on('error', (e) => { clearTimeout(guard); reject(e); });
    child.on('close', (code) => {
      clearTimeout(guard);
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let report = null;
      try { report = lines.length ? JSON.parse(lines[lines.length - 1]) : null; } catch { /* no report in this mode */ }
      resolve({ code, report, stderr });
    });
  });
}

test('control: with the exit listeners taken off, a process that exits mid-read leaves its copy', async () => {
  const s = setup();
  try {
    const r = await run(s, 'noexit');
    assert.strictEqual(r.code, 0, r.stderr);
    const left = s.left();
    assert.strictEqual(left.length, 1, `one copy is left: ${left}`);
    assert.ok(fs.existsSync(`${s.temp}/belay-ro/${left[0]}/memory.db`), 'it is a full copy');
  } finally { s.close(); }
});

test('process.exit while a read is in flight leaves no copy', async () => {
  const s = setup();
  try {
    const r = await run(s, 'stall');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.left(), []);
  } finally { s.close(); }
});

test('a process that ends with a read still in flight leaves no copy', async () => {
  const s = setup();
  try {
    const r = await run(s, 'end');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.left(), []);
  } finally { s.close(); }
});

test('an exit during the removal retry wait leaves no copy', async () => {
  const s = setup();
  try {
    const r = await run(s, 'rmfail');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.left(), []);
  } finally { s.close(); }
});

test('the normal path removes each copy before the read returns; one handler, and the exit removes nothing twice', async () => {
  const s = setup();
  try {
    const r = await run(s, 'normal');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(r.report && !r.report.error, JSON.stringify(r.report));
    assert.deepStrictEqual(r.report.afterRead, [0, 0, 0], 'the copy is gone before each read returns');
    assert.strictEqual(r.report.exitHandlers, 1, 'three copies, one exit listener');
    assert.strictEqual(r.report.removalCalls, 3, 'one removal per copy: the exit handler removed nothing');
    assert.strictEqual(r.report.distinctDirs, 3);
    assert.deepStrictEqual(s.left(), []);
  } finally { s.close(); }
});

// The copy OPEN in the product's own Store, as a real read in flight has it: on Windows a file a database holds cannot be deleted, so the
// exit handler has to close the Store first. The read's Engine.handle is stalled after the Store opened (tests/helpers/copy-exit-core-child.cjs).
const { openCore } = require('../../src/core/index.cjs');
const CORE_CHILD = path.join(__dirname, '..', 'helpers', 'copy-exit-core-child.cjs');

async function setupCore() {
  const s = setup();
  s.data = `${s.base}/data`;
  const core = await openCore({ dataDir: s.data, caller: { role: 'operator', run_id: 'live-1', pid: process.pid }, embed: false });
  await core.run.attach({ adapter_pid: process.pid });
  await core.shutdownOwner();
  await core.close();
  return s;
}

for (const which of ['single', 'batch']) {
  for (const [end, code] of [['exit', 0], ['end', 0], ['throw', 1]]) {
    test(`${which} read with the copy open in the Store, process ends by ${end}: no copy left`, async () => {
      const s = await setupCore();
      try {
        const r = await runNode(s, [CORE_CHILD, which, end, s.data, SRC]);
        assert.strictEqual(r.code, code, r.stderr);
        assert.deepStrictEqual(s.left(), []);
      } finally { s.close(); }
    });
  }
}

// The real command: `belay panel-read` gives up on a part that takes over its 6 s bound and exits at once. The first read is stalled in the
// child only, after its copy's Store is open, so the part really times out: this case waits out that real 6 s bound, once.
test('belay panel-read abandoning a slow part with the copy open leaves no copy', async () => {
  const s = await setupCore();
  try {
    const cli = path.join(__dirname, '..', '..', 'src', 'cli', 'belay.cjs');
    const r = await runNode(s, ['--require', path.join(__dirname, '..', 'helpers', 'slow-first-read-preload.cjs'), cli, 'panel-read', '--json', '--data', s.data], { SLOW_SRC: SRC });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.left(), []);
  } finally { s.close(); }
});
