'use strict';
require('../helpers/tmp.cjs');
// home-reviewer-relaunch-names-tree.test.cjs -- a reviewer started in its home folder is told where the work is at every launch, as a home builder is: the spawn, a restart,
// a pause then resume, a stop then restart, and a restart by another manager that adopted it (which has no assign answer to read it from). The line asks for `cd <tree> &&`
// inside each command that needs it and absolute paths for reading, since a session resumed in its home no longer stands in the tree. Real run manager, fake executable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { treeLine } = require('../../src/run/review-scratch.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-home-reviewer-'));
  const data = fwd(path.join(root, 'data'));
  const tree = fwd(path.join(root, 'trees', 't1')); fs.mkdirSync(tree, { recursive: true });
  const core = createFakeCore();
  const work = { worktree: { path: tree, branch: 'b', repo: 'r' }, acceptance: { commands: [] } };
  const review = { acceptance: { verdict: true }, depends_on: ['T1'] }; // a review has no tree of its own
  const get = core.task.get;
  core.task.get = async (a) => (a.task_id === 'T1' ? { ...(await get(a)), ...work } : a.task_id === 'R1' ? { ...(await get(a)), ...review } : get(a));
  const assign = core.task.assign;
  core.task.assign = async (a) => { const r = await assign(a); return a.check_only || a.task_id !== 'R1' ? r : { ...r, task: { ...r.task, ...review }, review: { tree, cwd: `${data}/workers/${a.worker_id}/home`, reviewed_task_id: 'T1' } }; }; // as the core answers a review grant
  const recv = fwd(path.join(root, 'recv.jsonl'));
  process.env.FAKE_RECV_FILE = recv;
  const mk = () => createRunManager({ core, dataDir: data, runId: 'run-home', paths: { claudeExe: FAKE, userSettings: USER_SETTINGS } });
  const m = mk();
  const texts = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text) : []);
  const managers = [m];
  return { root, tree, data, m, mk: () => { const x = mk(); managers.push(x); return x; }, texts, done: async () => { delete process.env.FAKE_RECV_FILE; for (const x of managers) await x.shutdown(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ } } };
}

test('a home reviewer is told the tree and how to work in it at spawn, restart, pause and resume, stop and restart, and after an adoption', async () => {
  const s = setup();
  try {
    await s.m.spawn({ substrate: 'claude-code', worktree: s.tree, task_id: 'R1', prompt: 'review it', worker_id: 'rv-h' });
    const home = `${s.data}/workers/rv-h/home`;
    const line = treeLine({ tree: s.tree, cwd: home });
    assert.ok(line.includes(`cd ${s.tree} &&`) && /by absolute path/.test(line) && /git -C /.test(line), line);
    assert.ok(s.texts()[0].includes(`Review the tree at ${s.tree}`), `control: the spawn text names the tree: ${s.texts()[0]}`);
    // Each relaunch is checked for the tree's path on its own, apart from the wording: the missing note is the defect, not the words.
    const have = (from, what) => {
      const got = s.texts().slice(from);
      assert.ok(got.some((t) => t.includes(`Review the tree at ${s.tree}`)), `${what} does not name the tree ${s.tree}: ${JSON.stringify(got)}`);
      assert.ok(got.some((t) => t.includes(line)), `${what} lacks the review line: ${JSON.stringify(got)}`);
    };
    let n = s.texts().length;
    await s.m.restart({ worker_id: 'rv-h' }); have(n, 'restart');
    n = s.texts().length;
    await s.m.pause({ worker_id: 'rv-h', by: 'operator:1' });
    await s.m.resume({ worker_id: 'rv-h', by: 'operator:1' }); have(n, 'pause and resume');
    n = s.texts().length;
    await s.m.stop({ worker_id: 'rv-h' });
    await s.m.restart({ worker_id: 'rv-h' }); have(n, 'stop and restart');
    n = s.texts().length;
    await s.m.stop({ worker_id: 'rv-h' });
    await s.mk().restart({ worker_id: 'rv-h' }); have(n, 'a restart by another manager');
  } finally { await s.done(); }
});
