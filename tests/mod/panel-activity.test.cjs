'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// What belay itself is doing and what each agent is doing, in the pane's facts and the band: the three states of belay's activity (doing, idle,
// not known), a step with a task and an age that ticks, a malformed `belay` field, an agent's doing / silent / stopped lines, narrow widths and
// each band setting. Loads the pure modules by type stripping (the drawing is not loaded).
const test = require('node:test');
const assert = require('node:assert');
const { loadPanelModule } = require('./load-ts.cjs');

let M, A, F;
test.before(async () => { M = await loadPanelModule('model'); A = await loadPanelModule('activity'); F = await loadPanelModule('fetch'); });

const NOW = 1_000_000;
const snapOf = (o = {}) => ({ ...F.fatalSnapshot('x', 'run-1', NOW), fatal: null, fetchedAt: NOW, mode: 'headless', ...o });
const ui = (o = {}) => ({ ...M.DEFAULT_UI, ...o });
const withBand = (snap, band) => ({ ...snap, settings: { ...M.DEFAULT_SETTINGS, band } });
const plain = (lines) => lines.map((l) => M.plain(l));
const step = (o = {}) => ({ kind: 'merge', text: 'merging a1b2c3 into belay/integrate/x (merge row written 12s)', task_id: null, ms: 12000, ...o });
const busy = (o = {}) => ({ line: 'evaluating task abc', idle: false, steps: [step({ kind: 'evaluation', text: 'evaluating task abc (5s since its hand-back)', task_id: 'abc', ms: 5000 })], owner_activity_pid: 77, established_by: 'the claims', ...o });
const idle = { line: null, idle: true, steps: [], owner_activity_pid: null, established_by: 'the claims' };
const read = (belay, extra = {}) => M.normAgents({ run_id: 'run-1', mode: 'headless', agents: [], belay, ...extra });

test('normBelay: the three states, and every malformed shape is not known', () => {
  assert.strictEqual(read(busy()).belay.idle, false);
  assert.strictEqual(read(busy()).belay.steps[0].taskId, 'abc');
  assert.strictEqual(read(busy()).belay.steps[0].ms, 5000);
  assert.deepStrictEqual(read(idle).belay.steps, []);
  assert.strictEqual(read(idle).belay.idle, true);
  for (const bad of [null, undefined, 3, 'x', [], {}, { idle: 'no' }, { idle: false }, { idle: false, steps: 'x', line: 4 }, { idle: false, steps: [null, 7, { text: '' }] }]) {
    assert.strictEqual(read(bad).belay, null, JSON.stringify(bad));
  }
  const odd = read({ idle: false, steps: [{ text: 'a\nb\u0007c', kind: 4, task_id: 9, ms: 'x' }, null] }).belay;
  assert.deepStrictEqual(odd.steps, [{ kind: 'step', text: 'a b c', taskId: null, ms: null }]);
  assert.strictEqual(odd.line, 'a b c', 'a busy belay with no line is told by its steps');
});

test('belayView: a missing field is not known, never idle', () => {
  assert.strictEqual(A.belayView({ belay: null }).kind, 'unknown');
  assert.strictEqual(A.belayView({}).kind, 'unknown');
  assert.strictEqual(A.belayView({ belay: read(idle).belay }).kind, 'idle');
  assert.strictEqual(A.belayView({ belay: read(busy()).belay }).kind, 'doing');
});

test('a step shows its words and how long it has run; the age ticks from the fetch', () => {
  const s = read(busy()).belay.steps[0];
  assert.strictEqual(A.stepAgeMs(s, NOW, NOW), 5000);
  assert.strictEqual(A.stepAgeMs(s, NOW, NOW + 60000), 65000);
  assert.strictEqual(A.stepAgeMs({ ...s, ms: null }, NOW, NOW + 60000), null);
  assert.strictEqual(A.stepSegs(s, NOW, NOW + 60000).map((x) => x.t).join(''), '1m05s evaluating task abc (5s since its hand-back)');
  assert.strictEqual(A.stepSegs({ ...s, ms: null }, NOW, NOW).map((x) => x.t).join(''), 'evaluating task abc (5s since its hand-back)', 'a wait has no age to invent');
  assert.strictEqual(A.stepAgeMs(s, NOW + 5000, NOW), 5000, 'a clock behind the fetch never gives a negative tick');
});

test('band: belay\'s line leads the plain fallbacks when it is not idle, in both modes', () => {
  for (const mode of ['interactive', 'headless', null]) {
    const snap = snapOf({ mode, belay: read(busy()).belay });
    const m = M.plain(M.bandMessage(snap, ui(), 120, NOW));
    assert.match(m, /^◐ belay evaluating task abc/, String(mode));
    assert.doesNotMatch(m, /own window/);
  }
  const withOrch = snapOf({ belay: read(busy()).belay, transcript: [{ kind: 'text', text: 'hello', ts: NOW - 1000 }], transcriptOk: true, transcriptAt: NOW });
  const both = M.plain(M.bandMessage(withOrch, ui(), 120, NOW));
  assert.match(both, /^◐ belay evaluating task abc.*orch 1s ago: hello$/, 'the orchestrator line stays beside belay line');
  assert.doesNotMatch(M.plain(M.bandMessage(withOrch, ui(), 40, NOW)), /hello/, 'and drops whole when there is no room');
});

test('band: an unseen notice still takes the second element', () => {
  const n = { key: 'k', kind: 'worker_dead', tone: 'dead', ts: 1, agentId: 'w', taskId: null, text: 'w dead', ids: '', cmd: null };
  const snap = snapOf({ mode: 'interactive', belay: read(busy()).belay, notices: [n] });
  assert.strictEqual(M.plain(M.bandMessage(snap, ui(), 120, NOW)), '✕ w dead');
  assert.match(M.plain(M.bandMessage(snap, ui({ seen: ['k'] }), 120, NOW)), /^◐ belay/, 'seen: belay again');
});

test('band: idle and not known are told apart, beside the fallback', () => {
  const i = M.plain(M.bandMessage(snapOf({ mode: 'interactive', belay: read(idle).belay }), ui(), 120, NOW));
  assert.strictEqual(i, 'orchestrator is in its own window · belay idle');
  const u = M.plain(M.bandMessage(snapOf({ mode: 'interactive', belay: null }), ui(), 120, NOW));
  assert.strictEqual(u, 'orchestrator is in its own window · belay activity not read');
  assert.doesNotMatch(u, /idle/);
  assert.match(M.plain(M.bandMessage(snapOf({ mode: 'headless', belay: read(idle).belay }), ui(), 120, NOW)), /no orchestrator line yet · belay idle$/);
  assert.match(M.plain(M.bandMessage(snapOf({ mode: null, belay: null }), ui(), 120, NOW)), /run mode unknown · belay activity not read$/);
});

test('band: narrow widths drop the tail whole and clip the line, never wrap', () => {
  const narrow = M.plain(M.bandMessage(snapOf({ mode: 'interactive', belay: read(idle).belay }), ui(), 34, NOW));
  assert.strictEqual(narrow, 'orchestrator is in its own window', 'the tail drops whole');
  const long = busy({ line: 'merging ' + 'abcdef, '.repeat(30) });
  for (const cols of [10, 20, 40, 80]) {
    const m = M.plain(M.bandMessage(snapOf({ belay: read(long).belay }), ui(), cols, NOW));
    assert.ok(m.length <= cols, `${cols}: ${m.length}`);
  }
});

test('band settings: two-lines, one-line and minimal each show belay', () => {
  const snap = snapOf({ mode: 'interactive', belay: read(busy()).belay });
  const two = plain(M.bandLines(withBand(snap, 'two-lines'), ui(), NOW, 100));
  assert.strictEqual(two.length, 2);
  assert.match(two[1], /^◐ belay evaluating/);
  const one = plain(M.bandLines(withBand(snap, 'one-line'), ui(), NOW, 100));
  assert.strictEqual(one.length, 1);
  assert.match(one[0], /agents.*◐ belay evaluating/);
  const min = plain(M.bandLines(withBand(snap, 'minimal'), ui(), NOW, 100));
  assert.strictEqual(min.length, 1);
  assert.match(min[0], /◐ belay busy$/);
  const quiet = plain(M.bandLines(withBand({ ...snap, belay: read(idle).belay }, 'minimal'), ui(), NOW, 100));
  assert.doesNotMatch(quiet[0], /belay busy/);
  const none = plain(M.bandLines(withBand({ ...snap, belay: null }, 'minimal'), ui(), NOW, 100));
  assert.doesNotMatch(none[0], /busy|idle/);
});

test('one-line band: a realistic belay line is shown at common widths, never dropped whole', () => {
  const line = 'evaluating task 3f2a9c1e (npm test for 1m20s, owner last seen 2s ago)';
  for (const mode of ['interactive', 'headless']) for (const cols of [60, 80, 100, 120, 140, 160]) {
    const snap = withBand(snapOf({ mode, belay: read(busy({ line, steps: [] })).belay }), 'one-line');
    const t = plain(M.bandLines(snap, ui(), NOW, cols))[0];
    assert.match(t, /│ +◐/, `${mode} ${cols}: ${t}`);
  }
  const idleOne = plain(M.bandLines(withBand(snapOf({ mode: 'interactive', belay: read(idle).belay }), 'one-line'), ui(), NOW, 140, 0))[0];
  assert.match(idleOne, /own window/, 'the base text survives at 140');
});

test('waits and unproven claims are not in flight', () => {
  const w = read(busy({ steps: [step({ kind: 'waiting', text: 'task abc waits: its review', ms: null }), step({ kind: 'step', text: 'step x (claimed 40m, not proven running)', unproven: true })], line: 'x' })).belay;
  assert.strictEqual(w.steps[1].unproven, true);
  assert.deepStrictEqual(A.activitySummary(A.belayView({ belay: w })), [{ t: '0 waiting'.replace('0 ', '2 '), dim: true }]);
  const mix = read(busy({ steps: [step(), step({ kind: 'waiting', text: 'task abc waits', ms: null })] })).belay;
  assert.deepStrictEqual(A.activitySummary(A.belayView({ belay: mix })).map((s) => s.t).join(''), '1 in flight · 1 waiting');
  assert.match(M.plain(M.bandMessage(snapOf({ mode: 'interactive', belay: w }), ui(), 120, NOW)), /^◌ belay/);
});

test('a paused run says so, with who and how long, in the band when belay is not busy', () => {
  const p = read(idle, { paused_at_ms: NOW - 150000, paused_by: 'operator' });
  assert.strictEqual(p.pausedBy, 'operator');
  const snap = snapOf({ mode: 'interactive', belay: p.belay, pausedAtMs: p.pausedAtMs, pausedBy: p.pausedBy });
  assert.strictEqual(A.pausedText(snap, NOW), 'run paused 2m ago by operator');
  assert.strictEqual(A.pausedText({ ...snap, endedAtMs: 5 }, NOW), null, 'an ended run is not paused');
  assert.strictEqual(A.pausedText({ ...snap, pausedBy: null }, NOW), 'run paused 2m ago (by whom is not recorded)');
  assert.match(M.plain(M.bandMessage(snap, ui(), 100, NOW)), /^run paused 2m ago by operator · belay idle$/);
});

const stream = (o = {}) => ({ exists: true, turn: 'in_turn', last_event_age_ms: 3000, last_tool: { name: 'Bash', summary: 'npm test', age_ms: 130000 }, open_tool: { name: 'Bash', summary: 'npm test', open_ms: 130000 }, tail_bytes: 65536, ...o });
const agent = (o) => M.normAgents({ agents: [{ id: 'w1', display_state: 'running', ...o }] }).agents[0];

test('agent: doing, silent and stopped are read; a wrong type is null and draws nothing', () => {
  const a = agent({ doing: stream(), silent_since: NOW - 125000, silent_kind: 'tool_result', stopped_by: 'operator' });
  assert.strictEqual(a.doing.openTool.name, 'Bash');
  assert.strictEqual(a.silentSinceMs, NOW - 125000);
  assert.strictEqual(a.stoppedBy, 'operator');
  const bad = agent({ doing: 'x', silent_since: 'soon', silent_kind: 4, stopped_by: {} });
  assert.deepStrictEqual([bad.doing, bad.silentSinceMs, bad.silentKind, bad.stoppedBy], [null, null, null, null]);
  assert.strictEqual(agent({ doing: { exists: false } }).doing, null, 'no stream read: nothing to say');
  assert.strictEqual(A.agentNote(bad, true, NOW, NOW), null);
  assert.strictEqual(A.agentNote(agent({}), true, NOW, NOW), null);
});

test('doingLine: belay\'s line form, its ages moved on from the fetch', () => {
  assert.strictEqual(A.doingLine(agent({ doing: stream() }).doing, 0), 'in a turn; Bash npm test open 2m10s; last event 3s ago');
  assert.strictEqual(A.doingLine(agent({ doing: stream() }).doing, 5000), 'in a turn; Bash npm test open 2m15s; last event 8s ago');
  const between = stream({ turn: 'between_turns', open_tool: null });
  assert.strictEqual(A.doingLine(agent({ doing: between }).doing, 0), 'between turns; last tool Bash npm test 2m10s ago; last event 3s ago');
  assert.strictEqual(A.doingLine(agent({ doing: stream({ turn: 'x', open_tool: null, last_tool: null, last_event_age_ms: null }) }).doing, 0), 'turn state unknown; no tool call in the last 64 KB of its stream');
  assert.strictEqual(A.doingLine(null), null);
});

test('agent notes: stopped, silent (ticking) and doing; doing only while busy or silent', () => {
  const a = agent({ doing: stream(), silent_since: NOW - 125000, silent_kind: 'tool_result', stopped_by: 'operator' });
  assert.strictEqual(A.silentText(a, NOW), 'silent since 2m05s ago (last event tool_result): a model reply is owed and no event has come');
  assert.strictEqual(A.silentText(a, NOW + 10000), 'silent since 2m15s ago (last event tool_result): a model reply is owed and no event has come');
  assert.strictEqual(A.stoppedText(a), 'stopped by operator');
  const note = M.plain(A.agentNote(a, true, NOW, NOW));
  assert.strictEqual(note, 'stopped by operator · silent 2m (after tool_result) · in a turn; Bash npm test open 2m10s; last event 3s ago');
  const quiet = agent({ doing: stream({ turn: 'between_turns' }) });
  assert.strictEqual(A.agentNote(quiet, false, NOW, NOW), null, 'an idle worker\'s doing is in its detail, not on its row');
  assert.match(M.plain(A.agentNote(quiet, true, NOW, NOW)), /^between turns/);
  assert.strictEqual(M.plain(A.agentNote(agent({ stopped_by: 'operator' }), false, NOW, NOW)), 'stopped by operator');
});

test('agent notes: a narrow pane drops whole parts from the end and never shrinks one', () => {
  const a = agent({ doing: stream(), silent_since: NOW - 125000, silent_kind: 'tool_result' });
  const full = A.agentNote(a, true, NOW, NOW);
  for (const room of [20, 30, 60, 200]) {
    const t = M.plain(M.fitSegs(full, room));
    assert.ok(t.length <= room, `${room}: ${t}`);
  }
  assert.strictEqual(M.plain(M.fitSegs(full, 30)), 'silent 2m (after tool_result)');
});

test('the summary of the pane section says which state it is in', () => {
  assert.deepStrictEqual(A.activitySummary(A.belayView({ belay: read(busy()).belay })), [{ t: '1 in flight' }]);
  assert.deepStrictEqual(A.activitySummary(A.belayView({ belay: read(idle).belay })), [{ t: 'idle', dim: true }]);
  assert.deepStrictEqual(A.activitySummary(A.belayView({ belay: null })), [{ t: 'not read', dim: true }]);
  assert.match(A.IDLE_TEXT, /idle/);
  assert.doesNotMatch(A.UNKNOWN_TEXT, /idle|failed/);
});

// Every state of a null `belay` is told by what the snapshot holds: no read of this round (or an answer with no activity), a failed read, a timed-out read.
const issue = (timedOut, text = '') => ({ verb: 'agents', timedOut, text });
const states = () => [
  ['not read', snapOf({ belay: null }), 'unread', 'belay activity not read', 'not read', ' · belay activity not read'],
  ['no activity in an answer that came', snapOf({ belay: null, stale: false, readIssues: [{ verb: 'notices', timedOut: false, text: 'x' }] }), 'unread', 'belay activity not read', 'not read', ' · belay activity not read'],
  ['read failed', snapOf({ belay: null, stale: true, readIssues: [issue(false, 'boom')] }), 'failed', 'belay activity not known · the read failed', 'read failed', ' · belay read failed'],
  ['read timed out', snapOf({ belay: null, stale: true, readIssues: [issue(true)] }), 'timeout', 'belay activity not known · the read timed out', 'read timed out', ' · belay read timed out'],
];
for (const [i, name] of ['not read', 'no activity in an answer that came', 'read failed', 'read timed out'].entries()) {
  test('belay activity, ' + name + ': the view, the pane line, the summary and the band tail say so', () => {
    const [, snap, why, text, summary, tail] = states()[i];
    const v = A.belayView(snap);
    assert.deepStrictEqual([v.kind, v.why], ['unknown', why]);
    assert.strictEqual(A.unknownText(v), text);
    assert.deepStrictEqual(A.activitySummary(v), [{ t: summary, dim: true }]);
    assert.strictEqual(A.bandTail(v).t, tail);
    assert.strictEqual(M.plain(M.bandMessage({ ...snap, mode: 'interactive' }, ui(), 120, NOW)), 'orchestrator is in its own window' + tail);
    assert.doesNotMatch(text + tail + summary, /idle/);
  });
}

test('belay activity, doing and idle: a read that landed is not called unknown, and a stale carry keeps its facts', () => {
  assert.strictEqual(A.belayView(snapOf({ belay: read(idle).belay })).kind, 'idle');
  assert.strictEqual(A.belayView(snapOf({ belay: read(busy()).belay })).kind, 'doing');
  // activity carried over from an earlier round while this round's read failed: still its facts; the stale line carries the failure
  const carried = snapOf({ belay: read(idle).belay, stale: true, readIssues: [issue(false, 'boom')] });
  assert.strictEqual(A.belayView(carried).kind, 'idle');
  assert.match(M.staleLine(carried), /agents failed: boom/);
});

test('the run line names why it is stale: failed, timed out, or not read', () => {
  const brief = (o) => M.plain(M.runBrief(snapOf({ stale: true, ...o }), NOW));
  assert.match(brief({ readIssues: [issue(false, 'boom')] }), /stale: last read failed/);
  assert.match(brief({ readIssues: [issue(true)] }), /stale: last read timed out/);
  assert.match(brief({ readIssues: [] }), /stale: not read this round/);
});

test('an agent line claims only what the stream gave', () => {
  assert.strictEqual(A.doingLine({ turn: 'unknown', lastEventAgeMs: null, lastTool: null, openTool: null, tailKb: null }, 0), 'turn state unknown; no tool call in the tail of its stream');
  assert.match(A.silentText({ silentSinceMs: NOW - 1000, silentKind: null }, NOW), /last event kind not recorded/);
});
