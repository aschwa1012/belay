'use strict';
// findings-whole.test.cjs -- the findings a fix or a follow-up quotes from a review: blocking ones first, each one whole, and when
// some do not fit, how the worker reads them. Real core, a sandbox store, never this checkout.

require('../helpers/tmp.cjs');
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
const { quoteFindings } = core('finding-quote.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const long = (tag, n, severity) => ({ severity, note: `${tag} ${'x'.repeat(n)} end-${tag}` });

let dir, orch, k = 0;
const workers = [];
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: dir });
});
after(async () => {
  for (const c of workers) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

async function handBack(taskId, result) {
  const id = `w-${++k}`;
  await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
  const w = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
  workers.push(w);
  const a = await orch.task.assign({ task_id: taskId, worker_id: id });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  return orch.task.evaluate({ task_id: taskId, worktree: dir });
}
// Work that is done, and one review of it for each list of findings.
async function reviewed(verdict, ...lists) {
  const w = await orch.task.create({ spec: 'the work', acceptance: PASS });
  assert.strictEqual((await handBack(w.id, { branch: 'b' })).state, 'done');
  const reviews = [];
  for (const findings of lists) reviews.push(await orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } }));
  for (let i = 0; i < lists.length; i++) await handBack(reviews[i].id, { verdict, summary: 's', findings: lists[i] });
  return reviews.map((r) => r.id);
}

test('a blocking finding written after 2,000 bytes of others reaches the fix, first and whole', async () => {
  const [r] = await reviewed('refuted', [long('minor', 2300, 'should-fix'), long('major', 900, 'blocking')]);
  const { spec } = await orch.task.fixFromReview({ review_id: r });
  assert.ok(spec.includes('end-major'), 'the blocking finding is whole');
  assert.ok(spec.includes('end-minor'), 'one review\'s findings fit, so none is left out');
  assert.ok(spec.indexOf('end-major') < spec.indexOf('end-minor'), 'blocking first');
});

test('two reviews over the cap: every finding is whole or counted, and the line names the review that holds the rest', async () => {
  const [a, b] = await reviewed('refuted', [long('a1', 1800, 'should-fix'), long('a2', 1500, 'blocking')], [long('b1', 1700, 'blocking'), long('b2', 1500, 'blocking')]);
  const { spec } = await orch.task.fixFromReview({ review_id: a });
  for (const [tag, shown] of [['a1', false], ['a2', true], ['b1', true], ['b2', false]]) {
    assert.deepStrictEqual([spec.includes(`${tag} x`), spec.includes(`end-${tag}`)], [shown, shown], tag);
  }
  assert.ok(spec.includes(`1 more finding not quoted here: call task_list with task_ids ["${a}"]`), spec.slice(-900));
  assert.ok(spec.includes(`1 more finding (1 blocking) not quoted here: call task_list with task_ids ["${b}"]`), spec.slice(-900));
});

test('a follow-up quotes its reviews\' findings by the same rule', async () => {
  const [a, b] = await reviewed('holds', [long('a1', 2500, 'should-fix')], [long('b1', 2500, 'should-fix')]);
  const { spec } = await orch.task.fixFromReview({ review_id: a, follow_up: true });
  assert.ok(spec.includes('end-a1') && !spec.includes('b1 x'), 'one whole, the other left out whole');
  assert.ok(spec.includes(`task_ids ["${b}"]`));
});

test('a finding longer than the cap on its own is cut between characters and marked; with no blocking finding the order is the reviewer\'s', () => {
  const say = (f) => f.note;
  for (const pad of ['', 'p', 'pp', 'ppp']) { // the cap falls on each byte of a four-byte character
    const [text] = quoteFindings([{ review_id: 'r', findings: [{ severity: 'blocking', note: `${pad}${'\u{1F9D7}'.repeat(100)}` }, { note: 'next' }] }], say, 120);
    const [first, last] = text.split('\n');
    assert.match(first, /^- p*(\u{1F9D7})+ \.\.\. \(cut short\)$/u);
    assert.ok(Buffer.byteLength(first) <= 120, first);
    assert.match(last, /^1 more finding .*task_ids \["r"\]/);
  }
  assert.strictEqual(quoteFindings([{ review_id: 'r', findings: [{ severity: 'note', note: 'one' }, { severity: 'should-fix', note: 'two' }] }], say)[0], '- one\n- two');
});
