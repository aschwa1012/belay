'use strict';
require('../helpers/tmp.cjs');
// coder-tree.test.cjs — where a pass-mode worker is started and what is left out of its instructions, over the fake core and the fake executable (which
// reports its own cwd): a coder starts in its task's tree with nothing pasted and stays there for later tasks, a restart starts in the tree of the task it
// has then, a reviewer starts outside the trees, and a tree that is gone means the home folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { differsLine } = require('../../src/run/coder-tree.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');
const same = (a, b) => fwd(path.resolve(a)).toLowerCase() === fwd(path.resolve(b)).toLowerCase();

// A project with two task trees beside it, each with its own CLAUDE.md, and a pass-mode run manager. `sub`: the project is this subfolder of its repository.
function sandbox({ exclude = null, sub = '' } = {}) {
  const root = fwd(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-coder-tree-'))));
  const repo = `${root}/project`; const trees = `${root}/project.worktrees`; const data = `${root}/data`; const runId = 'run-fake';
  const t1 = `${trees}/t1`; const t2 = `${trees}/t2`;
  for (const d of [repo, t1, t2]) { fs.mkdirSync(path.join(d, sub), { recursive: true }); fs.writeFileSync(`${d}/CLAUDE.md`, 'PROJECT RULES'); if (sub) fs.writeFileSync(`${d}/${sub}/a.txt`, ''); }
  const work = (p) => ({ worktree: { path: p, branch: 'b', repo }, acceptance: { commands: [] } });
  const tasks = { T1: work(t1), T2: work(t2), R1: { acceptance: { verdict: true }, depends_on: ['T1'] }, R2: { acceptance: { verdict: true }, depends_on: ['T2'] } };
  const core = createFakeCore({ runId }); const get = core.task.get;
  core.task.get = async (a) => ({ ...(await get(a)), ...(tasks[a.task_id] || {}) });
  let bind = 0; core.bindOpen = async () => ({ bind_id: `b${++bind}`, pipe: `pipe-${bind}-end` }); core.bindRevoke = async () => {};
  const manager = () => createRunManager({ core, dataDir: data, runId, worktree: sub ? `${repo}/${sub}` : repo, agentDefaults: { types: {}, path: null, surface: 'pass', ...(exclude ? { exclude: exclude(repo) } : {}) }, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const m = manager();
  const file = (id, f) => fs.readFileSync(`${data}/workers/${id}/${f}`, 'utf8');
  return {
    root, repo, trees, data, runId, t1, t2, tasks, core, m, manager, file,
    home: (id) => `${data}/workers/${id}/home`,
    spec: (id) => JSON.parse(file(id, 'argv.json')).spec, excludes: (id) => JSON.parse(file(id, 'settings.json')).claudeMdExcludes,
    bound: (id) => file(id, 'mcp.json').includes(`pipe-${bind}-end`),
    spawn: (id, task, more = {}) => m.spawn({ substrate: 'claude-code', worktree: t1, task_id: task, prompt: 'build it', worker_id: id, agent_type: 'coder', ...more }),
    end: async () => { await m.shutdown(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
  };
}

test('a pass coder starts in its task\'s tree, with no pasted file and only the user\'s exclusions, mapped to the tree; its row still names its home', async () => {
  const s = sandbox({ exclude: (repo) => ({ tools: [], mcp_servers: [], plugins: [], instructions: ['**/NOTES.md', `${repo}/part/CLAUDE.md`] }) });
  try {
    await s.spawn('w1', 'T1');
    const spec = s.spec('w1'); const ex = s.excludes('w1');
    assert.ok(same(spec.cwd, s.t1), spec.cwd);
    assert.ok(same(s.core.currentWorker('w1').worktree, s.home('w1')), 'the row names the home');
    assert.ok(same(spec.args[spec.args.indexOf('--add-dir') + 1], s.trees), 'the folder of all trees is added');
    assert.ok(!spec.args.includes('--append-system-prompt-file'), 'nothing is pasted');
    assert.ok(ex.includes('**/NOTES.md') && ex.includes(`${s.t1}/part/CLAUDE.md`), JSON.stringify(ex));
    assert.ok(!ex.some((g) => path.matchesGlob(`${s.t1}/CLAUDE.md`, g) || path.matchesGlob(`${s.root}/CLAUDE.md`, g)), 'the tree\'s and the folders above it load');
    assert.ok(ex.includes(`${s.trees}/CLAUDE.md`), 'a file put beside the trees does not');
    assert.ok(s.bound('w1'), 'the adapter is given the bind of this launch, although the launch files were written again for the folder');
  } finally { await s.end(); }
});

test('a coder started in its tree is told that the tree\'s node_modules is shared, at the spawn and again at a relaunch', async () => {
  const s = sandbox(); const recv = `${s.root}/recv.jsonl`;
  fs.mkdirSync(`${s.repo}/node_modules`); fs.symlinkSync(`${s.repo}/node_modules`, `${s.t1}/node_modules`, 'junction');
  const assign = s.core.task.assign;
  s.core.task.assign = async (a) => { const r = await assign(a); return a.check_only ? r : { ...r, task: { ...r.task, ...s.tasks[a.task_id] } }; }; // the real assign returns the task row, tree included
  const told = () => fs.readFileSync(recv, 'utf8').trim().split('\n').filter((l) => JSON.parse(l).text.includes('never run `npm ci`')).length;
  process.env.FAKE_RECV_FILE = recv;
  try {
    await s.spawn('w1', 'T1');
    assert.ok(same(s.spec('w1').cwd, s.t1), s.spec('w1').cwd);
    assert.strictEqual(told(), 1);
    await s.m.restart({ worker_id: 'w1' });
    assert.ok(s.spec('w1').args.includes('--resume'));
    assert.strictEqual(told(), 2);
  } finally { delete process.env.FAKE_RECV_FILE; await s.end(); }
});

test('a coder stays where it started when it is given a task in another tree, is told when the instructions there differ, and a restart starts in that tree', async () => {
  const s = sandbox({ exclude: (repo) => ({ tools: [], mcp_servers: [], plugins: [], instructions: [`${repo}/AGENTS.md`, '**/b.md'] }) });
  let b = null;
  try {
    await s.spawn('w1', 'T1');
    const w = s.m._worker('w1'); const pid = w.pid;
    assert.strictEqual(differsLine(w, s.tasks.T2), '', 'the same instructions: nothing to say');
    fs.writeFileSync(`${s.t2}/CLAUDE.md`, 'OTHER RULES'); fs.mkdirSync(`${s.t2}/.claude/rules`, { recursive: true }); for (const f of ['AGENTS.md', '.claude/rules/a.md', '.claude/rules/b.md']) fs.writeFileSync(`${s.t2}/${f}`, 'x');
    const line = differsLine(w, s.tasks.T2);
    assert.ok(line.includes(': CLAUDE.md, .claude/rules/a.md.') && line.includes(s.t2), `the two the user left out are not named: ${line}`);
    s.m.retask({ worker_id: 'w1', task_id: 'T2', spec: 'two', task: s.tasks.T2, lease_id: 'l2' });
    const r = await s.m.message({ worker_id: 'w1', text: 'work on T2' });
    assert.strictEqual(r.pid, pid, 'the same process');
    await s.m.restart({ worker_id: 'w1' });
    assert.ok(same(s.spec('w1').cwd, s.t2) && s.spec('w1').args.includes('--resume') && s.bound('w1'));
    // another manager adopts it: the same answer, from the store. Until its own first launch the recorded start folder stays: the process may still run there
    await s.m.stop({ worker_id: 'w1' });
    b = s.manager();
    const recorded = () => JSON.parse(s.file('w1', 'home.json')).cwd;
    fs.writeFileSync(`${s.data}/workers/w1/home.json`, JSON.stringify({ cwd: s.t2, add_dirs: [], trees: [] })); // a folder the adopter must add, so it writes the file again
    s.core.task.list = async (a) => ({ tasks: a && a.leased_to ? [{ id: 'T2', ...s.tasks.T2, leases_of_worker: [{ id: 'l2', held: true }] }] : [] });
    await b.stop({ worker_id: 'w1' });
    assert.ok(JSON.parse(s.file('w1', 'home.json')).trees.length === 1 && recorded() === s.t2, 'adopted, the file written again, the folder kept');
    await b.restart({ worker_id: 'w1' });
    assert.ok(same(s.spec('w1').cwd, s.t2), s.spec('w1').cwd);
    // its tree was removed, which under a live session leaves an empty folder: the home folder
    await b.stop({ worker_id: 'w1' });
    for (const f of fs.readdirSync(s.t2)) fs.rmSync(path.join(s.t2, f), { recursive: true });
    await b.restart({ worker_id: 'w1' });
    assert.ok(same(s.spec('w1').cwd, s.home('w1')), s.spec('w1').cwd);
  } finally { if (b) await b.shutdown(); await s.end(); }
});

test('a project that is a subfolder of its repository: the coder starts in the same subfolder of its tree', async () => {
  const s = sandbox({ sub: 'app' });
  try { await s.spawn('w1', 'T1'); assert.ok(same(s.spec('w1').cwd, `${s.t1}/app`), s.spec('w1').cwd); } finally { await s.end(); }
});

test('a pass reviewer, and a coder relaunched on a review, start in the home folder with the project file pasted, the trees excluded, and the user\'s global file left to load', async () => {
  const s = sandbox();
  const cfg = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = `${s.root}/.claude`; // inside a folder above the home, as the real one usually is
  fs.writeFileSync(`${s.repo}/CLAUDE.md`, 'FROZEN RULES');
  require('../../src/run/run-instructions.cjs').fixRunInstructions({ dataDir: s.data, runId: s.runId, projectDir: s.repo });
  const check = (id) => {
    const spec = s.spec(id); const ex = s.excludes(id);
    assert.ok(same(spec.cwd, s.home(id)), spec.cwd);
    assert.strictEqual(spec.args[spec.args.indexOf('--setting-sources') + 1], 'user');
    assert.strictEqual(fs.readFileSync(spec.args[spec.args.indexOf('--append-system-prompt-file') + 1], 'utf8'), 'FROZEN RULES');
    assert.ok(ex.includes(`${s.t1}/CLAUDE.md`), 'the reviewed tree\'s file is excluded');
    assert.ok(!ex.some((g) => path.matchesGlob(`${s.root}/.claude/CLAUDE.md`, g)), 'the global file is not');
  };
  try {
    await s.spawn('rv', 'R1', { agent_type: 'reviewer' });
    check('rv');
    await s.spawn('w1', 'T1');
    s.m.retask({ worker_id: 'w1', task_id: 'R2', spec: 'review', task: s.tasks.R2, lease_id: 'l2' });
    await s.m.restart({ worker_id: 'w1' });
    check('w1');
    for (const id of ['T1', 'R2']) { s.m.retask({ worker_id: 'w1', task_id: id, spec: id, task: s.tasks[id], lease_id: `l-${id}` }); await s.m.restart({ worker_id: 'w1' }); }
    check('w1'); // work in between: the second review is given the project file again
  } finally { if (cfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = cfg; await s.end(); }
});
