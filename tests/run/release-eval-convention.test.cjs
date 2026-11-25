'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// release-eval-convention.test.cjs — the commit-convention fact on the release wake. A passed hand-back whose recorded results name commits that break the
// repository's mechanical convention says how many, as a short tail inside WAKE_TEXT_MAX; a fact, never a failure. Fake task lists: no git, no sleeps.

const test = require('node:test');
const assert = require('node:assert');

const RE = require('../../src/run/release-eval.cjs');

const wt = (id) => ({ repo: '/nowhere', branch: `belay/${id}` });
const released = (id, by = 'w1') => ({ id, run_id: 'r', state: 'released', handoff: { by, at: 10 }, worktree: wt(id), results: null });
const doneWith = (id, extra = {}) => ({ ...released(id), state: 'done', results: { trigger: 'release', evaluated_at: 20, passed: true, executable: true, checks: [], ...extra } });
const BASE = 'belay: worker w1\'s hand-back: task t1 evaluated at release: passed, done.';
const settle = () => new Promise((r) => setImmediate(r));

async function landed(evaluated) {
  const s = { tasks: [released('t1')] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const poll = (events) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster: async () => null });
  await poll([{ worker_id: 'w1', event: 'turn_end', turn: 1, seq: 1 }]); await settle();
  s.tasks = [evaluated];
  return (await poll([])).find((e) => e.event === 'evaluated');
}

test('a passed hand-back with commits that break the convention says how many', async () => {
  const one = await landed(doneWith('t1', { commit_convention: { count: 1, commits: ['abc'] } }));
  assert.strictEqual(one.text, 'belay: worker w1\'s hand-back: task t1 evaluated at release: passed, done; 1 commit breaks the convention.');
  const three = await landed(doneWith('t1', { commit_convention: { count: 3, commits: [] } }));
  assert.match(three.text, /passed, done; 3 commits break the convention\.$/);
  assert.ok(Buffer.byteLength(three.text, 'utf8') <= RE.WAKE_TEXT_MAX);
});

test('no fact, a zero count or an unreadable one adds nothing', async () => {
  for (const cc of [undefined, { count: 0 }, { count: 'x' }, null]) assert.strictEqual((await landed(doneWith('t1', { commit_convention: cc }))).text, BASE);
});

test('the tail gives way when the line has no room for it, and a not-done clause carries none', async () => {
  const id = `task-${'x'.repeat(200)}`;
  const long = { ...doneWith(id, { commit_convention: { count: 2 } }) };
  const s = { tasks: [{ ...released(id) }] }; const seen = new Map();
  const core = { task: { list: async () => ({ tasks: s.tasks }) } };
  const poll = (events) => RE.enrichWakes(core, 'r', events, seen, { holdMs: 0, forecaster: async () => null });
  await poll([{ worker_id: 'w1', event: 'turn_end', turn: 1, seq: 1 }]); await settle();
  s.tasks = [long];
  const ev = (await poll([])).find((e) => e.event === 'evaluated');
  assert.ok(Buffer.byteLength(ev.text, 'utf8') <= RE.WAKE_TEXT_MAX, ev.text);
  const notDone = await landed({ ...doneWith('t1', { commit_convention: { count: 2 }, passed: false, checks: [{ kind: 'command', argv: ['npm', 'test'], exit_code: 1, passed: false }] }), state: 'open' });
  assert.ok(!/convention/.test(notDone.text), notDone.text);
});
