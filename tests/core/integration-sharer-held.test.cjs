'use strict';
require('../helpers/tmp.cjs');
// integration-sharer-held.test.cjs -- a merge of a branch takes every commit on it, so integration.merge refuses a branch that carries the commits of a
// done task whose work is not held (a refuted or unanswered review, or a plan that asks for a review none has made). Real core and real git.
// The case table: B works in A's tree (tree_of), A is merged alone. `before` is what the line did (every row merged: it asked only whether B was done);
// `after` is asserted. Every after is the same or stricter. force changes nothing for a sharer (it admits listed tasks that are not done, and never
// a sharer, as before). A cancelled sharer is not changed here. Nothing here reads git history.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest); // a longer hang guard than the runner's 60 s; see guarded

const { openCore } = core('index.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
let dir, repo, orch, n = 0;

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, fix_hard_cap: 3, fix_hard_cap_source: 'run spec' });
});
after(async () => { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } });

async function handBack(taskId, workerId, worktree, result) {
  await orch.worker.write({ id: workerId, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${workerId}`, last_event_at: Date.now(), worktree });
  const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: workerId }), embed: false });
  try {
    const a = await orch.task.assign({ task_id: taskId, worker_id: workerId });
    await c.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  } finally { await c.close(); }
}
const done = async (id, tree, file, extra = {}) => {
  write(tree, file, `${file}\n`); commit(tree, `task ${id}`);
  await handBack(id, `c-${id.slice(0, 8)}-${++n}`, tree, { branch: 'b' });
  assert.strictEqual((await orch.task.evaluate({ task_id: id })).state, 'done');
  return extra;
};
async function review(on, verdict) {
  const r = await orch.task.create({ spec: `review ${on}`, depends_on: [on], acceptance: { verdict: true } });
  if (verdict) {
    await handBack(r.id, `j-${r.id.slice(0, 8)}-${++n}`, dir, { verdict, summary: 's', findings: [] });
    await orch.task.evaluate({ task_id: r.id, worktree: dir });
  }
  return r;
}

const PLANS = { planned: { review: { worker: 'rv' } }, 'planned-merge-only': { build: null, review: null, fix: null, re_review: null, integrate: 'on_hold' } };
// A done in its own tree, B done in A's tree; B is then put in `how`.
async function scene(how) {
  const a = await orch.task.worktreeCreate({ task_id: (await orch.task.create({ spec: 'a', acceptance: PASS })).id });
  const tree = a.worktree.path;
  await done(a.id, tree, `a${++n}.txt`);
  const b = await orch.task.create({ spec: 'b', acceptance: PASS, tree_of: a.id, depends_on: [a.id], ...(PLANS[how] ? { policy: PLANS[how] } : {}) });
  if (how === 'cancelled') { // done is final, so a cancelled sharer was cancelled before it was judged, with its commits left on the branch
    write(tree, `b${++n}.txt`, 'b\n'); commit(tree, `task ${b.id}`);
    await orch.task.cancel({ task_id: b.id, reason: 'not needed' });
    return { a: a.id, b: b.id, extra: null };
  }
  await done(b.id, tree, `b${++n}.txt`);
  let extra = null;
  if (how === 'pending') await review(b.id, null);
  if (['refuted', 'fix-open', 'fix-done', 'fix-held'].includes(how)) await review(b.id, 'refuted');
  if (how === 'holds') await review(b.id, 'holds');
  if (how.startsWith('fix-')) {
    const rv = (await orch.task.list({})).tasks.find((t) => t.id === b.id).review.review_id;
    const fix = await orch.task.fixFromReview({ review_id: rv });
    if (how !== 'fix-open') await done(fix.id, tree, `fix${++n}.txt`);
    if (how === 'fix-held') await review(fix.id, 'holds');
    extra = fix.id;
  }
  return { a: a.id, b: b.id, extra };
}
const merge = (ids, o = {}) => orch.integration.merge({ task_ids: ids, ...o });

// how -> [before, after]: the sharer is the only thing that differs.
const TABLE = {
  'none (no plan)': ['none', 'merged', 'merged'],
  planned: ['planned', 'merged', 'refused'],
  'plan merges on a hold, no review': ['planned-merge-only', 'merged', 'refused'],
  pending: ['pending', 'merged', 'refused'],
  refuted: ['refuted', 'merged', 'refused'],
  holds: ['holds', 'merged', 'merged'],
  'fix-open': ['fix-open', 'refused', 'refused'],
  'fix-done, not re-reviewed': ['fix-done', 'merged', 'refused'],
  'fix-done, re-review holds': ['fix-held', 'merged', 'merged'],
  cancelled: ['cancelled', 'merged', 'merged'],
};
const RANK = { merged: 0, refused: 1 };
const FORCED = ['none (no plan)', 'pending']; // force is inert for a sharer: proven once on a merged state and once on a refused one

for (const [label, [how, was, now]] of Object.entries(TABLE)) {
  for (const forced of FORCED.includes(label) ? [false, true] : [false]) {
    test(`sharer ${label}, ${forced ? 'forced' : 'not forced'}: line ${was}, now ${now}`, async () => {
      assert.ok(RANK[now] >= RANK[was], 'never looser than the line');
      const s = await scene(how);
      const o = forced ? { force: true, reason: 'merge anyway' } : {};
      if (now === 'merged') {
        const row = await merge([s.a], o);
        assert.strictEqual(row.state === 'merged' || row.state === 'evaluated', true);
        assert.ok(row.merged.some((m) => m.task_id === s.a));
        assert.ok(row.forced == null, 'a merge nothing forced is not recorded as forced');
        const bi = (await orch.task.list({})).tasks.find((t) => t.id === s.b).integration;
        if (how !== 'cancelled') assert.strictEqual(bi.via, s.a, 'a held sharer lands with its branch');
      } else {
        const rows = (await orch.integration.list({})).integrations.length;
        await assert.rejects(merge([s.a], o), (e) => {
          assert.strictEqual(e.code, 'E_PRECONDITION');
          const who = how === 'fix-open' ? [s.extra] : [s.b, s.extra];
          assert.ok(who.includes(e.detail.sharer_task_id || e.detail.open_task_id), 'names the sharer');
          assert.ok(who.some((id) => id && e.message.includes(`task ${id}`)));
          if (how !== 'fix-open') assert.match(e.message, /list it in task_ids/);
          return true;
        });
        assert.strictEqual((await orch.integration.list({})).integrations.length, rows, 'a refused merge writes nothing');
        const bi = (await orch.task.list({})).tasks.find((t) => t.id === s.b).integration;
        assert.notStrictEqual(bi.state, 'merged', 'never shown merged via the branch');
      }
    });
  }
}

test('naming the sharer in the call merges its work too, as merging it alone always did', async () => {
  const s = await scene('refuted');
  const row = await merge([s.a, s.b]);
  const got = row.merged.map((m) => m.task_id); assert.ok(got.includes(s.a) && got.includes(s.b));
});

// The refusal names its ways out; each one is taken here and the merge then goes through. Cancelling a done task is not one (E_TASK_DONE), and the
// text no longer offers it. The sharer's id is the text's last word, so a cut that keeps head and tail keeps it.
async function answerReview(b, verdict) {
  const rv = (await orch.task.list({})).tasks.find((t) => t.id === b).review.review_id;
  await handBack(rv, `j-${rv.slice(0, 8)}-${++n}`, dir, { verdict, summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: rv, worktree: dir });
}
const WAYS = {
  'fix it and review the fix': async (s) => {
    const rv = (await orch.task.list({})).tasks.find((t) => t.id === s.b).review.review_id;
    const fix = await orch.task.fixFromReview({ review_id: rv });
    await done(fix.id, (await orch.task.get({ task_id: s.a })).worktree.path, `fix${++n}.txt`);
    await review(fix.id, 'holds');
  },
  'answer its pending review': async (s) => { await answerReview(s.b, 'holds'); },
  'make its review': async (s) => { await review(s.b, 'holds'); },
  'list it in task_ids': async (s) => { const row = await merge([s.a, s.b]); assert.ok(row.merged.some((m) => m.task_id === s.b)); return true; },
};
// "list it in task_ids" is the same remedy for every state, so it is taken once (on refuted).
const WAYS_OUT = { refuted: ['fix it and review the fix', 'list it in task_ids'], pending: ['answer its pending review'], planned: ['make its review'], 'planned-merge-only': ['make its review'] };
for (const [how, ways] of Object.entries(WAYS_OUT)) {
  for (const way of ways) {
    test(`sharer ${how}: refused, then "${way}", then the merge goes through`, async () => {
      const s = await scene(how);
      await assert.rejects(merge([s.a]), (e) => {
        assert.strictEqual(e.code, 'E_PRECONDITION');
        assert.doesNotMatch(e.message, /cancel/, 'a done task cannot be cancelled, so the text does not offer it');
        assert.ok(e.message.endsWith(`; sharer ${s.b}`), 'the sharer is the last word');
        assert.ok(e.message.includes(`integrate task ${s.a} again`));
        return true;
      });
      if (await WAYS[way](s)) return;
      const row = await merge([s.a]);
      assert.ok(row.merged.some((m) => m.task_id === s.a));
      assert.strictEqual((await orch.task.list({})).tasks.find((t) => t.id === s.b).integration.via, s.a);
    });
  }
}

test('cancelling a done sharer is refused, which is why the refusal does not offer it', async () => {
  const s = await scene('refuted');
  await assert.rejects(orch.task.cancel({ task_id: s.b, reason: 'x' }), (e) => e.code === 'E_TASK_DONE');
});

test('a branch with no sharer is as before', async () => {
  const a = await orch.task.worktreeCreate({ task_id: (await orch.task.create({ spec: 'solo', acceptance: PASS })).id });
  await done(a.id, a.worktree.path, `solo${++n}.txt`);
  await review(a.id, 'refuted'); // its own review is the plan executor's to read, never this merge's
  assert.ok((await merge([a.id])).merged.some((m) => m.task_id === a.id));
});

// A sharer a policy step made (a same-tree row with no plan of its own) acts under the plan of the work it depends on, so it is judged by that plan.
// Core reads that plan from its own rows (sharer-held.cjs planOf); this pins it against the plan executor's read (run/policy-wakes.cjs policyOf) over the
// states above, so the two cannot drift, and pins the refusal for a policy-made sharer under a root plan that reviews or integrates on a hold.
async function madeScene(plan) {
  const a = await orch.task.worktreeCreate({ task_id: (await orch.task.create({ spec: 'a', acceptance: PASS, policy: plan })).id });
  const tree = a.worktree.path;
  await done(a.id, tree, `a${++n}.txt`);
  const h = orch.harness();
  const trig = { table: 'task', id: a.id, seq: (await orch.task.get({ task_id: a.id })).seq };
  const seq = (await h.policy.claim({ step: 'build', trigger: trig, task_id: a.id })).row.seq;
  const b = await h.policyAs(seq).task.create({ spec: 'b by policy', acceptance: PASS, tree_of: a.id, depends_on: [a.id] });
  await h.policy.finish({ seq, outcome: 'done', row_ref: `task:${b.id}` });
  assert.ok(!b.policy, 'the sharer carries no plan of its own');
  await done(b.id, tree, `b${++n}.txt`);
  return { a: a.id, b: b.id };
}
const MADE_PLANS = { 'a root plan with a review step': { review: { worker: 'rv' } }, 'a root plan that merges on a hold': { build: null, review: null, fix: null, re_review: null, integrate: 'on_hold' } };
for (const [label, plan] of Object.entries(MADE_PLANS)) {
  test(`a policy-made sharer with no review of its own under ${label}: the merge of the branch is refused naming it`, async () => {
    const s = await madeScene(plan);
    await assert.rejects(merge([s.a]), (e) => {
      assert.strictEqual(e.code, 'E_PRECONDITION');
      assert.strictEqual(e.detail.sharer_task_id, s.b);
      assert.ok(e.message.endsWith(`; sharer ${s.b}`));
      return true;
    });
    assert.ok((await merge([s.a, s.b])).merged.some((m) => m.task_id === s.b), 'listing it is the way out');
  });
}

// One test per group of states, each with its own limit: a scene builds a real repo and several tasks, so the whole table in one test took about 22 s
// alone and passed 60 s under the full suite. Every state and the same comparison stay; the count of ids looked at is asserted over all groups below.
const SAME_PLAN_GROUPS = [['none', 'planned', 'planned-merge-only'], ['pending', 'refuted', 'holds'], ['fix-done', 'fix-held', 'cancelled'], ['made plans']];
let lookedTotal = 0;
for (const group of SAME_PLAN_GROUPS) {
  test(`the plan core reads for a sharer is the plan the executor reads, over the states ${group.join(', ')}`, async () => {
    const PW = require('../../src/run/policy-wakes.cjs');
    const SH = core('sharer-held.cjs');
    const TD = core('task-derived.cjs');
    const E = orch.owner.engine;
    const ids = [];
    if (group[0] === 'made plans') for (const plan of Object.values(MADE_PLANS)) ids.push((await madeScene(plan)).b);
    else for (const how of group) {
      const s = await scene(how);
      ids.push(s.b, s.extra);
    }
    const ctx = TD.context(E);
    const byId = new Map((await orch.task.list({})).tasks.map((t) => [t.id, t])); // the executor's rows: the derived ones
    let looked = 0;
    for (const id of ids.filter(Boolean)) {
      const mine = SH.planOf(E, ctx.all.find((t) => t.id === id), ctx);
      const theirs = PW.policyOf(byId.get(id), byId);
      assert.deepStrictEqual([!!(mine && mine.review), (mine || {}).integrate || null], [!!(theirs && theirs.review), (theirs || {}).integrate || null], `task ${id}`);
      looked++;
    }
    assert.ok(looked >= group.length, 'every state of the group was looked at');
    lookedTotal += looked;
  });
}

test('the plan comparison looked at every state of the table', () => {
  assert.ok(lookedTotal >= 10);
});
