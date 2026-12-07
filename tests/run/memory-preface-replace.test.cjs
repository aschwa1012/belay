'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-preface-replace.test.cjs — the first-message index is left out of a relaunch only where the new conversation still holds the rows:
// a resumed session. A replacement starts from nothing of the old session and is shown the whole index again.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => p.split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const PROMPT = 'implement the thing';

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-preface-replace-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: fwd(d), worktree: fwd(path.join(d, 'wt')) };
}
function mgr(sb, core) {
  return createRunManager({ core, dataDir: sb.data, runId: 'run-fake', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
}
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const received = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).text) : []);

// `rows` is a list, read at each call, so a test can change what the store holds between launches. A row line renders as the real index does.
function memoryCore(levers, rows) {
  const core = createFakeCore({ runId: 'run-fake', resumeLineText: 'task t1 state assigned' });
  const events = [];
  core.run = { get: async () => ({ run: { memory_levers: JSON.stringify(levers) } }) };
  core.continuity.resumeDoc = async () => ({ text: '# resume\n' });
  core.memory.list = async () => ({ rows: [] });
  core.memory.get_many = async () => ({ rows: [] });
  core.memory.index = async (a) => {
    core.calls.push({ method: 'memory.index', args: a });
    const left = rows.filter((r) => !(a.exclude_ids || []).includes(r));
    const text = left.length ? ['INDEX', ...left.map((id) => `- ${id} [note/unverified] title of ${id}`)].join('\n') : '';
    return { text, bytes: Buffer.byteLength(text), row_ids: left, dropped: 0, over_budget: false, sha256: 'f'.repeat(64), considered: rows.length, excluded_already_injected: rows.length - left.length };
  };
  core.memory.events = async (a) => ({ events: events.filter((e) => e.worker_id === a.worker_id && (!a.kinds || a.kinds.includes(e.kind))) });
  core.memory.recordEvent = async (a) => { const ev = { ...a, ok: a.ok === undefined ? (a.code ? 0 : 1) : a.ok }; events.push(ev); return ev; };
  core.events = events;
  return core;
}

// Spawn, finish one turn, make the session stale (the replace branch), restart. Returns what the replacement was sent.
async function replaceAfterShown(levers) {
  const core = memoryCore(levers, ['mem-a', 'mem-b']);
  const sb = sandbox();
  const m = mgr(sb, core);
  try {
    const recv = path.join(sb.data, 'recv.jsonl');
    let branch;
    await withEnv({ FAKE_RECV_FILE: recv }, async () => {
      await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' });
      await m._waitTurn('w1', 8000);
      m._worker('w1').sessionId = null; // no session to resume: the replace branch
      branch = (await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 8000 })).branch;
    });
    const idx = core.calls.filter((c) => c.method === 'memory.index');
    return { branch, second: idx[1].args, texts: received(recv), events: core.events, resumeMd: fs.readFileSync(fwd(path.join(m._worker('w1').dir, 'resume.md')), 'utf8') };
  } finally {
    try { await m.shutdown(); } catch { /* best effort */ }
    cleanup(sb.data);
  }
}

test('legacy: a replace shows the replacement the whole index again, nothing excluded, and writes the resume document', async () => {
  const r = await replaceAfterShown({ first_message_index: true });
  assert.strictEqual(r.branch, 'replace');
  assert.deepStrictEqual(r.second.exclude_ids, []);
  assert.ok((r.texts[1].includes('- mem-a [') && r.texts[1].includes('- mem-b [')), r.texts[1]);
  assert.deepStrictEqual(r.events.filter((e) => e.kind === 'index_injected')[1].row_ids, ['mem-a', 'mem-b']);
  assert.ok(r.resumeMd.startsWith('# resume\n'), r.resumeMd);
});

test('legacy: a resume after a replace holds what the replacement was shown (receipts since the replace count in full)', async () => {
  const core = memoryCore({ first_message_index: true }, ['mem-a', 'mem-b']);
  const sb = sandbox();
  const m = mgr(sb, core);
  try {
    const recv = path.join(sb.data, 'recv.jsonl');
    await withEnv({ FAKE_RECV_FILE: recv }, async () => {
      await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' });
      await m._waitTurn('w1', 8000);
      m._worker('w1').sessionId = null;
      assert.strictEqual((await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 8000 })).branch, 'replace');
      await m._waitTurn('w1', 8000);
      core.memory.index = ((orig) => async (a) => { core.calls.push({ method: 'memory.index.late', args: a }); return orig(a); })(core.memory.index);
      assert.strictEqual((await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 8000 })).branch, 'resume');
    });
    const late = core.calls.find((c) => c.method === 'memory.index.late');
    assert.deepStrictEqual(late.args.exclude_ids.sort(), ['mem-a', 'mem-b'], 'the replacement itself was shown both');
  } finally {
    try { await m.shutdown(); } catch { /* best effort */ }
    cleanup(sb.data);
  }
});

test('legacy: a replace whose receipts cannot be read still relaunches, and the failed index is a receipt, not silence', async () => {
  const core = memoryCore({ first_message_index: true }, ['mem-a']);
  const sb = sandbox();
  const m = mgr(sb, core);
  try {
    await withEnv({ FAKE_RECV_FILE: path.join(sb.data, 'recv.jsonl') }, async () => {
      await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' });
      await m._waitTurn('w1', 8000);
      m._worker('w1').sessionId = null;
      core.memory.events = async () => { throw Object.assign(new Error('events unreadable'), { code: 'E_BUSY' }); };
      assert.strictEqual((await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 8000 })).branch, 'replace');
    });
    const bad = core.events.filter((e) => e.kind === 'index_injected' && e.ok === 0);
    assert.strictEqual(bad.length, 1, JSON.stringify(core.events));
    assert.strictEqual(m._worker('w1').lastError.where, 'memory.index');
  } finally {
    try { await m.shutdown(); } catch { /* best effort */ }
    cleanup(sb.data);
  }
});
