'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// run-temp.test.cjs — the run's close removes the workers' temp folders an adapter left behind: which go, which stay, that no link is
// followed, and that a file a program holds open neither stops the rest nor holds the close up. The adapter cut off in its shutdown by
// Claude Code is in run-close-e2e.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { closeTemp, lines } = require('../../src/cli/run-temp.cjs');
const WT = require('../../src/run/worker-temp.cjs');
const { deadPid } = require('../helpers/dead-pid.cjs');

const ended = { ended_at: 1 };
const closed = { still_alive: [], killed: [] };
const DATA = 'C:/project/.belay';

const owner = (run, pid, dataDir = DATA) => fs.writeFileSync(path.join(run, WT.ownerFile(pid)), JSON.stringify({ pid, created: 1, run_id: 'r1', data_dir: dataDir, at: 1 }));
// A run folder as an earlier adapter that is gone left it: one folder with one file per worker, and its owner file.
function leftBehind(root, ids) {
  const run = path.join(root, 'belay', 'r1');
  for (const id of ids) { fs.mkdirSync(path.join(run, id, 'sub'), { recursive: true }); fs.writeFileSync(path.join(run, id, 'sub', 'f.txt'), 'abc'); }
  owner(run, deadPid());
  return run;
}
const coreWith = (rows) => ({ worker: { list: async ({ states }) => ({ workers: rows.map((r) => ({ run_id: 'r1', ...r })).filter((r) => states.includes(r.state)) }) } });
const sandbox = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-runtemp-'));
const folders = (run) => fs.readdirSync(run).filter((n) => !WT.OWNER_RE.test(n)).sort();

test('the folders an earlier adapter of the run left go; a parked worker, one not proven ended and one whose process still answers keep theirs; a link is not followed', async () => {
  const root = sandbox();
  try {
    const run = leftBehind(root, ['crashed', 'parked', 'alive', 'answers', 'unknown']);
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'precious.txt'), 'x');
    fs.symlinkSync(outside, path.join(run, 'crashed', 'sub', 'link'), 'junction');
    const core = coreWith([{ id: 'crashed', state: 'dead', pid: deadPid() }, { id: 'parked', state: 'paused' }, { id: 'alive', state: 'dead' }, { id: 'answers', state: 'dead', pid: process.pid }, { id: 'unknown', run_id: 'r2', state: 'dead' }]);
    const args = { core, runId: 'r1', dataDir: DATA, endedRow: ended, closed: { still_alive: [{ worker_id: 'alive' }], killed: [] }, root };
    const kept = ['alive', 'answers', 'parked', 'unknown'];
    assert.strictEqual(await closeTemp({ ...args, endedRow: null }), null, 'a run whose end was not written keeps everything');
    assert.ok((await closeTemp({ ...args, closed: { ...closed, errors: ['worker.list: x'] } })).error, 'so does a close that could not read its workers');
    assert.strictEqual(folders(run).length, 5);
    const r = await closeTemp(args);
    assert.deepStrictEqual([r.removed, r.failed, r.kept.sort()], [1, [], kept]);
    assert.deepStrictEqual(folders(run), kept);
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('nothing goes from a run folder that another project or another live process may use', async () => {
  const root = sandbox();
  try {
    const run = leftBehind(root, ['w1']);
    const args = { core: coreWith([{ id: 'w1', state: 'dead' }]), runId: 'r1', dataDir: DATA, endedRow: ended, closed, root };
    const other = deadPid();
    owner(run, other, 'C:/other/.belay'); // the same run id in another project
    assert.match(lines({ run_id: 'r1', worker_temp: await closeTemp(args) })[0], /another project/);
    WT.closeRun(new Map([['w1', { id: 'w1' }]]), 'r1', {}, { root, dataDir: DATA }); // the adapter's own clean-up holds to the same rule
    assert.deepStrictEqual(folders(run), ['w1']);
    fs.rmSync(path.join(run, WT.ownerFile(other)));
    owner(run, process.ppid);
    assert.deepStrictEqual((await closeTemp(args)).kept, ['w1'], 'another launcher of the run is alive');
    fs.rmSync(path.join(run, WT.ownerFile(process.ppid)));
    assert.strictEqual((await closeTemp(args)).removed, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a folder a program works in is left and named, the rest goes, and the next close of the run finishes it', { skip: process.platform !== 'win32' && 'only Windows refuses to remove a folder in use' }, async () => {
  const root = sandbox();
  let holder = null;
  try {
    const run = leftBehind(root, ['held', 'other']);
    holder = spawn(process.execPath, ['-e', 'process.stdout.write("up"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'], { cwd: path.join(run, 'held', 'sub'), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((r) => holder.stdout.once('data', r));
    const said = [];
    const args = { core: coreWith([{ id: 'held', state: 'stopped' }, { id: 'other', state: 'stopped' }]), runId: 'r1', dataDir: DATA, endedRow: ended, closed, root, say: (l) => said.push(l), sayAfterMs: 1 };
    const r = await closeTemp(args);
    assert.deepStrictEqual([r.removed, r.failed.map((f) => f.worker_id)], [1, ['held']]);
    assert.ok(!fs.existsSync(path.join(run, 'held', 'sub', 'f.txt')), 'the files that could go went');
    assert.match(lines({ run_id: 'r1', worker_temp: r })[0], /1 not fully removed/);
    assert.match(said.join(), /removing the workers' temp folders/, 'a removal that takes a while says so');
    const gone = new Promise((res) => holder.once('exit', res)); holder.stdin.end(); await gone;
    assert.strictEqual((await closeTemp(args)).removed, 1);
    assert.ok(!fs.existsSync(run), 'the run folder goes with its last worker folder');
  } finally {
    if (holder && holder.exitCode === null) { const gone = new Promise((res) => holder.once('exit', res)); holder.kill(); await gone; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a console that is closing, or a Ctrl-C that shortened the close, cuts the removal, and what is left can still be judged by a later run', async () => {
  const root = sandbox();
  try {
    const run = leftBehind(root, ['w1']);
    for (const cut of [{ ce: { leftMs: () => 0 } }, { interrupt: { requested: () => true } }]) {
      const r = await closeTemp({ core: coreWith([{ id: 'w1', state: 'dead' }]), runId: 'r1', dataDir: DATA, endedRow: ended, closed, ...cut, root });
      assert.deepStrictEqual([r.cut, r.removed], [true, 0]);
      assert.ok(fs.readdirSync(run).some((n) => WT.OWNER_RE.test(n)), 'the owner file stays');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
