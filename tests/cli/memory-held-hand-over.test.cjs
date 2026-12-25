'use strict';
// memory-held-hand-over.test.cjs — a held note handed to the orchestrator across the real processes: the built CLI hands it over to a live owner, the
// interactive run's wake pipe tells the orchestrator once, the real orchestrator adapter reads and drops it, and the CLI lists and undoes the decision.

const { ROOT, CLI, sandbox, cleanup } = require('./stop-helpers.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { Store } = require('../../src/core/store.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { startWakePublisher, wakePipeName } = require('../../src/run/wake-pipe.cjs');
const { launch } = require('../mcp/rpc.cjs');
const { withTeardown } = require('../helpers/teardown.cjs');

const RUN = 'r-hand';
const cli = (args, dataDir) => new Promise((resolve) => { // async: the owner is this process
  const c = spawn(process.execPath, [CLI, 'memory', 'held', ...args, '--data', dataDir, '--json'], { cwd: ROOT, windowsHide: true });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => resolve({ code, json: code === 0 ? JSON.parse(out) : null, err: out + err }));
});

function plant(dir) {
  const store = new Store(`${dir}/memory.db`, { stamp: true });
  const put = (ns, type, title, body) => store.storeIn({ namespace: ns, worker_id: 'w1', type, text: title, title, body, run_id: 'r1', source: 'harness', written_by: 'harness' }).id;
  const note = put('project/acme', 'note', 'the held claim', { state: 'live', kind: 'lesson', evidence: [], reported_wrong: [{ by: 'worker:w2', task_id: 't2', at: 5, why: 'wrong', seq: 1 }], report_seq: 1 });
  const hold = put('held/acme', 'held', 'held wrong', { state: 'held', note_id: note, kind: 'wrong', ground: 'reported', reason: 'wrong', rev: 0, reports: [{ key: 's:1', by: 'worker:w2', why: 'wrong', at: 5 }], reviews: [] });
  store.patchBody(note, (b) => { b.held = { row: hold, kind: 'wrong', of: null, at: 1 }; return b; });
  store.close();
  return note;
}

test('hand over by the CLI, one wake on the pipe, dropped by the adapter\'s tool, undone by the CLI', async () => {
  const dir = sandbox();
  const note = plant(dir);
  const steps = [];
  await withTeardown(async () => {
    const core = await openCore({ dataDir: dir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
    steps.unshift(async () => { await core.shutdownOwner(); await core.close(); });
    await core.run.attach({ adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: true }) });
    const pub = startWakePublisher({ core, runId: RUN, notes: true, pipeName: wakePipeName(dir, RUN, 'n'), pollMs: 25 });
    steps.unshift(() => pub.stop());
    await pub.listening;
    const wakes = [];
    let told;
    const first = new Promise((r) => { told = r; });
    let buf = '';
    const sock = net.connect(pub.pipeName);
    steps.unshift(() => sock.destroy());
    sock.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) { const o = JSON.parse(l); if (o.id) { wakes.push(o); told(); } } });

    const over = await cli(['settle', note, '--orchestrator'], dir);
    assert.strictEqual(over.code, 0, over.err);
    assert.strictEqual(over.json.run_id, RUN);
    await first;
    assert.ok(wakes[0].text.includes(note), wakes[0].text);

    const ad = launch({ role: 'orchestrator', run: RUN, data: dir, fake: false, env: { BELAY_CLAUDE_EXE: `${ROOT}/tests/run/fakes/fake-claude.cjs` } });
    steps.unshift(() => ad.close());
    await ad.initialize();
    const read = (await ad.call('memory_held_note', { note_id: note })).structuredContent;
    assert.deepStrictEqual([read.held_notes[0].title, read.held_notes[0].reports.length], ['the held claim', 1]);
    const done = (await ad.call('memory_held_note', { note_id: note, decision: 'drop', reason: 'the report is right' })).structuredContent;
    assert.strictEqual(done.outcome, 'archived');

    const listed = await cli([], dir);
    assert.deepStrictEqual(listed.json.decided.map((d) => [d.note_id, d.decision, d.reason]), [[note, 'drop', 'the report is right']]);
    const back = await cli(['undo', note], dir);
    assert.strictEqual(back.code, 0, back.err);
    assert.deepStrictEqual([back.json.row.namespace, back.json.held.body.state], ['project/acme', 'held']);
    assert.strictEqual(wakes.length, 1);
  }, [async () => { for (const s of steps) await s(); }, () => cleanup(dir)]);
});
