'use strict';
// lean-fixture.cjs — nine done tasks shaped like one run of five small features (four built and reviewed, one of them refuted and fixed), as the core's
// task.list answers them: every row carries its plan, its search lines, the environment facts of its checks, its derived review block with the run's
// caps, and a hand-back. Pure data, no store. Used by lean-task-list.test.cjs and by the byte measurement in its receipt.

const POLICY = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold', follow_up: 'plan' };
const QUERIES = ['how the retry module reports a failure', 'tests for lib/retry and the helpers they use', 'naming of the exported config keys', 'earlier decisions on error codes'];
const ENV = { env_fp: 'e3b0c44298fc1c14', changed: [], inputs: { node: '24.19.0', platform: 'win32', lockfile: 'a'.repeat(40), 'package.json': 'b'.repeat(40), '.npmrc': 'c'.repeat(40) }, node_version: '24.19.0' };
const check = (passed) => ({ kind: 'command', argv: ['npm', 'test'], executable: true, exit_code: passed ? 0 : 1, ms: 900, passed, detail: { cwd: 'C:/r.worktrees/t', timed_out: false, signal: null, spawn_error: null, stdout_bytes: 2000, stderr_bytes: 4 } });
const owned = { kind: 'files_within_owned', executable: true, passed: true, ms: 20, detail: { base_ref: 'b', base_source: 'recorded', base_sha: 'b', head_sha: 'h1', changed_count: 2, changed: ['a.js', 'b.js'], outside: [], files_owned: ['a.js', 'b.js'] } };

// The block review-state.cjs derives for a work task with a review: the same fields on every row of the run.
const reviewBlock = (state, id, used) => ({ state, review_id: id, rounds: used, rounds_left: 5 - used, fix_hard_cap_left: 5 - used, fix_rounds_used: used, conflict_rounds_used: 0, max_conflict_rounds: 3, conflict_rounds_left: 3,
  max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'default', follow_ups_left: 3 });

function task(id, over = {}) {
  return {
    seq: 40, id, run_id: 'run-1', spec: `Implement ${id}. ${'Keep the public API unchanged and add tests. '.repeat(6)}`, acceptance: { commands: [{ argv: ['npm', 'test'] }], files_within_owned: true },
    files_owned: ['a.js', 'b.js'], state: 'done', depends_on: [], repairs: null, memory_queries: QUERIES, policy: POLICY, policy_rev: 1, policy_made: false, written_at: 5, written_by: 'orchestrator',
    results: { evaluated_at: 7, executable: true, passed: true, trigger: 'release', env: ENV, checks: [check(true), owned] },
    handoff: { by: 'w1', at: 6, lease_id: `l-${id}`, result: { branch: `belay/${id}`, head: 'h1', summary: `Built ${id}; ${'tests added and passing. '.repeat(3)}`, findings: [] }, tree: { changed: true }, scratch: { bytes: 4, limit_bytes: 9 } },
    worktree: { repo: 'C:/r', path: `C:/r.worktrees/${id}`, branch: `belay/${id}`, base_sha: 'b', junctions: [{ path: 'node_modules', target: 'C:/r/node_modules' }] },
    holds_files: false, holds_reason: null, lease: null, holder_pid_alive: null, last_checkpoint_id: 'c1', last_checkpoint_at: 4,
    integration: { state: 'merged', id: 'i1', at: 9, head: 'abcdef0123456789', passed: true, checks_passed: true },
    review: reviewBlock('holds', `${id}-r`, 0), ...over,
  };
}

// Four works, their four reviews, and one fix round on the last: nine tasks. f4's review refutes it with findings in the shape reviewers are asked for
// ({ severity, title, file, line }) and a summary; the fix `f4-fix` repairs f4, depends on it, records the review it answers (`answers`) and is handed back and done.
function nine() {
  const works = ['f1', 'f2', 'f3', 'f4'].map((id) => task(id));
  const reviews = works.map((w, i) => task(`${w.id}-r`, {
    acceptance: { verdict: true }, depends_on: [w.id], policy: null, policy_rev: null, memory_queries: QUERIES, review: null, worktree: undefined, integration: null,
    handoff: { by: 'rv1', at: 8, lease_id: `l-${w.id}-r`, result: { verdict: 'holds', summary: 'reads clean', findings: i === 0 ? [{ severity: 'should-fix', title: 'retry caps are not documented', where: 'lib/retry.js' }] : [] } },
  }));
  const findings = [
    { severity: 'blocking', title: 'the retry cap is read from the wrong key, so it never applies', file: 'lib/retry.js', line: 41 },
    { severity: 'blocking', title: 'no test covers the case of a zero cap', file: 'tests/retry.test.js', line: 12 },
    { severity: 'should-fix', title: 'the error text does not name the key', file: 'lib/retry.js', line: 44 }];
  const summary = 'The cap is not enforced: the retry loop reads max_tries, the config key is max_retries.';
  const verdict = { kind: 'verdict', executable: true, passed: false, ms: 1, detail: { verdict: 'refuted', summary, findings, by: 'rv1' } };
  reviews[3] = { ...reviews[3], state: 'released', seq: 41, results: { evaluated_at: 8, executable: true, passed: false, trigger: 'release', env: ENV, checks: [verdict] },
    handoff: { ...reviews[3].handoff, result: { verdict: 'refuted', summary, findings } } };
  works[3] = { ...works[3], review: reviewBlock('refuted', 'f4-r', 1) };
  const fix = task('f4-fix', { repairs: 'f4', depends_on: ['f4'], answers: ['f4-r'], seq: 50, created_seq: 49, review: null, handoff: { by: 'w2', at: 12, lease_id: 'l-f4-fix', result: { branch: 'belay/f4-fix', head: 'h2', summary: 'Read max_retries; added the zero-cap test.', findings: [] }, tree: { changed: true }, scratch: { bytes: 4, limit_bytes: 9 } } });
  return [...works, ...reviews, fix];
}

module.exports = { nine, task, reviewBlock, POLICY, QUERIES, ENV };
