'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// A Codex worker reports tokens, not dollars: its row's cost_usd is null (not priced), never 0, and every reader says so and counts it apart.
// The readers are given rows as an older store holds them (a Codex row that says 0).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const W = require('../../src/run/worker.cjs');
const WC = require('../../src/core/worker-cost.cjs');
const DS = require('../../src/run/done-summary.cjs');
const DRD = require('../../src/run/done-read.cjs');
const { workerRow } = require('../../src/cli/cmd-agents.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { cleanup } = require('../core/helpers.cjs');
const H = require('../cli/stop-helpers.cjs');

test('a new Codex worker record starts with no cost, and an adopted row that wrote 0 is written back null; Claude Code keeps its dollars', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-cost-a-')).split(path.sep).join('/');
  try {
    for (const substrate of ['codex', 'claude-code']) {
      const fresh = W.newWorkerRecord({ id: `n-${substrate}`, substrate, worktree: `${data}/wt`, dataDir: data });
      assert.strictEqual(W.rowOf(fresh, 'starting', { runId: 'r1', adapterPid: process.pid }).cost_usd, substrate === 'codex' ? null : 0, `new ${substrate}`);
    }
    const row = (substrate, cost) => ({ id: `w-${substrate}`, run_id: 'r1', substrate, state: 'idle', worktree: `${data}/wt`, turns: 2, input_tokens: 120, output_tokens: 20, cost_usd: cost, session_id: 's1' });
    for (const [substrate, cost, want] of [['codex', 0, null], ['claude-code', 0.5, 0.5]]) {
      const r = row(substrate, cost);
      const w = await W.adopt({ core: { worker: { get: async () => r } }, workerId: r.id, dataDir: data, runId: null });
      assert.strictEqual(W.rowOf(w, 'idle', { runId: 'r1', adapterPid: process.pid }).cost_usd, want, substrate);
    }
  } finally { cleanup(data); }
});

test('the readers: a Codex row is not priced whatever it holds, its tokens are shown, and a Claude Code 0 stays 0', () => {
  const cx = { id: 'cx', substrate: 'codex', state: 'idle', cost_usd: 0, input_tokens: 20, cache_read_tokens: 100, output_tokens: 20 };
  const cc = { id: 'cc', substrate: 'claude-code', state: 'idle', cost_usd: 0.1287 };
  assert.strictEqual(WC.reported(cx), null);
  assert.strictEqual(WC.reported(cc), 0.1287);
  assert.strictEqual(WC.reported({ substrate: 'claude-code', cost_usd: 0 }), 0);
  assert.deepStrictEqual(WC.unpriced([cx, cx, cc]), { workers: 2, input_tokens: 40, cache_read_tokens: 200, output_tokens: 40 });
  const a = workerRow(cx, new Map(), null, { now: Date.now(), pending: new Set() });
  assert.strictEqual(a.cost_usd, null, 'belay agents: no dollars for a Codex row that says 0');
  assert.match(a.cost_note, /20 input, 100 cached, 20 output/);
  assert.strictEqual(workerRow(cc, new Map(), null, { now: Date.now(), pending: new Set() }).cost_usd, 0.1287);
  const none = { id: 'cx', substrate: 'codex', cost_usd: 0, input_tokens: null, output_tokens: null, cache_read_tokens: null };
  assert.match(WC.note(none), /tokens not recorded/, 'a column never recorded is not 0');
  assert.strictEqual(WC.unpriced([none]).unrecorded, 1);
});

test('the closing wake, record and report: Codex workers are left out of the dollars and counted beside them', async () => {
  const cx = (id) => ({ id, run_id: 'r1', substrate: 'codex', cost_usd: 0, input_tokens: 20, cache_read_tokens: 100, output_tokens: 20 });
  const cc = { id: 'cc', run_id: 'r1', substrate: 'claude-code', cost_usd: 0.1287 };
  const extra = await DS.extraOf({ worker: { list: async () => ({ workers: [cc, cx('a'), cx('b'), cx('c')] }) }, task: { list: async () => ({ tasks: [] }) } }, 'r1');
  assert.strictEqual(extra.cost_usd, 0.1287);
  assert.strictEqual(extra.unpriced.workers, 3);
  assert.strictEqual(DS.pricedCost([cx('a'), cx('b')]), null, 'every worker Codex: no dollar figure at all');
  const report = DRD.derive({ all: [], integrations: [], steps: [] }, { run: { id: 'r1' }, workers: [cc, cx('a'), cx('b')], last_done: {} });
  assert.strictEqual(report.cost.workers_usd, 0.13, 'the priced sum');
  assert.deepStrictEqual(report.cost.workers_not_priced, { workers: 2, tokens: 280 }, 'and the Codex count beside it');
  const base = { works: 1, planned_works: 1, merged: { total: 1, planned: 1, follow_ups: 0, other: 0, via_fix: 0, via_conflict_fix: 0 }, follow_ups: [], fix_tasks: { fix: 0, conflict: 0 }, reviews: { held: 1, refuted: 0, unjudged: 0 },
    should_fix_open: { findings: 0, tasks: [] }, not_merged: [], agents: { builders: 1, reviewers: 1, spawned: 4 }, plan_merges: true };
  const opts = { own: 'belay/integrate/r1', sha: '01234567', checks: 'checks passed', integrates: true };
  assert.match(DS.textOf({ ...base, workers_cost_usd: 0.13, workers_not_priced: { workers: 3, tokens: 420 } }, opts), /\+ 3 Codex not priced/);
  assert.doesNotMatch(DS.textOf({ ...base, workers_cost_usd: 0.13 }, opts), /Codex/, 'no Codex worker: the text is what it was');
});

test('status and belay workers: a Codex row that says 0 is null (and carries its cached tokens); a Claude Code zero stays 0', async () => {
  const dir = H.sandbox(), dataDir = `${dir}/.belay`;
  try {
    const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-wk', pid: process.pid } });
    try {
      await core.run.attach({ adapter_pid: process.pid });
      await core.worker.write({ id: 'cc', substrate: 'claude-code', pid: process.pid, state: 'running', started_at: 1 });
      await core.worker.write({ id: 'cc', state: 'dead', exited_at: 2, cost_usd: 0 });
      await core.worker.write({ id: 'cx', substrate: 'codex', pid: process.pid, state: 'running', started_at: 1 });
      await core.worker.write({ id: 'cx', state: 'dead', exited_at: 2, cost_usd: 0, input_tokens: 4, cache_read_tokens: 9 });
      const st = (await core.status.get({})).workers;
      assert.strictEqual(st.find((w) => w.id === 'cx').cost_usd, null);
      assert.strictEqual(st.find((w) => w.id === 'cx').cache_read_tokens, 9);
      assert.strictEqual(st.find((w) => w.id === 'cc').cost_usd, 0);
      assert.ok(!('cache_read_tokens' in st.find((w) => w.id === 'cc')), 'a Claude Code entry keeps its shape');
    } finally { await core.shutdownOwner(); await core.close(); }
    const run = (extra) => spawnSync(process.execPath, [H.CLI, 'workers', '--all', ...extra, '--data', dataDir], { cwd: H.ROOT, windowsHide: true, encoding: 'utf8' }).stdout;
    const j = JSON.parse(run(['--json'])).workers;
    assert.strictEqual(j.find((w) => w.id === 'cx').cost_usd, null);
    assert.strictEqual(j.find((w) => w.id === 'cc').cost_usd, 0);
    const lines = run([]).split('\n');
    assert.match(lines.find((l) => l.startsWith('cx')), /not priced/);
    assert.doesNotMatch(lines.find((l) => l.startsWith('cc')), /not priced/);
  } finally { H.cleanup(dir); }
});

