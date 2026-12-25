'use strict';
require('../helpers/tmp.cjs');
// status-facts.test.cjs — what a reader is told about why a task waits and what runs: build-gate.cjs is the plan executor's own gate (due() takes a
// build or an integrate step exactly when it answers null), gate-facts.cjs prints its answer, the owner's activity file names the running command, and
// failing-check.cjs names a failed command and the end of its output. Rows are synthetic: no store, no process but this one.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GF = require('../../src/run/gate-facts.cjs');
const RW = require('../../src/run/row-facts.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const ACT = require('../../src/core/activity.cjs');
const FC = require('../../src/core/failing-check.cjs');
const RF = require('../../src/run/policy-rounds.cjs');

const RUN = 'run1';
const PLAN = { build: { worker: 'b1' }, integrate: 'on_hold' };
let n = 0;
const task = (id, o = {}) => ({ id, run_id: RUN, state: 'open', seq: ++n, depends_on: [], lease: null, policy: PLAN, policy_rev: 1, acceptance: null, integration: null, review: null, ...o });
const snapOf = (tasks, o = {}) => ({ runId: RUN, run: { id: RUN, ended_at: null, paused_at: null }, now: 1e12, tasks, integrations: [], steps: [], failures: [], rounds: { caps: RF.capsOf({}) }, maxBuilds: 4, ...o });
const buildDue = (snap) => new Set(due(snap).filter((d) => d.step === 'build' && !d.capped).map((d) => d.task_id));

test('a task that waits on a dependency says which one, and a task nothing holds says so: the gate and due() agree on every row', () => {
  const a = task('a', { state: 'done', integration: { state: 'merged', id: 'i1', passed: true, checks_passed: true } });
  const open = task('open');
  const doneNotMerged = task('dnm', { state: 'done', integration: { state: 'not_merged' } });
  const rows = [
    a, open, doneNotMerged,
    task('free'), task('onA', { depends_on: ['a'] }), task('onOpen', { depends_on: ['open'] }), task('onDnm', { depends_on: ['dnm'] }),
    task('leased', { lease: { holder: 'other', expired: false } }), task('plain', { policy: null }),
  ];
  const snap = snapOf(rows);
  const b = GF.blockedBy(snap);
  const free = buildDue(snap);
  for (const id of ['free', 'onA', 'open']) assert.strictEqual(b.get(id).code, 'ready', `${id}: nothing holds it`);
  for (const id of ['free', 'onA', 'open']) assert.ok(free.has(id), `${id}: due() takes it`);
  assert.strictEqual(b.get('onOpen').code, 'dep_not_done');
  assert.match(b.get('onOpen').text, /waiting for task open to be done \(it is open\)/);
  assert.strictEqual(b.get('onDnm').code, 'dep_not_merged');
  assert.match(b.get('onDnm').text, /waiting for task dnm to merge/);
  assert.strictEqual(b.get('plain').code, 'no_plan');
  for (const id of ['onOpen', 'onDnm', 'plain', 'leased']) assert.ok(!free.has(id), `${id}: due() does not take it`);
  assert.ok(!b.has('leased'), 'a task a worker holds is started, so nothing holds it back');
});

test('a dependency merged with a failing check names the command and the end of its output, the progress lines stripped', () => {
  const a = task('a', { state: 'done', integration: { state: 'merged', id: 'i1', passed: false, checks_failed: true, checks_passed: false, checks_failing: ['node --test tests/x.test.cjs'] } });
  const b = task('b', { depends_on: ['a'] });
  const noise = Array.from({ length: 20 }, (_, i) => `Updating files: ${i * 5}% (${i}/100)`).join('\r');
  const row = { id: 'i1', run_id: RUN, state: 'evaluated', passed: false, checks: [{ argv: ['C:/Program Files/nodejs/node.exe', '--test', 'tests/x.test.cjs'], exit_code: 1, passed: false, detail: { stderr_tail: `${noise}\r\nnot ok 3 - the pin is stale\n  expected 4096 got 4200\n`, stdout_tail: '' } }] };
  const snap = snapOf([a, b], { integrations: [row] });
  assert.strictEqual(buildDue(snap).has('b'), false);
  const why = GF.blockedBy(snap).get('b');
  assert.strictEqual(why.code, 'dep_checks_failed');
  assert.match(why.text, /task a is merged but its checks failed on the merged head \(node\.exe --test tests\/x\.test\.cjs exit 1/);
  assert.match(why.failing[0].tail, /expected 4096 got 4200/);
  assert.ok(!/Updating files/.test(why.failing[0].tail), 'a progress line is not output');
});

test('no free slot, one merge at a time, a red branch and a missing review are each named', () => {
  const lease = { holder: 'other', expired: false };
  const busy = snapOf([task('w1', { lease }), task('w2'), task('w3', { depends_on: [] })], { maxBuilds: 1 });
  assert.strictEqual(GF.blockedBy(busy).get('w2').code, 'no_slot');
  assert.match(GF.blockedBy(busy).get('w2').text, /1 build in flight and 0 tasks ahead of it take the run's 1 build slots this pass/);
  const held = task('h', { state: 'done', review: { state: 'holds', review_id: 'r1' } });
  const review = { id: 'r1', run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['h'], results: { trigger: 'release' }, seq: 99 };
  const merging = snapOf([held, review], { integrations: [{ id: 'iM', run_id: RUN, state: 'merging', task_ids: ['x'] }] });
  assert.strictEqual(GF.blockedBy(merging).get('h').code, 'merge_busy');
  const free = snapOf([held, review]);
  assert.strictEqual(GF.blockedBy(free).get('h').code, 'ready');
  assert.deepStrictEqual(due(free).map((d) => d.step), ['integrate'], 'the same gate: due() takes the merge');
  assert.strictEqual(GF.blockedBy(snapOf([task('nr', { state: 'done' })])).get('nr').code, 'awaiting_review');
  assert.strictEqual(GF.blockedBy(snapOf([task('p'), task('q')], { run: { id: RUN, ended_at: null, paused_at: 5, paused_by: 'operator' } })).get('p').code, 'run_held');
});

test('an evaluation in progress and a merge in progress show what runs and for how long, from the owner\'s activity file while its pid lives', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-act-'));
  try {
    const x = task('ev', { state: 'released', handoff: { at: 1e12 - 130000, by: 'b1' } });
    const m = task('mg', { state: 'done', integration: { state: 'merging', id: 'iM', at: 1e12 - 70000, stale: false } });
    const snap = snapOf([x, m], { integrations: [{ id: 'iM', run_id: RUN, state: 'merging', task_ids: ['mg'], into_branch: 'belay/integrate/run1', written_at: 1e12 - 70000, owner_pid: process.pid }] });
    const none = ACT.read(dir, 1e12);
    assert.deepStrictEqual(none.items, [], 'no file is nothing running');
    assert.match(RW.evaluationOf(x, snap, none).text, /released 2m10s ago, no evaluation result yet; no check recorded as running/);
    let end;
    ACT.within({ dir, task_ids: ['ev'] }, () => { end = ACT.begin(['node', '--test', 'tests/a.test.cjs'], dir); });
    ACT.within({ dir, task_ids: ['mg'], integration_id: 'iM' }, () => { ACT.begin(['npm', 'test'], dir, 7777); });
    const act = ACT.read(dir, Date.now());
    assert.strictEqual(act.owner_pid, process.pid);
    assert.strictEqual(act.items.find((i) => i.command === 'npm test').timeout_ms, 7777, 'a recorded check reads back with the time it is allowed (the stall check bounds it by that)');
    assert.match(RW.evaluationOf(x, snap, act).text, /node --test tests\/a\.test\.cjs was running for \ds \(owner last seen \ds ago\)/);
    assert.match(RW.mergingOf(m, snap, act).text, /merge row written .*; npm test was running for \ds \(owner last seen \ds ago\)/);
    assert.deepStrictEqual([ACT.read(dir, Date.now() + 60000).items.length, ACT.read(dir, Date.now() + 60000).stale], [0, true], 'a file nobody has stamped for 10 s names nothing');
    const now = RW.belayNow({ ...snap, now: Date.now() }, act, new Map());
    assert.strictEqual(now.idle, false);
    assert.match(now.line, /evaluating task ev \(node --test tests\/a\.test\.cjs for \ds, owner last seen \ds ago\)/);
    assert.match(now.line, /merging mg into belay\/integrate\/run1 \(merge row written .*, owner pid alive\), npm test for \ds \(owner last seen \ds ago\)/);
    end();
    assert.strictEqual(ACT.read(dir, Date.now()).items.length, 1, 'a finished command is no longer running');
    const dead = JSON.parse(fs.readFileSync(path.join(dir, ACT.FILE), 'utf8')); dead.owner_pid = 2147483000; fs.writeFileSync(path.join(dir, ACT.FILE), JSON.stringify(dead));
    const stale = ACT.read(dir, Date.now());
    assert.deepStrictEqual([stale.items.length, stale.stale], [0, true], 'a dead owner\'s file says nothing runs (liveness is derived)');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('work whose acceptance was amended says it is not checked, and while the new check runs or waits, that it is being checked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-act-'));
  try {
    const x = task('am', { state: 'released', handoff: { at: 5, by: 'b1' }, results: { evaluated_at: 6, passed: false, stale: 'acceptance amended' } });
    const snap = snapOf([x]);
    const row = () => { const act = ACT.read(dir); return RW.annotate([{ id: 'am' }], snap, act, GF.blockedBy(snap, { act }))[0]; };
    assert.deepStrictEqual([row().blocked_by.code, row().evaluating], ['not_checked', undefined]);
    const end = ACT.evaluating(dir, 'am');
    assert.deepStrictEqual([row().blocked_by, row().evaluating.state], [undefined, 'checking_again']);
    end();
    assert.strictEqual(row().blocked_by.code, 'not_checked');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a step and a merge older than any check budget are not "not proven running" while a check of theirs is recorded as running', () => {
  const old = 1e12 - 45 * 60000;
  const snap = snapOf([task('mg', { state: 'done' })], {
    integrations: [{ id: 'iM', run_id: RUN, state: 'merging', task_ids: ['mg'], into_branch: 'belay/integrate/run1', written_at: old, owner_pid: process.pid }],
    steps: [{ seq: 2, run_id: RUN, step: 'integrate', task_id: 'mg', outcome: 'started', claimant_pid: process.pid, at: old }],
  });
  const item = { kind: 'integration_check', task_ids: ['mg'], integration_id: 'iM', command: 'npm test', ms: 5 * 60000, last_seen_ms: 1000 };
  const live = RW.belayNow(snap, { items: [item] }, new Map());
  assert.ok(!/not proven running/.test(live.line) && live.steps.every((s) => !s.unproven), live.line);
  const none = RW.belayNow(snap, { items: [] }, new Map());
  assert.ok(/not proven running/.test(none.line) && none.steps.every((s) => s.unproven), none.line);
});

test('a hand-back whose evaluation ended with no result says so, not "evaluating"', () => {
  const x = task('ev', { state: 'released', handoff: { at: 1000, by: 'b1' } });
  const snap = snapOf([x], { failures: [{ task_id: 'ev', written_at: 2000 }] });
  const e = RW.evaluationOf(x, snap, { items: [] });
  assert.strictEqual(e.state, 'ended_without_result');
  assert.strictEqual(RW.belayNow(snap, { items: [] }, new Map()).idle, true);
});

test('failing-check: the whole command shortened in the middle, carriage-return progress dropped, the end of stderr kept', () => {
  const long = ['npm', 'test', '--', ...Array.from({ length: 30 }, (_, i) => `tests/dir/file-${i}.test.cjs`)];
  const line = FC.commandLine(long, 100);
  assert.ok(line.length <= 100 && line.startsWith('npm test -- tests/dir/file-0') && line.endsWith('file-29.test.cjs') && line.includes(' ... '), line);
  const raw = `${'Updating files:  50% (10/20)\r'.repeat(300)}Updating files: 100% (20/20), done.\nerror: unable to create file a/b: Filename too long\nfatal: cannot checkout`;
  const out = FC.stderrFor(raw, 200);
  assert.ok(/Filename too long/.test(out) && /fatal: cannot checkout/.test(out) && !/Updating files/.test(out), out);
  assert.strictEqual(FC.tailOf('a\rb\rc', 50), 'c', 'a line a terminal overwrites is its last segment');
  const f = FC.describe({ kind: 'command', argv: ['node', 'x.js'], exit_code: 2, passed: false, detail: { stderr_tail: 'Error: boom\n    at x.js:1', stdout_tail: 'ok so far' } });
  assert.deepStrictEqual([f.command, f.exit_code], ['node x.js', 2]);
  assert.match(f.tail, /stderr: Error: boom/);
  assert.match(FC.oneLine(f), /^node x\.js exit 2 \(stderr: Error: boom \| .*x\.js:1/);
});
