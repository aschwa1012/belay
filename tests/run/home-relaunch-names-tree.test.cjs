'use strict';
require('../helpers/tmp.cjs');
// home-relaunch-names-tree.test.cjs — a home worker's relaunch (restart, relaunch after a stop or death, resume from a pause) is told
// the tree of the task it holds, by absolute path, in the words of the spawn's first text (tree-line.cjs). Real run manager, fake executable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { treeLine } = require('../../src/run/tree-line.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-home-relaunch-'));
  const tree = fwd(path.join(root, 'trees', 't1')); fs.mkdirSync(tree, { recursive: true });
  const core = createFakeCore();
  const task = { worktree: { path: tree, branch: 'b', repo: 'r' }, acceptance: { commands: [] } };
  const get = core.task.get;
  core.task.get = async (a) => (a.task_id === 'T1' ? { ...(await get(a)), ...task } : get(a));
  const assign = core.task.assign;
  core.task.assign = async (a) => { const r = await assign(a); return a.check_only || a.task_id !== 'T1' ? r : { ...r, task: { ...r.task, ...task } }; }; // the real assign returns the task row, tree included
  const recv = fwd(path.join(root, 'recv.jsonl'));
  process.env.FAKE_RECV_FILE = recv;
  const m = createRunManager({ core, dataDir: fwd(path.join(root, 'data')), runId: 'run-home', paths: { claudeExe: FAKE, userSettings: USER_SETTINGS } });
  const texts = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text) : []);
  return { root, tree, task, core, m, texts, done: async () => { delete process.env.FAKE_RECV_FILE; await m.shutdown(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ } } };
}
const spawnHome = (s, id) => s.m.spawn({ substrate: 'claude-code', worktree: s.tree, task_id: 'T1', prompt: 'build it', worker_id: id });

test('a restart (resume), a stop then restart, and a pause then resume each tell the home worker its task\'s tree', async () => {
  const s = setup();
  try {
    await spawnHome(s, 'w-h');
    const line = treeLine(s.task, 'claude-code', true); // the words for a worker that was started in a task's tree, as a coder is by default
    assert.ok(line.includes(`${s.tree} (absolute path)`), line);
    assert.ok(s.texts()[0].includes(line), 'control: the spawn text has it');
    const n0 = s.texts().length;
    await s.m.restart({ worker_id: 'w-h' });
    assert.ok(s.texts().slice(n0).some((t) => t.includes(line)), `restart: ${JSON.stringify(s.texts().slice(n0))}`);
    const n1 = s.texts().length;
    await s.m.pause({ worker_id: 'w-h', by: 'operator:1' });
    await s.m.resume({ worker_id: 'w-h', by: 'operator:1' });
    assert.ok(s.texts().slice(n1).some((t) => t.includes(line)), `resume: ${JSON.stringify(s.texts().slice(n1))}`);
    const n2 = s.texts().length;
    await s.m.stop({ worker_id: 'w-h' });
    await s.m.restart({ worker_id: 'w-h' });
    assert.ok(s.texts().slice(n2).some((t) => t.includes(line)), `relaunch after a stop: ${JSON.stringify(s.texts().slice(n2))}`);
  } finally { await s.done(); }
});

test('a folder worker\'s relaunch reads what it did, and a home worker that lost its tree lease keeps the existing text only', async () => {
  const s = setup();
  try {
    await s.m.spawn({ substrate: 'claude-code', worktree: s.tree, prompt: 'no task', worker_id: 'w-f' });
    const n0 = s.texts().length;
    await s.m.restart({ worker_id: 'w-f' });
    assert.ok(!s.texts().slice(n0).some((t) => t.includes('absolute path')), 'a taskless folder worker is told no tree');
    await spawnHome(s, 'w-l');
    s.core.task.ensureHold = async ({ task_id }) => ({ task_id, reason: 'tree_leased', lease_id: 'L0', tree: s.tree, holder: 'other', holder_lease_id: 'L9', holder_task_id: 'T9' });
    const n1 = s.texts().length;
    await s.m.restart({ worker_id: 'w-l' });
    const t = s.texts().slice(n1).join('\n');
    assert.ok(t.includes('is now leased to other') && !t.includes('(absolute path)'), t);
  } finally { await s.done(); }
});
