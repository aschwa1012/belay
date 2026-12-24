'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1'; // a run here has no model to warm
// run-review-scratch.test.cjs — ADR 0054 amendment 1: `belay run` deletes the run's reviewer scratch folders at close and says
// what it removed in its receipt; the run lever keep_review_scratch keeps them; a bad lever value exits 2 before anything is
// made. A folder another run made is left alone. The fake orchestrator; the folders are planted as the run manager makes them.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const RS = require('../../src/run/review-scratch.cjs');
const { parseLevers } = require('../../src/cli/run-levers.cjs');
const fwd = (p) => String(p).split(path.sep).join('/');

function cleanup(dir) {
  for (let i = 0; i < 5; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
}

// A sandbox with a spec, and (unless `plant` is false) two scratch folders of this run and one of another run.
function setup(specExtra, plant = true) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-scratch-')));
  fs.mkdirSync(`${dir}/wt`);
  fs.writeFileSync(`${dir}/prompt.txt`, 'hi\n');
  const runId = `scratch-${Date.now()}`;
  const data = `${dir}/.belay`;
  if (plant) {
    for (const [id, run] of [['rev-a', runId], ['rev-b', runId], ['rev-old', 'an-older-run']]) {
      const s = RS.ensure(data, id, run);
      assert.ok(s, `scratch for ${id} was made`);
      fs.mkdirSync(`${s}/deep`, { recursive: true });
      fs.writeFileSync(`${s}/probe.cjs`, 'x'.repeat(100));
      fs.writeFileSync(`${s}/deep/out.txt`, 'y'.repeat(20));
    }
  }
  const specPath = `${dir}/spec.json`;
  fs.writeFileSync(specPath, JSON.stringify({ worktree: `${dir}/wt`, prompt_file: `${dir}/prompt.txt`, run_id: runId, orchestrator_dir: `${dir}/orch`, poll_ms: 300, startup_timeout_ms: 20000, on_embedder_failure: 'continue', ...specExtra }));
  const r = spawnSync(process.execPath, [CLI, 'run', specPath, '--data', data, '--json'], { cwd: dir, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE, FAKE_SESSION_ID: 'fake-scratch' }, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  return { dir, data, runId, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('levers: keep_review_scratch is true or false, and absent from the levers unless on', () => {
  assert.strictEqual(parseLevers({}).keep_review_scratch, undefined);
  assert.strictEqual(parseLevers({ keep_review_scratch: false }).keep_review_scratch, undefined);
  assert.strictEqual(parseLevers({ keep_review_scratch: true }).keep_review_scratch, true);
  for (const bad of ['yes', 1, null, {}]) assert.match(parseLevers({ keep_review_scratch: bad }).error || '', /keep_review_scratch must be true or false/, JSON.stringify(bad));
});

test('run close deletes this run\'s scratch folders, whatever is in them, and the receipt says what it removed', () => {
  const r = setup({});
  try {
    assert.strictEqual(r.status, 0, r.stderr.slice(-600));
    const rec = JSON.parse(r.stdout);
    const s = rec.review_scratch;
    assert.strictEqual(s.kept, false);
    assert.deepStrictEqual(s.folders.map((f) => [f.worker_id, f.bytes, f.files, f.removed]), [['rev-a', 120, 2, true], ['rev-b', 120, 2, true]]);
    assert.deepStrictEqual([s.removed_folders, s.removed_bytes], [2, 240]);
    assert.deepStrictEqual(RS.lines(rec), ['review scratch: removed 2 folder(s), 240 bytes'], 'the text receipt line');
    for (const id of ['rev-a', 'rev-b']) assert.ok(!fs.existsSync(`${r.data}/scratch/${r.runId}/${id}`), `${id} removed`);
    assert.ok(!fs.existsSync(`${r.data}/scratch/${r.runId}`), 'the run folder goes with them');
    assert.ok(fs.existsSync(`${r.data}/scratch/an-older-run/rev-old/probe.cjs`), 'another run\'s folder is left alone');
  } finally { cleanup(r.dir); }
});

test('with keep_review_scratch the folders stay and the receipt says so; a bad value exits 2 before anything is made', () => {
  const r = setup({ keep_review_scratch: true });
  try {
    assert.strictEqual(r.status, 0, r.stderr.slice(-600));
    const s = JSON.parse(r.stdout).review_scratch;
    assert.strictEqual(s.kept, true);
    assert.strictEqual(s.removed_folders, 0);
    assert.ok(fs.existsSync(`${r.data}/scratch/${r.runId}/rev-a/deep/out.txt`), 'kept');
    assert.deepStrictEqual(RS.lines({ review_scratch: s }), ['review scratch: kept 2 folder(s) (keep_review_scratch)']);
  } finally { cleanup(r.dir); }
  const bad = setup({ keep_review_scratch: 'yes' }, false);
  try {
    assert.strictEqual(bad.status, 2, bad.stderr);
    assert.match(bad.stderr + bad.stdout, /keep_review_scratch must be true or false/);
    assert.ok(!fs.existsSync(bad.data), 'no data dir was created');
  } finally { cleanup(bad.dir); }
});

const plantFor = (data, run, id) => { const s = RS.ensure(data, id, run); assert.ok(s); fs.writeFileSync(`${s}/probe.cjs`, 'x'); return s; };

test('the start of a run removes the scratch an ended run left, and keeps what a run with keep_review_scratch left', () => {
  const r = setup({ keep_review_scratch: true });
  const run = (runId) => {
    const spec = { ...JSON.parse(fs.readFileSync(`${r.dir}/spec.json`, 'utf8')), run_id: runId, keep_review_scratch: false };
    fs.writeFileSync(`${r.dir}/${runId}.json`, JSON.stringify(spec));
    const p = spawnSync(process.execPath, [CLI, 'run', `${r.dir}/${runId}.json`, '--data', r.data, '--json'], { cwd: r.dir, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE, FAKE_SESSION_ID: `fake-${runId}` }, encoding: 'utf8', windowsHide: true, timeout: 90000 });
    assert.strictEqual(p.status, 0, p.stderr.slice(-600));
    return JSON.parse(p.stdout);
  };
  try {
    assert.strictEqual(run('second').review_scratch_at_start, undefined, 'nothing to remove');
    const late = plantFor(r.data, 'second', 'rev-late'); // as when a file in it was in use at the close
    assert.strictEqual(run('third').review_scratch_at_start.removed, 1);
    assert.ok(!fs.existsSync(late));
    assert.ok(fs.existsSync(`${r.data}/scratch/${r.runId}/rev-a/probe.cjs`), 'the kept run keeps its folders');
    assert.ok(fs.existsSync(`${r.data}/scratch/an-older-run/rev-old/probe.cjs`), 'a run the store does not know is left alone');
  } finally { cleanup(r.dir); }
});

test('the start of a run leaves the scratch of a run with no recorded end, of a parked reviewer, and of the run itself', async () => {
  const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-old-scratch-')));
  try {
    const kept = [plantFor(data, 'live', 'r1'), plantFor(data, 'over', 'parked'), plantFor(data, 'over', 'answers'), plantFor(data, 'me', 'r3')];
    const gone = plantFor(data, 'over', 'r4');
    const core = { run: { list: async () => ({ runs: [{ id: 'live', ended_at: null }, { id: 'over', ended_at: 1 }, { id: 'me', ended_at: 1 }] }) }, worker: { list: async () => ({ workers: [{ id: 'parked', state: 'paused' }, { id: 'r4', state: 'dead', pid_alive: false }, { id: 'answers', state: 'dead', pid_alive: true }] }) } };
    const said = []; // each line, and whether the folder was still there when it was printed
    const start = (levers) => require('../../src/cli/run-start-checks.cjs').oldScratch({ core, ctx: { emit: (l) => said.push([l, fs.existsSync(gone)]) }, dataDir: data, runId: 'me', levers });
    assert.strictEqual(await start({ keep_review_scratch: true }), null);
    assert.ok(fs.existsSync(`${gone}/probe.cjs`), 'a run that keeps scratch removes no older folder, marked or not');
    const got = await start({});
    assert.deepStrictEqual([got.removed, got.left], [1, []]);
    assert.ok(!fs.existsSync(gone));
    assert.strictEqual(said.length, 1);
    assert.match(said[0][0], /scratch of 1 ended run\n/);
    assert.strictEqual(said[0][1], true, 'said before the removal');
    for (const k of kept) assert.ok(fs.existsSync(`${k}/probe.cjs`), k);
  } finally { cleanup(data); }
});

test('a close that keeps the scratch writes the mark again, and does not call it kept when it cannot', () => {
  const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-keep-scratch-')));
  try {
    const dir = plantFor(data, 'k', 'r1'), keep = { keep_review_scratch: true };
    assert.strictEqual(RS.closeRun(data, 'k', keep).review_scratch.kept, true);
    assert.strictEqual(RS.startRun(data, 'next', {}, { ended: ['k'] }).removed, 0, 'a later run finds the mark');
    fs.rmSync(`${data}/scratch/k/.keep`); fs.mkdirSync(`${data}/scratch/k/.keep`); // the mark cannot be written
    const s = RS.closeRun(data, 'k', keep).review_scratch;
    assert.strictEqual(s.kept, false);
    assert.match(RS.lines({ review_scratch: s })[0], /could not be marked as kept/);
    assert.ok(fs.existsSync(dir));
  } finally { cleanup(data); }
});

test('the close goes on trying a folder in use for the time it is given, and names one that stays', () => {
  const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-busy-scratch-')));
  const real = fs.renameSync;
  let calls = 0;
  const busy = (n) => (from, to) => { calls += 1; if (calls <= n) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(from, to); };
  try {
    const dir = plantFor(data, 'r', 'w');
    fs.renameSync = busy(Infinity);
    const left = RS.closeRun(data, 'r', {});
    assert.ok(RS.lines(left).some((l) => l.includes(dir)), 'the folder that stayed is named');
    calls = 0; fs.renameSync = busy(5); // more refusals than the three tries of a close with no time
    assert.strictEqual(RS.closeRun(data, 'r', {}, { waitMs: 60000 }).review_scratch.removed_folders, 1);
  } finally { fs.renameSync = real; cleanup(data); }
});

test('a run that made no scratch folder has no review_scratch block', () => {
  const r = setup({}, false);
  try {
    assert.strictEqual(r.status, 0, r.stderr.slice(-600));
    assert.strictEqual(JSON.parse(r.stdout).review_scratch, undefined);
  } finally { cleanup(r.dir); }
});
