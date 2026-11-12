'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
require('../helpers/tmp.cjs'); // the temp guard first: this file makes temp directories
// integration-list-outcome.test.cjs — integration.list carries `outcome_at` (when an integration ended: the last row before a removal of its tree) and
// `began_seq` (the order the integrations began in), read as task.list reads them, so a removal row appended later moves neither.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { openCore } = require('../../src/core/index.cjs');

const RUN = 'run-o';

function plant(db, id, at, removedAt) {
  db.prepare("INSERT INTO integration(id, run_id, into_branch, head_sha, state, task_ids, merged, removed_at, written_at, written_by) VALUES (?, ?, 'belay/integrate/x', 'h', 'evaluated', '[]', '[]', ?, ?, 'orchestrator')").run(id, RUN, removedAt ?? null, at);
}

test('integration.list: a removal row appended after a later integration moves neither the first one\'s time nor the order they began in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-outcome-'));
  const dataDir = `${dir}/.belay`;
  try {
    const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
    try { await orch.run.attach({ adapter_pid: process.pid }); } finally { await orch.shutdownOwner(); await orch.close(); }
    const db = new DatabaseSync(`${dataDir}/memory.db`);
    try {
      plant(db, 'I1', 1000);
      plant(db, 'I2', 2000);
      plant(db, 'I1', 9000, 9000); // integration.remove: I1 again, later, with its tree removed
    } finally { db.close(); }
    const core = await openCore({ dataDir, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
    try {
      const { integrations } = await core.integration.list({ run_id: RUN });
      const by = Object.fromEntries(integrations.map((r) => [r.id, r]));
      assert.strictEqual(by.I1.written_at, 9000, 'the current row of I1 is the removal row');
      assert.strictEqual(by.I1.outcome_at, 1000, 'but its outcome is the last row before the removal');
      assert.strictEqual(by.I2.outcome_at, 2000);
      assert.ok(by.I1.began_seq < by.I2.began_seq, 'I1 began first');
    } finally { await core.shutdownOwner().catch(() => {}); await core.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
