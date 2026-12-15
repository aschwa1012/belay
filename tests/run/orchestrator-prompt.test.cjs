'use strict';
// Not a legacy test: it tests the prompt templates; legacy levers are set only to render them.
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// The orchestrator prompt template (build step S7) names tools by their exact MCP names; an invented
// name would send a real Opus 5.5 orchestrator at a tool that does not exist.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const TEMPLATE = path.join(ROOT, 'src/run/prompts/orchestrator.md');

test('orchestrator prompt: every mcp__belay__ tool name the template mentions is one tools.cjs lists', () => {
  const raw = fs.readFileSync(TEMPLATE, 'utf8');
  const text = raw.replace(/\{\{\/?memory_(use|outcome)\}\}/g, ''); // as a run without notes renders it
  assert.ok(raw.split('\n').length < 200, 'the template stays under 200 lines');
  assert.ok(fs.readFileSync(path.join(ROOT, 'src/run/prompts/orchestrator-interactive.md'), 'utf8').split('\n').length < 200, 'and so does its interactive twin');
  const T = require(path.join(ROOT, 'src/mcp/tools.cjs'));
  const listed = new Set();
  for (const role of T.ROLES) for (const t of T.toolsFor(role)) listed.add(t.name);
  assert.ok(listed.has('task_create') && listed.has('lease_release'), 'tools.cjs lists task_create and lease_release');
  const named = [...new Set([...text.matchAll(/mcp__belay__([a-z_]+)/g)].map((m) => m[1]))];
  for (const n of named) assert.ok(listed.has(n), `mcp__belay__${n} is not a tool tools.cjs lists`);
  for (const must of ['task_create', 'task_assign', 'worker_spawn', 'status', 'task_evaluate', 'task_list']) {
    assert.ok(named.includes(must), `the template names mcp__belay__${must}`);
  }
  assert.ok(!named.includes('worker_wait'), 'the template does not send the orchestrator to the wait tool');
  // Operator 2026-10-15: the orchestrator passes agent_type; a reviewer's effort high is the built-in default for that type.
  assert.match(text, /`agent_type`, always \(`coder\|tester\|reviewer\|researcher`/, 'the template always passes agent_type');
  assert.match(text, /only when your plan needs another/, 'model and effort only to override');
  assert.match(text, /spawned with `agent_type: "reviewer"`/, 'the review steps spawn the reviewer by type');
  assert.ok(!/reviewers `"high"`/.test(text), 'no instruction to pass effort high by hand');
  // H4 (operator): the orchestrator itself searches memory before creating tasks and stores at decision points.
  assert.match(text, /Use belay's memory yourself: before you create any task, call `mcp__belay__memory_search` with a `query` on the brief's subject/);
  assert.doesNotMatch(text, /memory_store|memory_verify/, 'the template teaches notes, not the legacy store and verify');
  assert.match(text, /To stop on purpose, say why, then end a turn/);
  assert.ok(named.includes('memory_search'), 'the template names the memory search');
  assert.ok(text.indexOf('memory_search') < text.indexOf('mcp__belay__task_create'), 'the search instruction precedes task creation');
  // ADR 0054 amendment 2 (the operator, 2026-10-27): the orchestrator has its shell; the prompt prefers belay's tools and says nothing restricts it.
  assert.doesNotMatch(text, /no shell/i, 'the prompt no longer says the orchestrator has no shell');
  assert.match(text, /^- You may edit files and run shell commands yourself, but give real code work to a worker\. .*prefer belay's tools/m, 'the shell rule, on one line');
  assert.doesNotMatch(text, /not the operator|carry the run's authority/, 'no claim about a shell CLI call or a run authority');
  const interactive = fs.readFileSync(path.join(ROOT, 'src/run/prompts/orchestrator-interactive.md'), 'utf8');
  assert.doesNotMatch(interactive, /no shell/i);
  assert.doesNotMatch(interactive, /not the operator/, "the interactive orchestrator is the operator's own session");
  // The orchestrator's own listing is the one the template addresses.
  const orch = new Set(T.toolsFor('orchestrator').map((t) => t.name));
  for (const n of named) assert.ok(orch.has(n), `mcp__belay__${n} is not on the orchestrator's listing`);
});

const lf = (s) => s.replace(/\r\n/g, '\n');

// The paired write/search contract: the orchestrator names the situations a worker will be in as task lines, so the worker's
// first-message index is searched by situation and not only by the spec's own words.
test('both orchestrator prompts ask for 2 to 4 memory_queries at task creation only when the first-message index is on, and task_create and worker_spawn list the field', () => {
  const { substituteLevers, parseLevers } = require(path.join(ROOT, 'src/cli/run-levers.cjs'));
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const text = fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8');
    assert.strictEqual(text.split('{{memory_queries_line}}').length, 2, `${f} carries the placeholder once`);
    assert.ok(!/memory_queries/.test(text.replace('{{memory_queries_line}}', '')), `${f}: the sentence lives only behind the placeholder`);
    const on = substituteLevers(text, parseLevers({ memory: { first_message_index: true } }), 0);
    assert.match(on.text, /the same files\. Also give `memory_queries`: 2 to 4 short search lines/, `${f} asks for memory_queries on the task_create fields with the index on`);
    assert.match(on.text, /a worker spawned or relaunched for the task is shown the project notes that match/, `${f}: says what the lines are for`);
    assert.ok(!/worker will be in/.test(on.text), `${f}: the old worker_spawn request is gone`);
    assert.strictEqual(on.substituted.memory_queries_line, 1);
    // D58: with every lever off the prompt asks for nothing the run never reads.
    for (const lv of [parseLevers({}), parseLevers({ memory: { alpha: 0.7 } })]) {
      const off = substituteLevers(text, lv, 0);
      assert.ok(!/memory_queries/.test(off.text) && !off.text.includes('{{'), `${f}: off asks for no memory_queries`);
      assert.ok(!('memory_queries_line' in off.substituted));
    }
  }
  const T = require(path.join(ROOT, 'src/mcp/tools.cjs'));
  const spawn = T.toolsFor('orchestrator', { queries: true }).find((t) => t.name === 'worker_spawn');
  assert.ok(spawn.inputSchema.properties.memory_queries, 'worker_spawn lists memory_queries');
  assert.strictEqual(spawn.inputSchema.properties.memory_queries.type, 'array');
  assert.strictEqual(T.toolsFor('orchestrator', { queries: true }).find((t) => t.name === 'task_create').inputSchema.properties.memory_queries.type, 'array', 'task_create lists memory_queries with the index on');
  for (const name of ['task_create', 'worker_spawn']) assert.ok(!('memory_queries' in T.toolsFor('orchestrator', {}).find((t) => t.name === name).inputSchema.properties), `${name} does not list it with the index off`);
});

// ADR 0047 amendment of 2026-10-22, decision 7: a notes run renders the memory bullet as four points; a run without notes renders what it always did.
const MARKERS = /\{\{\/?memory_(use|outcome)\}\}/g;
const LV = require(path.join(ROOT, 'src/cli/run-levers.cjs'));
const render = (f, memory_levers) => LV.substituteLevers(fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8').replace(/\r\n/g, '\n'), { max_fix_rounds: 2, fix_cutoff: 'cap-only', memory_levers }, 0);

test('notes render: the memory bullet is the four points, a run outcome is a summary, and every tool it names is on the notes listing', () => {
  const T = require(path.join(ROOT, 'src/mcp/tools.cjs'));
  const listed = new Set(T.toolsFor('orchestrator', { notes: true }).map((t) => t.name));
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const on = render(f, { notes: true });
    const text = on.text;
    assert.ok(!MARKERS.test(text) && !/\{\{/.test(text), `${f}: no marker or placeholder is left`);
    assert.match(text, /Search before you plan[^\n]*memory_search[^\n]*no namespace/, `${f}: search with no namespace`);
    assert.match(text, /Store a note only for what the code and the markdown of the project cannot tell[^\n]*memory_store[^\n]*namespace: "project"`\s+and `kind`/, `${f}: notes, held to the bar`);
    assert.match(text, /Record your decisions and the outcome with \`namespace: "summary"\`/, `${f}: outcomes to summary`);
    assert.match(text, /Never tell a worker to write memory with \`memory_store\`[^\n]*notes[^\n]*lease_release/, `${f}: no worker memory_store`);
    assert.ok(!/always with \`namespace: "project"\`/.test(text), `${f}: the always-project instruction is gone`);
    assert.ok(!/store the outcome in memory/.test(text), `${f}: the outcome is recorded as a summary everywhere`);
    assert.ok(!text.includes('mcp__belay__memory_verify') && !/memory_verify/.test(text), `${f}: memory_verify is not named`);
    for (const n of new Set([...text.matchAll(/mcp__belay__([a-z_]+)/g)].map((m) => m[1]))) assert.ok(listed.has(n), `${f}: mcp__belay__${n} is not on the notes listing`);
    assert.deepStrictEqual([on.substituted.memory_use, on.substituted.memory_outcome > 0], [1, true]);
  }
});

test('notes off: the render is the template with only its markers dropped, byte for byte', () => {
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const raw = fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8').replace(/\r\n/g, '\n');
    const plain = raw.replace(MARKERS, '').split('{{max_fix_rounds}}').join('2').split('{{max_conflict_rounds}}').join('3').split('{{docs_dir}}').join(require(path.join(ROOT, 'src/cli/run-brief.cjs')).docsDir()).split('{{auto_memory_line}}').join('');
    for (const lv of [undefined, { notes: false }, { notes: false, project: 'acme' }]) {
      const off = LV.substituteLevers(raw, { max_fix_rounds: 2, fix_cutoff: 'cap-only', memory_levers: lv }, 0).text;
      assert.strictEqual(off.includes('{{'), false, f);
      const expect = plain.split('{{memory_queries_line}}').join('').split('{{memory_report_line}}').join('').split('{{permission_line}}').join('').split('{{run_plan}}').join(LV.runPlanLine({})); // the run's plan line (ADR 0037 amendment 8): none in these levers
      assert.strictEqual(off.replace(/\n/g, ''), expect.split('{{fix_cutoff_rule}}').join(LV.cutoffRule('cap-only', 0, f === 'orchestrator.md' ? 'headless' : 'interactive')).replace(/\n/g, ''), `${f} ${JSON.stringify(lv)}`);
    }
    assert.ok(!render(f, { notes: true }).text.includes('memory_verify'), `${f}: a notes run does not name memory_verify`);
  }
});

test('{{docs_dir}} is the folder of the shipped known-limits.md, in forward slashes, and both prompts point at it once', () => {
  const dir = require(path.join(ROOT, 'src/cli/run-brief.cjs')).docsDir();
  assert.ok(!dir.includes('\\') && fs.existsSync(`${dir}/known-limits.md`), dir);
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const raw = fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8');
    assert.strictEqual(raw.split('{{docs_dir}}/known-limits.md').length - 1, 1, f);
    assert.ok(LV.substituteLevers(raw, { max_fix_rounds: 2, fix_cutoff: 'cap-only' }, 0).text.includes(`${dir}/known-limits.md`), f);
  }
});

// The orchestrator's own Claude Code memory is mentioned only when the orchestrator launches in pass mode (the surface comes from the launch, never a session).
test('auto memory: one bullet after the memory bullet in pass mode (plain, or with the notes split), nothing when locked', () => {
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const raw = fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8').replace(/\r\n/g, '\n');
    const at = (orchestratorSurface, memory_levers) => LV.substituteLevers(raw, { max_fix_rounds: 2, fix_cutoff: 'cap-only', memory_levers }, 0, { orchestratorSurface });
    const locked = at('locked', { notes: true }), pass = at('pass', { notes: true }), plain = at('pass', { notes: false });
    assert.ok(!/Claude Code's own memory/.test(locked.text) &&!('auto_memory_line' in locked.substituted), `${f}: locked says nothing`);
    assert.match(pass.text, /\n- You also have Claude Code's own memory \(auto memory\), unless the user has switched it off in Claude Code; workers do not\./, `${f}: pass with notes says which goes where`);
    assert.strictEqual(pass.substituted.auto_memory_line, 1);
    assert.match(plain.text, /\n- Claude Code's own memory \(auto memory\) is on for you unless the user has switched it off in Claude Code\.\n\n## Plans/, `${f}: pass without notes`);
    assert.ok(!locked.text.includes('\n\n\n') && !/\n- \n/.test(locked.text), `${f}: locked leaves no blank line or bullet behind`);
  }
});

// The review is evaluated by belay at the reviewer's hand-back; integrate's checks are the evaluation of the final head.
test('both orchestrator prompts: a review is evaluated by belay, integrate evaluates the final head, the legacy memory names are not taught', () => {
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const text = fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8').replace(/\r\n/g, '\n');
    const step4 = text.slice(text.indexOf('4. belay evaluates the review itself'), text.indexOf('5. Then read the `kind: "verdict"`'));
    assert.ok(step4.length > 0, `${f}: step 4 is the release evaluation`);
    assert.match(step4, /Evaluate a review yourself only when the wake says it was not or could not be evaluated/, `${f}: the fallback when no release evaluation lands`);
    assert.match(text, /unless you pass `evaluate: false`, re-runs their checks on the merged head/, `${f}: integrate re-runs checks unless evaluate is false`);
    assert.doesNotMatch(text, /memory_verify|stays status unverified/, `${f}: the legacy store and verify are not taught`);
  }
});

test('task_evaluate against another tree refuses with the integrate pointer', () => {
  const W = require(path.join(ROOT, 'src/core/methods-worktree.cjs'));
  const task = { id: 't1', worktree: { path: 'C:/r.worktrees/t1', branch: 'belay/t1', base_sha: 'b' } };
  assert.throws(() => W.evaluateTarget(task, { worktree: 'C:/r.worktrees/integrate' }), (e) => e.code === 'E_PRECONDITION'
    && /the merged head is checked by integrate, whose checks run on its tree; task_evaluate judges a task against its own base/.test(e.message));
});

// Messages and pauses: the prompts keep the facts a plan depends on; the tool answers carry the rest.
test('both orchestrator prompts say what a message to a busy worker does and what a pause does under a plan', () => {
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const text = fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8');
    assert.match(text, /written at once and needs no interrupt/, `${f}: a mid-turn message needs no interrupt`);
    assert.doesNotMatch(text, /queued: true/, `${f}: a message to a compacting worker is not queued (removed in 0.6.1)`);
    assert.match(text, /Codex workers take neither interrupt nor pause/, `${f}: names the Codex route`);
    assert.match(text, /a plan step that must hand it a task waits until it is resumed/, `${f}: a step naming a paused worker waits (tests/run/policy-busy-wait.test.cjs)`);
    assert.doesNotMatch(text, /must hand it a task ends in an exception/, `${f}: the old, false sentence is gone`);
  }
});

const PROMPT_FILES = ['orchestrator.md', 'orchestrator-interactive.md'];
const flat = (f) => lf(fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8')).replace(/\s+/g, ' ');

test('both orchestrator prompts say the fix-round limit bounds the plan, not the orchestrator, right after the limit sentence', () => {
  for (const f of PROMPT_FILES) {
    assert.ok(flat(f).includes('wakes you (E2). The limit bounds the plan, not you: past it, make another round with fix_from_review whenever a round is likely to fix it'), f);
  }
});

// The headless run has nobody to tell: a turn ended to wait for an answer closes the run, so its last message is the one place the user hears.
const READ_CODE = '- Before you create tasks, read enough of the code your plan touches';
test('both orchestrator prompts tell the orchestrator to read the code its plan touches before it creates tasks, right after the premises check', () => {
  assert.ok(flat('orchestrator-interactive.md').includes(`and tell the user when one is not. ${READ_CODE}`), 'interactive: the user answers');
  assert.ok(flat('orchestrator.md').includes(`and name in your last message any that is not. ${READ_CODE}`), 'headless: the last message is the one place the user hears');
});

test('the headless prompt does not send the orchestrator to a user who never answers, and the interactive one still does', () => {
  const headless = flat('orchestrator.md');
  assert.ok(headless.includes('You design the run yourself: in a headless run the user answers nothing until your last message, and a turn ended to wait for an answer ends the run.'));
  assert.doesNotMatch(headless, /design the run with the user|tell the user when/);
  assert.match(flat('orchestrator-interactive.md'), /design the run with the user/);
});

test('a merge approval: the headless prompt says not to wait and names the branch and the landing command; the interactive one still waits for the user', () => {
  const headless = flat('orchestrator.md'), interactive = flat('orchestrator-interactive.md');
  assert.ok(headless.includes('nothing wakes you on an approval: the run closes when you end your turn, so do not wait for one and do not ask.'));
  assert.ok(headless.includes('give the command that lands it in your last message'));
  assert.ok(headless.includes('makes a merge belay has not checked'));
  assert.ok(headless.includes('`git merge --ff-only belay/integrate/<run>`'));
  assert.doesNotMatch(headless, /approved_in_chat|once the operator has approved it/);
  assert.match(interactive, /Ask the user in the chat, and pass `approved_in_chat: true`/);
  assert.doesNotMatch(interactive, /awaiting_approval/, 'an interactive run never gets awaiting_approval');
});

test('both orchestrator prompts say what an undelivered assignment needs: worker_message only after deliver: false', () => {
  for (const f of PROMPT_FILES) {
    const t = flat(f);
    assert.ok(t.includes('After `deliver: false`, send the task yourself with `mcp__belay__worker_message`'), f);
    assert.doesNotMatch(t, /the worker was told nothing: tell it with/, f);
  }
});
