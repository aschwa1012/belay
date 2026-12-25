'use strict';
// fix-from-review-rounds.test.cjs — task.fixFromReview over several rounds: each fix's default spec is the original work's spec
// and only the latest review's findings, never an earlier round's spec or findings; and a fix is worked in the tree of the work
// it fixes, so the coder idle in that tree can take it, and the tree is removed for every task that shares it. Real core, a
// sandbox store and a throwaway repository (worktree-helpers.cjs), never this checkout.

require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, rejectsCode, stageRuns, guarded } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest); // a longer hang guard than the runner's 60 s; see guarded

const { openCore } = core('index.cjs');

let dir, repo, orch;
const workers = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, fix_hard_cap: 3, fix_hard_cap_source: 'run spec' });
  await stageRuns(`${dir}/data`, ["abandon", "differs", "dirty", "headless", "land", "late", "newest", "reset", "unit-a", "unit-b"]);
});

after(async () => {
  for (const c of workers.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

async function worker(id, worktree) {
  if (workers.has(id)) return workers.get(id);
  await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree });
  const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
  workers.set(id, c);
  return c;
}

async function handBack(taskId, workerId, worktree, result) {
  const w = await worker(workerId, worktree);
  const a = await orch.task.assign({ task_id: taskId, worker_id: workerId });
  return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', ...(result ? { result } : {}) });
}

// One coder hands back round n; the task is judged; a review over it is refuted with a summary and a finding that name the
// round. A task with a tree is worked there (the coder idle in it, a commit per round) and judged there with no worktree argument.
async function round(task, n) {
  const tree = task.worktree ? task.worktree.path : null;
  if (tree) {
    write(tree, 'src/retry.cjs', `round ${n}\n`);
    commit(tree, `round ${n}`);
  }
  await handBack(task.id, tree ? 'coder' : 'plain-coder', tree || dir, { branch: 'b', head: 'h' });
  const judged = await orch.task.evaluate({ task_id: task.id, ...(tree ? {} : { worktree: dir }) });
  assert.strictEqual(judged.state, 'done', `round ${n}: ${JSON.stringify(judged.results && judged.results.checks)}`);
  const r = await orch.task.create({ spec: `review round ${n}`, depends_on: [task.id], acceptance: { verdict: true } });
  await handBack(r.id, `judge-${n}-${task.id}`, dir, { verdict: 'refuted', summary: `summary-of-round-${n}`, findings: [{ severity: 'blocking', clause: 'a', note: `finding-of-round-${n}` }] });
  assert.strictEqual((await orch.task.evaluate({ task_id: r.id, worktree: dir })).results.checks.at(-1).passed, false);
  return r;
}

const longestId = (text) => Math.max(0, ...(text.match(/[A-Za-z0-9][A-Za-z0-9._-]{9,}/g) || []).map((t) => t.length)); // the ids a spec names grow with the chain they name
const count = (s, needle) => s.split(needle).length - 1;

// Each fix's spec names the original work once and only its own review's findings, and does not accumulate the rounds (the allowance is for ids that name their chain: a later fix and its review carry longer ids).
function assertSpec(f, n, SPEC, fixes) {
  assert.strictEqual(count(f.spec, SPEC), 1, `round ${n}: the original spec once: ${f.spec}`);
  assert.match(f.spec, new RegExp(`summary-of-round-${n}`));
  assert.match(f.spec, new RegExp(`finding-of-round-${n}`));
  for (let m = 1; m < n; m++) {
    assert.doesNotMatch(f.spec, new RegExp(`(summary|finding)-of-round-${m}`), `round ${n} carries round ${m}'s findings`);
    assert.ok(!f.spec.includes(fixes[m - 1].spec), `round ${n} quotes round ${m}'s spec`);
  }
  if (n > 1) assert.ok(f.spec.length <= fixes[0].spec.length + 60 + 5 * Math.max(0, longestId(f.spec) - longestId(fixes[0].spec)), `round ${n}'s spec does not grow: ${f.spec.length} vs ${fixes[0].spec.length}`);
}

test('three fix rounds: each spec is the original spec plus only the latest review\'s findings', async () => {
  const SPEC = 'make the cache expire';
  const w = await orch.task.create({ spec: SPEC, acceptance: PASS });
  let judged = w;
  const fixes = [];
  for (let n = 1; n <= 3; n++) {
    const f = await orch.task.fixFromReview({ review_id: (await round(judged, n)).id });
    assert.deepStrictEqual([f.depends_on, f.repairs], [[judged.id], w.id], `round ${n}`);
    assertSpec(f, n, SPEC, fixes);
    fixes.push(f);
    judged = f;
  }
});

test('three fix rounds in a tree: each fix is worked in the work\'s tree, on its branch, by the same coder', async () => {
  const SPEC = 'add the retry to src/retry.cjs';
  let w = await orch.task.create({ spec: SPEC, acceptance: { files_within_owned: true }, files_owned: ['src/retry.cjs'] });
  w = await orch.task.worktreeCreate({ task_id: w.id });
  const tree = w.worktree;
  let judged = w;
  const fixes = [];
  for (let n = 1; n <= 3; n++) {
    const f = await orch.task.fixFromReview({ review_id: (await round(judged, n)).id });
    assertSpec(f, n, SPEC, fixes);
    // The work's own path, branch and base: the coder idle in it takes the fix, and the files check judges the whole branch.
    assert.deepStrictEqual([f.worktree.path, f.worktree.branch, f.worktree.base_sha, f.worktree.inherited_from], [tree.path, tree.branch, tree.base_sha, w.id]);
    fixes.push(f);
    judged = f;
  }
  // The last fix, too, is taken by the same coder and judged in the shared tree; a fourth fix is past fix_hard_cap 3.
  await rejectsCode(orch.task.fixFromReview({ review_id: (await round(judged, 4)).id }), 'E_FIX_ROUNDS');
});

test('a fix of work with no tree has no tree', async () => {
  const plain = await orch.task.create({ spec: 'plain work', acceptance: PASS });
  await handBack(plain.id, 'c-plain', dir);
  await orch.task.evaluate({ task_id: plain.id, worktree: dir });
  const r = await orch.task.create({ spec: 'review plain', depends_on: [plain.id], acceptance: { verdict: true } });
  await handBack(r.id, 'j-plain', dir, { verdict: 'refuted', summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  assert.strictEqual((await orch.task.fixFromReview({ review_id: r.id })).worktree ?? null, null);
});

test('removing a shared tree: refused while the fix is unfinished, then recorded removed on both tasks', async () => {
  let w = await orch.task.create({ spec: 'shared work', acceptance: { files_within_owned: true }, files_owned: ['src/shared.cjs'] });
  w = await orch.task.worktreeCreate({ task_id: w.id });
  write(w.worktree.path, 'src/shared.cjs', 'x\n');
  commit(w.worktree.path, 'shared');
  await handBack(w.id, 'c-shared', w.worktree.path, { branch: w.worktree.branch });
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id })).state, 'done');
  const r = await orch.task.create({ spec: 'review shared', depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, 'j-shared', dir, { verdict: 'refuted', summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  await orch.worker.write({ id: 'c-shared', substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: 's-c-shared', last_event_at: Date.now(), worktree: w.worktree.path });
  const e = await rejectsCode(orch.task.worktreeRemove({ task_id: w.id }), 'E_PRECONDITION');
  assert.ok(e.message.includes(`task ${f.id} (open)`), e.message);
  assert.ok(fs.existsSync(w.worktree.path), 'nothing was removed');
  await orch.task.cancel({ task_id: f.id });
  const out = await orch.task.worktreeRemove({ task_id: w.id });
  assert.ok(out.worktree.removed_at);
  const fNow = await orch.task.get({ task_id: f.id });
  assert.ok(fNow.worktree.removed_at, 'the fix that shared the tree records it removed');
  assert.strictEqual(fNow.worktree.inherited_from, w.id);
});

// Work done in its own tree and refuted, with its fix created (open) on the same branch.
async function workWithOpenFix(name) {
  let w = await orch.task.create({ spec: `${name} work`, acceptance: { files_within_owned: true }, files_owned: [`src/${name}.cjs`] });
  w = await orch.task.worktreeCreate({ task_id: w.id });
  write(w.worktree.path, `src/${name}.cjs`, 'work\n');
  commit(w.worktree.path, `${name} work`);
  await handBack(w.id, `c-${name}`, w.worktree.path, { branch: w.worktree.branch });
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id })).state, 'done');
  const r = await orch.task.create({ spec: `review ${name}`, depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, `j-${name}`, dir, { verdict: 'refuted', summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  return { w, f: await orch.task.fixFromReview({ review_id: r.id }) };
}

test('integrate refuses the done work while its fix, on the same branch, is open; once the fix is done both merge', async () => {
  const { w, f } = await workWithOpenFix('land');
  const e = await rejectsCode(orch.integration.merge({ task_ids: [w.id], into: 'belay/integrate/land' }), 'E_PRECONDITION');
  assert.ok(e.message.includes(`task ${f.id} (open)`), e.message);
  assert.deepStrictEqual([e.detail.task_id, e.detail.open_task_id], [w.id, f.id]);
  assert.strictEqual((await orch.integration.list({})).integrations.filter((i) => i.into_branch === 'belay/integrate/land').length, 0, 'nothing was written');
  // The fix commits on the shared branch and is judged done; now the work and the fix merge, the fix as already merged.
  write(w.worktree.path, 'src/land.cjs', 'fixed\n');
  commit(w.worktree.path, 'land fix');
  await handBack(f.id, 'c-land', w.worktree.path, { branch: w.worktree.branch });
  assert.strictEqual((await orch.task.evaluate({ task_id: f.id })).state, 'done');
  const row = await orch.integration.merge({ task_ids: [w.id, f.id], into: 'belay/integrate/land' });
  assert.ok(['merged', 'evaluated'].includes(row.state), row.state);
});

test('two removals of one shared tree at once: one removes it, the other reports it already removed, in either order', async () => {
  const { w, f } = await workWithOpenFix('twice');
  await orch.task.cancel({ task_id: f.id });
  await orch.worker.write({ id: 'c-twice', substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: 's-c-twice', last_event_at: Date.now(), worktree: w.worktree.path });
  const [a, b] = await Promise.all([orch.task.worktreeRemove({ task_id: w.id }), orch.task.worktreeRemove({ task_id: f.id })]);
  const [first, second] = a.removal.already ? [b, a] : [a, b];
  assert.ok(first.worktree.removed_at && !first.removal.already, 'one call removes the tree');
  assert.deepStrictEqual([second.removal.already, second.removal.removed_through, !!second.worktree.removed_at], [true, first.id, true]);
  // Asked again afterwards, through either task: already removed, never a second git call or a refusal.
  assert.strictEqual((await orch.task.worktreeRemove({ task_id: second.id })).removal.already, true);
  assert.ok(!fs.existsSync(w.worktree.path));
});

// Holds one git call of the first removal until released, so the second removal arrives at a fixed point. In-process owner only.
async function gatedPair(name, fn) {
  const G = core('git.cjs');
  const real = G[fn];
  let release, held, armed = false, calls = 0;
  const gate = new Promise((r) => { release = r; });
  const heldAt = new Promise((r) => { held = r; });
  G[fn] = async (...a) => { if (armed && ++calls === 1) { held(); await gate; } return real(...a); };
  try {
    const { w, f } = await workWithOpenFix(name); // setup's own git calls run ungated
    await orch.task.cancel({ task_id: f.id });
    await orch.worker.write({ id: `c-${name}`, substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: `s-c-${name}`, last_event_at: Date.now(), worktree: w.worktree.path });
    armed = true; // only the removals' calls are counted and gated
    const pa = orch.task.worktreeRemove({ task_id: w.id }); // held inside its first gated git call
    // The first call is inside the gated call, so the second arrives at a fixed point; a first call that ends first fails fast.
    await Promise.race([heldAt, pa.then(() => { throw new Error('the first removal ended before reaching the gated git call'); })]);
    const pb = orch.task.worktreeRemove({ task_id: f.id });
    await new Promise(setImmediate);
    release();
    const [ra, rb] = await Promise.allSettled([pa, pb]); // neither call outlives the test
    assert.strictEqual(ra.status, 'fulfilled', ra.reason && ra.reason.message);
    assert.strictEqual(rb.status, 'fulfilled', rb.reason && rb.reason.message);
    const [a, b] = [ra.value, rb.value];
    assert.ok(a.worktree.removed_at && !a.removal.already, 'the first call removes the tree');
    assert.deepStrictEqual([b.removal.already, b.removal.removed_through, !!b.worktree.removed_at], [true, w.id, true], 'the second waits and runs no git');
  } finally { release(); G[fn] = real; }
}

test('a second removal that arrives while the first checks the run\'s repository waits for it', () => gatedPair('gate-repo', 'toplevel'));
test('a second removal that arrives while the first\'s git runs waits for it', () => gatedPair('gate-git', 'worktrees'));

test('a fix in a shared tree that names fewer files owns the work\'s files too, so the branch it is judged on passes', async () => {
  let w = await orch.task.create({ spec: 'narrow work', acceptance: { files_within_owned: true }, files_owned: ['src/narrow-a.cjs'] });
  w = await orch.task.worktreeCreate({ task_id: w.id });
  write(w.worktree.path, 'src/narrow-a.cjs', 'a\n');
  commit(w.worktree.path, 'narrow a');
  await handBack(w.id, 'c-narrow', w.worktree.path, { branch: w.worktree.branch });
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id })).state, 'done');
  const r = await orch.task.create({ spec: 'review narrow', depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, 'j-narrow', dir, { verdict: 'refuted', summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id, files_owned: ['src/narrow-b.cjs'] });
  assert.deepStrictEqual(f.files_owned, ['src/narrow-a.cjs', 'src/narrow-b.cjs']);
  write(w.worktree.path, 'src/narrow-b.cjs', 'b\n');
  commit(w.worktree.path, 'narrow b');
  await handBack(f.id, 'c-narrow', w.worktree.path, { branch: w.worktree.branch });
  const judged = await orch.task.evaluate({ task_id: f.id });
  assert.strictEqual(judged.state, 'done', JSON.stringify(judged.results.checks));
});

// The fix of workWithOpenFix commits on the shared branch and is judged done.
async function finishFix(w, f, name, text = 'fixed\n') {
  write(w.worktree.path, `src/${name}.cjs`, text);
  commit(w.worktree.path, `${name} fix`);
  await handBack(f.id, `c-${name}`, w.worktree.path, { branch: w.worktree.branch });
  assert.strictEqual((await orch.task.evaluate({ task_id: f.id })).state, 'done');
}
const integrationOf = async (id) => (await orch.task.get({ task_id: id })).integration;

test('a shared branch lands as one: merging the fix marks the work merged', async () => {
  const a = await workWithOpenFix('unit-a');
  await finishFix(a.w, a.f, 'unit-a');
  const ra = await orch.integration.merge({ task_ids: [a.f.id], into: 'belay/integrate/unit-a' });
  assert.deepStrictEqual([(await integrationOf(a.f.id)).state, (await integrationOf(a.f.id)).via], ['merged', undefined]);
  const wa = await integrationOf(a.w.id);
  assert.deepStrictEqual([wa.state, wa.via, wa.id, wa.into], ['merged', a.f.id, ra.id, 'belay/integrate/unit-a'], 'the work landed with its fix');
  const listed = (await orch.task.list({})).tasks.find((t) => t.id === a.w.id).integration;
  assert.deepStrictEqual([listed.state, listed.via], ['merged', a.f.id], 'task.list says the same');
});

test('a shared branch lands as one: merging the work marks the fix, and a later round is not', async () => {
  const b = await workWithOpenFix('unit-b');
  await finishFix(b.w, b.f, 'unit-b');
  await orch.integration.merge({ task_ids: [b.w.id], into: 'belay/integrate/unit-b' });
  const fb = await integrationOf(b.f.id);
  assert.deepStrictEqual([fb.state, fb.via], ['merged', b.w.id], 'the fix, done before the merge, landed with the work');
  // A second round after the merge: its fix is done after that merge, so the merge did not land it.
  const r2 = await orch.task.create({ spec: 'review unit-b again', depends_on: [b.f.id], acceptance: { verdict: true } });
  await handBack(r2.id, 'j-unit-b-2', dir, { verdict: 'refuted', summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r2.id, worktree: dir });
  const f2 = await orch.task.fixFromReview({ review_id: r2.id });
  assert.strictEqual(await integrationOf(f2.id), null, 'an open fix has no integration');
  await finishFix(b.w, f2, 'unit-b', 'fixed again\n');
  assert.deepStrictEqual(await integrationOf(f2.id), { state: 'not_merged', into: null });
});

const { git } = require('./worktree-helpers.cjs');
const judgedHeadOf = async (id) => (await orch.task.get({ task_id: id })).results.head_sha;

test('integrate merges the head the work was judged at: a cancelled fix\'s commit on the shared branch is left out and named', async () => {
  const { w, f } = await workWithOpenFix('abandon');
  const judged = await judgedHeadOf(w.id);
  assert.strictEqual(judged, git(w.worktree.path, 'rev-parse', 'HEAD'), 'the evaluation recorded the head it judged');
  write(w.worktree.path, 'src/abandon.cjs', 'ABANDONED FIX\n');
  commit(w.worktree.path, 'abandoned fix');
  const stray = git(w.worktree.path, 'rev-parse', 'HEAD');
  await orch.task.cancel({ task_id: f.id });
  const row = await orch.integration.merge({ task_ids: [w.id], into: 'belay/integrate/abandon' });
  const m = row.merged[0];
  assert.deepStrictEqual([m.sha, m.judged_by, m.covers, m.left_out], [judged, w.id, [w.id], { branch: w.worktree.branch, head: stray, judged, commits: 1 }]);
  assert.deepStrictEqual(row.left_out, [{ task_id: w.id, branch: w.worktree.branch, head: stray, judged, commits: 1 }]);
  assert.strictEqual(git(row.worktree, 'show', 'HEAD:src/abandon.cjs'), 'work', 'the abandoned commit did not land');
});

test('a commit made after done, with no fix at all, is left out of the merge', async () => {
  let t = await orch.task.create({ spec: 'late work', acceptance: { files_within_owned: true }, files_owned: ['src/late.cjs'] });
  t = await orch.task.worktreeCreate({ task_id: t.id });
  write(t.worktree.path, 'src/late.cjs', 'judged\n');
  commit(t.worktree.path, 'late judged');
  await handBack(t.id, 'c-late', t.worktree.path, { branch: t.worktree.branch });
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
  const judged = await judgedHeadOf(t.id);
  write(t.worktree.path, 'src/late.cjs', 'after done\n');
  commit(t.worktree.path, 'after done');
  const row = await orch.integration.merge({ task_ids: [t.id], into: 'belay/integrate/late' });
  assert.deepStrictEqual([row.merged[0].sha, row.merged[0].left_out.commits], [judged, 1]);
  assert.strictEqual(git(row.worktree, 'show', 'HEAD:src/late.cjs'), 'judged');
});

test('a done task that records no judged head is refused, naming the branch head; the work and a done fix merge the fix\'s head', async () => {
  // Judged with its tree already removed, so its evaluation records no head (as a row from before the field would).
  let t = await orch.task.create({ spec: 'headless work', acceptance: PASS });
  t = await orch.task.worktreeCreate({ task_id: t.id });
  write(t.worktree.path, 'src/headless.cjs', 'x\n');
  commit(t.worktree.path, 'headless');
  const tip = git(t.worktree.path, 'rev-parse', 'HEAD');
  await orch.task.worktreeRemove({ task_id: t.id });
  await handBack(t.id, 'c-headless', dir);
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id, worktree: dir })).results.head_sha, undefined);
  const e = await rejectsCode(orch.integration.merge({ task_ids: [t.id], into: 'belay/integrate/headless' }), 'E_PRECONDITION');
  assert.deepStrictEqual([e.detail.task_id, e.detail.branch_head], [t.id, tip]);
  // A shared branch merges the newest judged head among its done tasks, whichever of them is named.
  const { w, f } = await workWithOpenFix('newest');
  await finishFix(w, f, 'newest');
  const row = await orch.integration.merge({ task_ids: [w.id], into: 'belay/integrate/newest' });
  assert.deepStrictEqual([row.merged[0].sha, row.merged[0].judged_by, row.merged[0].covers.sort(), row.left_out], [await judgedHeadOf(f.id), f.id, [w.id, f.id].sort(), null]);
});

// A task in its own tree whose judged change is left uncommitted at evaluation.
async function judgedUncommitted(name) {
  let t = await orch.task.create({ spec: `${name} work`, acceptance: { files_within_owned: true }, files_owned: [`src/${name}.cjs`] });
  t = await orch.task.worktreeCreate({ task_id: t.id });
  write(t.worktree.path, `src/${name}.cjs`, 'judged\n');
  await handBack(t.id, `c-${name}`, t.worktree.path, { branch: t.worktree.branch });
  const row = await orch.task.evaluate({ task_id: t.id });
  assert.strictEqual(row.state, 'done');
  return row;
}

test('work judged uncommitted: the evaluation says so, integrate refuses until it is committed as judged, then lands it', async () => {
  const t = await judgedUncommitted('dirty');
  assert.deepStrictEqual([t.results.uncommitted, t.results.uncommitted_paths, t.results.warning], [true, ['src/dirty.cjs'], 'uncommitted changes (src/dirty.cjs): commit before integrate']);
  assert.strictEqual(t.results.head_sha, t.worktree.base_sha, 'HEAD was still the base');
  assert.strictEqual(git(t.worktree.path, 'status', '--porcelain'), '?? src/', 'the real index is untouched: the file is still untracked');
  commit(t.worktree.path, 'dirty, committed as judged');
  const row = await orch.integration.merge({ task_ids: [t.id], into: 'belay/integrate/dirty' });
  assert.deepStrictEqual([row.merged[0].sha, row.merged[0].covers, row.left_out], [git(t.worktree.path, 'rev-parse', 'HEAD'), [t.id], null]);
  assert.strictEqual(git(row.worktree, 'show', 'HEAD:src/dirty.cjs'), 'judged', 'the judged change landed');
  assert.strictEqual((await orch.task.get({ task_id: t.id })).integration.state, 'merged');
});

test('a commit that differs from the judged state is refused, naming the judged tree, the branch head and the remedy', async () => {
  const t = await judgedUncommitted('differs');
  const e1 = await rejectsCode(orch.integration.merge({ task_ids: [t.id], into: 'belay/integrate/differs' }), 'E_PRECONDITION');
  assert.match(e1.message, /uncommitted work behind/, 'a dirty tree is refused first, as before');
  write(t.worktree.path, 'src/differs.cjs', 'more than was judged\n');
  commit(t.worktree.path, 'differs');
  const e = await rejectsCode(orch.integration.merge({ task_ids: [t.id], into: 'belay/integrate/differs' }), 'E_PRECONDITION');
  assert.match(e.message, /commit exactly the judged state, or merge it as a new task/);
  assert.deepStrictEqual([e.detail.judged_tree, e.detail.branch_head], [t.results.tree_sha, git(t.worktree.path, 'rev-parse', 'HEAD')]);
  assert.strictEqual((await orch.integration.list({})).integrations.filter((i) => i.into_branch === 'belay/integrate/differs').length, 0, 'nothing was written');
});

test('a merged entry whose commit does not contain a task\'s judged change never reads merged for it (reset --hard)', async () => {
  const { w, f } = await workWithOpenFix('reset');
  // The branch is reset to its base, losing the work's judged commit; the fix then commits other content and is judged done.
  git(w.worktree.path, 'reset', '-q', '--hard', w.worktree.base_sha);
  await finishFix(w, f, 'reset', 'redone\n');
  const row = await orch.integration.merge({ task_ids: [w.id], into: 'belay/integrate/reset' });
  assert.deepStrictEqual([row.merged[0].task_id, row.merged[0].judged_by, row.merged[0].covers], [w.id, f.id, [f.id]]);
  assert.deepStrictEqual(await integrationOf(w.id), { state: 'not_merged', into: null }, 'the work\'s judged change did not land');
  const fi = await integrationOf(f.id);
  assert.deepStrictEqual([fi.state, fi.via], ['merged', w.id]);
});

test('the generated spec is plain text: the ask once with its task id, the summary, and one line per finding, no escaped JSON', async () => {
  const SPEC = 'make the cache expire';
  const w = await orch.task.create({ spec: SPEC, acceptance: PASS });
  await handBack(w.id, 'plain-coder', dir, { branch: 'b', head: 'h' });
  await orch.task.evaluate({ task_id: w.id, worktree: dir });
  const r = await orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } });
  const findings = [
    { file: 'src/cache.cjs', line: 12, severity: 'blocking', clause: 'a', what: 'expiry "never" fires' },
    { severity: 'should-fix', note: 'rename x' },
    'a bare string finding',
    { severity: 'note', extra: { deep: 1 } },
  ];
  await handBack(r.id, 'judge-plain', dir, { verdict: 'refuted', summary: 'the expiry is dead code', findings });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  const lines = f.spec.split('\n');
  assert.ok(lines[0].startsWith(`Fix the findings of review ${r.id} on task ${w.id} (original ask, task ${w.id}`), lines[0]);
  assert.match(lines[0], /and the should-fix findings with them/, 'the smaller findings are mended in the same round');
  assert.strictEqual(lines[1], 'The reviewer said: the expiry is dead code');
  assert.strictEqual(lines[2], 'Findings:');
  assert.deepStrictEqual(lines.slice(3), [
    '- src/cache.cjs:12 [blocking, clause a] expiry "never" fires',
    '- [should-fix] rename x',
    '- a bare string finding',
    '- [note] extra: {"deep":1}',
    '',
    `The original ask, task ${w.id}, in full:`,
    SPEC,
  ]);
  assert.ok(!f.spec.includes('\\"') && !f.spec.includes('[{'), 'no escaped JSON in the spec');
  assert.strictEqual(count(f.spec, SPEC), 1);
});

test('a long original ask is cut to a brief, and the findings share the byte cap', async () => {
  const w = await orch.task.create({ spec: `ask ${'long '.repeat(200)}END`, acceptance: PASS });
  await handBack(w.id, 'plain-coder', dir, { branch: 'b', head: 'h' });
  await orch.task.evaluate({ task_id: w.id, worktree: dir });
  const r = await orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, 'judge-long', dir, { verdict: 'refuted', summary: 's', findings: Array.from({ length: 40 }, (_, i) => ({ severity: 'blocking', file: `f${i}.js`, what: 'w'.repeat(50) })) });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  assert.ok(f.spec.includes('END') && f.spec.endsWith(w.spec), 'the original ask is carried in full, last');
  assert.ok(Buffer.byteLength(f.spec) < 4096 + 600 + Buffer.byteLength(w.spec), `${Buffer.byteLength(f.spec)} bytes: the findings keep their cap, the ask is added whole`);
});

test('a finding in the shape reviewers hand back (severity, clause, what, evidence) keeps its evidence on the line', async () => {
  const w = await orch.task.create({ spec: 'unarchive a client', acceptance: PASS });
  await handBack(w.id, 'plain-coder', dir, { branch: 'b', head: 'h' });
  await orch.task.evaluate({ task_id: w.id, worktree: dir });
  const r = await orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } });
  const findings = [
    { severity: 'blocking', clause: 'a', what: 'exit 0 for a project whose client is archived', evidence: 'lib/clients.js:88 probe: tock project unarchive p1 exited 0' },
    { severity: 'should-fix', what: 'help text omits the flag', where: 'lib/help.js:40' },
  ];
  await handBack(r.id, 'judge-evidence', dir, { verdict: 'refuted', summary: 'archived client', findings });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  const lines = f.spec.split('\n').slice(3, -3);
  assert.deepStrictEqual(lines, [
    '- [blocking, clause a] exit 0 for a project whose client is archived -- evidence: lib/clients.js:88 probe: tock project unarchive p1 exited 0',
    '- [should-fix] help text omits the flag -- where: lib/help.js:40',
  ]);
});

test('a finding with a title reads as its title, with the detail after it', async () => {
  const w = await orch.task.create({ spec: 'titled findings', acceptance: PASS });
  await handBack(w.id, 'plain-coder', dir, { branch: 'b', head: 'h' });
  await orch.task.evaluate({ task_id: w.id, worktree: dir });
  const r = await orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, 'judge-title', dir, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', title: 'expiry never fires', where: 'src/c.cjs:3' }, { severity: 'should-fix', title: 'rename x', detail: 'the old name is kept' }] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  assert.deepStrictEqual(f.spec.split('\n').slice(3, -3), ['- [blocking] expiry never fires -- where: src/c.cjs:3', '- [should-fix] rename x -- detail: the old name is kept']);
});

test('a fix made from a review after a hand-made fix of a fix repairs the original work, and its answer is matched there', async () => {
  const w = await orch.task.create({ spec: 'chain root work', acceptance: PASS });
  await handBack(w.id, 'c-chain-0', dir);
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id, worktree: dir })).state, 'done');
  const hand = await orch.task.create({ spec: 'hand-made fix', acceptance: PASS, repairs: w.id, depends_on: [w.id] });
  await handBack(hand.id, 'c-chain-h', dir);
  assert.strictEqual((await orch.task.evaluate({ task_id: hand.id, worktree: dir })).state, 'done');
  const mid = await orch.task.create({ spec: 'hand-made fix of the fix', acceptance: PASS, repairs: hand.id, depends_on: [hand.id] });
  await handBack(mid.id, 'c-chain-1', dir);
  assert.strictEqual((await orch.task.evaluate({ task_id: mid.id, worktree: dir })).state, 'done');
  const r = await orch.task.create({ spec: 'review of the chain', depends_on: [mid.id], acceptance: { verdict: true } });
  await handBack(r.id, 'j-chain', dir, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'n' }] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  assert.strictEqual(f.repairs, w.id, 'the root, not the intermediate fix');
  assert.match(f.spec, new RegExp(`a fix of task ${w.id}`));
  const again = await orch.task.fixFromReview({ review_id: r.id });
  assert.deepStrictEqual([again.id, again.existing], [f.id, true], 'the same review is answered by that fix, no round spent');
});

test('rules in the last paragraph of the original spec reach the fix: the whole ask is carried, once, and the size is shown', async () => {
  const RULES = 'RULES: never put a Co-Authored-By line on a commit; run the full suite before you hand back.';
  const spec = `Rework the cache.\n\n${'Background paragraph. '.repeat(120)}\n\n${RULES}`;
  const w = await orch.task.create({ spec, acceptance: PASS });
  await handBack(w.id, 'plain-coder', dir, { branch: 'b', head: 'h' });
  await orch.task.evaluate({ task_id: w.id, worktree: dir });
  const r = await orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, 'judge-rules', dir, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', file: 'a.js', what: 'broken' }] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id });
  assert.ok(f.spec.includes(RULES), 'the rules in the last paragraph are in the fix');
  assert.ok(f.spec.endsWith(spec), 'the original ask is whole');
  assert.strictEqual(count(f.spec, RULES), 1);
  await orch.task.cancel({ task_id: f.id, reason: 'so a new fix is written' }); // an open fix would be returned as it stands (existing)
  const g = await orch.task.fixFromReview({ review_id: r.id, spec: 'my own words' });
  assert.notStrictEqual(g.existing, true, 'a new fix was written');
  assert.notStrictEqual(g.id, f.id);
  assert.strictEqual(g.spec, 'my own words', 'an orchestrator-written spec is used as written');
});
