'use strict';
// Not a legacy test: it tests the run levers and the receipt; legacy levers are parsed as examples.
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1'; // ADR 0034: a run here has no model to warm; the one suite that tests the warm-up opts in
// run-levers.test.cjs — ADR 0031 decisions 3 to 6: the spec's max_fix_rounds and fix_cutoff (validation,
// substitution into the orchestrator's prompt, pass-through), the receipt's levers and review_rounds, and the
// shipped template's placeholders and rubric. Sandboxed under the OS temp dir; the fake orchestrator.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const FAKE_TASKS = `${ROOT}/tests/cli/fakes/core-fake-tasks.cjs`;
const fwd = (p) => String(p).split(path.sep).join('/');
const { parseLevers, substituteLevers } = require('../../src/cli/run-levers.cjs');
const { SHIPPED_PLAN } = require('../../src/cli/run-policy-levers.cjs'); // a run that states no plan takes belay's (ADR 0074 amendment 4)

function cleanup(dir) {
  for (let i = 0; i < 5; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
}

// One run of the CLI against a sandbox. Returns { status, out, orchDir }.
// The receipt's levers without the memory fields: notes are on by default now, and these tests are about the other levers.
const lessMemory = (l) => { const o = { ...l }; for (const k of ['memory_levers', 'memory_sources', 'memory_project']) delete o[k]; o.substituted = { ...o.substituted }; for (const k of ['memory_report_line', 'memory_use', 'memory_outcome', 'memory_queries_line']) delete o.substituted[k]; return o; };

function go(prompt, specExtra, envExtra = {}) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-levers-')));
  fs.mkdirSync(`${dir}/wt/.git`, { recursive: true });
  fs.writeFileSync(`${dir}/wt/.git/HEAD`, `${'a'.repeat(40)}\n`); // read as a repository with a commit: without one the levers carry a warning
  fs.writeFileSync(`${dir}/prompt.txt`, prompt);
  const specPath = `${dir}/spec.json`;
  fs.writeFileSync(specPath, JSON.stringify({
    worktree: `${dir}/wt`, prompt_file: `${dir}/prompt.txt`, run_id: `levers-${Date.now()}`,
    orchestrator_dir: `${dir}/orch`, poll_ms: 300, startup_timeout_ms: 20000, on_embedder_failure: 'continue', ...specExtra,
  }));
  const env = { ...process.env, BELAY_CLAUDE_EXE: FAKE, FAKE_SESSION_ID: 'fake-levers', ...envExtra };
  const r = spawnSync(process.execPath, [CLI, 'run', specPath, '--data', `${dir}/.belay`, ...(envExtra.NO_JSON ? [] : ['--json'])], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  return { dir, status: r.status, stdout: r.stdout, stderr: r.stderr, orchDir: `${dir}/orch` };
}

test('levers: parseLevers defaults and validation', () => {
  assert.deepStrictEqual(parseLevers({}), { max_fix_rounds: 2, max_follow_ups: 1, max_conflict_rounds: 3, fix_cutoff: 'orchestrator', fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout', policy_default: SHIPPED_PLAN, policy_source: 'belay default', on_embedder_failure: 'required' });
  assert.deepStrictEqual(parseLevers({ max_fix_rounds: 0, fix_cutoff: 'cap-only' }), { max_fix_rounds: 0, max_follow_ups: 1, max_conflict_rounds: 3, fix_cutoff: 'cap-only', fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout', policy_default: SHIPPED_PLAN, policy_source: 'belay default', on_embedder_failure: 'required' });
  assert.deepStrictEqual(parseLevers({ max_fix_rounds: 5 }), { max_fix_rounds: 5, max_follow_ups: 1, max_conflict_rounds: 3, fix_cutoff: 'orchestrator', fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout', policy_default: SHIPPED_PLAN, policy_source: 'belay default', on_embedder_failure: 'required' });
  for (const bad of [-1, 1.5, '2', null, NaN, Infinity, 2 ** 60, true, [], {}]) {
    assert.match(parseLevers({ max_fix_rounds: bad }).error, /max_fix_rounds must be a non-negative integer/, String(bad));
  }
  for (const bad of ['Orchestrator', '', 'both', 1, null, true]) {
    assert.match(parseLevers({ fix_cutoff: bad }).error, /fix_cutoff must be one of orchestrator, cap-only/, String(bad));
  }
});

test('levers: cross_run_merge is off unless the spec says true, and must be a boolean', () => {
  assert.strictEqual(parseLevers({}).cross_run_merge, undefined);
  assert.strictEqual(parseLevers({ cross_run_merge: false }).cross_run_merge, undefined);
  assert.strictEqual(parseLevers({ cross_run_merge: true }).cross_run_merge, true);
  assert.match(parseLevers({ cross_run_merge: 'yes' }).error, /cross_run_merge must be true or false/);
});

test('levers: substituteLevers replaces every placeholder, counts them, and passes a plain prompt through', () => {
  const lv = { max_fix_rounds: 3, fix_cutoff: 'cap-only' };
  const out = substituteLevers('a {{max_fix_rounds}} b {{max_fix_rounds}} c {{fix_cutoff_rule}} d', lv, 0);
  assert.strictEqual(out.text, 'a 3 b 3 c Do not stop fix rounds before the fix-round limit. d');
  assert.deepStrictEqual(out.substituted, { max_fix_rounds: 2, fix_cutoff_rule: 1 });
  const plain = substituteLevers('no placeholders here\n', lv, 0);
  assert.strictEqual(plain.text, 'no placeholders here\n');
  assert.deepStrictEqual(plain.substituted, { max_fix_rounds: 0, fix_cutoff_rule: 0 });
  const orch = substituteLevers('{{fix_cutoff_rule}}', { max_fix_rounds: 2, fix_cutoff: 'orchestrator' }, 600000).text;
  for (const part of ['survived a fix round', 'new regression', 'outside the task', 'name the open blocking findings', 'report a refuted step as passing',
    'the run\'s time bound (600000 ms from its start) is near, judged by the time now (`date -u` in a shell)']) {
    assert.ok(orch.includes(part), `the orchestrator rule names "${part}"`);
  }
  const none = substituteLevers('{{fix_cutoff_rule}}', { max_fix_rounds: 2, fix_cutoff: 'orchestrator' }, 0).text;
  assert.ok(!none.includes('time bound (') && !none.includes('date -u'), 'timeout_ms 0: the time condition is dropped');
  assert.ok(!orch.includes('worker_wait') && !orch.includes('waited_ms'), 'the time source is the clock: a run that never waits can still judge it');
  // At launch the start and the deadline are written in as absolute times, so the rule carries them (pinned with a fixed start: the instance varies per run).
  const at = substituteLevers('{{fix_cutoff_rule}}', { max_fix_rounds: 2, fix_cutoff: 'orchestrator' }, 600000, { startedAt: Date.UTC(2026, 10, 6, 12, 0, 0) }).text;
  assert.ok(at.includes('the run\'s time bound (600000 ms from its start, 2026-11-06T12:00:00.000Z, so 2026-11-06T12:10:00.000Z, later by any time the run is paused) is near, judged by the time now (`date -u` in a shell)'), at);
  assert.ok(!substituteLevers('{{fix_cutoff_rule}}', { max_fix_rounds: 2, fix_cutoff: 'orchestrator' }, 0, { startedAt: Date.UTC(2026, 10, 6) }).text.includes('2026-'), 'no bound: no times');
  assert.match(none, /The run has no time bound\./);
  assert.match(none, /owned set\. Then end the run and name the open blocking findings/);
});

test('run: bad max_fix_rounds and fix_cutoff exit 2 before anything is created; good values run', () => {
  for (const extra of [{ max_fix_rounds: -1 }, { max_fix_rounds: 1.5 }, { max_fix_rounds: '2' }, { fix_cutoff: 'sometimes' }]) {
    const r = go('hi\n', extra);
    try {
      assert.strictEqual(r.status, 2, `${JSON.stringify(extra)}: exit ${r.status}: ${r.stderr}`);
      assert.match(r.stderr + r.stdout, /max_fix_rounds must be a non-negative integer|fix_cutoff must be one of/);
      assert.ok(!fs.existsSync(`${r.dir}/.belay`), 'no data dir was created');
    } finally { cleanup(r.dir); }
  }
  const ok = go('hi\n', { max_fix_rounds: 0, fix_cutoff: 'cap-only' });
  try {
    assert.strictEqual(ok.status, 0, ok.stderr.slice(-600));
    assert.deepStrictEqual(lessMemory(JSON.parse(ok.stdout).levers), { max_fix_rounds: 0, max_follow_ups: 1, max_conflict_rounds: 3, fix_cutoff: 'cap-only', fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout', policy_default: SHIPPED_PLAN, policy_source: 'belay default', on_embedder_failure: 'keyword', substituted: { max_fix_rounds: 0, fix_cutoff_rule: 0 } });
  } finally { cleanup(ok.dir); }
});

test('run: the orchestrator receives the prompt with both placeholders substituted; a plain prompt is unchanged; defaults apply', () => {
  const tpl = 'cap {{max_fix_rounds}} rounds. {{fix_cutoff_rule}} again {{max_fix_rounds}}\n';
  const a = go(tpl, { max_fix_rounds: 4, fix_cutoff: 'cap-only' });
  try {
    assert.strictEqual(a.status, 0, a.stderr.slice(-600));
    assert.strictEqual(fs.readFileSync(`${a.orchDir}/prompt.txt`, 'utf8'), 'cap 4 rounds. Do not stop fix rounds before the fix-round limit. again 4\n');
  } finally { cleanup(a.dir); }

  const b = go(tpl, {});
  try {
    assert.strictEqual(b.status, 0, b.stderr.slice(-600));
    const text = fs.readFileSync(`${b.orchDir}/prompt.txt`, 'utf8');
    assert.ok(text.startsWith('cap 2 rounds. You may stop fix rounds before the fix-round limit'), text);
    assert.ok(!text.includes('{{'), 'no placeholder is left');
    assert.deepStrictEqual(lessMemory(JSON.parse(b.stdout).levers), { max_fix_rounds: 2, max_follow_ups: 1, max_conflict_rounds: 3, fix_cutoff: 'orchestrator', fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout', policy_default: SHIPPED_PLAN, policy_source: 'belay default', on_embedder_failure: 'keyword', substituted: { max_fix_rounds: 2, fix_cutoff_rule: 1 } });
    assert.match(text, /The run has no time bound\./, 'timeout_ms defaults to 0');
  } finally { cleanup(b.dir); }

  const plain = 'line one {not a placeholder}\nline two\n';
  const c = go(plain, {});
  try {
    assert.strictEqual(c.status, 0, c.stderr.slice(-600));
    assert.strictEqual(fs.readFileSync(`${c.orchDir}/prompt.txt`, 'utf8'), plain);
  } finally { cleanup(c.dir); }
});

test('run: the receipt carries levers and review_rounds (this run\'s verdict tasks only); a failed read is null with its reason', () => {
  const a = go('hi\n', { max_fix_rounds: 1 }, { BELAY_FAKE_CORE: FAKE_TASKS, FAKE_TASKS_MODE: 'reviews' });
  try {
    assert.strictEqual(a.status, 0, a.stderr.slice(-600));
    const rc = JSON.parse(a.stdout);
    assert.deepStrictEqual(lessMemory(rc.levers), { max_fix_rounds: 1, max_follow_ups: 1, max_conflict_rounds: 3, fix_cutoff: 'orchestrator', fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout', policy_default: SHIPPED_PLAN, policy_source: 'belay default', on_embedder_failure: 'keyword', substituted: { max_fix_rounds: 0, fix_cutoff_rule: 0 } });
    assert.strictEqual(rc.review_rounds, 2, 'two review tasks of this run; the work task and the other run\'s review are not counted');
    assert.strictEqual(rc.review_rounds_reason, null);
    assert.strictEqual(JSON.parse(fs.readFileSync(`${a.orchDir}/run.json`, 'utf8')).review_rounds, 2, 'run.json agrees');
  } finally { cleanup(a.dir); }

  const t = go('hi\n', {}, { BELAY_FAKE_CORE: FAKE_TASKS, FAKE_TASKS_MODE: 'reject', NO_JSON: '1' });
  try {
    assert.strictEqual(t.status, 0, t.stderr.slice(-600));
    assert.match(t.stdout, /levers: max_fix_rounds 2, max_follow_ups 1, max_conflict_rounds 3, fix_hard_cap none \(a notice past belay's default of 5, no refusal\), fix_cutoff orchestrator, on_embedder_failure keyword[^]*; review_rounds: unknown \(task\.list failed: .*PROBE/);
  } finally { cleanup(t.dir); }

  const r = go('hi\n', {}, { BELAY_FAKE_CORE: FAKE_TASKS, FAKE_TASKS_MODE: 'reject' });
  try {
    const rc = JSON.parse(r.stdout);
    assert.strictEqual(rc.review_rounds, null);
    assert.match(rc.review_rounds_reason, /task\.list failed/);
  } finally { cleanup(r.dir); }

  const z = go('hi\n', {}); // the real store, no tasks
  try {
    assert.strictEqual(JSON.parse(z.stdout).review_rounds, 0);
    assert.match(fs.readFileSync(`${z.orchDir}/run.json`, 'utf8'), /"review_rounds": 0/);
  } finally { cleanup(z.dir); }
});

test('template: the shipped orchestrator prompt has both placeholders and the four rubric clauses', () => {
  const text = fs.readFileSync(`${ROOT}/src/run/prompts/orchestrator.md`, 'utf8');
  assert.strictEqual((text.match(/\{\{max_fix_rounds\}\}/g) || []).length, 2);
  assert.strictEqual((text.match(/\{\{fix_cutoff_rule\}\}/g) || []).length, 1);
  // Wording audit: the Review standard is one source file that belay appends to a reviewer's first message (handback.cjs); the
  // orchestrator prompt no longer carries it and the orchestrator no longer copies it into a prompt.
  assert.ok(!/## Review standard/.test(text), 'the prompt does not carry the standard');
  const standard = fs.readFileSync(`${ROOT}/src/run/prompts/review-standard.md`, 'utf8').replace(/\r\n/g, '\n');
  assert.match(standard, /^## Review standard\n/);
  for (const c of ['(a) breaks one of the brief\'s stated acceptance criteria', '(b) breaks an invariant in the repository\'s `CLAUDE.md`', '(c) is a regression', '(d) causes a hang, data loss, an orphaned process or a security hole']) {
    assert.ok(standard.includes(c), c);
  }
  assert.match(standard, /an ordering or input the brief admits makes a\s+stated assertion fail\. Forcing a reachable ordering is evidence; passing when run does not clear it;/, 'ADR 0031 amendment 1: clause (a)');
  assert.match(standard, /names its\s+clause/);
  assert.match(standard, /^## Review standard\nThe tree under review is read-only: run its tests, but edit, write, commit or stash nothing in it; write probes and scratch files only in the scratch folder your task names/, 'ADR 0054 amendment 1: inside the section a reviewer receives');
  assert.match(text, /One with `detail.tree_changed: true` is suspect, holds or refuted/, 'ADR 0054 amendment 1: a flagged review is suspect');
  assert.match(standard, /only if it has at least\s+one blocking finding/);
  assert.match(text, /belay appends the Review standard and the verdict hand-back rule to the reviewer's first message; do not repeat them/);
  assert.ok(!/verbatim, in the reviewer's prompt/.test(text), 'the orchestrator is not asked to copy it');
  assert.match(text, /answer carries a\s+`fix_notice` with the count/);
  assert.match(text, /\(`fix_eval`, `fix_run`\), counts against the fix-round limit like a fix task/); // the executor counts these steps (policy-rounds.cjs), worded beside fix_from_review
  assert.ok(!/\bland\b/.test(text), 'no "land" wording');
  const done = substituteLevers(text, { max_fix_rounds: 2, fix_cutoff: 'orchestrator' }, 0);
  assert.ok(!done.text.includes('{{'), 'substitution leaves no placeholder');
  assert.deepStrictEqual(done.substituted, { max_fix_rounds: 2, fix_cutoff_rule: 1, docs_dir: 1 });
});

// ---- ADR 0041 decision 1: the spec's `memory` block ----

test('memory levers: parseLevers omits the block when absent or all-default, and refuses each bad key and each missing prerequisite', () => {
  assert.deepStrictEqual(parseLevers({ memory: {} }), parseLevers({}));
  assert.deepStrictEqual(parseLevers({ memory: { redact: true, alpha: 0.5 } }), parseLevers({}));
  const ok = parseLevers({ memory: { project: 'acme', notes: false, index_bytes: 4096 } });
  assert.strictEqual(ok.memory_levers.project, 'acme');
  assert.strictEqual(ok.memory_levers.index_bytes, 4096);
  assert.strictEqual(ok.memory_levers.redact, true, 'defaults are filled in');
  const bad = [
    [{ colour: 1 }, /memory\.colour is not a known memory lever/],
    [{ redact: 'yes' }, /memory\.redact must be true or false/],
    [{ alpha: 1.5 }, /memory\.alpha/], [{ alpha: '0.5' }, /memory\.alpha/],
    [{ project: 'Bad Name' }, /memory\.project/], [{ project: '' }, /memory\.project/], [{ project: 'x'.repeat(65) }, /memory\.project/],
    [{ index_bytes: 4097 }, /memory\.index_bytes/], [{ index_bytes: 0 }, /memory\.index_bytes/], [{ index_bytes: 1.5 }, /memory\.index_bytes/],
    [{ held_visibility: 'hide' }, /memory\.held_visibility must be one of withhold, warn/],
    [{ held_breaker_count: 0 }, /memory\.held_breaker_count/], [{ held_breaker_count: 501 }, /memory\.held_breaker_count/], [{ held_breaker_count: 1.5 }, /memory\.held_breaker_count/],
    [{ held_breaker_share: 0 }, /memory\.held_breaker_share/], [{ held_breaker_share: 1.01 }, /memory\.held_breaker_share/], [{ held_breaker_share: '0.2' }, /memory\.held_breaker_share/],
  ];
  for (const [block, re] of bad) assert.match(parseLevers({ memory: block }).error, re, JSON.stringify(block));
  assert.match(parseLevers({ memory: [] }).error, /memory must be an object/);
  // the held-note levers: defaults, accepted bounds, and no prerequisite (inert without notes)
  const dflt = parseLevers({ memory: { project: 'acme' } }).memory_levers;
  assert.deepStrictEqual([dflt.held_visibility, dflt.held_breaker_count, dflt.held_breaker_share], ['withhold', 5, 0.2]);
  const held = parseLevers({ memory: { notes: false, held_visibility: 'warn', held_breaker_count: 500, held_breaker_share: 1 } }).memory_levers;
  assert.deepStrictEqual([held.held_visibility, held.held_breaker_count, held.held_breaker_share], ['warn', 500, 1]);
  for (const k of ['cost_ledger', 'first_message_index']) {
    assert.strictEqual(parseLevers({ memory: { [k]: true } }).memory_levers[k], true, k);
  }
});

test('memory levers: the six levers of the memory before notes are ignored with a warning when off, refused when on (notes replace them), in the spec and in the config', () => {
  const OFF = { capture: false, observations: false, summaries: 'off', wrapup: false, project_writes: false, turn_rows: false };
  const ON = { capture: true, observations: true, summaries: 'mechanical', wrapup: true, project_writes: true, turn_rows: true };
  for (const k of Object.keys(OFF)) {
    const off = parseLevers({ memory: { [k]: OFF[k] } });
    assert.ifError(off.error);
    assert.strictEqual(off.memory_levers, undefined, 'the dropped key leaves the block at its defaults');
    assert.match(off.memory_warnings[0], new RegExp(`memory\\.${k} was removed and is ignored.*the spec`));
    assert.match(parseLevers({ memory: { [k]: ON[k] } }).error, new RegExp(`memory\\.${k} was removed and cannot be turned on; notes replace it`));
    assert.match(parseLevers({}, { config: { path: 'C:/p/belay.config.json', memory: { [k]: ON[k] } } }).error, new RegExp(`memory\\.${k} was removed`));
    assert.match(parseLevers({}, { config: { path: 'C:/p/belay.config.json', memory: { [k]: OFF[k] } } }).memory_warnings[0], new RegExp(`memory\\.${k} was removed and is ignored.*belay\\.config\\.json`));
  }
});

test('memory levers: knowledge_agent and bottle are ignored with a warning when off, refused when on, in the spec and in the config', () => {
  for (const k of ['knowledge_agent', 'bottle']) {
    const off = parseLevers({ memory: { [k]: false } });
    assert.ifError(off.error);
    assert.strictEqual(off.memory_levers, undefined, 'the dropped key leaves the block at its defaults');
    assert.match(off.memory_warnings[0], new RegExp(`memory\\.${k} was removed and is ignored.*the spec`));
    assert.match(parseLevers({ memory: { [k]: true } }).error, new RegExp(`memory\\.${k} was removed and cannot be turned on`));
    assert.match(parseLevers({}, { config: { path: 'C:/p/belay.config.json', memory: { [k]: true } } }).error, new RegExp(`memory\\.${k} was removed`));
    const cfg = parseLevers({}, { config: { path: 'C:/p/belay.config.json', memory: { [k]: false } } });
    assert.match(cfg.memory_warnings[0], new RegExp(`memory\\.${k} was removed and is ignored.*belay\\.config\\.json`));
  }
  const bytes = parseLevers({ memory: { bottle_bytes: 1000 } });
  assert.ifError(bytes.error);
  assert.match(bytes.memory_warnings[0], /memory\.bottle_bytes was removed and is ignored/);
});

test('memory levers: a removed key is ignored with a warning that names the key and where it was set', () => {
  const l = parseLevers({ memory: { rules: true, notes_reflection: true, alpha: 0.7 } });
  assert.ifError(l.error);
  assert.strictEqual(l.memory_levers.alpha, 0.7);
  assert.ok(!('rules' in l.memory_levers) && !('notes_reflection' in l.memory_levers));
  assert.match(l.memory_warnings[0], /memory.rules was removed and is ignored.*the spec/);
  assert.match(l.memory_warnings[1], /memory.notes_reflection was removed and is ignored/);
  const cfg = parseLevers({}, { config: { path: 'C:/p/belay.config.json', memory: { note_review: false } } });
  assert.ifError(cfg.error);
  assert.match(cfg.memory_warnings[0], /memory.note_review was removed and is ignored.*belay.config.json/);
  assert.strictEqual(parseLevers({ memory: { alpha: 0.7 } }).memory_warnings, undefined, 'no warning without a removed key');
});

test('memory levers: the removed search levers never stop a run, whatever their value, and those set in one place give one warning that names them all', () => {
  const set = { profile: 'gpu-rerank', profile_cpu: 'nonsense', embedder: 7, reranker: null, routing: { reviewer: 'x' }, routing_cpu: [], rerank_depth: -1, rerank_bound_ms: 'soon', on_heavy_failure: 'pause', on_heavy_behind: 'wait', vram_headroom_gb: 99 };
  const config = { path: 'C:/p/belay.config.json', memory: { ...set, index_max_notes: 4 } };
  const l = parseLevers({}, { config });
  assert.ifError(l.error);
  assert.strictEqual(l.memory_levers.index_max_notes, 4, 'the levers beside them still count');
  assert.strictEqual(l.memory_warnings.length, 1);
  for (const k of Object.keys(set)) assert.ok(l.memory_warnings[0].includes(`memory.${k}`) && !(k in l.memory_levers), k);
  assert.match(l.memory_warnings[0], /notes are searched one way.*set in C:\/p\/belay\.config\.json/);
  const both = parseLevers({ memory: { profile: 'gpu-rerank', rules: true } }, { config: { path: 'C:/p/belay.config.json', memory: { routing: null } } }).memory_warnings;
  assert.strictEqual(both.length, 3, 'the spec, the config, and another removed key in the spec');
});

test('compact_at_tokens was removed: null is ignored with a warning that names it, any other value is refused', () => {
  const off = parseLevers({ compact_at_tokens: null });
  assert.ifError(off.error);
  assert.match(off.warnings[0], /compact_at_tokens was removed and is ignored/);
  assert.ok(!('compact_at_tokens' in off));
  for (const v of [150000, 0, '1', false]) assert.match(parseLevers({ compact_at_tokens: v }).error, /cannot be turned on/, String(v));
  assert.strictEqual(parseLevers({}).warnings, undefined, 'no warning without the key');
});

test('memory levers: an eval-only key is refused by name, in the spec block and in the config', () => {
  for (const k of ['native_memory', 'handback_question']) {
    assert.match(parseLevers({ memory: { [k]: k === 'native_memory' ? 'C:/x' : true } }).error, new RegExp(`memory\.${k} was removed`));
    assert.match(parseLevers({}, { config: { path: 'C:/p/c.json', memory: { [k]: true } } }).error, new RegExp(`memory\.${k} was removed.*C:/p/c\.json`));
  }
});

test('memory: null inherits nothing from the config, and a bad memory block is refused whatever sits beside it', () => {
  const config = { path: '/p/belay.config.json', memory: { project: 'demo', first_message_index: true } };
  const plain = parseLevers({ memory: null, on_embedder_failure: 'stop' }, { config });
  assert.equal(plain.error, undefined);
  assert.equal(plain.memory_levers, undefined, 'every lever at its default: nothing recorded');
  assert.equal(parseLevers({ memory: {} }, { config }).memory_levers.project, 'demo', 'an empty block still inherits');
  for (const memory of [false, [], 7, 'x']) assert.match(String(parseLevers({ memory }).error), /memory must be an object/, JSON.stringify(memory));
  assert.equal(parseLevers({}).memory_levers, undefined, 'a spec with no memory block records none');
});

test('run: a removed top-level eval key refuses the spec before anything is created, and a removed memory key only warns', () => {
  const refused = go('hi\n', { native_memory: 'C:/x' });
  try {
    assert.strictEqual(refused.status, 2, refused.stderr);
    assert.match(refused.stderr + refused.stdout, /native_memory was removed/);
    assert.ok(!fs.existsSync(`${refused.dir}/.belay`));
  } finally { cleanup(refused.dir); }
  const warned = go('hi\n', { memory: { rules: true, profile: 'gpu-rerank', routing: { reviewer: 'cpu-rerank' } } }, { NO_JSON: '1' });
  try {
    assert.strictEqual(warned.status, 0, warned.stderr);
    assert.match(warned.stderr, /belay: warning: memory.rules was removed and is ignored/);
    assert.match(warned.stderr, /belay: warning: memory.profile and memory.routing were removed and are ignored/);
  } finally { cleanup(warned.dir); }
});

// The last run row of a finished run, read from a copy of the store (reading never writes to the live file).
function runRow(r) {
  const tmp = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-levers-copy-')));
  try {
    require('../helpers/store-copy.cjs').copyStore(`${r.dir}/.belay/memory.db`, `${tmp}/memory.db`);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(`${tmp}/memory.db`);
    try { return db.prepare('SELECT memory_levers, project FROM run ORDER BY seq DESC LIMIT 1').get(); } finally { db.close(); }
  } finally { cleanup(tmp); }
}

test('run: a bad memory block exits 2 before anything is created; a good one runs, is recorded on the run row and printed in the receipt', () => {
  const bad = go('hi\n', { memory: { observations: true } });
  try {
    assert.strictEqual(bad.status, 2, bad.stderr);
    assert.match(bad.stderr + bad.stdout, /memory\.observations was removed and cannot be turned on/);
    assert.ok(!fs.existsSync(`${bad.dir}/.belay`));
  } finally { cleanup(bad.dir); }
  const raw = go('hi\n', { memory: { project: 'acme', notes: true, redact: false } });
  try {
    assert.strictEqual(raw.status, 2, raw.stderr);
    assert.match(raw.stderr + raw.stdout, /memory\.redact false cannot be combined with memory\.notes true/);
    assert.ok(!fs.existsSync(`${raw.dir}/.belay`));
  } finally { cleanup(raw.dir); }
  const ok = go('hi\n', { memory: { alpha: 0.7, project: 'acme' } });
  try {
    assert.strictEqual(ok.status, 0, ok.stderr.slice(-600));
    const rc = JSON.parse(ok.stdout);
    assert.strictEqual(rc.levers.memory_levers.alpha, 0.7);
    const row = runRow(ok);
    assert.strictEqual(row.project, 'acme');
    assert.strictEqual(JSON.parse(row.memory_levers).alpha, 0.7);
    // ADR 0054 decision 2 (intended): the adapter is always told the run's worktree, git_read's default.
    assert.strictEqual(adapterArgs(ok)[adapterArgs(ok).indexOf('--worktree') + 1], `${ok.dir}/wt`, 'the adapter gets the worktree');
  } finally { cleanup(ok.dir); }
  const plain = go('hi\n', {});
  try {
    assert.strictEqual(plain.status, 0, plain.stderr.slice(-600));
    const rc = JSON.parse(plain.stdout);
    assert.strictEqual(rc.levers.memory_levers.notes, true, 'no block: notes are on with a derived project');
    assert.strictEqual(rc.levers.memory_project.derived, true);
    const row = runRow(plain);
    assert.strictEqual(row.project, rc.levers.memory_project.name);
    assert.strictEqual(JSON.parse(row.memory_levers).notes, true);
    assert.strictEqual(adapterArgs(plain)[adapterArgs(plain).indexOf('--worktree') + 1], `${plain.dir}/wt`, 'with the default levers the adapter still gets the worktree (ADR 0054)');
  } finally { cleanup(plain.dir); }
});

// The belay adapter's argv in the orchestrator's mcp.json.
function adapterArgs(r) {
  return JSON.parse(fs.readFileSync(`${r.orchDir}/mcp.json`, 'utf8')).mcpServers.belay.args;
}

test('levers: fix_hard_cap defaults to 5 without a run timeout and to none with one; an explicit value (or null) always wins', () => {
  const src = 'default, no run timeout';
  assert.deepStrictEqual([parseLevers({}).fix_hard_cap, parseLevers({}).fix_hard_cap_source], [5, src]);
  assert.deepStrictEqual([parseLevers({ timeout_ms: 0 }).fix_hard_cap, parseLevers({ timeout_ms: 0 }).fix_hard_cap_source], [5, src]);
  assert.deepStrictEqual([parseLevers({ timeout_ms: 600000 }).fix_hard_cap, parseLevers({ timeout_ms: 600000 }).fix_hard_cap_source], [null, null]);
  for (const t of [0, 600000]) {
    assert.deepStrictEqual([parseLevers({ timeout_ms: t, fix_hard_cap: 4 }).fix_hard_cap, parseLevers({ timeout_ms: t, fix_hard_cap: 4 }).fix_hard_cap_source], [4, 'run spec']);
    assert.deepStrictEqual([parseLevers({ timeout_ms: t, fix_hard_cap: null }).fix_hard_cap, parseLevers({ timeout_ms: t, fix_hard_cap: null }).fix_hard_cap_source], [null, 'run spec'], 'null says no cap');
  }
  assert.strictEqual(parseLevers({ fix_hard_cap: 0 }).fix_hard_cap, 0);
  for (const bad of [-1, 1.5, '3']) assert.match(parseLevers({ fix_hard_cap: bad }).error, /fix_hard_cap must be a non-negative integer, or null/);
});

test('levers: the default hard cap decides from the parsed timeout, so a numeric string counts like the number', () => {
  const { parseSpec } = require('../../src/cli/run-spec.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-levers-ts-'));
  try {
    fs.writeFileSync(`${dir}/p.txt`, 'hi\n');
    const levers = (t) => {
      fs.writeFileSync(`${dir}/spec.json`, JSON.stringify({ worktree: dir, prompt_file: `${dir}/p.txt`, timeout_ms: t }));
      const r = parseSpec(`${dir}/spec.json`, dir);
      assert.ok(!r.error, r.error);
      return [r.levers.fix_hard_cap, r.levers.fix_hard_cap_source];
    };
    assert.deepStrictEqual(levers('0'), [5, 'default, no run timeout']);
    assert.deepStrictEqual(levers(0), [5, 'default, no run timeout']);
    assert.deepStrictEqual(levers('21600000'), [null, null]);
    assert.deepStrictEqual(levers(21600000), [null, null]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('levers: keep_task_worktrees is a boolean, present on the levers only when true, and a spec key', () => {
  assert.strictEqual(parseLevers({}).keep_task_worktrees, undefined);
  assert.strictEqual(parseLevers({ keep_task_worktrees: false }).keep_task_worktrees, undefined);
  assert.strictEqual(parseLevers({ keep_task_worktrees: true }).keep_task_worktrees, true);
  for (const bad of ['yes', 1, null]) assert.match(parseLevers({ keep_task_worktrees: bad }).error, /keep_task_worktrees must be true or false/);
  assert.ok(require('../../src/cli/run-spec.cjs').KNOWN_KEYS.has('keep_task_worktrees'));
});
