'use strict';
require('../helpers/tmp.cjs');
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// A check whose time limit fires just as the command exits on its own. The record is decided by the kill's own report: when the report
// says the root was already gone, the command's own exit code is the result and `timed_out` is false; when the kill ended the root (or
// failed while the root was alive), `timed_out` is true as before. The tree kill is stubbed through PROC.killTree (read at call time):
// the stub releases the stand-in command by creating a flag file it polls, waits for its exit, and returns a report of a real shape.
// No sleeps beyond the existing 2 s wait for output after an exit; no load.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const PROC = require('../../src/core/process.cjs');
const { sandbox, cleanup, core } = require('./helpers.cjs');
const { runCommand, runAcceptance } = core('evaluate.cjs');
const { rerun } = require('../../src/core/methods-integration.cjs');

const LEAK = path.join(__dirname, '..', 'run', 'fixtures', 'leak-parent.cjs');
// Prints "ready", then polls the flag file and, once it exists, prints "done" and exits with the given code (argv: flag, code).
const POLL = 'const fs=require("fs");const [f,n]=process.argv.slice(1);console.log("ready");setInterval(()=>{if(fs.existsSync(f)){console.log("done");process.exit(Number(n))}},20)';

let dir, tree, seq = 0;
const realKill = PROC.killTree;
before(() => { dir = sandbox(); tree = path.join(dir, 'tree'); fs.mkdirSync(tree, { recursive: true }); });
after(() => { PROC.killTree = realKill; cleanup(dir); });

const flagFile = () => path.join(dir, `flag-${seq++}`);
const poll = (flag, code = 0) => [process.execPath, '-e', POLL, flag, String(code)];
const exited = (c) => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((res) => c.once('exit', res)));
// The kill reports of a root that was already gone when the kill looked (the exit had not reached us when the timer fired).
const GONE = {
  'the root exited while the snapshot was read': (pid) => ({ tool: 'process.kill', pid, ok: false, killed: [], output: `${pid}:exited meanwhile`, exit_code: 1 }),
  'the handle was already exited when the kill began': (pid) => ({ tool: 'process.kill', pid, ok: false, refused: 'identity', kind: 'absent', killed: [], detail: `the child handle for pid ${pid} has already exited` }),
  'the signal found no root to end': (pid) => ({ tool: 'process.kill', pid, ok: true, killed: [], output: '', exit_code: 0 }),
};
// The kill reports where the kill ended the root, or failed while the root was alive: the limit counts.
const OURS = {
  'the root was signalled': (pid) => ({ tool: 'process.kill', pid, ok: true, killed: [pid] }),
  'descendants were killed, then the root': (pid) => ({ tool: 'process.kill', pid, ok: true, killed: [pid + 1000000, pid] }),
  'the kill failed while the root was alive': (pid) => ({ tool: 'process.kill', pid, ok: false, killed: [], output: `${pid}:EPERM` }),
  'the kill threw': (pid) => ({ tool: 'process.kill', pid, ok: false, error: 'E_ARGS' }),
};

function stubGone(t, flag, report) {
  PROC.killTree = async (c) => { fs.writeFileSync(flag, ''); await exited(c); return report(c.pid); };
  t.after(() => { PROC.killTree = realKill; });
}
function stubOurs(t, report) {
  PROC.killTree = async (c) => { c.kill(); await exited(c); return report(c.pid); };
  t.after(() => { PROC.killTree = realKill; });
}

for (const [name, report] of Object.entries(GONE)) {
  test(`${name}: the command's own exit code is the result and the limit is not recorded`, { timeout: 20000 }, async (t) => {
    const flag = flagFile();
    stubGone(t, flag, report);
    const r = await runCommand(poll(flag, 0), tree, 100);
    assert.strictEqual(r.exit_code, 0);
    assert.strictEqual(r.timed_out, false);
    assert.match(r.stdout, /done/, 'the output the command wrote before it exited is kept');
    assert.ok(r.tree_kill && r.tree_kill.pid, 'the kill report stays on the record');
    assert.strictEqual(r.pipes_dropped, undefined);
  });
}

test('a non-zero own exit code is recorded as that code, not as a timeout', { timeout: 20000 }, async (t) => {
  const flag = flagFile();
  stubGone(t, flag, GONE['the root exited while the snapshot was read']);
  const r = await runCommand(poll(flag, 3), tree, 100);
  assert.strictEqual(r.exit_code, 3);
  assert.strictEqual(r.timed_out, false);
});

for (const [name, report] of Object.entries(OURS)) {
  test(`${name}: the limit counts`, { timeout: 20000 }, async (t) => {
    stubOurs(t, report);
    const r = await runCommand(poll(flagFile(), 0), tree, 100);
    assert.strictEqual(r.timed_out, true);
  });
}

// A wrapper root that exits 0 because belay killed its child: the kill ended a descendant, the root was gone by the time it was signalled.
const KILLED_CHILD = (pid) => ({ tool: 'process.kill', pid, ok: true, killed: [pid + 1000000], output: '' });

test('the kill ended a descendant and the root then exited 0 by itself: the limit counts', { timeout: 20000 }, async (t) => {
  const flag = flagFile();
  stubGone(t, flag, KILLED_CHILD);
  const r = await runCommand(poll(flag, 0), tree, 100);
  assert.strictEqual(r.exit_code, 0);
  assert.strictEqual(r.timed_out, true);
});

test('at a hand-back, a check whose child the kill ended fails even when its root exits 0', { timeout: 20000 }, async (t) => {
  const flag = flagFile();
  stubGone(t, flag, KILLED_CHILD);
  const [c] = await runAcceptance({ commands: [{ argv: poll(flag, 0), timeout_ms: 100 }] }, tree, []);
  assert.strictEqual(c.passed, false);
  assert.strictEqual(c.detail.timed_out, true);
});

test('at a merge, a check whose child the budget kill ended is not passed and is not finished', { timeout: 20000 }, async (t) => {
  const flag = flagFile();
  stubGone(t, flag, KILLED_CHILD);
  const out = await rerun([], tree, () => null, 'h', null, [{ argv: poll(flag, 0), timeout_ms: 600000 }], Date.now() + 300);
  assert.strictEqual(out[0].timed_out, true);
  assert.strictEqual(out[0].passed, null);
  assert.strictEqual(out[0].not_finished, true);
});

test('a root already gone at the kill keeps the output it writes as it exits: the pipes are not closed early', { timeout: 20000 }, async (t) => {
  const flag = flagFile();
  // The report comes back at once, before the command has seen the flag and written its last line.
  PROC.killTree = async (c) => { fs.writeFileSync(flag, ''); return GONE['the root exited while the snapshot was read'](c.pid); };
  t.after(() => { PROC.killTree = realKill; });
  const r = await runCommand(poll(flag, 0), tree, 100);
  assert.strictEqual(r.timed_out, false);
  assert.strictEqual(r.exit_code, 0);
  assert.match(r.stdout, /done/, 'the last line was not cut by an early close of the pipes');
});

test('the real tree kill of a command that overruns is a timeout', { timeout: 30000 }, async () => {
  const r = await runCommand([process.execPath, '-e', 'setInterval(() => {}, 1000)'], tree, 300);
  assert.strictEqual(r.timed_out, true);
  assert.ok(r.tree_kill && r.tree_kill.killed.includes(r.tree_kill.pid), 'the root is in the kill report');
});

test('a command that exits in time while a process it started holds its pipes: no timeout, the pipes dropped after 2 s', { timeout: 20000 }, async (t) => {
  const flag = flagFile();
  fs.writeFileSync(flag, '');
  t.after(() => fs.rmSync(flag, { force: true }));
  const t0 = Date.now();
  const r = await runCommand([process.execPath, LEAK, flag, 'exit'], tree, 600000);
  assert.strictEqual(r.exit_code, 0);
  assert.strictEqual(r.timed_out, false);
  assert.ok(r.pipes_dropped, 'the wait for the pipes ended by the drop');
  assert.ok(Date.now() - t0 < 15000);
});

test('at a hand-back, a check that exited 0 as its limit fired passes; one that exited 3 fails because of its code', { timeout: 30000 }, async (t) => {
  for (const [code, passed] of [[0, true], [3, false]]) {
    const flag = flagFile();
    stubGone(t, flag, GONE['the root exited while the snapshot was read']);
    const [c] = await runAcceptance({ commands: [{ argv: poll(flag, code), timeout_ms: 100 }] }, tree, []);
    assert.strictEqual(c.passed, passed);
    assert.strictEqual(c.exit_code, code);
    assert.strictEqual(c.detail.timed_out, false);
  }
});

test('at a merge, a check that exited 0 as the call\'s budget ran out passes and is not "not finished"', { timeout: 30000 }, async (t) => {
  const flag = flagFile();
  stubGone(t, flag, GONE['the root exited while the snapshot was read']);
  const out = await rerun([], tree, () => null, 'h', null, [{ argv: poll(flag, 0), timeout_ms: 600000 }], Date.now() + 300);
  assert.strictEqual(out[0].passed, true);
  assert.strictEqual(out[0].exit_code, 0);
  assert.strictEqual(out[0].timed_out, false);
  assert.strictEqual(out[0].not_finished, undefined);
});
