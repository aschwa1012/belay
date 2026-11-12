'use strict';
// run.attach: a run's fix_hard_cap and its fix_hard_cap_source are one fact. Both named, or neither (which carries both); one alone is
// refused E_ARGS and writes nothing, so a declared cap can never be erased or relabelled by an attach that names half of it.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { setup } = require('./lifecycle-env.cjs');
const { callerFor } = require('./helpers.cjs');

let T;
before(async () => { T = await setup(); });
after(() => T.close());

const DEFAULT = 'default, no run timeout';
const pairOf = async (who) => { const { run } = await T.call(who, 'run.get', {}); return [run.fix_hard_cap, run.fix_hard_cap_source]; };
const attachFor = (who) => (extra) => T.call(who, 'run.attach', { adapter_pid: process.pid, ...extra });
const refusedPair = (e) => e.code === 'E_ARGS' && /together/.test(e.message);

test('a source alone is refused, writes nothing, and the declared cap still refuses the 4th fix', async () => {
  const who = callerFor('orchestrator', { run_id: 'cp1' });
  const attach = attachFor(who);
  await attach({ max_fix_rounds: 1, fix_hard_cap: 3, fix_hard_cap_source: 'run spec' });
  const before = (await T.call(who, 'run.get', {})).epochs.length;
  await assert.rejects(attach({ fix_hard_cap_source: DEFAULT }), refusedPair);
  assert.deepStrictEqual(await pairOf(who), [3, 'run spec'], 'the row still reads the declared pair');
  assert.strictEqual((await T.call(who, 'run.get', {})).epochs.length, before, 'no row was written');
  const work = await T.call(who, 'task.create', { spec: 'w' });
  for (let i = 0; i < 3; i += 1) await T.call(who, 'task.create', { spec: `f${i}`, repairs: work.id });
  await assert.rejects(T.call(who, 'task.create', { spec: 'f4', repairs: work.id }), (e) => e.code === 'E_FIX_ROUNDS');
});

test('a cap alone is refused too: no source is guessed', async () => {
  const who = callerFor('orchestrator', { run_id: 'cp2' });
  const attach = attachFor(who);
  await attach({ fix_hard_cap: 5, fix_hard_cap_source: DEFAULT });
  await assert.rejects(attach({ fix_hard_cap: 3 }), refusedPair);
  await assert.rejects(attach({ fix_hard_cap: null }), refusedPair);
  assert.deepStrictEqual(await pairOf(who), [5, DEFAULT]);
});

test('neither carries both; both null clears both; a pair replaces both', async () => {
  const who = callerFor('orchestrator', { run_id: 'cp3' });
  const attach = attachFor(who);
  await attach({ fix_hard_cap: 3, fix_hard_cap_source: 'run spec' });
  await attach({});
  assert.deepStrictEqual(await pairOf(who), [3, 'run spec'], 'carried together');
  await attach({ fix_hard_cap: 4, fix_hard_cap_source: DEFAULT });
  assert.deepStrictEqual(await pairOf(who), [4, DEFAULT]);
  await attach({ fix_hard_cap: null, fix_hard_cap_source: null });
  assert.deepStrictEqual(await pairOf(who), [null, null]);
});
