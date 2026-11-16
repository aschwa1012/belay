'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// lean-task-list-checks.test.cjs — a passing check on a done row is slimmed, but never of a fact the orchestrator prompts tell it to read.
// FIELDS is that list; the first test checks every entry is named in both prompts and that the prompts name no check field (`detail.…`) that is not
// in the list, so a new field a prompt names fails here until the slimming keeps it; the second checks the lean row keeps each one.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const V = require('../../src/mcp/views.cjs');
const { task } = require('./lean-fixture.cjs');

const PROMPTS = ['orchestrator.md', 'orchestrator-interactive.md'].map((n) => fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'run', 'prompts', n), 'utf8'));
// What the prompts tell the orchestrator to read in a check: the check kinds, and per kind the field, how to find it in the lean check, and where the prompt says so.
const FIELDS = [
  { kind: 'verdict', field: 'detail.tree_changed', pick: (c) => c.detail.tree_changed, named: 'detail.tree_changed: true' },
  { kind: 'verdict', field: 'detail.tree.changed_paths', pick: (c) => c.detail.tree.changed_paths, named: 'detail.tree.changed_paths' },
  { kind: 'verdict', field: 'detail.verdict', pick: (c) => c.detail.verdict, named: 'verdict: "refuted"' },
  { kind: 'verdict', field: 'detail.verdicts', pick: (c) => c.detail.verdicts, named: 'detail.verdicts' },
  { kind: 'verdict', field: 'detail.reason', pick: (c) => c.detail.reason, named: 'detail.reason' },
  { kind: 'verdict', field: 'executable', pick: (c) => c.executable, named: 'executable: true' },
  { kind: 'verdict', field: 'passed', pick: (c) => c.passed, named: 'passed: true' },
  { kind: 'files_within_owned', field: 'detail.head_sha', pick: (c) => c.detail.head_sha, named: "files_within_owned` check's `detail.head_sha" },
  { kind: 'files_within_owned', field: 'executable', pick: (c) => c.executable, named: 'executable: true' },
];

test('every check field the prompts name is in the list, and the list is named in both prompts', () => {
  for (const text of PROMPTS) {
    for (const f of FIELDS) assert.ok(text.includes(f.named), `a prompt no longer names ${f.field} (${f.named})`);
    const named = new Set((text.match(/detail\.[a-z_]+(?:\.[a-z_]+)*/g) || []));
    const known = new Set(FIELDS.map((f) => f.field).concat(['detail.verdict']));
    for (const n of named) assert.ok(known.has(n), `a prompt names ${n}, which the lean row is not shown to keep: add it to FIELDS and to slimCheck`);
  }
});

test('a done row keeps every field the prompts name, in a passing verdict check and a passing files_within_owned check', async () => {
  const verdict = { kind: 'verdict', executable: true, passed: true, ms: 1, detail: { verdict: 'holds', summary: 's', by: 'r1', tree_changed: true, tree: { changed_paths: ['lib/a.js'] }, findings: [], verdicts: { a: { verdict: 'holds', findings: [] } }, reason: 'kept' } };
  const owned = { kind: 'files_within_owned', executable: true, passed: true, ms: 20, detail: { base_ref: 'b', base_sha: 'b', head_sha: 'h1', changed_count: 2, changed: ['a.js'], outside: [], files_owned: ['a.js'] } };
  const command = { kind: 'command', argv: ['npm', 'test'], executable: true, exit_code: 0, ms: 900, passed: true, detail: { cwd: 'C:/w', stdout_bytes: 9 } };
  const rows = [task('d1', { results: { evaluated_at: 7, executable: true, passed: true, trigger: 'release', checks: [verdict, owned, command] } })];
  const out = await V.viewed('task_list', { task_ids: ['d1'] }, async () => ({ tasks: rows }));
  const checks = out.tasks[0].results.checks;
  const by = (k) => checks.find((c) => c.kind === k);
  for (const f of FIELDS) assert.notStrictEqual(f.pick(by(f.kind)), undefined, `${f.kind} check lost ${f.field}`);
  assert.strictEqual(by('verdict').detail.tree_changed, true);
  assert.deepStrictEqual(by('files_within_owned').detail, { head_sha: 'h1' }, 'the rest of the owned check is slimmed');
  assert.deepStrictEqual(by('command'), { kind: 'command', passed: true, ms: 900, command: 'npm test' });
});

test('the done fix of a work keeps its slimmed checks and the work row names it with its hand-back summary', async () => {
  const { nine: fixRound } = require('./lean-fixture.cjs');
  const out = await V.viewed('task_list', { task_ids: ['f4', 'f4-fix'] }, async () => ({ tasks: fixRound() }));
  const fix = out.tasks.find((t) => t.id === 'f4-fix');
  assert.ok(fix.results.checks.every((c) => c.kind !== 'command' || (c.passed && !('detail' in c))), 'the passing command check is slim');
  assert.ok(!('fix_round' in fix), 'a fix has no fix_round of its own');
  assert.deepStrictEqual(out.tasks.find((t) => t.id === 'f4').fix_round.fix, { id: 'f4-fix', state: 'done', handoff: { by: 'w2', at: 12, summary: 'Read max_retries; added the zero-cap test.' } });
});
