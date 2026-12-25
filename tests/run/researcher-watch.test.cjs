'use strict';
require('../helpers/tmp.cjs');
// researcher-watch.test.cjs: files that changed while a pass-mode researcher ran commands. Real git in a throwaway repository, stub core rows, and stream events
// with set times: no process of a worker and no sleep.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sandbox, cleanup } = require('../core/helpers.cjs');
const { makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const RW = require('../../src/run/researcher-watch.cjs');
const RC = require('../../src/core/researcher-changes.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { wakeText } = require('../../src/run/wake.cjs');

const RUN = 'r1';
let dir, repo, ctx, rows, events;

beforeEach(() => {
  dir = sandbox();
  repo = String(makeRepo(dir)).replace(/\\/g, '/');
  rows = { tasks: [], workers: [], integrations: [] };
  events = [];
  const core = {
    task: { list: async () => ({ tasks: rows.tasks }) }, worker: { list: async () => ({ workers: rows.workers }) }, integration: { list: async () => ({ integrations: rows.integrations }) },
    memory: { recordEvent: async (e) => { events.push({ id: `e${events.length}`, run_id: RUN, written_at: Date.now(), ...e }); }, events: async () => ({ events }) },
  };
  ctx = { core, dataDir: `${repo}/.belay`, shutdownFlags: {} };
});
afterEach(() => cleanup(dir));

async function researcher(id, over = {}) {
  const w = { id, agentType: 'researcher', substrate: 'claude-code', surfaceMode: 'pass', deniedTools: ['Edit', 'Write', 'NotebookEdit'], worktree: repo, turns: 1, taskId: null, bgTasks: new Map(), ...over };
  RW.begin(w, ctx);
  await w.watch.base;
  return w;
}
const T0 = Date.now() - 600000; // the commands' own time, away from the clock's
function command(w, from, to) { RW.note(w, { kind: 'tool_use', tool: 'Bash', at: T0 + from }); RW.note(w, { kind: 'tool_result', tool: 'Bash', at: T0 + to }); }
const wrote = (rel, at) => { write(repo, rel, `${Math.random()}\n`); fs.utimesSync(path.join(repo, rel), (T0 + at) / 1000, (T0 + at) / 1000); };
const told = () => events.map(RC.parse).map((c) => c.paths);

test('a file written while a command ran is one event; one written between commands is none', async () => {
  const w = await researcher('res-1');
  command(w, 1000, 5000);
  command(w, 20000, 25000);
  wrote('coverage/a.info', 3000);
  wrote('src/user.js', 12000);
  await RW.turnEnd(w, ctx);
  await RW.turnEnd(w, ctx); // nothing new: not said again
  assert.deepStrictEqual(told(), [['coverage/a.info']]);
  assert.strictEqual(w.lastError, undefined);
});

test('belay\'s own files and a head its own merge moved are left out', async () => {
  const w = await researcher('res-1');
  command(w, 0, 900000);
  git(repo, 'checkout', '-q', '-b', 'side');
  write(repo, 'src/merged.js', '1\n');
  commit(repo, 'merged');
  rows.integrations = [{ id: 'i1', head_sha: git(repo, 'rev-parse', 'HEAD') }];
  write(repo, '.belay/workers/res-1/stream.jsonl', 'x');
  await RW.turnEnd(w, ctx);
  assert.deepStrictEqual(told(), []);
});

test('a folder where a worker that can edit was at work says nothing; another researcher there does not silence it', async () => {
  const w = await researcher('res-1');
  const at = Date.now() + 1000;
  rows.workers = [{ id: 'res-2', agent_type: 'researcher', worktree: repo, last_event_at: at }, { id: 'cod-1', agent_type: 'coder', worktree: repo, last_event_at: at }];
  command(w, 1000, 5000);
  wrote('a.js', 3000);
  await RW.turnEnd(w, ctx);
  assert.deepStrictEqual(told(), []);
  rows.workers.pop();
  command(w, 6000, 9000);
  wrote('b.js', 7000);
  await RW.turnEnd(w, ctx);
  assert.deepStrictEqual(told(), [['b.js']]);
});

test('one change is one event that names every researcher with a command running then', async () => {
  const a = await researcher('res-1', { taskId: 't1' }), b = await researcher('res-2', { taskId: 't2' }), c = await researcher('res-3');
  command(a, 1000, 5000); command(b, 2000, 6000); command(c, 8000, 9000);
  wrote('left.txt', 3000);
  for (const w of [a, b, c]) await RW.turnEnd(w, ctx);
  assert.strictEqual(events.length, 1);
  const e = RC.parse(events[0]);
  assert.deepStrictEqual([e.workers, e.tasks], [['res-1', 'res-2'], ['t1', 't2']]);
});

test('a researcher whose process ended mid-command has no command running any more: it is neither named later nor given what changed while it was down', async () => {
  const a = await researcher('res-1'), b = await researcher('res-2');
  RW.note(a, { kind: 'tool_use', tool: 'Bash', at: T0 + 1000 });
  a.bgTasks.set('b1', { task_id: 'b1', status: 'running' });
  RW.note(a, { kind: 'bg_task', at: T0 + 1500 });
  Object.assign(a, { stopRequested: true, exitWaiters: [], readyWaiters: [], turnWaiters: [], queue: Promise.resolve(), pid: 7, pidGonePid: 7, pidGoneAt: T0 + 2000 });
  require('../../src/run/exit.cjs').settle(a, null, 'SIGKILL', 'exit-event', { writeRow: async () => null });
  command(b, 300000, 302000);
  wrote('left.txt', 301000);
  wrote('src/user.js', 200000);
  await RW.turnEnd(b, ctx);
  a.settled = false; // launched again
  RW.note(a, { kind: 'ready', at: T0 + 400000 });
  await RW.turnEnd(a, ctx);
  assert.deepStrictEqual(events.map(RC.parse).map((c) => [c.paths, c.workers]), [[['left.txt'], ['res-2']]]);
});

test('one write is one event, also when it is added and committed in later turns', async () => {
  const w = await researcher('res-1');
  w.bgTasks.set('b1', { task_id: 'b1', status: 'running' });
  RW.note(w, { kind: 'bg_task', at: T0 });
  wrote('left.txt', 2000);
  await RW.turnEnd(w, ctx);
  git(repo, 'add', 'left.txt');
  await RW.turnEnd(w, ctx);
  git(repo, 'commit', '-q', '-m', 'left');
  await RW.turnEnd(w, ctx);
  assert.deepStrictEqual(told(), [['left.txt']]);
});

test('a researcher the user gave an edit tool back is not told to change nothing', () => {
  const { toolsLine } = require('../../src/run/task-body.cjs');
  const line = (deniedTools) => toolsLine({ agentType: 'researcher', substrate: 'claude-code', surfaceMode: 'pass', deniedTools });
  assert.match(line(['Edit', 'Write', 'NotebookEdit']), /change nothing/);
  assert.doesNotMatch(line(['Write', 'NotebookEdit']), /change nothing/);
  assert.match(line(['Write', 'NotebookEdit']), /first 4 KB of your report/, 'and is still told how much of its report is read');
});

test('in the tree of its own task every change counts, a commit too, and its wake does not say that a command ran', async () => {
  rows.tasks = [{ id: 't1', worktree: { path: repo } }];
  const w = await researcher('res-1', { taskId: 't1' });
  write(repo, 'src/fix.js', '1\n');
  commit(repo, 'its own commit');
  await RW.turnEnd(w, ctx);
  assert.deepStrictEqual([told(), RC.parse(events[0]).own], [[['src/fix.js']], true]);
  const [ev] = await RC.onTurnEnds(ctx.core, RUN, [{ event: 'turn_end', worker_id: 'res-1', turn: 1 }], [{ id: 'res-1', agent_type: 'researcher' }]);
  assert.match(wakeText(ev), /1 file changed in the researcher's own tree/);
  assert.doesNotMatch(wakeText(ev), /command/);
});

test('a background command counts as running until it ends', async () => {
  const w = await researcher('res-1');
  command(w, 1000, 1200);
  w.bgTasks.set('b1', { task_id: 'b1', status: 'running' });
  RW.note(w, { kind: 'bg_task', at: T0 + 1100 });
  RW.note(w, { kind: 'turn_end', at: T0 + 2000 });
  wrote('late.txt', 9000);
  await RW.turnEnd(w, ctx);
  assert.deepStrictEqual(told(), [['late.txt']]);
});

test('the run manager compares around a real turn and records the change before the row that says the turn ended', async () => {
  const { createRunManager } = require('../../src/run/index.cjs');
  const core = require('./fake-core.cjs').createFakeCore();
  const gate = `${dir}/gate`, order = [];
  core.integration = { list: async () => ({ integrations: [] }) };
  core.task.list = async () => ({ tasks: [{ id: 't1', worktree: { path: repo } }] });
  core.memory.recordEvent = async (e) => { order.push(e.kind); };
  const write0 = core.worker.write;
  core.worker.write = async (r) => { if (r.turns === 1) order.push('row'); return write0(r); };
  const m = createRunManager({ core, dataDir: `${dir}/data`, runId: RUN, agentDefaults: { types: {}, path: null, surface: 'pass' }, paths: { claudeExe: path.join(__dirname, 'fakes', 'fake-claude.cjs'), userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  try {
    await m.spawn({ substrate: 'claude-code', worktree: repo, prompt: 'hi', worker_id: 'res-1', agent_type: 'researcher', task_id: 't1' });
    const w = m._worker('res-1');
    await w.watch.base;
    write(repo, 'left.txt', 'x');
    fs.writeFileSync(gate, '');
    await m._waitTurn('res-1', 30000);
    await w.queue;
    assert.deepStrictEqual(order.filter((k) => k === 'researcher_changed' || k === 'row').slice(0, 2), ['researcher_changed', 'row'], JSON.stringify(w.lastError));
  } finally {
    delete process.env.FAKE_ANSWER_GATE_FILE;
    await m.shutdown();
  }
});

test('belay notices says which files and which researcher, and that belay does not know who', () => {
  const NR = require('../../src/cli/notices-researcher.cjs');
  const [e] = NR.changeEvents([{ id: 'e', kind: 'researcher_changed', worker_id: 'res-1', written_at: 7, message: JSON.stringify({ turn: 1, folder: 'C:/work/shop', own: false, count: 1, paths: ['src/a.js'], workers: ['res-1'], tasks: [] }) }], RUN);
  assert.strictEqual(e.ts, 7);
  assert.match(NR.summaryOf(e), /^1 file changed in C:\/work\/shop while researcher res-1 ran a command: src\/a\.js\. .*does not know who/);
});

test('the researcher\'s own turn-end wake says it, inside the wake cap; under a plan its task in task_list does, and no wake is added', async () => {
  const paths = ['coverage/lcov.info', 'src/a.js'];
  events = [{ id: 'e', kind: 'researcher_changed', run_id: RUN, worker_id: 'res-1', written_at: 1, message: JSON.stringify({ turn: 1, folder: repo, own: false, count: 2, paths, workers: ['res-1'], tasks: ['T'] }) }];
  const poll = (tasks, seen = new Map()) => RE.enrichWakes({ ...ctx.core, task: { list: async () => ({ tasks }) } }, RUN, [{ event: 'turn_end', worker_id: 'res-1', turn: 1, seq: 1 }], seen, { forecaster: async () => null, workers: [{ id: 'res-1', run_id: RUN, agent_type: 'researcher' }] });
  assert.match(wakeText((await poll([]))[0]), /2 files changed while the researcher ran commands .*"coverage\/lcov\.info", "src\/a\.js"\.$/);
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const done = { id, run_id: RUN, state: 'released', depends_on: [], handoff: { by: 'res-1', at: 5 }, results: { trigger: 'release', evaluated_at: 9, passed: false, executable: true, checks: [{ kind: 'command', argv: ['npm', 'run', 'x'.repeat(120)], passed: false, exit_code: 1 }] } };
  const full = wakeText((await poll([done]))[0]);
  assert.ok(Buffer.byteLength(full) <= RE.WAKE_TEXT_MAX && /2 files changed/.test(full), full);
  const planned = { ...done, id: 'T', policy: { review: { worker: 'rv' } }, policy_rev: 1 };
  assert.deepStrictEqual(await poll([planned]), []);
  const call = async (m) => ({ 'run.get': { run: { id: RUN } }, 'task.list': { tasks: [planned] }, 'integration.list': { integrations: [] }, 'policy.list': { rows: [] }, 'policy.revisions': { revisions: [] }, 'memory.events': { events } })[m];
  const list = (args) => require('../../src/mcp/views.cjs').viewed('task_list', args, async () => ({ tasks: [planned] }), { call, dataDir: dir, runId: RUN });
  assert.strictEqual((await list({})).tasks[0].files_changed, 2);
  assert.deepStrictEqual((await list({ task_ids: ['T'] })).tasks[0].files_changed.paths, paths);
});
