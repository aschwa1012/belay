'use strict';
// done-log-index.test.cjs — status counts a run's tasks and integrations to say whether last_done is current; the two counts are answered by indexes
// (ix_task_run, ix_integration_run), which a store from before them gains on open. An older store keeps its rows.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { core, sandbox, cleanup } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const DL = core('done-log.cjs');

test('an older store gains the run indexes on open, keeps its rows, and the counts use them', () => {
  const d = sandbox();
  try {
    const f = path.join(d, 'memory.db');
    const mod = path.join(d, 'base-schema.cjs');
    fs.writeFileSync(mod, fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'v0.1.0', 'src', 'core', 'schema.cjs'), 'utf8'));
    const db = new DatabaseSync(f);
    require(mod).ensureSchema(db);
    db.prepare("INSERT INTO task(id, run_id, spec, state, written_at, written_by) VALUES ('old-t', 'r0', 'an old task', 'open', 1, 'orchestrator')").run();
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '2')").run();
    const idx = (n) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(n);
    assert.ok(!idx('ix_task_run') && !idx('ix_integration_run'));
    db.close();
    const s = new Store(f, { stamp: true });
    try {
      for (const n of ['ix_task_run', 'ix_integration_run']) assert.ok(s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(n), n + ' exists after open');
      assert.strictEqual(s.p("SELECT spec FROM task WHERE id = 'old-t'").get().spec, 'an old task');
      const plan = s.db.prepare("EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT id) AS n FROM task WHERE run_id = ?").all('r0').map((r) => r.detail).join(' ');
      assert.match(plan, /ix_task_run/, plan);
      const planI = s.db.prepare("EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT id) AS n FROM integration WHERE run_id = ?").all('r0').map((r) => r.detail).join(' ');
      assert.match(planI, /ix_integration_run/, planI);
    } finally { s.close(); }
  } finally { cleanup(d); }
});

test('current counts the run\'s tasks and integrations: a new integration makes it false, a rewrite of a row does not', () => {
  const d = sandbox();
  try {
    const s = new Store(path.join(d, 'memory.db'), { stamp: true });
    try {
      const E = { store: s };
      const task = (id, state) => s.p("INSERT INTO task(id, run_id, spec, state, written_at, written_by) VALUES (?, 'r1', 'x', ?, 1, 'orchestrator')").run(id, state);
      const integ = (id, state) => s.p("INSERT INTO integration(id, run_id, state, written_at, written_by) VALUES (?, 'r1', ?, 1, 'orchestrator')").run(id, state);
      task('a', 'open'); task('b', 'released'); integ('i1', 'merging');
      const msg = JSON.stringify({ works: 2, basis: { tasks: 2, integrations: 1 } });
      s.p("INSERT INTO memory_event(id, run_id, kind, key, ok, message, written_at, written_by) VALUES ('me-1', 'r1', 'run_done', 'i1@3', 1, ?, 1, 'harness')").run(msg);
      assert.strictEqual(DL.statusOf(E, 'r1').last_done.current, true);
      task('a', 'released'); integ('i1', 'merged'); s.p("UPDATE integration SET removed_at = 5 WHERE id = 'i1'").run(); // rows rewritten, and a worktree removal marks the row
      assert.strictEqual(DL.statusOf(E, 'r1').last_done.current, true, 'no new task and no new integration');
      integ('i2', 'merging');
      assert.strictEqual(DL.statusOf(E, 'r1').last_done.current, false, 'a new integration');
    } finally { s.close(); }
  } finally { cleanup(d); }
});
