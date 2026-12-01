'use strict';
require('../helpers/tmp.cjs');
// digest-claims.test.cjs — ADR 0074 decisions 2 to 4: the digest of belay's own policy steps is a claim, so every step is in exactly one
// digest (shown or counted) whoever asks and in whatever order; the digest is capped at 2 KB with the drop counted; a worker's life is in the
// delivery key; one rule says whether the run is planned. No timers: the order of events is the test's.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPlanned } = require('../../src/run/planned.cjs');
const D = require('../../src/run/run-digest.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');

const RUN = 'r1';
const B = (s) => Buffer.byteLength(s, 'utf8');
let seqN = 900;
const step = (over = {}) => ({ seq: ++seqN, run_id: RUN, trigger_table: 'task', trigger_id: 'W', trigger_seq: 5, step: 'fix', task_id: 'W', outcome: 'done', row_ref: `task:fix${seqN}`, error: null, worker_id: 'coder', ...over });
const failed = (over = {}) => step({ outcome: 'exception', row_ref: null, error: 'E_ARGS: boom', ...over });
const dirOf = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-digest-claims-')).split(path.sep).join('/');
function fakeCore(steps) {
  const calls = [];
  return {
    steps, calls,
    task: { list: async () => ({ tasks: [] }) },
    integration: { list: async () => ({ integrations: [] }) },
    policy: { list: async (a = {}) => { calls.push(a); return { rows: steps.filter((s) => s.seq > (a.since_seq || 0)).slice(0, a.limit || 500).map((s) => ({ ...s })), last_seq: steps.length }; } },
    memory: { events: async () => ({ events: [] }) },
  };
}
// What a digest asker does: read the steps no digest has taken and claim them.
const ask = async (core, dir, over = {}) => D.claimDigest({ dataDir: dir, runId: RUN, rows: await D.listFresh(core, dir, RUN), ...over });

test('a second death of a relaunched worker at the same turn count is a second delivery: the life is in the key', () => {
  const row = (pid, created) => ({ id: 'w1', run_id: RUN, state: 'dead', turns: 3, seq: 9, pid, pid_created: created });
  const ev = (pid, created) => diffWorkers({ prev: { w1: { turns: 3, state: 'running' } }, rows: [row(pid, created)], runId: RUN, nowMs: 0, graceMs: 0, sinceAt: 0 }).events.find((e) => e.event === 'death');
  assert.strictEqual(D.wakeUid(ev(11, 5)), D.deathUid('w1', 'death', D.lifeOf(11, 5)));
  assert.notStrictEqual(D.wakeUid(ev(11, 5)), D.wakeUid(ev(12, 6)));
  const dir = dirOf();
  assert.ok(D.claimException({ dataDir: dir, runId: RUN, uid: D.wakeUid(ev(11, 5)) }));
  assert.strictEqual(D.claimException({ dataDir: dir, runId: RUN, uid: D.wakeUid(ev(11, 5)) }), false, 'each life once');
  assert.ok(D.claimException({ dataDir: dir, runId: RUN, uid: D.wakeUid(ev(12, 6)) }), 'the same turn, another life');
});

test('one rule says whether the run is planned, from the store, and a yes is kept', async () => {
  const tasks = [];
  const runRow = { policy_default: null };
  const core = { run: { get: async () => ({ run: runRow }) }, task: { list: async () => ({ tasks }) } };
  const p = createPlanned({ core, runId: RUN });
  assert.strictEqual(await p.check(), false);
  assert.strictEqual(p.value(), false);
  tasks.push({ id: 'T', run_id: RUN, policy: { fix: 'builder' } }); // a planned task_create
  assert.strictEqual(await p.check(), true);
  tasks.length = 0;
  assert.strictEqual(await p.check(), true, 'kept');
  const viaDefault = createPlanned({ core: { run: { get: async () => ({ run: { policy_default: '{"fix":"builder"}' } }) }, task: { list: async () => ({ tasks: [] }) } }, runId: RUN });
  assert.strictEqual(await viaDefault.check(), true);
  const other = createPlanned({ core: { task: { list: async () => ({ tasks: [{ id: 'X', run_id: 'other', policy: {} }] }) } }, runId: RUN });
  assert.strictEqual(await other.check(), false, 'another run\'s plan is not this run\'s');
});

test('2,001 steps: every one is shown or counted, the last page included', async () => {
  const dir = dirOf();
  const all = Array.from({ length: 2001 }, (_, i) => ({ seq: i + 1, run_id: RUN, step: 'fix', task_id: 'T', outcome: 'done', row_ref: null, error: null, worker_id: null }));
  const core = fakeCore(all);
  await ask(core, dir);
  const seen = new Set(); let dropped = 0;
  for (const d of D.readDigests(dir, RUN)) { for (const l of d.lines) seen.add(l.step_seq); dropped += d.dropped.count; }
  assert.strictEqual(seen.size + dropped, 2001);
  assert.ok(seen.has(2001), 'the newest is shown');
  assert.deepStrictEqual(core.calls.filter((a) => a.run_id === RUN && a.limit === 2000).map((a) => [a.run_id, a.since_seq, a.limit]), [[RUN, 0, 2000], [RUN, 2000, 2000]], 'two pages, the second after the first\'s last seq');
});

test('the digest is capped at 2 KB: the oldest lines go first and the count says how many', async () => {
  const dir = dirOf();
  const core = fakeCore(Array.from({ length: 80 }, (_, i) => step({ task_id: `task-${i}`, row_ref: `task:task-${i}-fix1` })));
  const r = await ask(core, dir);
  assert.ok(B(r.text) <= 2048, `${B(r.text)} B`);
  assert.ok(r.dropped.count > 0 && r.lines.length + r.dropped.count === 80, JSON.stringify({ s: r.lines.length, d: r.dropped.count }));
  assert.match(r.text, new RegExp(`^\\(\\+${r.dropped.count} earlier policy steps not shown\\)\\n`));
  assert.ok(r.text.includes('task-79') && !r.text.includes('task-0 '), 'the newest are kept');
  const rec = D.readDigests(dir, RUN);
  assert.strictEqual(rec.length, 1);
  assert.strictEqual(rec[0].dropped.count, r.dropped.count, 'the receipt counts what the cap left out');
  assert.strictEqual(await ask(core, dir), null, 'the dropped steps are counted, not carried over');
});

test('every step is in exactly one digest across consecutive askers, and the receipt field says so', async () => {
  const dir = dirOf();
  const core = fakeCore([step(), step()]);
  await ask(core, dir);
  core.steps.push(step(), failed({ task_id: 'X' }));
  await ask(core, dir);
  core.steps.push(step());
  await ask(core, dir);
  assert.strictEqual(await ask(core, dir), null);
  const field = await D.receiptField(core, dir, RUN);
  const seen = new Map();
  for (const d of field.digests) for (const l of d.lines) seen.set(l.step_seq, (seen.get(l.step_seq) || 0) + 1);
  assert.deepStrictEqual([...seen.keys()].sort((a, b) => a - b), core.steps.map((s) => s.seq).sort((a, b) => a - b), 'none lost');
  assert.ok([...seen.values()].every((n) => n === 1), 'none twice');
  assert.deepStrictEqual(field.digests.map((d) => d.n), [1, 2, 3]);
  assert.ok(field.digests.every((d) => d.dropped.count === 0 && d.lines.every((l) => Number.isInteger(l.step_seq))));
  assert.deepStrictEqual(await D.receiptField(fakeCore([]), dirOf(), RUN), {}, 'a run with no plan has no digests field');
});

test('a step still started is not in a digest yet, and the digest that follows its finish has it', async () => {
  const dir = dirOf();
  const core = fakeCore([step({ task_id: 'A' }), step({ task_id: 'B', outcome: 'started', row_ref: null })]);
  const first = await ask(core, dir);
  assert.strictEqual(first.lines.length, 1, 'a step still started is not in a digest yet');
  assert.strictEqual(await ask(core, dir), null, 'the same step is not shown again');
  core.steps[1].outcome = 'done'; core.steps[1].row_ref = 'task:rB';
  const third = await ask(core, dir);
  assert.match(third.text, /B: handed to coder -> task:rB/, 'a step that finished late is in the next digest');
});

test('two askers for one digest: the claim that loses the number builds again from what is left', () => {
  const dir = dirOf();
  const rows = [step(), step(), step()];
  let rival = null;
  const mine = D.claimDigest({
    dataDir: dir, runId: RUN, rows, via: 'wake',
    hooks: { beforeCreate: (rec) => { if (!rival) rival = D.claimDigest({ dataDir: dir, runId: RUN, rows: rows.slice(0, 2), via: 'wake' }); return rec; } },
  });
  assert.deepStrictEqual(rival.lines.map((l) => l.step_seq), [rows[0].seq, rows[1].seq]);
  assert.deepStrictEqual(mine.lines.map((l) => l.step_seq), [rows[2].seq], 'only the step the rival did not take');
  assert.deepStrictEqual([rival.n, mine.n], [1, 2]);
  assert.strictEqual(D.claimDigest({ dataDir: dir, runId: RUN, rows }), null);
});

test('a skip the executor reopens is not in a digest; the retake that finishes the same seq is', () => {
  const dir = dirOf();
  const skipped = step({ outcome: 'skipped', row_ref: null, error: 'E_NOT_NOW: the plan moved from rev 1 to rev 2 after the claim' });
  assert.strictEqual(D.claimDigest({ dataDir: dir, runId: RUN, rows: [skipped] }), null, 'a reopenable skip is not a finished step');
  const retaken = { ...skipped, outcome: 'done', row_ref: 'task:F', error: null };
  assert.deepStrictEqual(D.claimDigest({ dataDir: dir, runId: RUN, rows: [retaken] }).lines.map((l) => l.step_seq), [skipped.seq]);
});

test('a digest that cannot be created claims nothing and names the failure; the steps stay for the next asker', async () => {
  const dir = dirOf();
  const core = fakeCore([failed({ task_id: 'W' })]);
  const rows = await D.listFresh(core, dir, RUN);
  assert.throws(() => D.claimDigest({ dataDir: dir, runId: RUN, rows, hooks: { beforeCreate: () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); } } }), (e) => e.code === 'EIO');
  assert.strictEqual(D.readDigests(dir, RUN).length, 0);
  assert.strictEqual((await ask(core, dir)).lines.length, 1, 'the next asker has it');
});

test('a released digest gives its steps back to the next asker, and its exception markers are removed', async () => {
  const dir = dirOf();
  const core = fakeCore([step({ task_id: 'A' })]);
  const rec = await ask(core, dir);
  assert.ok(D.claimException({ dataDir: dir, runId: RUN, uid: 'x:1' }));
  D.release({ dataDir: dir, runId: RUN, digestN: rec.n, uids: ['x:1'] });
  assert.strictEqual(D.isClaimed({ dataDir: dir, runId: RUN, uid: 'x:1' }), false);
  assert.deepStrictEqual((await ask(core, dir)).lines.map((l) => l.step_seq), [rec.lines[0].step_seq]);
});

test('the interactive digest line is short: step, task and outcome, no row or error text', () => {
  const rows = [step({ task_id: 'A' }), failed({ task_id: 'B' })];
  const b = D.build(rows, 221, { head: 'belay: policy steps since the last wake: ', sep: '; ', short: true });
  assert.ok(!/->|E_ARGS|task:fix/.test(b.text), b.text);
  assert.match(b.text, /#\d+ fix A done; #\d+ fix B exception$/);
});

test('the receipt field asks for this run\'s steps by name', async () => {
  const core = fakeCore([step()]);
  await D.receiptField(core, dirOf(), RUN);
  assert.strictEqual(core.calls.find((a) => a.limit === 1).run_id, RUN);
});
