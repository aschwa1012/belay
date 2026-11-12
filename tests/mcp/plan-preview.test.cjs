'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// plan-preview.test.cjs — task_create { preview: true } through the real adapter, in the exact shape of the live call (one batch, merge_checks at the
// top level, three works with worktree: true and a dependent without it, no policy key): it answers what the create would do, writes nothing (no row,
// no id held, no tree, no branch, no ledger event: the directory, the repository and every table of the store are unchanged), returns a refusal a real
// create would raise as data, and the same call made for real gives the same figures.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { withCopy } = require('../../src/core/copy-read.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const ACC = { files_within_owned: true };
const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/'); // a create under the default plan spawns builders: they start this stand-in, never a real session
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, follow_up: 'plan' };
const CHECKS = [{ argv: ['node', '--test', 'tests/a.test.cjs'] }];
const LIVE = { merge_checks: CHECKS, tasks: [
  { id: 'one', spec: 'first piece', acceptance: ACC, files_owned: ['one.txt'], worktree: true },
  { id: 'two', spec: 'second piece', acceptance: ACC, files_owned: ['two.txt'], worktree: true },
  { id: 'three', spec: 'third piece', acceptance: ACC, files_owned: ['three.txt'], worktree: true },
  { id: 'four', spec: 'after the others', acceptance: ACC, files_owned: ['four.txt'], depends_on: ['one', 'two', 'three'] },
] };

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-plan-preview-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const op = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo, policy_default: PLAN });
  await op.shutdownOwner(); await op.close();
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  try {
    await orch.worker.write({ id: 'wk-1', run_id: 'live-1', substrate: 'claude-code', pid: process.pid, state: 'running', agent_type: 'coder' });
    fs.mkdirSync(`${data}/workers/wk-1`, { recursive: true });
    fs.writeFileSync(`${data}/workers/wk-1/stream.jsonl`, JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 5, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null }) + '\n');
  } finally { await orch.shutdownOwner(); await orch.close(); }
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  // a directory still held when the adapter is gone is left to the exit sweep of tests/helpers/tmp.cjs: a teardown never fails a passed test
  t.after(() => teardown(a, dir)); // waits for the adapter to exit, then removes the sandbox; never fails a passed test
  await a.initialize();
  return { a, dir, repo, data };
}

const call = async (a, args, tool = 'task_create') => (await a.call(tool, args)).structuredContent;

// Everything a create could change: every row of every table (read through the store copy), the files under the data dir, the repository's
// branches and the worktrees folder beside it.
async function state({ data, repo }) {
  const tables = await withCopy(data, async (copy) => {
    const db = new DatabaseSync(copy);
    try {
      const out = {};
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'").all()) {
        try { out[name] = db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n; } catch { /* a virtual table the copy cannot count */ }
      }
      return out;
    } finally { db.close(); }
  });
  const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`])) : []);
  const files = walk(data).filter((f) => !/memory\.db(-wal|-shm)?$|owner\.|\.lock|\.log$/.test(f)).sort();
  const branches = spawnSync('git', ['-C', repo, 'branch', '--format=%(refname)'], { encoding: 'utf8' }).stdout;
  return { tables, files, branches, worktrees: fs.existsSync(`${repo}.worktrees`) ? fs.readdirSync(`${repo}.worktrees`) : [] };
}

test('the exact live call, previewed: the figures, the plans and the named workers, and nothing written anywhere', async (t) => {
  const r = await rig(t);
  await call(r.a, {}, 'task_list'); // the adapter's first call attaches itself to the run; what a preview writes is measured after that
  const before = await state(r);
  const out = await call(r.a, { preview: true, ...LIVE });
  assert.strictEqual(out.preview, true);
  assert.ok(!out.refused, JSON.stringify(out.refused));
  assert.deepStrictEqual(out.tasks.map((x) => x.id), ['one', 'two', 'three', 'four']);
  assert.ok(out.tasks.every((x) => typeof x.plan === 'string' && x.plan.length > 0), 'each task says the plan it would take: ' + JSON.stringify(out.tasks[0]));
  assert.deepStrictEqual(out.tasks.map((x) => x.tree), [true, true, true, false]);
  assert.strictEqual(out.tasks[0].start, 'now');
  assert.match(out.tasks[3].start, /^after one/);
  assert.deepStrictEqual([out.agents.builders, out.agents.reviewers], [4, 4]);
  assert.deepStrictEqual(out.agents.per_follow_up, { builders: 1, reviewers: 1 });
  assert.strictEqual(typeof out.agents.live_workers, 'number');
  assert.deepStrictEqual(out.merge_checks, { would_set: CHECKS }, 'the checks are validated and echoed as what would be set');
  assert.deepStrictEqual(await state(r), before, 'a preview writes no row, no file, no branch and no tree');
  // twice: nothing was held, so the second answer is the same
  assert.deepStrictEqual(await call(r.a, { preview: true, ...LIVE }), out);
  assert.deepStrictEqual(await state(r), before);
});

test('a preview followed by the same call for real gives the same figures', async (t) => {
  const r = await rig(t);
  const pre = await call(r.a, { preview: true, ...LIVE });
  const real = await call(r.a, { ...LIVE });
  assert.ok(!real.preview, 'the real call is a create');
  assert.deepStrictEqual(real.agents, pre.agents);
  assert.deepStrictEqual(real.tasks.map((x) => [x.id, x.start, x.side_by_side]), pre.tasks.map((x) => [x.id, x.start, x.side_by_side]));
  assert.deepStrictEqual(real.merge_checks, CHECKS, 'for real the checks are set');
});

test('a refusal the real create would raise comes back as data, and the real call raises the same code', async (t) => {
  const r = await rig(t);
  await call(r.a, { id: 'held', spec: 'holds a file', acceptance: ACC, files_owned: ['shared.txt'] });
  const cases = [
    { args: { id: 'held', spec: 'same id', acceptance: ACC }, code: 'E_ARGS' },
    { args: { id: 'lost', spec: 'waits for a task that does not exist', acceptance: ACC, depends_on: ['ghost'] }, code: 'E_NOT_FOUND' },
    { args: { tasks: [{ id: 'x1', spec: 'a', worktree: 7 }] }, code: 'E_ARGS' },
  ];
  for (const c of cases) {
    const before = await state(r);
    const out = await call(r.a, { preview: true, ...c.args });
    assert.strictEqual(out.preview, true);
    assert.strictEqual(out.refused && out.refused.code, c.code, JSON.stringify(out));
    assert.ok(out.refused.message.length > 0);
    assert.deepStrictEqual(await state(r), before);
    const real = await r.a.call('task_create', c.args);
    assert.strictEqual(real.isError, true);
    assert.strictEqual(real.structuredContent.error, c.code, 'the real call raises the same code');
  }
});

test('a plan that names a worker shows that worker: its state and the context size status shows; one that does not exist says so', async (t) => {
  const r = await rig(t);
  const out = await call(r.a, { preview: true, tasks: [
    { id: 'n1', spec: 'built by a named worker', acceptance: ACC, files_owned: ['n1.txt'], policy: { build: { worker: 'wk-1' } } },
    { id: 'n2', spec: 'reviewed by a missing one', acceptance: ACC, files_owned: ['n2.txt'], policy: { review: { worker: 'nobody' } } },
  ] });
  const by = Object.fromEntries(out.named_workers.map((w) => [w.id, w]));
  assert.deepStrictEqual([by['wk-1'].found, by['wk-1'].state, by['wk-1'].role, by['wk-1'].context_tokens], [true, 'running', 'build', 505]);
  assert.deepStrictEqual([by.nobody.found, by.nobody.role], [false, 'review']);
  assert.deepStrictEqual([out.agents.builders, out.agents.reviewers], [1, 1], 'n1 names its builder (none spawned) and takes the default review; n2 names its reviewer and takes the default builder');
});

test('a single task previews too, and preview false is an ordinary create', async (t) => {
  const r = await rig(t);
  const one = await call(r.a, { preview: true, id: 'solo', spec: 'one piece', acceptance: ACC, files_owned: ['solo.txt'] });
  assert.deepStrictEqual([one.preview, one.tasks.length, one.tasks[0].id, one.agents.builders], [true, 1, 'solo', 1]);
  const real = await call(r.a, { preview: false, id: 'solo', spec: 'one piece', acceptance: ACC, files_owned: ['solo.txt'] });
  assert.strictEqual(real.id, 'solo');
  assert.ok(!real.preview);
});

test('merge_checks alone previews as the real call does: the checks would be set, nothing else, and a bad shape is the real refusal', async (t) => {
  const r = await rig(t);
  await call(r.a, {}, 'task_list');
  const before = await state(r);
  const out = await call(r.a, { preview: true, merge_checks: CHECKS });
  assert.deepStrictEqual([out.preview, out.refused, out.tasks, out.merge_checks], [true, undefined, [], { would_set: CHECKS }]);
  assert.deepStrictEqual(await state(r), before);
  const real = await call(r.a, { merge_checks: CHECKS });
  assert.deepStrictEqual(real.merge_checks, CHECKS, 'the real call sets them');
  const bad = await r.a.call('task_create', { preview: true, merge_checks: [{ command: 5 }] });
  assert.strictEqual(bad.isError, true, 'a malformed list is refused as the real call refuses it');
});

test('a preview gives the warnings the real call gives: no acceptance check', async (t) => {
  const r = await rig(t);
  const args = { id: 'bare', spec: 'declares no check', files_owned: ['bare.txt'] };
  const pre = await call(r.a, { preview: true, ...args });
  const real = await call(r.a, { ...args, id: 'bare2' });
  assert.match(real.warning, /no acceptance check/);
  assert.strictEqual(pre.tasks[0].warning, real.warning, JSON.stringify(pre.tasks[0]));
  const ok = await call(r.a, { preview: true, id: 'fine', spec: 'has one', acceptance: ACC, files_owned: ['fine.txt'] });
  assert.strictEqual(ok.tasks[0].warning, undefined);
});

test('a preview of a task with no id given names none, and a real create afterwards is not disturbed', async (t) => {
  const r = await rig(t);
  const pre = await call(r.a, { preview: true, spec: 'no id', acceptance: ACC, files_owned: ['q.txt'] });
  assert.strictEqual(pre.tasks[0].id, null);
  const real = await call(r.a, { spec: 'no id', acceptance: ACC, files_owned: ['q.txt'] });
  assert.ok(typeof real.id === 'string' && real.id.length > 0);
});
