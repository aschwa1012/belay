'use strict';
require('../helpers/tmp.cjs');
// wake-pipe-claims.test.cjs — ADR 0074 decision 4, the interactive path: the wake is the path, the digest rides it as one more wake line within
// the wake cap, and an exception, a death or the done wake is claimed at the instant it is published, so it is delivered once and the plan's
// relaunch and silence steps read the claim as "the orchestrator was told". Real named pipe, the poll is the publisher's own.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

const { startWakePublisher } = require('../../src/run/wake-pipe.cjs');
const D = require('../../src/run/run-digest.cjs');
const { doneOf, wakeOf } = require('../../src/run/done-wake.cjs');

const RUN = 'r1';
const B = (s) => Buffer.byteLength(s, 'utf8');
const W = { id: 'W', seq: 5, run_id: RUN, state: 'done', policy: { fix: 'builder' }, depends_on: [], repairs: null, results: { trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [{ kind: 'command', argv: ['npm', 'test'], passed: true }] }, handoff: { by: 'w1', at: 10 }, lease: null, review: null, integration: null, written_at: 50 };
const DIGEST_LINE = /(^belay: policy steps since the last wake: | \| belay did: )/; // its own line, or the tail of a wake's line when the wake leaves room (amendment 5)
let seqN = 100;
const step = (over = {}) => ({ seq: ++seqN, run_id: RUN, step: 'fix', task_id: 'W', outcome: 'done', row_ref: `task:fix${seqN}`, error: null, worker_id: 'coder', ...over });
const sandbox = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-wp-claims-')).split(path.sep).join('/');

function coreOf(steps) {
  const rows = [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, seq: 1, pid_alive: true, mid_turn: 0 }];
  return {
    rows,
    worker: { list: async () => ({ workers: rows.map((r) => ({ ...r })) }) },
    task: { list: async () => ({ tasks: [W] }) },
    integration: { list: async () => ({ integrations: [] }) },
    policy: { list: async () => ({ rows: steps.map((s) => ({ ...s })), last_seq: steps.length }) },
    memory: { events: async () => ({ events: [] }) },
  };
}

async function publisher(core, dataDir, opts = {}) {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\belay-test-wpc-${crypto.randomBytes(5).toString('hex')}` : path.join(os.tmpdir(), `belay-test-wpc-${crypto.randomBytes(5).toString('hex')}.sock`);
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: pipe, pollMs: 20, ...opts });
  await pub.listening;
  const lines = [];
  const sock = net.connect(pipe);
  let buf = '';
  sock.on('data', (d) => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  sock.on('error', () => {});
  const until = async (fn) => { for (let n = 0; n < 400 && !fn(); n++) await new Promise((r) => setTimeout(r, 20)); return fn(); };
  return { pub, lines, until, done: async () => { sock.destroy(); await pub.stop(); } };
}

// What the next asker of the digest gets: nothing the wake already took, and a step written since.
const nextDigest = async (core, dataDir) => D.claimDigest({ dataDir, runId: RUN, rows: await D.listFresh(core, dataDir, RUN) });

test('the digest rides the wake as one more wake line inside the wake cap, and no later asker shows those steps again', async () => {
  const dataDir = sandbox();
  const steps = Array.from({ length: 12 }, (_, i) => step({ task_id: `task-${i}` }));
  const core = coreOf(steps);
  const p = await publisher(core, dataDir);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 }; // a turn end: the poll reads the tasks and arms the policy watcher
    assert.ok(await p.until(() => p.lines.some((l) => l.text && DIGEST_LINE.test(l.text))), JSON.stringify(p.lines));
    const dig = p.lines.find((l) => l.text && DIGEST_LINE.test(l.text));
    assert.ok(B(dig.text) <= 221, `${B(dig.text)} B`);
    assert.match(dig.text, /\(\+\d+ earlier policy steps not shown\)/, 'twelve steps do not fit one wake line: the count says how many were left out');
    assert.ok(p.lines.findIndex((l) => l === dig) >= p.lines.findIndex((l) => l.text && /exception E1,/.test(l.text)), 'it follows the wake it rides');
    const wakesBefore = p.lines.filter((l) => l.text).length;
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(p.lines.filter((l) => l.text).length, wakesBefore, 'nothing is published twice');
    const field = await D.receiptField(core, dataDir, RUN);
    assert.strictEqual(field.digests.length, 1);
    assert.strictEqual(field.digests[0].via, 'wake');
    assert.strictEqual(field.digests[0].lines.length + field.digests[0].dropped.count, 12, 'every step is shown or counted');
  } finally { await p.done(); }
  // The publisher is stopped first: at a quiet moment it would publish nothing of a new step on its own (the next test covers that).
  assert.strictEqual(await nextDigest(core, dataDir), null, 'nothing of those steps is left to show');
  steps.push(step({ task_id: 'later' }));
  const later = await nextDigest(core, dataDir);
  assert.strictEqual(later.lines.length, 1);
  assert.match(later.text, /later: handed to coder/);
});

test('a step after the last wake never starts a turn on its own: nothing is published for it, and it stays owed to the next asker, once', async () => {
  const dataDir = sandbox();
  const steps = [step({ task_id: 'first' })];
  const core = coreOf(steps);
  const p = await publisher(core, dataDir);
  const digests = () => p.lines.filter((l) => l.text && DIGEST_LINE.test(l.text));
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 }; // a turn end: an exception wake, and the digest rides it
    assert.ok(await p.until(() => digests().length === 1), JSON.stringify(p.lines));
    assert.match(digests()[0].text, /first: handed to coder/);
    const wakes = p.lines.filter((l) => l.text).length;
    // No worker is mid-turn and no wake follows: a trailing step (here a merge) is not published on its own at this quiet moment.
    steps.push(step({ task_id: 'last', step: 'integrate', row_ref: 'integration:i1' }));
    const polls = p.pub.stats().polls;
    assert.ok(await p.until(() => p.pub.stats().polls >= polls + 12));
    assert.strictEqual(p.lines.filter((l) => l.text).length, wakes, 'nothing is published for the routine step');
    assert.strictEqual(D.readDigests(dataDir, RUN).length, 1, 'and nothing is claimed: the step is still owed to the next wake or to a status read');
  } finally { await p.done(); }
  const r = await nextDigest(core, dataDir);
  assert.match(r.text, /integrate last/, 'the next asker shows it');
  assert.strictEqual(await nextDigest(core, dataDir), null, 'once');
});

test('an exception whose claim is already held is not published on the pipe; one the pipe published is claimed', async () => {
  const dataDir = sandbox();
  const core = coreOf([]);
  const policyWakes = require('../../src/run/policy-wakes.cjs');
  const probe = (await policyWakes.createPolicyWatcher({ core, runId: RUN, enabled: true }).poll({ policyTasks: [W], policyArmed: true }))[0];
  assert.strictEqual(probe.exception, 'E1');
  const uid = `${probe.worker_id}:${probe.key}`;
  assert.ok(D.claimException({ dataDir, runId: RUN, uid }), 'told already');
  const p = await publisher(core, dataDir);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 };
    const polls = p.pub.stats().polls;
    assert.ok(await p.until(() => p.pub.stats().polls >= polls + 4));
    assert.deepStrictEqual(p.lines.filter((l) => l.text && /exception E1/.test(l.text)), [], 'not published: the claim is held');
    assert.deepStrictEqual(p.pub.receipt().filter((r) => r.exception), [], 'and not in the interactive receipt');
  } finally { await p.done(); }
  // The pipe publishes it first: the claim is taken at that instant, and a second claim loses.
  const dir2 = sandbox();
  const core2 = coreOf([]);
  const q = await publisher(core2, dir2);
  try {
    core2.rows[0] = { ...core2.rows[0], turns: 1, seq: 2 };
    assert.ok(await q.until(() => q.lines.some((l) => l.text && /exception E1,/.test(l.text))));
    assert.ok(D.isClaimed({ dataDir: dir2, runId: RUN, uid }), 'claimed when published');
    assert.strictEqual(D.claimException({ dataDir: dir2, runId: RUN, uid }), false, 'so no other path delivers it too');
    const line = q.lines.find((l) => l.text && /exception E1,/.test(l.text));
    assert.match(line.text, /\(ref [0-9a-f]{8}\)$/, 'the claimed wake carries its short delivery ref');
  } finally { await q.done(); }
});

test('a claim that cannot be made delivers the wake: an exception is never lost for want of a file', async () => {
  const dataDir = sandbox();
  const core = coreOf([]);
  const real = D.claimException;
  D.claimException = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  const p = await publisher(core, dataDir);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 };
    assert.ok(await p.until(() => p.lines.some((l) => l.text && /exception E1,/.test(l.text))), JSON.stringify(p.lines));
  } finally { D.claimException = real; await p.done(); }
});

test('a publisher with no data dir behaves as before: no claim, no digest line', async () => {
  const core = coreOf([step()]);
  const p = await publisher(core, null);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 };
    assert.ok(await p.until(() => p.lines.some((l) => l.text && /exception E1,/.test(l.text))));
    const polls = p.pub.stats().polls;
    assert.ok(await p.until(() => p.pub.stats().polls >= polls + 3));
    assert.ok(!p.lines.some((l) => l.text && /policy steps since/.test(l.text)));
  } finally { await p.done(); }
});

// A worker death is delivered once too, under a plan: the key is worker, kind and life.
const w2 = (extra = {}) => ({ id: 'w2', run_id: RUN, state: 'running', turns: 3, seq: 1, pid: 4242, pid_created: 99, pid_alive: true, mid_turn: 0, ...extra });
const LIFE = D.lifeOf(4242, 99);

test('a death whose claim is already held is not published on the pipe', async () => {
  const dataDir = sandbox();
  const core = coreOf([]);
  core.rows.push(w2());
  assert.ok(D.claimException({ dataDir, runId: RUN, uid: D.deathUid('w2', 'death', LIFE) }), 'told already');
  const p = await publisher(core, dataDir);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 }; // arms the plan
    core.rows[1] = w2({ state: 'dead', seq: 2, exit_code: 1 });
    assert.ok(await p.until(() => p.lines.some((l) => l.text && /exception E1,/.test(l.text))));
    const polls = p.pub.stats().polls;
    assert.ok(await p.until(() => p.pub.stats().polls >= polls + 4));
    assert.deepStrictEqual(p.lines.filter((l) => l.text && /w2/.test(l.text) && !/finished turn/.test(l.text)), [], 'the death is not published');
  } finally { await p.done(); }
});

test('a death the pipe published is claimed, so no other path delivers it', async () => {
  const dataDir = sandbox();
  const core = coreOf([]);
  core.rows.push(w2());
  const p = await publisher(core, dataDir);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 };
    core.rows[1] = w2({ state: 'dead', seq: 2, exit_code: 1 });
    assert.ok(await p.until(() => p.lines.some((l) => l.text && /w2/.test(l.text) && !/finished turn/.test(l.text))), JSON.stringify(p.lines));
    const uid = D.deathUid('w2', 'death', LIFE);
    assert.ok(D.isClaimed({ dataDir, runId: RUN, uid }), 'claimed when published: the relaunch step reads it as told');
    assert.strictEqual(D.claimException({ dataDir, runId: RUN, uid }), false);
  } finally { await p.done(); }
});

test('a death is claimed on the pipe when the store shows a plan, with no turn end before it', async () => {
  const dataDir = sandbox();
  const core = coreOf([]);
  core.rows.push(w2());
  assert.ok(D.claimException({ dataDir, runId: RUN, uid: D.deathUid('w2', 'death', LIFE) }), 'told already');
  const p = await publisher(core, dataDir);
  try {
    core.rows[1] = w2({ state: 'dead', seq: 2, exit_code: 1 }); // only the death: nothing armed the plan but the store's own task
    const polls = p.pub.stats().polls;
    assert.ok(await p.until(() => p.pub.stats().polls >= polls + 5));
    assert.deepStrictEqual(p.lines.filter((l) => l.text && /w2/.test(l.text) && !/finished turn/.test(l.text)), [], 'the death is not published');
  } finally { await p.done(); }
});

test('the done wake reaches the orchestrator by the pipe, claimed, and a second claim loses', async () => {
  const dataDir = sandbox();
  const PLAN = { review: { worker: 'rv' }, integrate: 'on_hold' };
  const tasks = [
    { id: 'A', seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: 'R', state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] } },
    { id: 'R', seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', evaluated_at: 9, executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] } },
  ];
  const ints = [{ id: 'i1', seq: 20, run_id: RUN, state: 'evaluated', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef' }];
  const core = coreOf([]);
  core.task.list = async () => ({ tasks });
  core.integration.list = async () => ({ integrations: ints });
  const p = await publisher(core, dataDir);
  try {
    core.rows[0] = { ...core.rows[0], turns: 1, seq: 2 };
    assert.ok(await p.until(() => p.lines.some((l) => l.text && /^belay: implementation done: 1 work merged \(1 planned\)/.test(l.text))), JSON.stringify(p.lines));
    const d = wakeOf(RUN, doneOf({ runId: RUN, tasks, integrations: ints, steps: [] }));
    assert.ok(D.isClaimed({ dataDir, runId: RUN, uid: D.wakeUid(d) }), 'claimed when published');
    assert.strictEqual(D.claimException({ dataDir, runId: RUN, uid: D.wakeUid(d) }), false);
    assert.strictEqual(p.lines.filter((l) => l.text && /implementation done/.test(l.text)).length, 1, 'once');
  } finally { await p.done(); }
});

test('a plan in the store with a finished step and nothing to wake for publishes nothing', async () => {
  const dataDir = sandbox();
  const quietW = { ...W, state: 'assigned', results: null, policy: { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' } }; // planned and still being worked: no step due, no exception
  const core = coreOf([step({ task_id: 'only' })]);
  core.task.list = async () => ({ tasks: [quietW] });
  const p = await publisher(core, dataDir);
  try {
    const polls = p.pub.stats().polls;
    assert.ok(await p.until(() => p.pub.stats().polls >= polls + 12));
    assert.deepStrictEqual(p.lines.filter((l) => l.text), [], 'no wake, and no digest of its own');
    assert.deepStrictEqual(D.readDigests(dataDir, RUN), [], 'nothing claimed');
  } finally { await p.done(); }
});
