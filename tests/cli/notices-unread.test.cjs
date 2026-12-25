'use strict';
require('../helpers/tmp.cjs');
// notices-unread.test.cjs: the owner refuses the memory reads (the operator check) and answers the others. The refusal is put in at the core's one read
// function; the store under it is real.

const { test } = require('node:test');
const assert = require('node:assert');
const { openCore } = require('../../src/core/index.cjs');
const N = require('../../src/cli/cmd-notices.cjs');
const { ROOT, sandbox, cleanup } = require('./stop-helpers.cjs');

const RUN = 'run-u';

test('with the memory reads refused, the other notices are answered and the gap is said', async () => {
  const dir = sandbox();
  const dataDir = `${dir}/.belay`;
  let proto = null;
  let read = null;
  try {
    const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
    try {
      await orch.run.attach({ adapter_pid: process.pid });
      await orch.worker.write({ id: 'w1', substrate: 'claude-code', pid: process.pid, state: 'running', started_at: Date.now() });
      await orch.worker.write({ id: 'w1', state: 'dead', exited_at: Date.now(), exit_code: 1, death_established_by: 'test' });
      for (proto = orch; !Object.hasOwn(proto, '_read');) proto = Object.getPrototypeOf(proto);
      read = proto._read;
    } finally { await orch.shutdownOwner(); await orch.close(); }
    const asked = [];
    proto._read = function refuse(method, params) {
      if (!method.startsWith('memory.')) return read.call(this, method, params);
      asked.push(method);
      return Promise.reject(Object.assign(new Error(`${method}: refused`), { code: 'E_UNBOUND', detail: { reason: 'operator_check', operator_cause: 'root_in_window' } }));
    };
    const r = await N.run({ argv: [RUN], cwd: ROOT, dataDir, dataDirGiven: true });
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual(r.json.events.map((e) => e.kind), ['worker_dead']);
    assert.strictEqual(r.json.not_read.cause, 'root_in_window');
    assert.match(r.text.replace(/\s+/g, ' '), /NOT READ: notes.*Start menu/);
    assert.strictEqual(asked.length, 1, 'a refused check is not asked again in the same command');
    const quick = await N.run({ argv: [RUN, '--without-notes'], cwd: ROOT, dataDir, dataDirGiven: true });
    assert.strictEqual(asked.length, 1, '--without-notes asks for nothing that needs the check');
    assert.deepStrictEqual(quick.json.events.map((e) => e.kind), ['worker_dead']);
    assert.strictEqual(quick.json.not_read, undefined, 'left out on purpose is not a failed read');
    assert.ok(quick.json.left_out.kinds.includes('notes_held'));
  } finally { if (read) proto._read = read; cleanup(dir); }
});
