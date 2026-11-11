'use strict';
require('../helpers/tmp.cjs');
// closed-worker-tools.test.cjs — worker_stop, worker_message and worker_last_reply take exactly the arguments their schema names: an unknown one
// (the manager's internal `guard`, say) is refused E_ARGS naming it, before the manager sees it. Their listing bytes are unchanged.

const test = require('node:test');
const assert = require('node:assert');
const tools = require('../../src/mcp/tools.cjs');

const ARGS = { worker_stop: { worker_id: 'w1', mode: 'graceful', timeout_ms: 1000 }, worker_message: { worker_id: 'w1', text: 'hi', interrupt: false }, worker_last_reply: { worker_id: 'w1' } };

for (const [name, ok] of Object.entries(ARGS)) {
  test(`${name}: a named argument passes, an unknown one is refused E_ARGS naming it`, () => {
    assert.deepStrictEqual(tools.validateArgs(name, ok, { role: 'orchestrator' }), ok);
    assert.throws(() => tools.validateArgs(name, { ...ok, guard: true }, { role: 'orchestrator' }), (e) => e.code === 'E_ARGS' && e.detail.field === 'guard' && e.detail.reason === 'unknown_field' && /guard is not one of its arguments/.test(e.message));
  });
}
