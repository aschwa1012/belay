'use strict';
require('../helpers/tmp.cjs');
require('../helpers/git-env.cjs');
// work-lease-tree.test.cjs (mcp) — what the orchestrator reads through the real adapter (the fake executable stands in for
// Claude Code; no real session starts) when a builder wrote in another live task's tree: task_list's handoff names the
// tree, its task and the paths, and the release wake's clause says how many trees were written in, inside its 221 bytes.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { clause, summaryOf } = require('../../src/run/release-eval.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const git = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', windowsHide: true }); assert.strictEqual(r.status, 0, r.stderr); };

test('the orchestrator reads a write in a foreign tree on the task\'s handoff in task_list', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-wlt-')).replace(/[\\]/g, '/');
  const data = `${dir}/data`;
  const mk = (n) => { const p = `${dir}/${n}`; fs.mkdirSync(p); git(p, 'init', '-q'); fs.writeFileSync(`${p}/a.txt`, '1\n'); git(p, 'add', 'a.txt'); git(p, 'commit', '-q', '-m', 'base'); return p; };
  const mineWt = mk('mine'), otherWt = mk('other');
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid });
  const wk = async (id, wt) => { await core.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt }); return openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: 'live-1' }), embed: false }); };
  const other = await core.task.create({ spec: 'other', acceptance: PASS });
  const oc = await wk('w-other', otherWt);
  await oc.lease.release({ lease_id: (await core.task.assign({ task_id: other.id, worker_id: 'w-other' })).new_lease.id, reason: 'paused', result: { branch: 'o' } });
  await oc.close();
  const mine = await core.task.create({ spec: 'mine', acceptance: PASS });
  const mc = await wk('w-mine', mineWt);
  const a = await core.task.assign({ task_id: mine.id, worker_id: 'w-mine' });
  fs.writeFileSync(`${otherWt}/stray.txt`, 'x\n');
  await mc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'm' } });
  await mc.close(); await core.shutdownOwner(); await core.close();
  const ad = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();
  const r = (await ad.call('task_list', {})).structuredContent;
  const row = (r.tasks || r).find((x) => x.id === mine.id);
  const c = row.handoff.foreign_writes.changed;
  assert.deepStrictEqual([c.length, c[0].task_id, c[0].worktree, c[0].changed_paths, c[0].own_holder], [1, other.id, otherWt, ['stray.txt'], false]);
  const clean = (r.tasks || r).find((x) => x.id === other.id);
  assert.strictEqual(clean.handoff.foreign_writes, undefined, 'a hand-back that wrote nowhere else carries no fact in the listing');
  const ev = summaryOf({ ...row, state: 'done', results: { passed: true, executable: true, checks: [] } }); // the real row, through the wake's own summary
  assert.deepStrictEqual(ev.foreign, { n: 1, own: 0 });
  const line = clause([ev], 221);
  assert.match(line, /1 other tree changed\./);
  assert.doesNotMatch(line, /own holder/);
  const owned = clause([{ ...ev, foreign: { n: 2, own: 1 } }], 221);
  assert.match(owned, /2 other trees changed \(1 with their own holder\)/);
  assert.ok(Buffer.byteLength(line, 'utf8') <= 221);
});
