'use strict';
// review-scene.cjs -- the fixture the reviewer-authorship tests share: a real core, real git repos in temp dirs, a builder that finishes X, a reviewer that
// judges it (and does `act` in the tree while it holds the review), a fixer that edits, and the question "may the reviewer judge the fix?" asked of the core
// (task.assign check_only) and of the run manager's rows-only pre-check (treeAuthored): they must agree.
require('../helpers/git-env.cjs'); // isolated git config for every fixture
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { treeAuthored, treeWhy } = require('../../src/core/review-cover.cjs');

const { openCore } = core('index.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const HOLD = { verdict: 'holds', summary: 'judged' };

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (wt, rel, text) => fs.writeFileSync(path.join(wt, rel), text);
const commitAll = (wt, msg) => { git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', msg); return git(wt, 'rev-parse', 'HEAD'); };
const verdictOf = (row) => row.results.checks.find((c) => c.kind === 'verdict');

function fixture() {
  const f = { dir: null, orch: null, cores: new Map(), git, put, commitAll, verdictOf };
  f.repo = (label) => {
    const wt = path.join(f.dir, `repo-${label}`).split('\\').join('/');
    fs.mkdirSync(wt); git(wt, 'init', '-q'); put(wt, 'a.txt', 'one\n'); git(wt, 'add', 'a.txt'); git(wt, 'commit', '-q', '-m', 'base');
    return wt;
  };
  f.setup = async () => {
    f.dir = sandbox();
    f.orch = await openCore({ dataDir: f.dir, caller: callerFor('orchestrator'), embed: false });
    await f.orch.run.attach({ adapter_pid: process.pid, project_dir: f.repo('project'), max_fix_rounds: 9, fix_hard_cap: 20, fix_hard_cap_source: 'run spec' });
  };
  f.teardown = async () => {
    for (const c of f.cores.values()) await c.close();
    try { await f.orch.shutdownOwner(); } finally { await f.orch.close(); cleanup(f.dir); }
  };
  f.worker = async (id, wt) => {
    if (!f.cores.has(id)) {
      await f.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt });
      f.cores.set(id, await openCore({ dataDir: f.dir, caller: callerFor('worker', { worker_id: id }), embed: false }));
    }
    return f.cores.get(id);
  };
  // X is built and done in a repo; `leftover` runs before the review is granted (what the builder left uncommitted); `act` is what the reviewer does in the
  // tree while it holds the review; the reviewer hands back HOLD. -> { wt, x, rev (the reviewer's id), r1, first (its evaluated row) }
  f.scene = async (label, { leftover, act, wt = f.repo(label) }) => {
    const x = await f.orch.task.create({ spec: `${label} work`, acceptance: PASS });
    const coder = await f.worker(`coder-${label}`, wt);
    const a0 = await f.orch.task.assign({ task_id: x.id, worker_id: `coder-${label}` });
    await coder.lease.release({ lease_id: a0.new_lease.id, reason: 'done', result: { summary: 'built' } });
    assert.strictEqual((await f.orch.task.evaluate({ task_id: x.id, worktree: wt })).state, 'done');
    if (leftover) leftover(wt);
    const r1 = await f.orch.task.create({ spec: `review ${x.id}`, depends_on: [x.id], acceptance: { verdict: true } });
    const rev = `rev-${label}`;
    const rc = await f.worker(rev, wt);
    const a = await f.orch.task.assign({ task_id: r1.id, worker_id: rev });
    if (act) await act(wt);
    await rc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: HOLD });
    const first = await f.orch.task.evaluate({ task_id: r1.id, worktree: wt });
    return { wt, x, rev, r1, first };
  };
  // A fix of X by a builder who works in the tree (`edit`, null for a release that commits nothing) and hands back. -> the fix task.
  f.fixBy = async (s, label, edit) => {
    const t = await f.orch.task.create({ spec: `fix ${label}`, acceptance: PASS, repairs: s.x.id });
    const b = await f.worker(`fixer-${label}`, s.wt);
    const a = await f.orch.task.assign({ task_id: t.id, worker_id: `fixer-${label}` });
    if (edit) await edit(s.wt);
    await b.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { summary: 'fixed' } });
    assert.strictEqual((await f.orch.task.evaluate({ task_id: t.id, worktree: s.wt })).state, 'done', 'a review waits for the fix to be done');
    return t;
  };
  // The core's answer to "may the reviewer judge the fix?" and the pre-check over the rows task.list returns: both, and they must agree. -> null or the refusal.
  f.mayReview = async (s, fix) => {
    const r2 = await f.orch.task.create({ spec: `re-review ${fix.id}`, depends_on: [fix.id], acceptance: { verdict: true } });
    const refusal = await f.orch.task.assign({ task_id: r2.id, worker_id: s.rev, check_only: true }).then(() => null, (e) => e);
    const rows = ((await f.orch.task.list({})) || {}).tasks || [];
    const pre = treeAuthored(rows, s.rev, [fix.id]);
    assert.strictEqual(!!pre, !!refusal, `the pre-check and the core disagree: ${JSON.stringify(pre)} vs ${refusal && refusal.message}`);
    if (refusal) { assert.strictEqual(refusal.code, 'E_SELF_REVIEW'); assert.ok(pre.tree); assert.ok(refusal.message.includes(treeWhy(pre, s.rev)), 'the same words'); }
    return refusal;
  };
  return f;
}

module.exports = { fixture };
