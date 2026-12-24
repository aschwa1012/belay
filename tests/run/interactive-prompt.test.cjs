'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// ADR 0037 decision 4: the interactive twin is orchestrator.md with only its headless sentences replaced.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
// The templates are read as a run without notes renders them: the {{memory_use}} and {{memory_outcome}} markers (ADR 0047 amendment of 2026-10-22) are dropped and the text between them stays.
const read = (f) => fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8').replace(/\r\n/g, '\n').replace(/\{\{\/?memory_(use|outcome)\}\}/g, '');
const HEADLESS = read('orchestrator.md');
const TWIN = read('orchestrator-interactive.md');
const H = HEADLESS.split('\n');
const T = TWIN.split('\n');
const MARKER = '<!-- belay-mode: interactive -->';
const flat = (s) => s.replace(/\s+/g, ' ');

// The headless-only sentences the twin replaces (the "When the run ends" section).
const REPLACED = [
  'The run ends when you end a turn and nothing is in flight.',
  'A live worker that is idle does not keep it open.',
  'end your turn: belay wakes you with a message when a worker\'s turn ends or a worker dies.',
  'do not poll in a loop',
  'and ending your turn closes the run.',
  'is not mid-turn, and the run closes.',
  'To stop on purpose, say why, then end a turn with no worker mid-turn.',
  // amendment 6: the headless waiting rules
  'Never end a turn just after a `task_assign` whose',
];
// The same sentence as the default fix_cutoff substitution carries it (run-levers.cjs cutoffRule).
const REPLACED_IN_RULE = [
  'Then end the run and name the open blocking findings for the user, with the condition and its evidence.',
];

test('interactive prompt: carries the marker, and the headless template does not', () => {
  assert.ok(T.slice(0, 5).includes(MARKER), 'marker near the top of the twin');
  assert.ok(!HEADLESS.includes('belay-mode'), 'the headless template has no marker');
});

test('interactive prompt: each replaced headless sentence is in orchestrator.md and absent from the twin', () => {
  for (const s of REPLACED) {
    assert.ok(flat(HEADLESS).includes(flat(s)), `headless template has: ${s}`);
    assert.ok(!flat(TWIN).includes(flat(s)), `twin still has: ${s}`);
  }
});

test('interactive prompt: says what the mode is', () => {
  assert.match(TWIN, /The user is present in this session/);
  assert.match(TWIN, /belay wakes you with a short message when a worker's turn ends or a worker dies\. While workers are working, end your turn; do not hold one open to wait\./);
  assert.ok(!/There are no wakes/.test(TWIN), 'the no-wakes claim is gone');
  // Wording audit: the embedder-failure pause is told by the error that reports it (pauseAdvice), not by a paragraph every request pays for.
  assert.ok(!/paused for an embedder failure/.test(TWIN));
  const advice = require(path.join(ROOT, 'src/core/embedder-mode.cjs')).pauseAdvice('run-1');
  assert.match(advice, /Stop and ask the operator which they want: keyword .*, off .*, or stay paused\. Apply their choice with: belay resume run-1 --embedder keyword\|off/);
  assert.match(TWIN, /Ending a turn does not end the run/);
  assert.match(TWIN, /the run ends when the user quits the session/);
  // ADR 0037 amendment 6: the wake is how the orchestrator waits; the retired wait tool is not named (wait-loop probe: the old
  // "re-call it" text held a turn 165 s in two waits, the new text none).
  assert.ok(!/Re-call it/.test(TWIN), 'no instruction to re-call a wait');
  assert.ok(!/wait on its id/.test(TWIN), 'no "wait on its id"');
  assert.ok(!/worker_wait/.test(TWIN), 'the prompt does not name the wait tool');
  assert.match(TWIN, /check with `mcp__belay__status`[^]*Never call `mcp__belay__status` in a loop\./);
  const iWait = T.indexOf('- After you start work (a spawn with a prompt, or a `worker_message`), name the workers you are');
  assert.deepStrictEqual(T.slice(iWait, iWait + 10), [
    '- After you start work (a spawn with a prompt, or a `worker_message`), name the workers you are',
    '  waiting for so the user can see it. When a wake names a worker, read its',
    '  hand-back with `mcp__belay__task_list` and its `task_ids`. When',
    '  no wake came for a worker you expected, check with `mcp__belay__status`: it shows a worker that is',
    '  idle without a task. If the worker is still working, end your',
    '  turn again. Never call `mcp__belay__status` in a loop.',
    '- In a run where tasks carry a plan, a wake names an exception or another event listed under Plans, and the tail of a wake line after `| belay did:` is the steps',
    '  belay took since the last wake, with a count of any it left out. Each step is shown once; it is belay\'s record, not a request.',
    '- A worker whose turn has ended without what you waited for is idle, not working. Instead call',
    '  `mcp__belay__worker_message` to tell it what is missing: that starts a turn. Then end your turn.',
  ], 'the waiting bullets, pinned line for line');
  // The last bullet is the close: the result in order, the landing command and the offer (tests/run/orchestrator-sizing-close.test.cjs pins its facts).
  assert.ok(T[iWait + 10].startsWith('- When every task is `done`, or when you stop on purpose, tell the user the result. At the end, read `status { done_full: true }`:'), 'the close follows the waiting bullets');
  assert.ok(T[iWait + 10].endsWith('Then wait for them.'));
  assert.ok(!/check its work with `task_evaluate`/.test(TWIN), 'a hand-back with a result is evaluated at release; task_evaluate on a done task is refused (E_TASK_DONE)');
  assert.match(TWIN, /stop on purpose, tell the user the result[^\n]*Then wait for them\./);
  // the no-wakes wording is one self-contained paragraph a later amendment can swap
  const para = TWIN.split(/\n\n/).find((p) => p.startsWith('belay wakes you'));
  assert.ok(para && !para.includes('\n'), 'the wakes paragraph is a single line between blank lines');
});

test('interactive prompt: both lever placeholders are present and substituteLevers fills them', () => {
  const { substituteLevers, parseLevers } = require(path.join(ROOT, 'src/cli/run-levers.cjs'));
  assert.ok(TWIN.includes('{{fix_cutoff_rule}}'));
  assert.strictEqual(TWIN.split('{{max_fix_rounds}}').length - 1, 2, 'max_fix_rounds appears twice, as in the headless template');
  const levers = parseLevers({ max_fix_rounds: 3 });
  assert.ok(!levers.error, 'levers parse');
  const r = substituteLevers(TWIN, levers, 0);
  assert.strictEqual(r.substituted.max_fix_rounds, 2);
  assert.strictEqual(r.substituted.fix_cutoff_rule, 1);
  assert.ok(!/\{\{[a-z_]+\}\}/.test(r.text), 'no placeholder left');
  assert.match(r.text, /after 3 fix rounds the plan makes no more and wakes you \(E2\)\. The limit bounds the plan, not you: past it, make another round with fix_from_review whenever a round is likely to fix it, and stop only when a round is unlikely to fix it or for a reason below\. A fix you create yourself past it is still made/);
});

test('interactive prompt: apart from seven named differences the twin equals orchestrator.md section for section', () => {
  // Allowed differences, each with its reason: (1) the marker after the title; (2) "Your role": the design bullet and the end of the premises sentence (the user answers in an interactive run);
  // (3) "Plans": the time-bound wake (an interactive run takes no timeout_ms); (4) "Plans": the digest sentence (the interactive wake line is 221 bytes, so steps_since lists what it had no room for);
  // (5) the whole "When the run ends" section (the run ends when the user quits); (6) "Review tasks": the stop sentence; (7) "Merging": the approval sentence (headless: nothing wakes you; interactive: ask in the chat).
  // The sections are matched by heading, not by line number, so a line added to both prompts needs no edit here.
  const sections = (L) => { const m = new Map(); let k = '(top)'; m.set(k, []); for (const l of L) { if (l.startsWith('## ')) { k = l; m.set(k, []); } m.get(k).push(l); } return m; };
  const hs = sections(H), ts = sections(T);
  assert.deepStrictEqual([...ts.keys()], [...hs.keys()], 'the same sections in the same order');
  assert.deepStrictEqual(T.slice(0, 3), [H[0], '', MARKER]);
  // The top, apart from the marker and its blank line.
  assert.deepStrictEqual(ts.get('(top)').slice(4), hs.get('(top)').slice(2), 'the title block');
  // Each named difference is a replacement over the headless lines, and must change them: a replacement that matched nothing would hide a drift.
  const twinOf = (key, pairs) => {
    const want = hs.get(key).map((l) => pairs.reduce((x, [p, q]) => x.replace(p, q), l));
    assert.notDeepStrictEqual(want, hs.get(key), `${key}: the named difference applied`);
    assert.deepStrictEqual(ts.get(key), want, key);
  };
  // (2) "Your role": the interactive orchestrator designs the run with the user, who answers; the headless one decides alone, since nobody answers until its last message and a turn ended to wait for an answer ends the run.
  const role = hs.get('## Your role').map((l) => l
    .replace('You design the run yourself: in a headless run the user answers nothing until your last message, and a turn ended to wait for an answer ends the run. Decide how many workers, of which types, and how work and reviews map to them.', 'You design the run with the user: how many workers, of which types, and how work and reviews map to them.')
    .replace('and name in your last message any that is not.', 'and tell the user when one is not.'));
  assert.notDeepStrictEqual(role, hs.get('## Your role'), 'the design bullet substitution applied');
  assert.deepStrictEqual(ts.get('## Your role'), role);
  // (3) the time-bound wake: an interactive run takes no timeout_ms (run-interactive.cjs).
  // (4) the digest sentence: the interactive wake line is 221 bytes, so the digest rides it only when it fits; the headless wake carries it whole.
  // (3b) the no-done-wake sentence: the headless orchestrator closes such a run itself, the interactive one tells the user the result.
  twinOf('## Plans: what belay does for you', [
    ['close such a run on your own judgement', 'tell the user the result on your own judgement'],
    ['when the run pauses for its budget, and once when 80% of the run\'s time bound has passed (a run with a plan and a time bound).', 'and when the run pauses for its budget.'],
    ['Each step belay takes is listed once, in a digest at the end of the next exception or done wake (past 2 KB the oldest are counted, not shown: `mcp__belay__status` with `steps_since` lists them); steps left over at the end come as a wake of their own before the run closes. A digest is belay\'s record of what it did, not a request.',
      'A wake carries a digest of belay\'s steps when it fits in the wake line; routine steps never wake you on their own, and `mcp__belay__status` with `steps_since` (the last #seq you saw, or 0 for the whole log; while the answer\'s `not_shown` is above 0, call again with its `last_seq`) lists the steps no wake showed or counted.'],
  ]);
  // (5) "When the run ends" differs throughout: the headless run ends when its orchestrator ends a turn with nothing in flight, the interactive one when the user quits.
  assert.notDeepStrictEqual(ts.get('## When the run ends'), hs.get('## When the run ends'));
  // (6) the stop sentence of "Review tasks" (the cutoff rule that follows it is rendered per mode).
  twinOf('## Review tasks', [['then end the run and name the open blocking findings for the user;', 'then tell the user the open blocking findings;']]);
  // (7) the approval sentence of "Merging": headless nothing wakes you on an approval; an interactive run never gets awaiting_approval (merge-user-gate.cjs).
  twinOf('## Merging', [['In a headless run `integrate` then answers awaiting_approval and writes nothing, and nothing wakes you on an approval: the run closes when you end your turn, so do not wait for one and do not ask. Leave the work on the integration branch and give the command that lands it in your last message.', 'Ask the user in the chat, and pass `approved_in_chat: true` once they agree.']]);
  for (const k of [...hs.keys()].filter((x) => !['(top)', '## Your role', '## Plans: what belay does for you', '## When the run ends', '## Review tasks', '## Merging'].includes(x))) assert.deepStrictEqual(ts.get(k), hs.get(k), k);
});

test('interactive prompt: the wakes paragraph stands alone and the bullet list is not split', () => {
  const iHead = T.indexOf('## When the run ends');
  const iCheck = T.indexOf('## Checking the work');
  const sec = T.slice(iHead, iCheck);
  const bullets = sec.map((l, i) => (l.startsWith('- ') ? i : -1)).filter((i) => i >= 0);
  assert.ok(bullets.length >= 3, 'the three bullets are there');
  for (let i = bullets[0]; i <= bullets[bullets.length - 1]; i++) assert.notStrictEqual(sec[i], '', `no blank line inside the list (line ${i})`);
  const noWakes = sec.findIndex((l) => l.startsWith('belay wakes you'));
  assert.ok(noWakes > 0 && noWakes < bullets[0], 'the paragraph precedes the list');
  assert.strictEqual(sec[noWakes - 1], ''); assert.strictEqual(sec[noWakes + 1], '');
});

const { substituteLevers, cutoffRule } = require(path.join(ROOT, 'src/cli/run-levers.cjs'));
const CASES = [['orchestrator', 0], ['orchestrator', 600000], ['cap-only', 0], ['cap-only', 600000]];

test('interactive prompt: rendered through substituteLevers in interactive mode, no replaced sentence survives (every fix_cutoff)', () => {
  for (const [fix_cutoff, timeout] of CASES) {
    const out = substituteLevers(TWIN, { max_fix_rounds: 2, fix_cutoff }, timeout, { mode: 'interactive' }).text;
    for (const s of [...REPLACED, ...REPLACED_IN_RULE]) assert.ok(!flat(out).includes(flat(s)), `${fix_cutoff}/${timeout} still has: ${s}`);
    if (fix_cutoff === 'orchestrator') assert.ok(flat(out).includes('Then stop, record the outcome, tell the user the open blocking findings with the condition and its evidence, and wait for them.'));
  }
});

test('interactive prompt: the sentence test can fail (the twin rendered in headless mode still carries the headless rule)', () => {
  const out = substituteLevers(TWIN, { max_fix_rounds: 2, fix_cutoff: 'orchestrator' }, 0).text;
  assert.ok(flat(out).includes(flat(REPLACED_IN_RULE[0])));
});

test('headless substitution output is pinned byte for byte (the default mode is unchanged)', () => {
  const lv = { max_fix_rounds: 2, fix_cutoff: 'orchestrator' };
  const common = 'You may stop fix rounds before the fix-round limit only when one of these holds: the same blocking finding survived a fix round; a fix round introduced a new regression; '
    + 'the fix needs files outside the task\'s owned set';
  const tail = '. Then end the run and name the open blocking findings for the user, with the condition and its evidence. Never report a refuted step as passing or mark it done.';
  const want0 = `${common}${tail} The run has no time bound.`;
  const wantT = `${common}; the run's time bound (600000 ms from its start) is near, judged by the time now (\`date -u\` in a shell)${tail}`;
  assert.strictEqual(cutoffRule('orchestrator', 0), want0);
  assert.strictEqual(cutoffRule('orchestrator', 600000), wantT);
  assert.strictEqual(cutoffRule('cap-only', 0), 'Do not stop fix rounds before the fix-round limit.');
  for (const call of [(t, l, n) => substituteLevers(t, l, n), (t, l, n) => substituteLevers(t, l, n, {}), (t, l, n) => substituteLevers(t, l, n, { mode: 'headless' })]) {
    assert.deepStrictEqual(call('{{fix_cutoff_rule}}|{{max_fix_rounds}}', lv, 0), { text: `${want0}|2`, substituted: { max_fix_rounds: 1, fix_cutoff_rule: 1 } });
    assert.strictEqual(call('{{fix_cutoff_rule}}', lv, 600000).text, wantT);
  }
  assert.strictEqual(substituteLevers(HEADLESS, lv, 0).text, substituteLevers(HEADLESS, lv, 0, { mode: 'headless' }).text);
});
