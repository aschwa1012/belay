'use strict';
require('../helpers/tmp.cjs');
// status-facts-claims.test.cjs — a reader never says `ready` for a step the plan will not take: the pass skips a step whose (step, trigger) already has a claim,
// and a merge needs a released review row of this run. Also: a plan-less run loads none of the executor's modules, and `doing` reads one bounded tail.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GF = require('../../src/run/gate-facts.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const RF = require('../../src/run/policy-rounds.cjs');

const RUN = 'run1';
const PLAN = { build: { worker: 'b1' }, integrate: 'on_hold' };
let n = 0;
const task = (id, o = {}) => ({ id, run_id: RUN, state: 'open', seq: ++n, depends_on: [], lease: null, policy: PLAN, policy_rev: 1, acceptance: null, integration: null, review: null, ...o });
const snapOf = (tasks, o = {}) => ({ runId: RUN, run: { id: RUN, ended_at: null, paused_at: null }, now: 1e12, tasks, integrations: [], steps: [], failures: [], rounds: { caps: RF.capsOf({}) }, maxBuilds: 4, ...o });

test('a step the plan already tried and stopped on is not called ready: the claim is named (a build that ended E_BUDGET, a skip for E9)', () => {
  const snap = snapOf([task('stuck')]);
  const cand = due(snap).find((d) => d.step === 'build');
  assert.ok(cand, 'the gate offers the build');
  const claim = (outcome, error) => [{ seq: 5, run_id: RUN, step: 'build', trigger_table: cand.trigger.table, trigger_id: cand.trigger.id, trigger_seq: cand.trigger.seq, task_id: 'stuck', outcome, error }];
  for (const [outcome, error] of [['exception', 'E_BUDGET: the run is at its soft limit'], ['skipped', 'E9: budget']]) {
    const why = GF.blockedBy({ ...snap, steps: claim(outcome, error) }).get('stuck');
    assert.strictEqual(why.code, 'step_claimed', `${outcome}: ${why.text}`);
    assert.match(why.text, /already tried to build this and the step ended/);
    assert.match(why.text, /nothing retakes it until the task changes/);
  }
  assert.strictEqual(GF.blockedBy({ ...snap, steps: claim('skipped', 'E_PAUSED: reopened') }).get('stuck').code, 'ready', 'a skip the claim reopens is retaken');
});

test('a done task whose review row is not a released review of this run is not offered for a merge by the gate or the reader', () => {
  const held = task('h', { state: 'done', review: { state: 'holds', review_id: 'r1' } });
  const other = { id: 'r1', run_id: 'other-run', state: 'done', acceptance: { verdict: true }, depends_on: ['h'], results: { trigger: 'release' }, seq: 99 };
  const snap = snapOf([held, other]);
  assert.deepStrictEqual(due(snap).map((d) => d.step), []);
  assert.strictEqual(GF.blockedBy(snap).get('h').code, 'review_row');
});

test('a run with no plan loads none of the plan executor\'s modules to say what runs', () => {
  const { spawnSync } = require('node:child_process');
  const rowFacts = JSON.stringify(path.resolve(__dirname, '../../src/run/row-facts.cjs'));
  const code = "const RW=require(" + rowFacts + ");RW.facts({call:async(m)=>({tasks:[{id:'a',run_id:'r',state:'open'}],integrations:[],rows:[]}),runId:'r',run:{id:'r'},dataDir:null}).then((f)=>{const loaded=Object.keys(require.cache).filter((k)=>/policy-exec|policy-wakes|policy-rounds|gate-facts/.test(k));console.log(JSON.stringify({planned:f.planned,loaded:loaded.length}));});";
  const r = spawnSync(process.execPath, ['-e', code], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(r.stdout), { planned: false, loaded: 0 }, r.stderr);
});

test('doing reads one bounded tail and says so when it finds no tool call', () => {
  const SD = require('../../src/core/stream-doing.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-sd-'));
  try {
    const f = path.join(dir, 'stream.jsonl');
    const line = JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'm', model: 'm', content: [{ type: 'text', text: 'x'.repeat(2000) }] } });
    fs.writeFileSync(f, `${Array(400).fill(line).join('\n')}\n`); // 800 KB of text, no tool call
    const d = SD.read(f);
    assert.strictEqual(d.last_tool, null);
    assert.ok(d.tail_bytes <= 128 * 1024);
    assert.match(SD.line(d), /no tool call in the last 128 KB of its stream/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
