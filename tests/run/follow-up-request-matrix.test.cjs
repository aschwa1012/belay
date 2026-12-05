'use strict';
require('../helpers/tmp.cjs');
// follow-up-request-matrix.test.cjs -- every state a request for one more follow-up can meet, each answered with its cause and a remedy that works, and the two
// interleavings the earlier designs lost: a request skipped once is carried out on the next pass, and a second review of the work landing between a pass's claim
// and its write still leaves one follow-up. Through the real core and the real plan executor; no process runs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');

const test = guarded(nodeTest);
const ask = (core, id, extra = {}) => core.task.fixFromReview({ review_id: id, follow_up: true, ...extra });
const refused = (p, code, remedy) => assert.rejects(p, (e) => e.code === code && remedy.test(e.message), `expected ${code} naming ${remedy}`);
const count = async (e, run = true) => (await F.followUps(e)).length;

test('no such review, and a task that is not a review, are refused before anything is written', async () => {
  const e = await M.env({ label: 'furm-find' });
  try {
    const s = await F.held(e, { cap: 0 });
    await refused(ask(e.orch, 'no-such-review'), 'E_NOT_FOUND', /no task row/);
    await refused(ask(e.orch, s.t.id), 'E_ARGS', /review task/);
    assert.strictEqual(await count(e), 0);
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_request%'")[0].n, 0, 'no request row');
  } finally { await e.close(); }
});

test('a review with no should-fix finding for the work is refused: there is nothing to ask for', async () => {
  const e = await M.env({ label: 'furm-nofind' });
  try {
    const s = await F.held(e, { cap: 0 });
    const r2 = await M.reviewed(e, s.t, 'r2', 'holds', { findings: [], judge: 'rv' });
    await refused(ask(e.orch, r2.review.id), 'E_ARGS', /no should-fix finding[\s\S]*task_create/);
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_request%'")[0].n, 0);
  } finally { await e.close(); }
});

test('the work\'s deciding review no longer holds: refused, and the message names it', async () => {
  const e = await M.env({ label: 'furm-state' });
  try {
    const s = await F.held(e, { cap: 0 });
    await M.reviewed(e, s.t, 'r3', 'refuted', { judge: 'rv' }); // a later review of the same work refutes it: the work's review decides
    await refused(ask(e.orch, s.review.id), 'E_PRECONDITION', /review is refuted/);
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_request%'")[0].n, 0);
  } finally { await e.close(); }
});

test('only the orchestrator asks: a worker\'s call is refused', async () => {
  const e = await M.env({ label: 'furm-role' });
  try {
    const s = await F.held(e, { cap: 0 });
    const w = await e.worker('rv9');
    await assert.rejects(ask(w, s.review.id), (x) => x.code === 'E_ROLE', 'a worker is refused');
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_request%'")[0].n, 0);
  } finally { await e.close(); }
});

test('a follow-up made within the limit and then cancelled is not counted: the same call makes a fresh one, not a request', async () => {
  const e = await M.env({ label: 'furm-answered' });
  try {
    const s = await F.held(e, { cap: 1 });
    const made = await ask(e.orch, s.review.id); // within the limit: an ordinary follow-up, in a tree of its own
    assert.ok(made.follows_up, 'made, not requested');
    await e.orch.task.cancel({ task_id: made.id, reason: 'not wanted' });
    const again = await ask(e.orch, s.review.id);
    assert.ok(again.follows_up && again.id !== made.id && !again.follow_up_requested, 'a cancelled follow-up leaves the room it took');
    assert.strictEqual(again.follow_ups_left, 0);
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_request%'")[0].n, 0, 'no request row');
  } finally { await e.close(); }
});

test('the run has ended: a request is refused and writes nothing', async () => {
  const e = await M.env({ label: 'furm-ended' });
  try {
    const s = await F.held(e, { cap: 0 });
    await e.orch.run.end({ exit_reason: 'done' });
    await assert.rejects(ask(e.orch, s.review.id), (x) => /already ended/.test(x.message) && /nothing was written/.test(x.message), 'refused by the core before the request is looked at');
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_request%'")[0].n, 0);
  } finally { await e.close(); }
});

// A claim of the plan's follow_up step that is skipped once (here: the builder is still coming up) is retaken: the request is a fact on the review row, so the
// skip does not close it, even on the first rows of a fresh store.
test('race: a requested follow-up skipped once is carried out on the next pass', async () => {
  const e = await M.env({ label: 'furm-skip' });
  try {
    const s = await F.held(e, { cap: 0 });
    await ask(e.orch, s.review.id);
    await e.tick(); // the work merges
    const row = (state) => ({ id: 'builder-1', substrate: 'claude-code', pid: process.pid, state, session_id: 's-builder-1', last_event_at: Date.now(), worktree: s.wt });
    await e.orch.worker.write(row('starting'));
    const out = await e.tick();
    assert.deepStrictEqual(out.steps.filter((x) => x.step === 'follow_up').map((x) => x.outcome), ['skipped'], JSON.stringify(M.stepsOf(e).map((x) => [x.step, x.outcome, x.error])));
    assert.strictEqual(await count(e), 0, 'nothing made yet');
    await e.orch.worker.write(row('idle'));
    for (let i = 0; i < 3 && !(await count(e)); i++) await e.tick();
    assert.strictEqual(await count(e), 1, `retaken: ${JSON.stringify(M.stepsOf(e).map((x) => [x.step, x.outcome, x.error]))}`);
  } finally { await e.close(); }
});
// A second review of the work holds with its own should-fix finding between one pass's claim and its write. Both reviews' findings are quoted in the one follow-up.
test('race: a second review of the work landing between a pass\'s claim and its write leaves one follow-up in the tree', async () => {
  const e = await M.env({ label: 'furm-two' });
  try {
    const s = await F.held(e, { cap: 0 });
    await ask(e.orch, s.review.id);
    await e.tick(); // the work merges
    let hit, open; const reached = new Promise((r) => { hit = r; }), door = new Promise((r) => { open = r; });
    const h = e.h, copy = (o) => { const c = {}; for (const k of Object.keys(o)) c[k] = typeof o[k] === 'function' ? o[k].bind(o) : o[k]; return c; };
    let used = false;
    const stalled = copy(h);
    stalled.policyAs = (seq) => {
      const core = h.policyAs(seq), task = copy(core.task);
      task.fixFromReview = async (a) => { if (!used && a.follow_up) { used = true; hit(); await door; } return core.task.fixFromReview(a); };
      return new Proxy({}, { get: (_, k) => (k === 'task' ? task : core[k]) });
    };
    const first = e.exec({}, stalled).tick();
    await reached;
    await M.reviewed(e, s.t, 'r2', 'holds', { findings: F.should('a second finding'), judge: 'rv' });
    await e.exec().tick(); // another pass reads the rows with the second review in them
    open();
    await first;
    for (let i = 0; i < 2; i++) await e.tick();
    const fus = await F.followUps(e);
    assert.strictEqual(fus.length, 1, `one follow-up: ${JSON.stringify(M.stepsOf(e).map((x) => [x.step, x.outcome, x.error]))}`);
    const unmerged = fus.filter((t) => !(t.integration && t.integration.state === 'merged'));
    assert.strictEqual(unmerged.length, 1, 'one unmerged follow-up in the work\'s tree');
  } finally { await e.close(); }
});
test('a request is used up by the follow-up it brought, even a cancelled one: a later claim for the same review is past the limit again', async () => {
  const e = await M.env({ label: 'furm-used' });
  try {
    const s = await F.held(e, { cap: 0 });
    await ask(e.orch, s.review.id);
    await e.tick(); // the work merges
    await e.tick(); // the plan makes the requested follow-up
    const [made] = await F.followUps(e);
    assert.ok(made, 'made on the request');
    await e.orch.task.cancel({ task_id: made.id, reason: 'not wanted' });
    const again = await F.direct(e, s.t.id, s.review.id);
    assert.ok(again.err && again.err.code === 'E_FOLLOW_UPS', `refused past the limit: ${again.err ? again.err.code : JSON.stringify(again.made && again.made.id)}`);
    assert.strictEqual(await count(e), 0, 'no second follow-up');
    // the orchestrator's own call is not told the request still waits: it was answered, so it is refused naming the follow-up
    await refused(ask(e.orch, s.review.id), 'E_PRECONDITION', new RegExp(`already answered by follow-up ${made.id}`));
  } finally { await e.close(); }
});
test('without a request the plan never follows up a follow-up\'s own review, even with follow-ups left', async () => {
  const e = await M.env({ label: 'furm-own' });
  try {
    const s = await F.held(e, { cap: 3 });
    await e.tick(); // the work merges
    assert.deepStrictEqual(F.names(await e.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
    const [f1] = await F.followUps(e);
    await F.handIn(e, f1.id, s.wt, 'f1.txt');
    assert.deepStrictEqual(F.names(await e.tick()).filter((x) => x[0] === 'review'), [['review', 'done']]);
    const r2 = await F.reviewOf(e, f1.id), l = M.leaseOf(e, r2.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict: 'holds', summary: 'holds', findings: F.should('f1 misses a case') } });
    await F.evalIn(e, r2.id, e.dir);
    for (let i = 0; i < 3; i++) await e.tick();
    assert.strictEqual(await count(e), 1, `no follow-up of the follow-up: ${JSON.stringify(M.stepsOf(e).map((x) => [x.step, x.outcome]))}`);
  } finally { await e.close(); }
});

// The plan made follow-up F1 and takes its plan from the work. Amended to `policy: null` it takes none, so a request on its review would never be carried out and is refused;
// given a plan again it is driven and the request is accepted. The same reading the executor uses decides both.
test('a plan-made follow-up amended to null is freed: a request on its review is refused, and accepted once it has a plan again', async () => {
  const e = await M.env({ label: 'furm-null' });
  try {
    const s = await F.held(e, { cap: 1 });
    await e.tick(); // the work merges
    assert.deepStrictEqual(F.names(await e.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
    const [f1] = await F.followUps(e);
    await F.handIn(e, f1.id, s.wt, 'f1.txt');
    assert.deepStrictEqual(F.names(await e.tick()).filter((x) => x[0] === 'review'), [['review', 'done']]);
    const r2 = await F.reviewOf(e, f1.id), l = M.leaseOf(e, r2.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict: 'holds', summary: 'holds', findings: F.should('f1 misses a case') } });
    await F.evalIn(e, r2.id, e.dir);
    await e.orch.task.create({ id: f1.id, amend: true, policy: null });
    await refused(ask(e.orch, r2.id), 'E_FOLLOW_UPS', /amended to none[\s\S]*task_create/);
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_requests%'")[0].n, 0, 'nothing written');
    await e.orch.task.create({ id: f1.id, amend: true, policy: F.PLAN }); // the remedy the refusal names
    const got = await ask(e.orch, r2.id);
    assert.strictEqual(got.follow_up_requested.root, s.t.id);
  } finally { await e.close(); }
});