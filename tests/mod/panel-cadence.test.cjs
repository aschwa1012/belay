'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// The panel's refresh cadence and the reading of `belay panel-read`'s one document, tested in npm test and CI by type stripping (the plugin's
// own tests in src/mod/tests run only in Claude Code's plugin harness). Pure functions of fetch.ts: no host, no clock, no process.
const test = require('node:test');
const assert = require('node:assert');
const { loadPanelModule } = require('./load-ts.cjs');

let F;
test.before(async () => { F = await loadPanelModule('fetch'); });

test('the wait before the next refresh: 5 s with the pane open, 10 s for the band, 60 s once the run has ended or died', () => {
  assert.strictEqual(F.PANE_EVERY_MS, 5000);
  assert.strictEqual(F.BAND_EVERY_MS, 10000);
  assert.strictEqual(F.ENDED_EVERY_MS, 60000);
  for (const [open, state, want] of [
    [false, 'running', 10000], [true, 'running', 5000],
    [false, 'paused', 10000], [true, 'paused', 5000],
    [false, null, 10000], [true, null, 5000], [false, undefined, 10000], // no state yet, or a failed read: the ordinary cadence
    [false, 'ended', 60000], [true, 'ended', 60000],
    [false, 'dead', 60000], [true, 'dead', 60000],
  ]) assert.strictEqual(F.refreshEvery(open, state), want, `open=${open} state=${state}`);
});

test('roundParts: each part of the document becomes the Ran the snapshot builder takes, and an unread part stays null', () => {
  const doc = { v: 1, at: 5, run_id: 'r-1', parts: { agents: { json: { run_id: 'r-1' } }, notices: { json: { events: [] } }, awaiting: null, transcript: { error: 'belay transcript r-1 exit 1' }, settings: null } };
  const { parts, slow } = F.roundParts({ json: doc });
  assert.deepStrictEqual(parts.agents, { json: { run_id: 'r-1' } });
  assert.deepStrictEqual(parts.notices, { json: { events: [] } });
  assert.strictEqual(parts.awaiting, null);
  assert.deepStrictEqual(parts.transcript, { error: 'belay transcript r-1 exit 1' });
  assert.strictEqual(parts.settings, null);
  assert.strictEqual(slow, false);
});

test('roundParts: a part that timed out marks the round slow and keeps its flag; so does a timeout of the whole process', () => {
  const t = F.roundParts({ json: { parts: { agents: { json: {} }, notices: { error: 'belay notices timed out', timedOut: true }, awaiting: null, transcript: null, settings: null } } });
  assert.strictEqual(t.slow, true);
  assert.deepStrictEqual(t.parts.notices, { error: 'belay notices timed out', timedOut: true });
  const whole = F.roundParts({ error: 'belay panel-read r-1 timed out (25 s)', timedOut: true });
  assert.strictEqual(whole.slow, true);
  assert.deepStrictEqual(whole.parts.agents, { error: 'belay panel-read r-1 timed out (25 s)', timedOut: true });
  assert.strictEqual(whole.parts.notices, null);
});

test('roundParts: a process that failed whole, or a document the panel cannot read, is an agents error and never a crash', () => {
  const exit2 = F.roundParts({ error: 'belay panel-read exit 2' }); // an older belay without the verb
  assert.deepStrictEqual(exit2.parts.agents, { error: 'belay panel-read exit 2' });
  assert.strictEqual(exit2.slow, false);
  for (const bad of [{ json: null }, { json: 'x' }, { json: {} }, { json: { parts: 3 } }]) {
    const r = F.roundParts(bad);
    assert.match(r.parts.agents.error, /panel-read/, JSON.stringify(bad));
    assert.strictEqual(r.slow, false);
  }
  const odd = F.roundParts({ json: { parts: { agents: 7, notices: {} } } });
  assert.match(odd.parts.agents.error, /not an object/);
  assert.match(odd.parts.notices.error, /neither json nor error/);
});

test('a failing part keeps the previous value for that part and is reported, while the others are new', () => {
  const watch = { runId: 'r-1', dataDir: 'C:/d', cli: null, node: null, orchDir: null, fixed: false, error: null };
  const ev = { kind: 'permission_pending', ts: 1000, run_id: 'r-1', worker_id: 'coder-2', request_id: 'p-1', tool: 'Bash', age_ms: 5 };
  const agents = { run_id: 'r-1', mode: 'interactive', agents: [{ id: 'orchestrator', role: 'orchestrator', state: 'alive', display_state: 'running' }], footer: null };
  const good = F.buildSnapshot({ watch, prev: null, now: 100, agents: { json: agents }, notices: { json: { run_id: 'r-1', events: [ev] } }, transcript: null, settings: null });
  assert.ok(good.notices.length > 0, 'the first round has a notice to keep');
  const next = F.roundParts({ json: { parts: { agents: { json: agents }, notices: { error: 'belay notices r-1 exit 1' }, awaiting: null, transcript: null, settings: null } } });
  const snap = F.buildSnapshot({ watch, prev: good, now: 200, ...next.parts });
  assert.deepStrictEqual(snap.notices, good.notices, 'the notices read failed, so the earlier notices stand');
  assert.strictEqual(snap.fetchedAt, 200, 'the agents read landed, so it is dated now');
  assert.deepStrictEqual(snap.readIssues.map((i) => [i.verb, i.timedOut]), [['notices', false]]);
  assert.strictEqual(snap.goodAt, good.goodAt, 'a round with a failed part is not "all fresh"');
});

test('the notices list says when it was never read, is not current, or lacks the notes', () => {
  const watch = { runId: 'r-1', dataDir: 'C:/d', cli: null, node: null, orchDir: null, fixed: false, error: null };
  const round = (prev, notices) => F.buildSnapshot({ watch, prev, now: 100, agents: { json: { run_id: 'r-1', agents: [] } }, notices, transcript: null, settings: null });
  const failed = { error: 'belay notices r-1 exit 1: store busy' };
  const never = round(null, failed);
  assert.deepStrictEqual([never.noticesUnread.gap, never.noticesUnread.why], ['never', 'store busy']);
  assert.strictEqual(round(never, null).noticesUnread.gap, 'never', 'a round cut short before the read does not count as one');
  const held = { kind: 'notes_held', count: 2, by_project: { acme: 2 } };
  const good = round(never, { json: { events: [held] } });
  assert.strictEqual(good.noticesUnread, null);
  assert.strictEqual(round(good, failed).noticesUnread.gap, 'round');
  const partial = round(good, { json: { events: [], not_read: { what: 'notes and more', why: 'refused', do: 'open another terminal' } } });
  assert.deepStrictEqual(partial.noticesUnread, { gap: 'notes', why: 'Missing: notes and more. refused', fix: 'open another terminal' });
  assert.strictEqual(partial.held.count, 2, 'the held notes last read stand');
});

test('a round that left the notes out keeps the last full read of them, and the notes are due after a minute or a failed read', () => {
  const watch = { runId: 'r-1', dataDir: 'C:/d', cli: null, node: null, orchDir: null, fixed: false, error: null };
  const round = (prev, now, notices, awaiting = null) => F.buildSnapshot({ watch, prev, now, agents: { json: { run_id: 'r-1', agents: [] } }, notices, awaiting, transcript: null, settings: null });
  const dead = { kind: 'worker_dead', ts: 5, worker_id: 'w1', exit_code: 1 };
  const events = [{ kind: 'notes_held', count: 1, awaiting_operator: 1, by_project: { acme: 1 }, by_ground: { reported: 1 } }, { kind: 'notes_unembedded', ts: 3, count: 2, by_project: { acme: 2 } }];
  const list = { json: { entries: [{ note_id: 'n1', awaiting_operator: true }] } };
  const left = { json: { events: [dead], left_out: { kinds: ['notes_held', 'notes_unembedded'] } } };
  const whole = round(null, 1000, { json: { events } }, list);
  const quick = round(whole, 6000, left);
  assert.deepStrictEqual(quick.notices.map((n) => n.kind), ['notes_unembedded', 'worker_dead']);
  assert.deepStrictEqual(quick.held, whole.held, 'the list is as it was read, not marked as carried over');
  assert.strictEqual(quick.noticesUnread, null);
  assert.deepStrictEqual([F.notesDue(null, 0), F.notesDue(quick, 60999), F.notesDue(quick, 61000)], [true, false, true]);
  assert.strictEqual(F.notesDue(round(quick, 11000, { error: 'belay notices r-1 exit 1' }), 12000), true);
  assert.strictEqual(F.notesDue(round(quick, 11000, { json: { events } }, { error: 'x' }), 12000), true, 'the waiting notes did not come');
  const decided = { json: { events: [{ kind: 'notes_held', count: 0, awaiting_operator: 0, decided: 1 }] } };
  assert.strictEqual(F.notesDue(round(null, 11000, decided, { error: 'x' }), 12000), true, 'nor did the orchestrator\'s decisions, with no note waiting');
  assert.strictEqual(F.notesDue(round(null, 11000, decided, { json: { entries: [], decided: [] } }), 12000), false);
  const refused = round(quick, 11000, { json: { events: [], not_read: { what: 'notes', cause: 'root_in_window' } } });
  assert.strictEqual(F.notesDue(round(quick, 11000, { json: { events: [], not_read: { what: 'notes', cause: null } } }), 12000), true, 'a check that could not be made is');
  assert.strictEqual(F.notesDue(refused, 12000), false, 'a refused check is not asked again every round');
  assert.strictEqual(round(refused, 16000, left).noticesUnread.gap, 'notes', 'and what it said stands');
});

test('roundParts: a round the verb cut at its own deadline is slow, so the panel backs off', () => {
  const r = F.roundParts({ json: { partial: true, parts: { agents: { json: {} }, notices: { json: {} }, awaiting: null, transcript: null, settings: null } } });
  assert.strictEqual(r.slow, true);
  assert.strictEqual(r.parts.transcript, null);
});
