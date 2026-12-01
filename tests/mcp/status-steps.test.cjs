'use strict';
require('../helpers/tmp.cjs');
// status-steps.test.cjs — `status { steps_since }` lists the run's policy steps after a seq as a read: nothing claimed, nothing written, the answer held
// to the digest's cap, and a status call without the option answers as it did. The wake line's pointer names this option.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const V = require('../../src/mcp/views.cjs');
const T = require('../../src/mcp/tools.cjs');
const D = require('../../src/run/run-digest.cjs');
const { cleanup } = require('../core/helpers.cjs');

const RUN = 'r1';
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const step = (seq, over = {}) => ({ seq, run_id: RUN, step: 'fix', task_id: `t${seq}`, outcome: 'done', row_ref: null, error: null, worker_id: 'bld-1', ...over });

// A core that answers the reads the option makes and records every call it was asked.
function rig(rows) {
  const calls = [];
  const call = async (method, args) => {
    calls.push(method);
    if (method === 'policy.list') {
      const after = rows.filter((r) => r.seq > (args.since_seq || 0)).slice(0, args.limit || 500);
      return { rows: after, last_seq: after.length ? after[after.length - 1].seq : (args.since_seq || 0) };
    }
    throw Object.assign(new Error('E_NOT_FOUND'), { code: 'E_NOT_FOUND' });
  };
  return { call, calls };
}
const answerOf = () => ({ verdict: 'alive', workers: [] });
// views.viewed(name, args, run, facts): `run` is the core's status call; it must never be given steps_since.
const asked = [];
const runStatus = async (a) => { asked.push(a); return answerOf(); };

test('steps_since lists the steps after that seq, one digest line each, and says where it ended', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-sst-'));
  try {
    const { call } = rig([step(1), step(2, { outcome: 'exception', error: 'E_BOOM something failed' }), step(3), step(4, { outcome: 'started' })]);
    const all = await V.viewed('status', { steps_since: 0 }, runStatus, { call, dataDir: base.split(path.sep).join('/'), runId: RUN });
    assert.deepStrictEqual(Object.keys(all.steps), ['since_seq', 'last_seq', 'total', 'not_shown', 'lines', 'unfinished']);
    assert.strictEqual(all.steps.total, 4);
    assert.strictEqual(all.steps.last_seq, 4, 'the page goes through the step still running');
    assert.strictEqual(all.steps.not_shown, 0);
    assert.deepStrictEqual(all.steps.unfinished, [4], 'and names it');
    assert.strictEqual(all.steps.lines[0], '#1 fix t1: handed to bld-1', 'a finished step carries what it came to, as a digest line does');
    assert.match(all.steps.lines[1], /^#2 fix t2 exception.*E_BOOM/);
    assert.strictEqual(all.steps.lines.length, 3, 'a step still running is not shown');
    const later = await V.viewed('status', { steps_since: 2 }, runStatus, { call, dataDir: base.split(path.sep).join('/'), runId: RUN });
    assert.deepStrictEqual(later.steps.lines.map((l) => l.split(' ')[0]), ['#3']);
    assert.deepStrictEqual(later.steps.unfinished, [4]);
    assert.strictEqual(later.steps.since_seq, 2);
    const none = await V.viewed('status', { steps_since: 9 }, runStatus, { call, dataDir: base.split(path.sep).join('/'), runId: RUN });
    assert.deepStrictEqual(none.steps, { since_seq: 9, last_seq: 9, total: 0, not_shown: 0, lines: [], unfinished: [] });
    assert.ok(asked.every((a) => !('steps_since' in a)), 'the core is not given the option');
  } finally { cleanup(base); }
});

test('more steps than fit are paged forward: every step is seen once, in order, none lost', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-sst-'));
  try {
    const rows = Array.from({ length: 2062 }, (_, i) => step(i + 1)); // past one page of policy.list too
    const { call } = rig(rows);
    const facts = { call, dataDir: base.split(path.sep).join('/'), runId: RUN };
    const seen = []; let since = 0; let pages = 0;
    for (;;) {
      const s = (await V.viewed('status', { steps_since: since }, runStatus, facts)).steps;
      pages += 1;
      assert.ok(bytes(s.lines.join('\n')) <= D.CAP_BYTES, `${bytes(s.lines.join('\n'))} bytes`);
      assert.strictEqual(s.since_seq, since);
      assert.strictEqual(s.not_shown, s.total - s.lines.length);
      for (const l of s.lines) seen.push(Number(/^#(\d+) /.exec(l)[1]));
      if (s.not_shown === 0) break;
      assert.ok(s.lines.length > 0 && s.last_seq > since, 'every page moves forward');
      assert.strictEqual(s.last_seq, seen[seen.length - 1], 'last_seq is the last line shown');
      since = s.last_seq;
      assert.ok(pages < 500);
    }
    assert.deepStrictEqual(seen, rows.map((r) => r.seq), 'each step once, in order');
  } finally { cleanup(base); }
});

const finishedSteps = (from, n) => Array.from({ length: n }, (_, i) => step(from + i));
const seqsOf = (s) => s.lines.map((l) => Number(/^#(\d+) /.exec(l)[1]));
const factsOf = (call) => ({ call, dataDir: null, runId: RUN });

test('a skip that can never reopen, a busy-worker wait and an abandoned claim do not block the steps after them', async () => {
  const final = step(1, { outcome: 'skipped', error: 'E_NOT_NOW: the tree of t1 is not clear (x); the claim is reopened and the step retaken once it is', final: true });
  const busy = step(2, { step: 'build', outcome: 'skipped', error: `E_NOT_NOW: waiting for builder bld-1, busy with task t9, waiting since ${Date.now() - 120000}; the claim is reopened and the step retaken once it is free` });
  const lost = step(3, { outcome: 'started' });
  const { call } = rig([final, busy, lost, ...finishedSteps(4, 30)]);
  const s = (await V.viewed('status', { steps_since: 0 }, runStatus, factsOf(call))).steps;
  assert.deepStrictEqual(seqsOf(s), [2, ...Array.from({ length: 30 }, (_, i) => i + 4)], 'the wait is a line, every finished step after the three is reached');
  assert.match(s.lines[0], /^#2 build .*: waiting for builder bld-1, busy with t9/);
  assert.strictEqual(s.last_seq, 33);
  assert.strictEqual(s.not_shown, 0);
  assert.deepStrictEqual(s.unfinished, [1, 2, 3], 'the passed steps are named, the shown wait too');
});

test('paging terminates over many unfinished steps, and the names are capped with a count', async () => {
  const rows = [...Array.from({ length: 25 }, (_, i) => step(i + 1, { outcome: 'started' })), step(26)];
  const { call } = rig(rows);
  const s = (await V.viewed('status', { steps_since: 0 }, runStatus, factsOf(call))).steps;
  assert.deepStrictEqual([s.lines.length, s.last_seq, s.not_shown], [1, 26, 0]);
  assert.strictEqual(s.unfinished.length, 20);
  assert.strictEqual(s.unfinished_more, 5);
});

test('a step that finishes after the page passed it is found by reading from before its seq, and was named', async () => {
  const rows = [step(1), step(2, { outcome: 'started' }), step(3)];
  const { call } = rig(rows);
  const first = (await V.viewed('status', { steps_since: 0 }, runStatus, factsOf(call))).steps;
  assert.deepStrictEqual([seqsOf(first), first.last_seq, first.not_shown, first.unfinished], [[1, 3], 3, 0, [2]]);
  rows[1] = step(2, { outcome: 'done', worker_id: 'bld-2' }); // finished in place under its seq
  const paging = (await V.viewed('status', { steps_since: first.last_seq }, runStatus, factsOf(call))).steps;
  assert.deepStrictEqual(paging.lines, [], 'paging forward does not show it again');
  const again = (await V.viewed('status', { steps_since: first.unfinished[0] - 1 }, runStatus, factsOf(call))).steps;
  assert.deepStrictEqual(again.lines, ['#2 fix t2: handed to bld-2', '#3 fix t3: handed to bld-1']);
  assert.deepStrictEqual(again.unfinished, []);
});

test('view debug honours steps_since, as it honours deep and done_full', async () => {
  const { call } = rig([step(1), step(2)]);
  const out = await V.viewed('status', { steps_since: 0, view: 'debug' }, runStatus, { call, dataDir: null, runId: RUN });
  assert.strictEqual(out.steps.lines.length, 2);
  assert.strictEqual(out.verdict, 'alive');
  await assert.rejects(() => V.viewed('status', { steps_since: 0 }, runStatus, { dataDir: null, runId: RUN }), (e) => e.code === 'E_ARGS' && /steps_since/.test(e.message), 'never answered without the steps');
});

test('it writes nothing and claims nothing: only reads are asked of the core and the data directory stays empty', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-sst-'));
  try {
    const { call, calls } = rig([step(1), step(2)]);
    await V.viewed('status', { steps_since: 0 }, runStatus, { call, dataDir: base.split(path.sep).join('/'), runId: RUN });
    assert.ok(calls.length > 0 && calls.every((m) => /^(policy\.list|task\.get|integration\.get)$/.test(m)), calls.join(','));
    assert.deepStrictEqual(fs.readdirSync(base), [], 'no digest claim, no marker, no run-wait directory');
    const again = await V.viewed('status', { steps_since: 0 }, runStatus, { call, dataDir: base.split(path.sep).join('/'), runId: RUN });
    assert.strictEqual(again.steps.lines.length, 2, 'a second read shows the same steps: nothing was taken');
    // and a wake's digest still has them, because the read took none
    const rec = D.claimDigest({ dataDir: base.split(path.sep).join('/'), runId: RUN, rows: [step(1), step(2)] });
    assert.strictEqual(rec.lines.length, 2);
  } finally { cleanup(base); }
});

test('without steps_since the answer is exactly what it was, and a bad value is refused by name', async () => {
  const { call, calls } = rig([step(1)]);
  asked.length = 0;
  const plain = await V.viewed('status', {}, runStatus, { call, dataDir: null, runId: RUN });
  assert.deepStrictEqual(plain, V.VIEWED.status(answerOf(), { call, dataDir: null, runId: RUN }, {}));
  assert.ok(!('steps' in plain));
  assert.deepStrictEqual(calls, [], 'no step was read');
  for (const bad of [-1, 1.5, '3', null]) {
    await assert.rejects(() => V.viewed('status', { steps_since: bad }, runStatus, { call, dataDir: null, runId: RUN }), (e) => e.code === 'E_ARGS' && /steps_since/.test(e.message), String(bad));
  }
});

test('the tool lists the option, and the wake pointer names it instead of worker_wait and fits the room a pointer is given', async () => {
  const status = T.toolsFor('orchestrator').find((t) => t.name === 'status');
  assert.strictEqual(status.inputSchema.properties.steps_since.type, 'integer');
  assert.deepStrictEqual(status.inputSchema.required || [], []);
  assert.deepStrictEqual(Object.keys(status.inputSchema.properties).sort(), ['deep', 'done_full', 'steps_since']);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-sst-'));
  try {
    const dataDir = base.split(path.sep).join('/');
    const mk = (n) => ({ policy: { list: async () => ({ rows: Array.from({ length: n }, (_, i) => step(i + 1)) }) } });
    for (const n of [1, 9, 1500]) {
      const p = await D.foldDigest({ core: mk(n), dataDir, runId: RUN, cap: D.FOLD_MIN_CAP - 1 });
      assert.match(p.text, /^ \| \+\d+ steps?: status steps_since$/);
      assert.ok(!p.text.includes('worker_wait'));
      assert.ok(bytes(p.text) <= D.FOLD_MIN_CAP - 1, `${bytes(p.text)} bytes for ${n}`);
    }
    assert.deepStrictEqual(fs.readdirSync(base), [], 'a pointer claims nothing');
  } finally { cleanup(base); }
});
