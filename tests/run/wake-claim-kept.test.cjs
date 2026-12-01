'use strict';
require('../helpers/tmp.cjs');
// The wake publisher claims a wake when it publishes it and keeps the claim while it lives. The mod retries a refused submit on its own
// clock and the publisher replays the line to a client that connects, so a wake the delivered file does not name yet is still owed, not lost:
// giving the claim back after a bound let worker_wait return the same wake the mod then submitted, and let the plan's relaunch step read a
// death the orchestrator was still to be told of as "not told". Only a publisher that stops releases what the file never named.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { startWakePublisher, wakePipeName } = require('../../src/run/wake-pipe.cjs');
const { createRunWait } = require('../../src/run/run-wait.cjs');
const PR = require('../../src/run/policy-relaunch.cjs');
const D = require('../../src/run/run-digest.cjs');

const MOD = `file://${path.resolve(__dirname, '../../src/mod/hooks/wake/core.mjs').split('\\').join('/')}`;
const runId = 'run-kept';
const WID = 'coder-1';
const PID = 999993;
const CREATED = '133000000000000003';
const PAST = 31000; // beyond the 30 s the publisher once waited before giving a claim back
const NL = String.fromCharCode(10);
const REF = / \(ref ([0-9a-f]{8})\)$/;
const until = async (f) => { for (let i = 0; i < 2400; i += 1) { if (await f()) return true; await new Promise((r) => setTimeout(r, 25)); } return await f(); }; // a bounded wait of 60 s on a real event, checked once more after it

async function setup(tag) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `wkept-${tag}-`));
  const dataDir = path.join(base, 'data').replaceAll(path.sep, '/'); fs.mkdirSync(dataDir);
  const deliveredFile = `${base.replaceAll(path.sep, '/')}/wakes-delivered.jsonl`;
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const t0 = now();
  const core = {
    worker: { list: async () => ({ workers: [{ id: WID, run_id: runId, state: 'dead', turns: 1, pid: PID, pid_created: CREATED, exited_at: t0 + 60000, exit_code: 1 }] }) },
    run: { get: async () => ({ run: { id: runId, policy_default: { review: true } } }) },
    task: { list: async () => ({ tasks: [] }) },
    policy: { list: async () => ({ rows: [] }) },
  };
  const pipe = wakePipeName(dataDir, runId, `n-${tag}`);
  const pub = startWakePublisher({ core, runId, dataDir, pipeName: pipe, pollMs: 20, now, deliveredFile });
  await pub.listening;
  assert.ok(await until(() => pub.stats().published >= 1), 'the death was published');
  const uid = D.deathUid(WID, 'death', D.lifeOf(PID, CREATED));
  const rw = createRunWait({ core, runId, dataDir, claimant: { pid: process.pid, created: tag }, watcher: { poll: async () => [] }, pollMs: 10 });
  const workers = [{ id: WID, settled: true, state: 'dead', pid: PID, pidCreated: CREATED, exitCode: 1, turns: 1, deathEstablishedBy: 'process exit' }];
  const wait = () => rw.wait({ ms: 60, workers });
  const claimed = () => D.isClaimed({ dataDir, runId, uid });
  const pollsAfter = async (n) => { const p0 = pub.stats().polls; assert.ok(await until(() => pub.stats().polls >= p0 + n), `${n} polls ran`); };
  return { base, dataDir, deliveredFile, clock, now, pub, pipe, uid, wait, claimed, pollsAfter, core };
}

function deathLine(pipe) {
  return new Promise((resolve, reject) => {
    const c = net.connect(pipe); let buf = '';
    const timer = setTimeout(() => { c.destroy(); reject(new Error('no claimed wake line within 60 s')); }, 60000);
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
    c.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf(NL)) >= 0) { const o = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (o.id && REF.test(o.text)) { clearTimeout(timer); c.destroy(); resolve(o); return; } }
    });
  });
}

test('a claimed wake nothing has recorded as delivered stays claimed long past 30 s', async () => {
  const s = await setup('stay');
  try {
    assert.strictEqual(s.claimed(), true, 'claimed at publish');
    s.clock.skew = PAST;
    await s.pollsAfter(4);
    assert.strictEqual(s.claimed(), true, 'still claimed past the old bound');
    s.clock.skew = 10 * PAST;
    await s.pollsAfter(4);
    assert.strictEqual(s.claimed(), true, 'and long after it');
    assert.strictEqual(s.pub.stats().released.length, 0, 'nothing was given back');
    assert.strictEqual((await s.wait()).event, null, 'worker_wait is not offered a wake the mod still owes');
  } finally { await s.pub.stop(); fs.rmSync(s.base, { recursive: true, force: true }); }
});

test('a submit refused past the old bound and a worker_wait in between: the orchestrator sees the wake once', async () => {
  const { createDelivery } = await import(MOD);
  const s = await setup('once');
  try {
    const death = await deathLine(s.pipe);
    let ok = false;
    const submits = [];
    const delivery = createDelivery({ file: s.deliveredFile, now: s.now, io: { log: () => {}, write: async (f, c) => { fs.writeFileSync(f, c); }, submit: async (t) => { if (!ok) throw new Error('the turn was aborted'); submits.push(t); } } });
    assert.strictEqual(await delivery.deliver(death.id, death.text), 'retrying');
    s.clock.skew = PAST;
    await s.pollsAfter(4);
    const r = await s.wait(); // the orchestrator checks, as worker_wait does
    ok = true;
    s.clock.skew = PAST + 3000; // the mod's retry falls due on its own clock and now succeeds
    assert.strictEqual(await delivery.retryPending(), 0, 'the retry settles');
    const seen = submits.length + (r.event === 'exception' ? r.exceptions.length : 0);
    assert.strictEqual(seen, 1, `the orchestrator saw the wake ${seen} times (wait: ${r.event}, mod submits: ${submits.length})`);
    assert.strictEqual(submits.length, 1, 'through the mod, the path that owed it');
    assert.ok(fs.readFileSync(s.deliveredFile, 'utf8').includes(death.id), 'recorded as delivered');
  } finally { await s.pub.stop(); fs.rmSync(s.base, { recursive: true, force: true }); }
});

test('a death still undelivered past 30 s is still read by the relaunch step as told to the orchestrator', async () => {
  const s = await setup('relaunch');
  try {
    s.clock.skew = PAST;
    await s.pollsAfter(4);
    const restarted = [];
    const env = {
      dataDir: s.dataDir, runId,
      core: { task: { get: async () => ({ id: 't-1', state: 'open', lease: null }) }, worker: { list: async () => ({ workers: [{ id: WID, state: 'dead', pid: PID, pid_created: CREATED }] }) } },
      restart: async (w) => { restarted.push(w); },
    };
    const out = await PR.run({ task_id: 't-1', worker: WID }, env);
    assert.strictEqual(out.outcome, 'skipped');
    assert.match(out.error, /already reported to the orchestrator/, out.error);
    assert.deepStrictEqual(restarted, [], 'no builder is relaunched while the death wake is still being delivered');
  } finally { await s.pub.stop(); fs.rmSync(s.base, { recursive: true, force: true }); }
});

test('stopping the publisher releases the claims the delivered file never named, and only those', async () => {
  const s = await setup('stop');
  try {
    const death = await deathLine(s.pipe);
    assert.strictEqual(s.claimed(), true);
    await s.pub.stop();
    assert.strictEqual(s.claimed(), false, 'the undelivered claim is released at stop');
    const rel = s.pub.stats().released;
    assert.strictEqual(rel.length, 1);
    assert.strictEqual(rel[0].uid, s.uid);
    assert.strictEqual(rel[0].wake_id, death.id);
    assert.strictEqual((await s.wait()).event, 'exception', 'worker_wait offers it once nothing else can');
  } finally { await s.pub.stop(); fs.rmSync(s.base, { recursive: true, force: true }); }
});

test('a claim the delivered file names is not released at stop', async () => {
  const s = await setup('named');
  try {
    const death = await deathLine(s.pipe);
    fs.writeFileSync(s.deliveredFile, `${JSON.stringify({ id: death.id, at: 1 })}${NL}`);
    await s.pollsAfter(3);
    await s.pub.stop();
    assert.strictEqual(s.claimed(), true, 'delivered: the claim stands for good');
    assert.strictEqual(s.pub.stats().released.length, 0);
  } finally { await s.pub.stop(); fs.rmSync(s.base, { recursive: true, force: true }); }
});
