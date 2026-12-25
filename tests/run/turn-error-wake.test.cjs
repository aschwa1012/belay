'use strict';
require('../helpers/tmp.cjs');
// turn-error-wake.test.cjs — a worker row that says its latest turn ended in an error makes the turn_end wake say so: the head reads
// "ended turn N in an error (<subtype>)", the event kind stays turn_end (ids, claims, holds and absorption read the kind), only the
// row's own latest turn can speak for the event, and the head is never cut by the interactive wake budget.

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const RE = require('../../src/run/release-eval.cjs');
const { diffWorkers, wakeText } = require('../../src/run/wake.cjs');
const turnError = require('../../src/run/turn-error.cjs');
const { createParser } = require('../../src/run/parsers.cjs');
const { startWakePublisher } = require('../../src/run/wake-pipe.cjs');
const { waitFor } = require('../helpers/wait.cjs');

const mod = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'src', 'mod', 'hooks', 'wake', 'core.mjs')).href);
const LONG_ID = `w${'x'.repeat(63)}`; // the longest worker id the grammar allows (64 characters)
const UUID = '0b6f4a9e-3c1d-4f7a-9e2b-8d5c6a7f1e30';
const TE = (turn, subtype = 'error_during_execution') => ({ turn, subtype });
const row = (id, turns, seq, extra = {}) => ({ id, run_id: 'r1', state: 'running', turns, seq, pid_alive: true, mid_turn: 0, ...extra });
const diff = (prev, rows) => diffWorkers({ prev, rows, runId: 'r1', nowMs: 1000, graceMs: 100 });
const failing = (n) => Array.from({ length: n }, (_, i) => `command node scripts/check-${i}.cjs --all exit ${i + 1}`);
const evs = (k) => Array.from({ length: k }, (_, i) => ({ task_id: `${UUID.slice(0, 30)}-${i}`, state: 'released', failing: failing(4) }));

test('the wake for an error turn names the error and its subtype; without a subtype, no parenthesis; a clean turn reads as before', () => {
  assert.strictEqual(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 4, turn_error: TE(4) }), 'belay: worker w1 ended turn 4 in an error (error_during_execution).');
  assert.strictEqual(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 4, turn_error: TE(4, null) }), 'belay: worker w1 ended turn 4 in an error.');
  assert.strictEqual(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 4 }), 'belay: worker w1 finished turn 4.');
});

test('a turn that failed on the API names the cause in belay\'s own words, never "success" and never the error\'s text', () => {
  // The result line as Claude Code writes it when the API fails the turn: subtype success, is_error, the message in `result`.
  const wakeOf = (result, extra = {}) => {
    const [e] = createParser('claude-code').pushChunk(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result, ...extra })}\n`).events;
    return wakeText({ worker_id: 'w1', event: 'turn_end', turn: 3, turn_error: turnError.of({ turns: 3 }, { ...e, at: 1 }, false) });
  };
  const said = (why) => `belay: worker w1 ended turn 3 in an error${why}.`;
  assert.strictEqual(wakeOf('You\'ve hit your session limit · resets 3pm (someone@example.com)', { api_error_status: 429 }), said(' (usage limit)'));
  for (const m of ['You\'re out of extra usage', 'Your org is out of usage', 'Credit balance too low']) assert.strictEqual(wakeOf(m, { api_error_status: 429 }), said(' (usage limit)'));
  assert.strictEqual(wakeOf(undefined, { subtype: 'error_during_execution', errors: ['[ede_diagnostic] x', 'Error: Authentication required'] }), said(' (error_during_execution)'), 'an error subtype keeps its own word');
  assert.strictEqual(wakeOf('Not logged in· Please run /login'), said(' (sign-in failed)'));
  assert.strictEqual(wakeOf('API Error: Repeated 529 Overloaded errors'), said(' (Claude overloaded)'));
  assert.strictEqual(wakeOf('Request rejected (429)', { api_error_status: 429 }), said(' (API error)'), 'a 429 alone is not called a usage limit');
  assert.strictEqual(wakeOf('something new'), said(''));
  assert.strictEqual(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 3, turn_error: TE(3, 'success') }), said(''), 'a row stored before the cause was kept');
});

test('the head is never cut: a 64-character id, turn 99999, the longest subtype and a maximal clause fit the mod\'s own budget', async () => {
  const { capText, byteLength } = await mod();
  const longest = 'error_max_structured_output_retries'; // the longest result subtype Claude Code names
  const widest = `error_${'x'.repeat(42)}`; // the longest one the row's shape allows (48 characters)
  for (const subtype of ['error_during_execution', longest, widest, null]) {
    for (const worker_id of [UUID, LONG_ID]) {
      for (const evaluated of [undefined, evs(1), evs(6)]) {
        for (const evaluating of [undefined, ['t1', 't2']]) {
          const text = wakeText({ worker_id, event: 'turn_end', turn: 99999, turn_error: TE(99999, subtype), evaluated, evaluating });
          const head = `belay: worker ${worker_id} ended turn 99999 in an error${subtype ? ` (${subtype})` : ''}.`;
          assert.ok(byteLength(text) <= RE.WAKE_TEXT_MAX, `${byteLength(text)} bytes: ${text}`);
          assert.strictEqual(capText(text), text, 'the mod would cut this wake');
          assert.ok(text.startsWith(head), `the head is cut: ${text}`);
        }
      }
    }
  }
  const worst = wakeText({ worker_id: LONG_ID, event: 'turn_end', turn: 99999, turn_error: TE(99999, longest), evaluated: evs(6), evaluating: ['t1', 't2'] });
  assert.ok(byteLength(worst) <= RE.WAKE_TEXT_MAX, `${byteLength(worst)} bytes`);
  assert.match(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 2, turn_error: TE(2), evaluated: [{ task_id: 't1', state: 'done', failing: [] }] }), /^belay: worker w1 ended turn 2 in an error \(error_during_execution\)\. task t1 evaluated at release: passed, done\.$/, 'a hand-back evaluation still follows the head');
});

test('diffWorkers carries turn_error onto the turn_end event only when it names the turn the event reports', () => {
  const base = diff({}, [row('w1', 0, 1)]).next;
  const hit = diff(base, [row('w1', 1, 2, { turn_error: TE(1) })]);
  assert.strictEqual(hit.events.length, 1);
  assert.deepStrictEqual([hit.events[0].event, hit.events[0].turn, hit.events[0].turn_error], ['turn_end', 1, TE(1)], 'the kind stays turn_end');
  assert.ok(!('turn_error' in diff(base, [row('w1', 1, 2)]).events[0]), 'a clean row');
  assert.ok(!('turn_error' in diff(base, [row('w1', 1, 2, { turn_error: TE(0) })]).events[0]), 'an error of another turn');
  assert.ok(!('turn_error' in diff(hit.next, [row('w1', 2, 3, { turn_error: TE(1) })]).events[0]), 'turn 2 ended clean: the row still says turn 1, which was already reported');
  const skipped = diff(base, [row('w1', 4, 5, { turn_error: TE(4) })]);
  assert.deepStrictEqual([skipped.events[0].turn, skipped.events[0].turns_skipped, skipped.events[0].turn_error], [4, 3, TE(4)], 'several turns between polls: the latest turn speaks, the skipped ones are counted');
  assert.ok(!('turn_error' in diff(base, [row('w1', 4, 5, { turn_error: TE(2) })]).events[0]), 'an error of a skipped turn is not said');
  // A park that settled between two polls: the turn up to park_turns is reported first, with its error, then the paused event.
  const parked = diff(base, [row('w1', 2, 4, { state: 'paused', pid_alive: false, park_turns: 1, paused_by: 'operator:1', turn_error: TE(1) })]);
  assert.deepStrictEqual(parked.events.map((e) => e.event), ['turn_end', 'paused']);
  assert.deepStrictEqual(parked.events[0].turn_error, TE(1));
  // A stopping row masks the interrupted turn above park_turns; the error of the reported turn still rides.
  const stopping = diff(base, [row('w1', 2, 4, { state: 'stopping', park_turns: 1, turn_error: TE(1) })]);
  assert.deepStrictEqual([stopping.events[0].turn, stopping.events[0].turn_error], [1, TE(1)]);
});

test('an error turn followed by the process dying is one turn_end and one death, as for a clean turn', () => {
  const base = diff({}, [row('w1', 0, 1)]).next;
  const out = diff(base, [row('w1', 1, 2, { state: 'dead', pid_alive: false, exited_at: Date.now(), exit_code: 1, exit_signal: null, turn_error: TE(1) })]);
  assert.deepStrictEqual(out.events.map((e) => e.event), ['turn_end', 'death']);
  assert.match(wakeText(out.events[0]), /^belay: worker w1 ended turn 1 in an error \(error_during_execution\)\.$/);
  assert.match(wakeText(out.events[1]), /died during turn 1/);
});

test('a failed Codex turn: the cause is read from the words in Codex\'s program file, other words give none, and a process belay is stopping has no failed turn', () => {
  const causeOf = (message, w = {}) => { const te = turnError.ofFailed({ turns: 2, ...w }, { error: { message } }); return te && [te.turn, te.cause || null]; };
  for (const m of ['You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits', 'You\'ve hit your usage limit for x. Switch to another model now', 'Your workspace is out of credits. Add credits to continue.', 'You hit your spend cap set in your workspace.', 'Quota exceeded. Check your plan and billing details.']) assert.deepStrictEqual(causeOf(m), [3, 'usage_limit'], m);
  for (const m of ['Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.', 'unexpected status 401 Unauthorized: x']) assert.deepStrictEqual(causeOf(m), [3, 'sign_in'], m);
  assert.deepStrictEqual(causeOf('The \'gpt-6.1-x\' model is not supported when using Codex with a ChatGPT account.'), [3, 'model_refused']);
  for (const m of ['exceeded retry limit, last status: 429 Too Many Requests', 'Selected model is at capacity. Please try a different model.', '']) assert.deepStrictEqual(causeOf(m), [3, null], m);
  assert.strictEqual(causeOf('You\'ve hit your usage limit.', { stopRequested: true }), null);
});

test('the wake of a death in a failed Codex turn keeps the cause within the budget, and names the leases or Codex\'s message when there is room', () => {
  const textOf = (id, turn_error, released) => wakeText(diff({ [id]: { turns: 1, state: 'running' } }, [row(id, 1, 5, { state: 'dead', pid_alive: false, exit_code: 1, exit_signal: null, turn_error, ...(released ? { leases_released: released } : {}) })]).events[0]);
  const lease = [{ lease_id: UUID, task_id: 't1' }];
  assert.match(textOf('cx', { turn: 2, subtype: null }), /^belay: worker cx died during turn 2 in an error, exit code 1\. Codex's message: worker_last_reply\./);
  assert.match(textOf('cx', { turn: 2, subtype: null, cause: 'sign_in' }, lease), /\(sign-in failed\).*on task t1; open/);
  const long = textOf(LONG_ID, { turn: 99999, subtype: null, cause: 'sign_in' }, [...lease, ...lease]);
  assert.ok(Buffer.byteLength(long, 'utf8') <= RE.WAKE_TEXT_MAX && long.includes('(sign-in failed)'), long);
});

test('the interactive publisher says it: same wake id, same kind, the error head in the text', async () => {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\belay-test-wake-${crypto.randomBytes(5).toString('hex')}` : path.join(os.tmpdir(), `belay-test-wake-${crypto.randomBytes(5).toString('hex')}.sock`);
  const s = { rows: [row('w1', 0, 1)] };
  const core = { worker: { list: async () => ({ workers: s.rows.map((r) => ({ ...r })) }) } };
  const pub = startWakePublisher({ core, runId: 'r1', pipeName: pipe, pollMs: 25, isHeld: () => false });
  await pub.listening;
  const lines = [];
  const sock = net.connect(pipe);
  let buf = '';
  sock.on('data', (d) => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  sock.on('error', () => {});
  const wakes = () => lines.filter((l) => l.id);
  try {
    await waitFor(() => lines.some((l) => l.hb), { label: 'a heartbeat on connect' });
    await waitFor(() => pub.stats().polls >= 2, { label: 'the baseline poll at turns 0' }); // the first poll took the baseline; the next read sees the change
    s.rows = [row('w1', 1, 2, { turn_error: TE(1) })];
    await waitFor(() => wakes().length === 1, { label: 'the error turn wake' });
    s.rows = [row('w1', 2, 3, { turn_error: null })];
    await waitFor(() => wakes().length === 2, { label: 'the clean turn wake' });
    assert.strictEqual(wakes()[0].text, 'belay: worker w1 ended turn 1 in an error (error_during_execution).');
    assert.strictEqual(wakes()[1].text, 'belay: worker w1 finished turn 2.');
    assert.ok(wakes()[0].id.startsWith('r1:w1:turn_end:1:'), wakes()[0].id);
  } finally { sock.destroy(); await pub.stop(); }
});
