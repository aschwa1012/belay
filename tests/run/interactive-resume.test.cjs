'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// interactive-resume.test.cjs: after the user moves a belay-launched Claude Code to another conversation with /resume, the spawned
// session id's file is never written, and the debug log carries two whole lines (measured on 2.1.321, two real logs, two lines apart):
// `Cleared all session hooks for session <spawned id>` then `FileHistory: No need to copy file history for resuming with same
// session id: <resumed id>`. The gate then reads that conversation's file at the close and RECORDS what it shows: it never fails,
// and never kills. Text that merely contains the phrase (a logged shell command, a wake) switches nothing.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../../src/run/interactive-surface.cjs');
const RR = require('../../src/run/resume-record.cjs');

const FIX = path.join(__dirname, 'fixtures', 'interactive');
const rd = (n) => fs.readFileSync(path.join(FIX, n), 'utf8');
const without = (text, re) => text.split('\n').filter((l) => !re.test(l)).join('\n');
const DEBUG = rd('debug-pass.log');
const STARTUP = without(without(DEBUG, /cc_prompt_index/), /cc_version=/); // what 2.1.321 writes before any request
const REQ = { model: 'claude-sonnet-5-5', permissionMode: 'auto', effort: null, versionFloor: '2.1.280' };
const SID = 'ecddcb5f-a4d5-4cbc-bf6c-8c8bdada4013';
const RID = '921b3c79-0482-432f-8d7b-67afc55e0947';
const OTHER = '11111111-2222-4333-8444-555555555555';
const SPATH = `P/C--w/${SID}.jsonl`;
const RPATH = `P/C--w/${RID}.jsonl`;
const SPAWN = Date.parse('2026-10-07T18:28:30.000Z');
const CLEARED = `2026-10-07T18:28:45.790Z [DEBUG] Cleared all session hooks for session ${SID}\n2026-10-07T18:28:45.791Z [DEBUG] Invalidating session environment cache\n`;
const moved = (id) => `2026-10-07T18:28:45.799Z [DEBUG] FileHistory: No need to copy file history for resuming with same session id: ${id}\n`;
const PAIR = (id) => CLEARED + moved(id);
const header = (index) => `2026-10-07T18:28:50.100Z [DEBUG] attribution header x-anthropic-billing-header: cc_version=2.1.321.d8d; cc_entrypoint=cli; cch=00000; cc_prompt_id=d6c68dec-1794-4f3c-8797-841132821215; cc_turn_origin=human; cc_prompt_index=${index}; cc_turn_index=41;\n`;
const FIRST = rd('debug-first-message.log');
const ECHOED = `2026-10-07T18:28:46.000Z [DEBUG] Permission suggestions for Bash: [{"ruleContent":"grep 'resuming with same session id: ${OTHER}' claude-debug.log"}]\n`;
const common = { sessionId: RID, cwd: 'C:\\w', version: '2.1.321' };
const line = (o) => `${JSON.stringify({ isSidechain: false, ...common, ...o })}\n`;
// The resumed conversation's file: its own mode (not the launch's), an old model (not the launch's), rows newer than the launch.
const resumedFile = (when = '2026-10-07T18:28:50.000Z') => line({ type: 'permission-mode', permissionMode: 'plan' })
  + line({ type: 'user', message: { role: 'user', content: 'an old prompt' }, origin: { kind: 'human' }, promptSource: 'typed', timestamp: when })
  + line({ type: 'assistant', message: { role: 'assistant', model: 'claude-fable-5-2', content: [{ type: 'text', text: 'ok' }] }, effort: 'high', timestamp: when })
  + line({ type: 'permission-mode', permissionMode: 'default' });

// Files and a clock; deps.readTail is counted so a test can assert how many bytes the close read.
function fakeEnv(files) {
  let t = 0;
  const timers = new Map();
  let id = 0;
  const env = {
    files, tailBytes: 0,
    deps: {
      readFile: (p) => { if (!(p in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files[p]; },
      readTail: (p, n) => { const s = files[p]; if (typeof s !== 'string') return null; const out = s.length <= n ? s : s.slice(s.length - n); env.tailBytes += out.length; return { text: out, complete: s.length <= n }; },
      exists: (p) => p in files,
      readdir: () => [...new Set(Object.keys(files).filter((k) => k.startsWith('P/')).map((k) => k.split('/')[1]))],
      now: () => t,
      setTimeout: (fn, ms) => { timers.set(++id, { fn, at: t + ms }); return id; },
      clearTimeout: (h) => { timers.delete(h); },
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); t = due[1].at; due[1].fn();
      }
      t = end;
    },
  };
  return env;
}
const tick = () => new Promise((r) => setImmediate(r));
const mk = (env, over = {}) => S.createInteractiveGate({
  debugFile: 'D', projectsDir: 'P', cwd: 'C:\\w', sessionId: SID, requested: REQ, spawnedAt: SPAWN,
  surfaceMs: 15000, settleMs: 15000, pollMs: 250, deps: env.deps, ...over,
});
const watch = (p) => { const s = { done: false, value: null }; p.then((v) => { s.done = true; s.value = v; }); return s; };
const DEBUG_P = without(DEBUG, /cc_prompt_index/) + FIRST;
const E1 = rd('session-e1.jsonl');
const E1_REQ = { ...REQ, effort: 'high' };

test('a real /resume (its own prompt index, no file at the spawned id) is reached, nothing is failed, and finalize records the other conversation', async () => {
  const env = fakeEnv({ D: STARTUP + PAIR(RID) + header(26), [RPATH]: resumedFile() });
  const g = mk(env);
  const d = watch(g.debug);
  const s = watch(g.session);
  env.advance(30000); await tick(); // past the debug window and the session settle window
  let searches = 0; const rdir = env.deps.readdir; env.deps.readdir = (p) => { searches++; return rdir(p); };
  env.advance(60000); await tick();
  assert.strictEqual(searches, 0, 'after a switch the gate no longer searches the projects folder');
  assert.strictEqual(d.done, true, 'the first request after the switch started the clock: the debug half was decided at +15 s');
  assert.strictEqual(d.value.ok, true, 'the startup lines still pass');
  assert.strictEqual(s.done, false, 'no session_file_missing: the spawned id has no file and that is no longer a failure');
  const r = await g.finalize();
  assert.notStrictEqual(await g.firstMessage, null);
  assert.strictEqual(r.session.ok, null);
  assert.strictEqual(r.session.resumed, true);
  assert.strictEqual(r.session.failed, undefined);
  assert.deepStrictEqual({ ...g.current().resumed }, { session_id: RID, session_file: RPATH, found: true, permission_mode: 'default', model: 'claude-fable-5-2', effort: 'high', version: '2.1.321' });
  assert.ok(!r.session.facts.permission_mode, 'the launch facts are not taken from the other conversation: they are only in `resumed`');
  assert.ok(!r.session.facts.model);
});

test('a record that cannot be made (no file, no row newer than the launch, a read that throws) says why and fails nothing: the session half is undecided', async () => {
  const cases = [
    [{ D: STARTUP + PAIR(RID) + header(26) }, null, /not found/],
    [{ D: STARTUP + PAIR(RID) + header(26), [RPATH]: resumedFile('2026-10-07T18:00:00.000Z') }, null, /no readable row newer/],
    [{ D: STARTUP + PAIR(RID) + header(26), [RPATH]: resumedFile() }, () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }, /EBUSY/],
  ];
  for (const [files, readTail, why] of cases) {
    const env = fakeEnv(files);
    if (readTail) env.deps.readTail = readTail;
    const g = mk(env);
    env.advance(30000); await tick();
    const r = await g.finalize();
    assert.strictEqual(r.session.ok, null, JSON.stringify(r.session));
    assert.strictEqual(r.session.resumed, true);
    assert.strictEqual(r.session.failed, undefined);
    assert.match(g.current().resumed.error, why);
    assert.strictEqual(g.current().resumed.session_id, RID);
  }
});

test('movedTo takes only the two whole lines, in order, naming the spawned id', () => {
  assert.strictEqual(RR.movedTo(PAIR(RID), SID), RID);
  assert.strictEqual(RR.movedTo(moved(RID), SID), null, 'the id line alone is not enough');
  assert.strictEqual(RR.movedTo(ECHOED, SID), null, 'the phrase inside a logged command');
  assert.strictEqual(RR.movedTo(`x ${PAIR(RID)}`, SID), null, 'a pair that starts mid-line');
});

test('both whole lines forged (naming another conversation on disk) record nothing once the spawned file holds a prompt', async () => {
  const otherFile = line({ type: 'permission-mode', permissionMode: 'bypassPermissions' }) + line({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-1', content: [] }, timestamp: '2026-10-07T18:29:00.000Z' });
  const env = fakeEnv({ D: DEBUG_P + PAIR(OTHER), [`P/C--w/${OTHER}.jsonl`]: otherFile }); // read first: the spawned file is not there yet
  const g = mk(env, { requested: E1_REQ });
  env.advance(250); await tick();
  env.files[SPATH] = E1; // then the model's own session file appears with a prompt
  env.advance(30000); await tick();
  const r = await g.finalize();
  assert.strictEqual(r.session.ok, true, 'the base checks ran on the spawned file');
  assert.strictEqual(g.current().resumed, null);
});

test('the close reads a bounded tail of a very large resumed file, not the file', async () => {
  const filler = line({ type: 'user', message: { role: 'user', content: 'x'.repeat(1000) }, timestamp: '2026-10-07T18:00:00.000Z' });
  const big = `${resumedFile('2026-10-07T18:00:00.000Z')}${filler.repeat(30000)}` // 30 MB of rows after the facts: they are out of reach
    + line({ type: 'system', subtype: 'x', timestamp: '2026-10-07T18:28:55.000Z' });
  const env = fakeEnv({ D: STARTUP + PAIR(RID) + header(26), [RPATH]: big });
  const wholeReads = []; // any read of the resumed file through the whole-file reader is a failure of the bound
  const readFile = env.deps.readFile;
  env.deps.readFile = (p) => { if (p === RPATH) wholeReads.push(p); return readFile(p); };
  const g = mk(env);
  env.advance(30000); await tick();
  await g.finalize();
  assert.deepStrictEqual(wholeReads, [], 'the resumed file is never read whole');
  assert.ok(env.tailBytes <= RR.TAIL_BYTES + RR.TAIL_MAX, `read ${env.tailBytes} bytes of ${big.length}`);
  assert.ok(env.tailBytes < big.length / 2);
  assert.strictEqual(g.current().resumed.found, true);
});
