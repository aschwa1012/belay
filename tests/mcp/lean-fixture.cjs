'use strict';
// lean-fixture.cjs — nine done tasks shaped like one run of five small features (four built and reviewed, a follow-up, two fixes), as the core's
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

// Four works, their four reviews, and a follow-up of the first: nine tasks.
function nine() {
  const works = ['f1', 'f2', 'f3', 'f4'].map((id) => task(id));
  const reviews = works.map((w, i) => task(`${w.id}-r`, {
    acceptance: { verdict: true }, depends_on: [w.id], policy: null, policy_rev: null, memory_queries: QUERIES, review: null, worktree: undefined, integration: null,
    handoff: { by: 'rv1', at: 8, lease_id: `l-${w.id}-r`, result: { verdict: 'holds', summary: 'reads clean', findings: i === 0 ? [{ severity: 'should-fix', title: 'retry caps are not documented', where: 'lib/retry.js' }] : [] } },
  }));
  const followUp = task('f1-fu', { follows_up: { root: 'f1' }, review: reviewBlock('holds', 'f1-fu-r', 1) });
  return [...works, ...reviews, followUp];
}

module.exports = { nine, task, reviewBlock, POLICY, QUERIES, ENV };
