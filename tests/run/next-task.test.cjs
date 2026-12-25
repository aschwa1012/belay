'use strict';
require('../helpers/tmp.cjs');
// next-task.test.cjs: the plan restarts a reviewer that has handed its review back, to give it the next one. It is told that the next task comes, not to continue
// the finished one, and the end of that turn wakes nobody. Real core, run manager and adapter wiring; the fake Claude answers each message with one turn.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const RE = require('../../src/run/release-eval.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, workDone, reviewsOf, wired, waitFor, openCore, RUN } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);

test('a shared reviewer started again for its next review is told so, and the turn of the restart wakes nobody', async () => {
  const e = await env('next-task');
  process.env.FAKE_RECV_FILE = `${e.dir}/recv.jsonl`;
  try {
    const m = e.manager(), x = wired(e, m);
    const holder = (id) => { const l = e.raw('SELECT holder, released_at FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0]; return l && l.released_at == null ? l.holder : null; };
    const reviewed = async (work) => waitFor(async () => { await x.tick(); const r = reviewsOf(e, work.id)[0]; return r && holder(r.id) === 'rv' ? r.id : null; });
    const a = await workDone(e, { review: { spawn: { agent_type: 'reviewer', worker_id: 'rv' } } }, { label: 'a', builder: 'b-a' });
    const first = await reviewed(a.work);
    await m._waitTurn('rv', 20000);
    const own = await openCore({ dataDir: `${e.dir}/data`, caller: callerFor('worker', { worker_id: 'rv' }), embed: false });
    await own.lease.release({ lease_id: e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', first)[0].id, result: { verdict: 'holds', summary: 's', findings: [] } });
    await own.close();
    await e.h.task.evaluate({ task_id: first, worktree: a.tree, trigger: 'release' });
    await m.stop({ worker_id: 'rv', by: 'retire' });
    const w = m._worker('rv'), turns = w.turns, had = fs.readFileSync(process.env.FAKE_RECV_FILE, 'utf8').split('\n').length;

    const b = await workDone(e, { review: { worker: 'rv' } }, { label: 'b', builder: 'b-b' });
    const second = await reviewed(b.work);
    await waitFor(() => w.turns >= turns + 2);
    await w.queue;
    const texts = fs.readFileSync(process.env.FAKE_RECV_FILE, 'utf8').split('\n').slice(had - 1).filter(Boolean).map((l) => JSON.parse(l).text);
    assert.strictEqual(texts.length, 2, JSON.stringify(texts));
    assert.match(texts[0], new RegExp(`handed task ${first} back`));
    assert.doesNotMatch(texts[0], /Continue from|absolute path/);
    assert.ok(texts[1].includes(second), 'then its next task');

    const workers = (await e.h.worker.list({})).workers, seen = new Map();
    const end = async (turn) => (await RE.enrichWakes(e.h, RUN, [{ worker_id: 'rv', event: 'turn_end', turn, seq: turn }], seen, { workers })).length;
    await end(turns);
    assert.deepStrictEqual([await end(turns + 1), await end(turns + 2)], [0, 1], 'the turn of the restart is silent, the one after it is not');
  } finally { delete process.env.FAKE_RECV_FILE; await e.close(); }
});
