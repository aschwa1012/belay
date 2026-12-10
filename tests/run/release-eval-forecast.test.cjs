'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// release-eval-forecast.test.cjs — the conflict forecast on the release wake. It is started when a hand-back is first watched and never
// awaited: a wake is written at once whatever git is doing, carries the forecast only if it has settled, and runs once per hand-back.
// A passed hand-back's conflict is one short clause inside WAKE_TEXT_MAX, made of whole file names. Fake task lists and a fake
// forecaster: no git, no sleeps. (The forecast itself is tested in tests/core/conflict-forecast.test.cjs.)

const test = require('node:test');
const assert = require('node:assert');

const RE = require('../../src/run/release-eval.cjs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { wakeText } = require('../../src/run/wake.cjs');

const wt = (id) => ({ repo: '/nowhere', branch: `belay/${id}` });
const released = (id, by = 'w1') => ({ id, run_id: 'r', state: 'released', handoff: { by, at: 10 }, worktree: wt(id), results: null });
const done = (id, by = 'w1') => ({ ...released(id, by), state: 'done', results: { trigger: 'release', evaluated_at: 20, passed: true, executable: true, checks: [] } });
const failed = (id) => ({ ...done(id), state: 'open', results: { trigger: 'release', evaluated_at: 20, passed: false, executable: true, checks: [{ kind: 'command', argv: ['npm', 'test'], exit_code: 1, passed: false }] } });
const turnEnd = (worker_id = 'w1') => ({ worker_id, event: 'turn_end', turn: 1, seq: 1 });
const settle = () => new Promise((r) => setImmediate(r));
const BASE = 'belay: worker w1\'s hand-back: task t1 evaluated at release: passed, done.';

// One session: the tasks the store lists now, the forecaster, and polls that share `seen`.
function session(tasks, forecaster) {
  const s = { tasks }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  return { s, seen, poll: (events = [turnEnd()]) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster }) };
}
// Watch the hand-back, let its forecast settle, then land the evaluation: the wake that carries the result.
async function landed(id, forecaster, evaluated = done(id)) {
  const h = session([released(id)], forecaster);
  await h.poll(); await settle();
  h.s.tasks = [evaluated];
  const out = await h.poll([]);
  return { h, ev: out.find((e) => e.event === 'evaluated') };
}

test('a conflicting forecast that settled before the evaluation landed rides on the wake, within WAKE_TEXT_MAX', async () => {
  const files = ['src/lib/registry.js', 'lib/timer.js', 'README.md', 'notes/a.md', 'notes/b.md'];
  const { ev } = await landed('t1', async () => ({ files, against: 'abc', ms: 400 }));
  assert.match(ev.text, /task t1 evaluated at release: passed, done; forecast: conflicts with the integration branch in "src\/lib\/registry\.js"/);
  assert.ok(Buffer.byteLength(ev.text, 'utf8') <= RE.WAKE_TEXT_MAX, `${Buffer.byteLength(ev.text, 'utf8')} bytes: ${ev.text}`);
});

test('the tail is whole file names, then a count: never part of a name, and it gives way before the head', async () => {
  const names = Array.from({ length: 6 }, (_, i) => `packages/some/long/directory/name/file-number-${i}.js`);
  const { ev } = await landed('t1', async () => ({ files: names, against: 'abc', ms: 1 }));
  assert.ok(Buffer.byteLength(ev.text, 'utf8') <= RE.WAKE_TEXT_MAX, ev.text);
  const said = ev.text.match(/"packages\/[^"]*"/g) || []; // each file name is quoted whole
  assert.ok(said.length >= 1, ev.text);
  for (const m of said) assert.ok(names.includes(m.slice(1, -1)), `a cut file name: ${m} in ${ev.text}`);
  assert.match(ev.text, /\+\d/);
  const id = `task-${'x'.repeat(120)}`;
  const { ev: long } = await landed(id, async () => ({ files: [`${'a'.repeat(100)}.js`], against: 'abc', ms: 1 }));
  assert.ok(Buffer.byteLength(long.text, 'utf8') <= RE.WAKE_TEXT_MAX, long.text);
  assert.ok(!/a{20}/.test(long.text), `part of a name: ${long.text}`);
});

test('a clean, absent or unavailable forecast adds nothing to the text', async () => {
  assert.strictEqual((await landed('t1', async () => null)).ev.text, BASE);
  for (const f of [{ clean: true, against: 'abc', ms: 3 }, { against: null, ms: 0 }, { unavailable: 'timed out', against: 'abc', ms: 4000 }]) {
    assert.strictEqual((await landed('t1', async () => f)).ev.text, BASE);
  }
});

test('a slow forecast never holds a wake: the poll writes at once whatever the forecaster is doing, and the wake leaves without it', async () => {
  const never = () => new Promise(() => {});
  const h = session([released('t1'), done('t2', 'w2')], never);
  // The forecaster never settles, so a poll that waited on it would never return. With this test's in-memory core a correct poll returns
  // before a 0 ms timer fires, so racing it against one asserts that it waited on nothing, whether the hold is for a second or for ever.
  // There is no duration in it, so a slow runner cannot fail it.
  const HELD = Symbol('held');
  const returned = (p) => { let t; return Promise.race([p, new Promise((r) => { t = setTimeout(r, 0, HELD); })]).finally(() => clearTimeout(t)); };
  const out = await returned(h.poll([turnEnd('w1'), turnEnd('w2')]));
  assert.notStrictEqual(out, HELD, 'the poll was held by the forecast');
  assert.deepStrictEqual(out.map((e) => e.worker_id).sort(), ['w1', 'w2'], 'an unrelated worker\'s turn_end is not held');
  h.s.tasks = [done('t1'), done('t2', 'w2')];
  const next = await returned(h.poll([]));
  assert.notStrictEqual(next, HELD, 'the second poll was held by the forecast');
  assert.strictEqual(next.length, 1);
  assert.strictEqual(next[0].text, BASE);
});

test('a forecaster that throws or rejects leaves the wake as it was; a hand-back that did not pass shows no forecast', async () => {
  for (const f of [async () => { throw new Error('git exploded'); }, () => { throw new Error('sync'); }]) {
    assert.strictEqual((await landed('t1', f)).ev.text, BASE);
  }
  const { ev } = await landed('t2', async () => ({ files: ['x.js'], against: 'a', ms: 1 }), failed('t2'));
  assert.ok(!/forecast/.test(ev.text));
});

test('one forecast per hand-back: later polls do not run it again; at most four run at once', async () => {
  let calls = 0;
  const h = session([released('t1')], async () => { calls += 1; return { clean: true, against: 'a', ms: 1 }; });
  await h.poll(); await h.poll(); await h.poll([]);
  h.s.tasks = [done('t1')];
  await h.poll(); await h.poll();
  assert.strictEqual(calls, 1);
  let started = 0;
  const many = session(Array.from({ length: 7 }, (_, i) => released(`m${i}`, `w${i}`)), () => { started += 1; return new Promise(() => {}); });
  await many.poll(Array.from({ length: 7 }, (_, i) => turnEnd(`w${i}`)));
  assert.strictEqual(started, 4);
});

test('a settled forecast writes exactly one release_forecast event, and a re-poll writes no second', async () => {
  const recorded = [];
  const s = { tasks: [released('t1'), released('t2', 'w2')] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) }, memory: { recordEvent: async (a) => { recorded.push(a); return a; } } };
  const forecaster = async (t) => (t.id === 't1' ? { files: ['a.js', 'b.js'], against: 'abc', ms: 7 } : { unavailable: 'timed out', against: 'abc', ms: 5000 });
  const poll = (events) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster });
  await poll([turnEnd('w1'), turnEnd('w2')]); await settle(); await settle();
  assert.strictEqual(recorded.length, 2);
  const [ok, bad] = recorded;
  assert.deepStrictEqual([ok.kind, ok.ok, ok.code, ok.run_id, ok.worker_id, ok.task_id], ['release_forecast', 1, undefined, 'r', 'w1', 't1']);
  assert.deepStrictEqual(JSON.parse(ok.message), { task_id: 't1', handoff_at: 10, files: ['a.js', 'b.js'], against: 'abc', ms: 7 });
  assert.deepStrictEqual([bad.ok, bad.code, bad.task_id], [0, 'E_FORECAST_UNAVAILABLE', 't2']);
  assert.deepStrictEqual(JSON.parse(bad.message), { task_id: 't2', handoff_at: 10, unavailable: 'timed out', against: 'abc', ms: 5000 });
  await poll([]); await poll([turnEnd('w1')]); await settle();
  s.tasks = [done('t1'), done('t2', 'w2')];
  await poll([]); await poll([]); await settle();
  assert.strictEqual(recorded.length, 2, 'no second event for the same hand-back');
});

test('the real ledger accepts a release_forecast event, ok and failed, and lists it by kind', async () => {
  const { Engine, METHODS } = require('../core/helpers.cjs').core('engine.cjs');
  const { Store } = require('../core/helpers.cjs').core('store.cjs');
  const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
  const dir = sandbox(); const store = new Store(`${dir}/memory.db`, { stamp: true });
  try {
    const E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
    const call = (m, args) => E.handle(m, { caller: callerFor('orchestrator'), ...args });
    const a = await call('memory.recordEvent', { kind: 'release_forecast', run_id: 'r', task_id: 't1', worker_id: 'w1', message: '{"clean":true}' });
    const b = await call('memory.recordEvent', { kind: 'release_forecast', run_id: 'r', task_id: 't2', ok: 0, code: 'E_FORECAST_UNAVAILABLE', message: '{}' });
    assert.deepStrictEqual([a.kind, a.ok, b.ok, b.code], ['release_forecast', 1, 0, 'E_FORECAST_UNAVAILABLE']);
    assert.strictEqual((await call('memory.events', { run_id: 'r', kinds: ['release_forecast'] })).events.length, 2);
  } finally { store.close(); cleanup(dir); }
});

test('hand-backs over the cap are forecast on later polls as slots free, and a slot frees when the git calls have exited, not at the answer', async () => {
  const ids = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'];
  const s = { tasks: ids.map((id) => released(id)) }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const calls = []; const gates = new Map();
  const forecaster = (t) => new Promise((res) => {
    calls.push(t.id);
    gates.set(t.id, (exitedGate) => res(Object.defineProperty({ clean: true, against: 'a', ms: 1 }, 'exited', { value: exitedGate, enumerable: false })));
  });
  const poll = (events = []) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster });
  await poll([turnEnd('w1')]);
  assert.deepStrictEqual(calls, ['m0', 'm1', 'm2', 'm3'], 'four at once');
  // Answers arrive, but the git calls of m0 and m1 are still running: no slot is free yet.
  let exit0; const e0 = new Promise((r) => { exit0 = r; });
  gates.get('m0')(e0); gates.get('m1')(e0);
  await settle(); await poll([]);
  assert.deepStrictEqual(calls, ['m0', 'm1', 'm2', 'm3']);
  exit0(); gates.get('m2')(undefined); gates.get('m3')(undefined);
  await settle(); await settle();
  await poll([]);
  assert.deepStrictEqual(calls, ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'], 'the other two start on a later poll, with no further turn_end');
  await poll([]); await poll([]);
  assert.strictEqual(calls.length, 6, 'each is forecast once');
});

test('a hand-back whose evaluation had already landed when first seen is still forecast', async () => {
  const seen = new Map(); const calls = [];
  const core = { task: { list: async () => ({ tasks: [done('t1')] }) } };
  await RE.enrichWakes(core, 'r', [turnEnd()], seen, { holdMs: 0, forecaster: async (t) => { calls.push(t.id); return null; } });
  assert.deepStrictEqual(calls, ['t1']);
});

test('a forecast whose git calls never exit frees its slot at the ceiling, with a line logged', async () => {
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4'];
  const s = { tasks: ids.map((id) => released(id)) }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const calls = []; const lines = []; let logged; const loggedP = new Promise((r) => { logged = r; });
  const forecaster = async (t) => { calls.push(t.id); return Object.defineProperty({ clean: true, against: 'a', ms: 1 }, 'exited', { value: new Promise(() => {}), enumerable: false }); };
  const poll = (events = []) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster, exitCeilingMs: 20, log: (m) => { lines.push(m); logged(); } });
  await poll([turnEnd('w1')]); await settle();
  assert.deepStrictEqual(calls, ['c0', 'c1', 'c2', 'c3'], 'the survivors hold all four slots');
  await poll([]);
  assert.strictEqual(calls.length, 4);
  await loggedP; await settle();
  assert.ok(lines.length >= 1 && /had not finished 20 ms after its answer, and no git child of it was alive/.test(lines[0]), lines[0]);
  await poll([]);
  assert.deepStrictEqual(calls, ['c0', 'c1', 'c2', 'c3', 'c4'], 'the fifth starts once the ceiling freed a slot');
});

test('a capped hand-back that lands before it was ever started is forecast on landing, on the follow-up and the held paths alike', async () => {
  for (const holdMs of [0, 30000]) {
    const ids = ['l0', 'l1', 'l2', 'l3', 'l4'];
    const s = { tasks: ids.map((id) => released(id, 'w1')) }; const seen = new Map();
    const core = { task: { list: async () => ({ tasks: s.tasks }) } };
    const calls = [];
    const forecaster = async (t) => { calls.push(t.id); return { clean: true, against: 'a', ms: 1 }; };
    // Four slots taken by forecasts that have not answered: l4 is over the cap when first watched.
    const gate = []; const slow = (t) => { calls.push(t.id); return new Promise((res) => gate.push(() => res({ clean: true, against: 'a', ms: 1 }))); };
    const poll2 = (events = []) => RE.enrichWakes(core, 'r', events, seen, { holdMs, now: () => 1000, forecaster: calls.length < 4 ? slow : forecaster });
    await poll2([turnEnd('w1')]);
    assert.deepStrictEqual(calls, ['l0', 'l1', 'l2', 'l3'], `holdMs ${holdMs}`);
    gate.forEach((g) => g()); await settle(); await settle();
    s.tasks = ids.map((id) => done(id, 'w1')); // all landed before l4 was ever started
    await poll2([]);
    await settle();
    assert.ok(calls.includes('l4'), `l4 was never forecast (holdMs ${holdMs}): ${calls.join(',')}`);
    assert.strictEqual(calls.filter((c) => c === 'l4').length, 1);
  }
});

test('the line logged when a forecast git call outlives its answer names the command and how long it has run', async () => {
  const s = { tasks: [released('g0')] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const lines = []; let logged; const loggedP = new Promise((r) => { logged = r; });
  const forecaster = async () => {
    const fc = { clean: true, against: 'a', ms: 1 };
    Object.defineProperty(fc, 'exited', { value: new Promise(() => {}), enumerable: false });
    Object.defineProperty(fc, 'lingering', { value: () => [{ argv: 'merge-tree --write-tree a b', ms: 31234 }], enumerable: false });
    Object.defineProperty(fc, 'killReports', { value: () => [{ argv: '--version', ms: 900, snapshot_ms: 850 }], enumerable: false });
    return fc;
  };
  await RE.enrichWakes(core, 'r', [turnEnd('w1')], seen, { holdMs: 0, forecaster, exitCeilingMs: 20, log: (m) => { lines.push(m); logged(); } });
  await loggedP;
  assert.match(lines[0], /still had git running 20 ms after its answer \[git merge-tree --write-tree a b, running 31234 ms\] \[killTree of git --version: 900 ms, process snapshot 850 ms\]; its slot is freed/);
});

// Through the real runCommand: git for Windows starts through a launcher, so the child belay holds is a launcher (cmd /c node <hang>).
test('a launcher-style git child that outlives the answer is named in the log, through the real runCommand', { timeout: 30000 }, async () => {
  const { runCommand } = require('../../src/core/evaluate.cjs');
  const { makeTracker } = require('../../src/core/conflict-forecast.cjs');
  const HANG = require('node:path').join(__dirname, '..', 'core', 'fixtures', 'git-hang.cjs');
  const tr = makeTracker((args, cwd, ms, o) => runCommand(['cmd', '/c', process.execPath, HANG, ...args], undefined, 1500, { onChild: o.onChild }));
  const s = { tasks: [released('g1')] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const lines = []; let logged; const loggedP = new Promise((r) => { logged = r; });
  let running;
  const forecaster = async () => {
    running = tr.run(['merge-tree', 'launcher-stand-in'], process.cwd(), 1500, {});
    await new Promise((r) => setTimeout(r, 150));
    const fc = { clean: true, against: 'a', ms: 1 };
    Object.defineProperty(fc, 'exited', { value: new Promise(() => {}), enumerable: false });
    Object.defineProperty(fc, 'lingering', { value: tr.lingering, enumerable: false });
    Object.defineProperty(fc, 'killReports', { value: tr.killReports, enumerable: false });
    return fc;
  };
  await RE.enrichWakes(core, 'r', [turnEnd('w1')], seen, { holdMs: 0, forecaster, exitCeilingMs: 20, log: (m) => { lines.push(m); logged(); } });
  await loggedP;
  assert.match(lines[0], /still had git running 20 ms after its answer \[git merge-tree launcher-stand-in, running \d+ ms\]/);
  const r = await running; // runCommand's own timeout ends the stand-in
  assert.strictEqual(r.timed_out, true);
  assert.deepStrictEqual(tr.lingering(), []);
  assert.strictEqual(tr.killReports().length, 1);
});

// ---- release-eval-wake: the evaluation facts a wake carries fit the interactive wake budget ----
{
const mod = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'src', 'mod', 'hooks', 'wake', 'core.mjs')).href);
const LONG_ID = `w${'x'.repeat(63)}`; // the longest worker id the grammar allows (64 characters)
const UUID = '0b6f4a9e-3c1d-4f7a-9e2b-8d5c6a7f1e30';
const failing = (n) => Array.from({ length: n }, (_, i) => `command node scripts/check-${i}.cjs --all exit ${i + 1}`);
const evs = (k) => Array.from({ length: k }, (_, i) => ({ task_id: `${UUID.slice(0, 30)}-${i}`, state: 'released', failing: failing(4) }));

test('the wake budget is the mod\'s own: WAKE_TEXT_MAX equals maxTextBytes()', async () => {
  const { maxTextBytes } = await mod();
  assert.strictEqual(RE.WAKE_TEXT_MAX, maxTextBytes());
});

test('a turn_end wake with a maximal evaluation clause is not cut by the mod, for a uuid worker id and the longest id', async () => {
  const { capText, byteLength } = await mod();
  for (const worker_id of [UUID, LONG_ID]) {
    for (const evaluated of [evs(1), evs(6)]) {
      const text = wakeText({ worker_id, event: 'turn_end', turn: 99999, evaluated });
      assert.ok(byteLength(text) <= RE.WAKE_TEXT_MAX, `${byteLength(text)} bytes: ${text}`);
      assert.strictEqual(capText(text), text, 'the mod would cut this wake');
      assert.ok(text.startsWith(`belay: worker ${worker_id} finished turn 99999.`), 'the head is never cut');
      assert.ok(!text.includes('What it did is in the store'), 'the pointer to a search that finds nothing is gone (wording audit)');
    }
  }
  // With room, the clause is whole; without, it is cut and says so.
  const short = wakeText({ worker_id: 'w1', event: 'turn_end', turn: 1, evaluated: [{ task_id: 't1', state: 'done', failing: [] }] });
  assert.match(short, /task t1 evaluated at release: passed, done\.$/);
  assert.match(wakeText({ worker_id: UUID, event: 'turn_end', turn: 3, evaluated: evs(6) }), /\.\.\.$/);
});

test('a follow-up evaluated wake with a maximal clause is not cut by the mod', async () => {
  const { capText, byteLength } = await mod();
  const task = { id: `${UUID}`, run_id: 'r', state: 'released', handoff: { by: LONG_ID, at: 1 }, results: { trigger: 'release', evaluated_at: 2, passed: false, executable: true, checks: failing(8).map((x, i) => ({ kind: 'command', argv: ['node', `scripts/check-${i}.cjs`, '--all'], exit_code: i + 1, passed: false })) } };
  const core = { task: { list: async () => ({ tasks: [task] }) } };
  const seen = new Map();
  seen.pending = new Map([[task.id, { worker_id: LONG_ID, since: Date.now() }]]);
  const out = await RE.enrichWakes(core, 'r', [], seen);
  assert.strictEqual(out.length, 1);
  const text = wakeText(out[0]);
  assert.strictEqual(out[0].event, 'evaluated');
  assert.ok(byteLength(text) <= RE.WAKE_TEXT_MAX, `${byteLength(text)} bytes`);
  assert.strictEqual(capText(text), text, 'the mod would cut this wake');
  assert.deepStrictEqual(await RE.enrichWakes(core, 'r', [], seen), [], 'one follow-up only');
});

test('a turn_end wake that names evaluations still running fits the budget, with or without landed results', async () => {
  const { capText, byteLength } = await mod();
  for (const worker_id of [UUID, LONG_ID]) {
    for (const [evaluated, evaluating] of [[undefined, ['t1']], [undefined, Array.from({ length: 12 }, (_, i) => `t${i}`)], [evs(3), ['t9', 't10']]]) {
      const text = wakeText({ worker_id, event: 'turn_end', turn: 99999, evaluated, evaluating });
      assert.ok(byteLength(text) <= RE.WAKE_TEXT_MAX, `${byteLength(text)} bytes: ${text}`);
      assert.strictEqual(capText(text), text);
    }
  }
  assert.match(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 2, evaluating: ['t1'] }), /Evaluating 1 hand-back at release; a wake follows with the result\./);
});

test('the headless idle close holds for a watched evaluation of a live worker of this run, and for nothing else', () => {
  const seen = new Map();
  seen.pending = new Map([['t1', { worker_id: 'w1', since: Date.now() }], ['t2', { worker_id: 'w2', since: Date.now() }], ['t3', { worker_id: 'w3', since: Date.now() }]]);
  const rows = [
    { id: 'w1', run_id: 'r', pid_alive: true, state: 'running' },
    { id: 'w2', run_id: 'r', pid_alive: true, state: 'stopped' },
    { id: 'w3', run_id: 'other', pid_alive: true, state: 'running' },
  ];
  assert.deepStrictEqual(RE.evaluatingHolds(seen, rows, 'r'), ['eval:t1']);
  assert.deepStrictEqual(RE.evaluatingHolds(new Map(), rows, 'r'), []);
});

test('a refuted review wakes and the run manager\'s wait answer carry the work fix rounds; with UUID ids and a long worker id the fact survives the cut', async () => {
  const { capText, byteLength } = await mod();
  const verdict = { kind: 'verdict', executable: true, passed: false };
  const WORK = '1c2d3e4f-0000-4000-8000-aaaaaaaaaaaa';
  const WID = 'T01-reviewer-1';
  const review = { id: UUID, run_id: 'r', state: 'released', depends_on: [WORK], handoff: { by: WID, at: 1 }, results: { trigger: 'release', evaluated_at: 2, passed: false, executable: true, checks: [verdict, ...failing(3).map((x) => ({ kind: 'command', passed: false, argv: ['node', x], exit_code: 1 }))] } };
  const work = { id: WORK, run_id: 'r', state: 'done', review: { state: 'refuted', rounds: 2, fix_rounds_used: 2, max_fix_rounds: 2 } };
  const core = { task: { list: async () => ({ tasks: [review, work] }) } };
  const seen = new Map(); seen.pending = new Map([[review.id, { worker_id: WID, since: Date.now() }]]);
  const text = wakeText((await RE.enrichWakes(core, 'r', [], seen))[0]);
  assert.match(text, /not done; fix rounds 2 of max 2; failing: /, text);
  assert.ok(byteLength(text) <= RE.WAKE_TEXT_MAX && capText(text) === text, text);
  const capped = { ...work, review: { ...work.review, fix_hard_cap: 5 } };
  const s3 = new Map(); s3.pending = new Map([[review.id, { worker_id: WID, since: Date.now() }]]);
  const withCap = wakeText((await RE.enrichWakes({ task: { list: async () => ({ tasks: [review, capped] }) } }, 'r', [], s3))[0]);
  assert.match(withCap, /fix rounds 2 of max 2, hard cap 5; failing: /, withCap);
  assert.ok(byteLength(withCap) <= RE.WAKE_TEXT_MAX && capText(withCap) === withCap);
  // a run that sets no max_fix_rounds says nothing about rounds
  const none = { ...work, review: { ...work.review, max_fix_rounds: null } };
  const s2 = new Map(); s2.pending = new Map([[review.id, { worker_id: WID, since: Date.now() }]]);
  assert.ok(!/fix rounds/.test(wakeText((await RE.enrichWakes({ task: { list: async () => ({ tasks: [review, none] }) } }, 'r', [], s2))[0])));
  // the run manager's wait: the turn's own evaluated summary (evalOf, which wait.cjs spreads into its answer) carries the count
  const w = { id: WID, turns: 1, op: null, parkRequested: false, stopRequested: false, worktree: 'C:/x', releaseIds: { turn: 1, ids: [review.id] } };
  const ctx = { runId: 'r', core: { task: { list: async () => ({ tasks: [] }), get: async () => work, evaluate: async () => review } } };
  const ev = RE.startRelease(w, ctx);
  await ev.promise;
  assert.deepStrictEqual(RE.evalOf(w).evaluated[0].fix_rounds, { work: WORK, used: 2, max: 2, hard: null });
});

test('a stand-down reaches the orchestrator once, on the worker\'s turn_end, and is never evaluated', async () => {
  const task = { id: 't9', run_id: 'r', state: 'released', handoff: { result: null, by: 'w1', at: 5, lease_id: 'L', stood_down: 'cannot build here' } };
  assert.ok(!RE.unevaluated(task, 'r', 'w1'), 'no release evaluation for a stand-down');
  const core = { task: { list: async () => ({ tasks: [task] }) } };
  const seen = new Map();
  const [ev] = await RE.enrichWakes(core, 'r', [{ worker_id: 'w1', event: 'turn_end', turn: 2 }], seen);
  assert.deepStrictEqual(ev.evaluated, [{ task_id: 't9', stood_down: 'cannot build here' }]);
  assert.match(wakeText(ev), /task t9: the worker stood down with no result \("cannot build here"\); nothing was evaluated\./);
  const [again] = await RE.enrichWakes(core, 'r', [{ worker_id: 'w1', event: 'turn_end', turn: 3 }], seen);
  assert.ok(!again.evaluated, 'said once');
});
}
