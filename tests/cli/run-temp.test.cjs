'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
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

// A run folder as an earlier adapter that is gone left it: one folder with one file per worker, and its owner file.
function leftBehind(root, ids) {
  const run = path.join(root, 'belay', 'r1');
  for (const id of ids) { fs.mkdirSync(path.join(run, id, 'sub'), { recursive: true }); fs.writeFileSync(path.join(run, id, 'sub', 'f.txt'), 'abc'); }
  const pid = deadPid();
  fs.writeFileSync(path.join(run, WT.ownerFile(pid)), JSON.stringify({ pid, created: 1, run_id: 'r1', at: 1 }));
  return run;
}
const coreWith = (rows) => ({ worker: { list: async ({ states }) => ({ workers: rows.map((r) => ({ run_id: 'r1', ...r })).filter((r) => states.includes(r.state)) }) } });
const sandbox = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-runtemp-'));

test('the folders an earlier adapter of the run left go, a parked worker and one not proven ended keep theirs, and a link is not followed', async () => {
  const root = sandbox();
  try {
    const run = leftBehind(root, ['crashed', 'parked', 'alive', 'unknown']);
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'precious.txt'), 'x');
    fs.symlinkSync(outside, path.join(run, 'crashed', 'sub', 'link'), 'junction');
    const core = coreWith([{ id: 'crashed', state: 'dead' }, { id: 'parked', state: 'paused' }, { id: 'alive', state: 'dead' }, { id: 'unknown', run_id: 'r2', state: 'dead' }]);
    const args = { core, runId: 'r1', endedRow: ended, closed: { still_alive: [{ worker_id: 'alive' }], killed: [] }, root };
    assert.strictEqual(await closeTemp({ ...args, endedRow: null }), null, 'a run whose end was not written keeps everything');
    const r = await closeTemp(args);
    assert.deepStrictEqual([r.removed, r.failed, r.kept.sort()], [1, [], ['alive', 'parked', 'unknown']]);
    assert.deepStrictEqual(fs.readdirSync(run).filter((n) => !WT.OWNER_RE.test(n)).sort(), ['alive', 'parked', 'unknown']);
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a folder a program works in is left and named, the rest goes, and the next close of the run finishes it', { skip: process.platform !== 'win32' && 'only Windows refuses to remove a folder in use' }, async () => {
  const root = sandbox();
  let holder = null;
  try {
    const run = leftBehind(root, ['held', 'other']);
    holder = spawn(process.execPath, ['-e', 'process.stdout.write("up"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'], { cwd: path.join(run, 'held', 'sub'), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((r) => holder.stdout.once('data', r));
    const args = { core: coreWith([{ id: 'held', state: 'stopped' }, { id: 'other', state: 'stopped' }]), runId: 'r1', endedRow: ended, closed, root };
    const r = await closeTemp(args);
    assert.deepStrictEqual([r.removed, r.failed.map((f) => f.worker_id)], [1, ['held']]);
    assert.ok(!fs.existsSync(path.join(run, 'held', 'sub', 'f.txt')), 'the files that could go went');
    assert.match(lines({ run_id: 'r1', worker_temp: r })[0], /1 not fully removed/);
    const gone = new Promise((res) => holder.once('exit', res)); holder.stdin.end(); await gone;
    assert.strictEqual((await closeTemp(args)).removed, 1);
    assert.ok(!fs.existsSync(run), 'the run folder goes with its last worker folder');
  } finally { if (holder && holder.exitCode === null) holder.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('a console that is closing cuts the removal, and what is left can still be judged by a later run', async () => {
  const root = sandbox();
  try {
    const run = leftBehind(root, ['w1']);
    const r = await closeTemp({ core: coreWith([{ id: 'w1', state: 'dead' }]), runId: 'r1', endedRow: ended, closed, ce: { leftMs: () => 0 }, root });
    assert.deepStrictEqual([r.cut, r.removed], [true, 0]);
    assert.ok(fs.readdirSync(run).some((n) => WT.OWNER_RE.test(n)), 'the owner file stays');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
