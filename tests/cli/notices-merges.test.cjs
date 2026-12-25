'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
require('../helpers/tmp.cjs'); // the temp guard first: this file makes temp directories
// notices-merges.test.cjs — `belay notices` shows the merges a run made, derived from its integration rows: pure over rows in the core's own shapes
// (methods-integration.cjs, merge-user.cjs), and through the built CLI over a store planted with those rows.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { openCore } = require('../../src/core/index.cjs');
const { mergeEvents, summaryOf } = require('../../src/cli/notices-merges.cjs');
const { ROOT, CLI, sandbox, cleanup } = require('./stop-helpers.cjs');
const { deadPid } = require('../helpers/dead-pid.cjs');

const RUN = 'run-m';
const INTO = 'belay/integrate/x';
const pass = (t) => ({ argv: ['npm', 'test'], passed: true, task_ids: [t] });
const fail = (t) => ({ argv: ['npm', 'test'], passed: false, task_ids: [t] });
const entry = (task, sha, extra = {}) => ({ task_id: task, branch: `belay/${task}`, sha, already: false, by_this_call: true, empty: false, judged_by: task, covers: [task], ...extra });
const carried = (task, sha, from) => ({ ...entry(task, sha), already: true, by_this_call: false, carried_from: from });

// A row as methods-integration.cjs / merge-user.cjs write it; `at` is its written_at.
const row = (id, at, o) => ({ id, run_id: RUN, into_branch: INTO, head_sha: `head-${id}`, state: 'evaluated', task_ids: [], merged: [], conflict: null, error: null, checks: null, passed: null, written_at: at, ...o });

function plant(db, r) {
  const j = (x) => (x == null ? null : JSON.stringify(x));
  db.prepare('INSERT INTO integration(id, run_id, into_branch, head_sha, state, task_ids, merged, conflict, error, checks, passed, removed_at, owner_pid, forced, applied, prepared, target, written_at, written_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(r.id, r.run_id, r.into_branch, r.head_sha, r.state, j(r.task_ids), j(r.merged), j(r.conflict), j(r.error), j(r.checks), r.passed ?? null, r.removed_at ?? null, r.owner_pid ?? null, j(r.forced), r.applied ?? null, j(r.prepared), r.target ?? null, r.written_at, 'orchestrator');
}

test('what the checks of a merge left, and that it was removed, is told once, at the first task the merge landed', () => {
  const two = { task_ids: ['t1', 't2'], merged: [entry('t1', 'aa'), entry('t2', 'bb')], checks: [pass('t1')], passed: true };
  const said = (left) => mergeEvents([row('i1', 1000, { ...two, check_leftovers: left })], RUN).map(summaryOf);
  const [first, second] = said({ count: 2, paths: ['dist/a.js', 'lock.json'] });
  assert.match(first, /left 2 .*\(dist\/a\.js, lock\.json\): deleted, or put back/);
  assert.doesNotMatch(second, /dist/);
  assert.match(said({ count: 2, paths: ['p.exe', 'lock.json'], kept: ['p.exe'], why: 'in use' })[0], /next merge is refused.*: p\.exe \(in use\).*others were deleted.*: lock\.json/);
  assert.doesNotMatch(said({ count: 1, paths: ['x'], kept: ['x'], why: 'in use' })[0], /others/);
});

test('mergeEvents: a merged task shows its branch, judged commit, merged head, re-check and the time its integration ended; the other end states show with the row\'s reason', () => {
  const ev = mergeEvents([
    row('i-ok', 1000, { head_sha: 'aaaa1111aaaa1111', task_ids: ['t1'], merged: [entry('t1', 'bbbb2222bbbb2222')], checks: [pass('t1')], passed: true, outcome_at: 1000, began_seq: 1 }),
    row('i-cf', 2000, { state: 'conflict', task_ids: ['t2'], conflict: { task_id: 't2', branch: 'belay/t2', files: ['a.js', 'b.js'] }, began_seq: 2 }),
    row('i-fl', 3000, { state: 'failed', task_ids: ['t3', 't1'], merged: [carried('t1', 'bbbb2222bbbb2222', 'i-ok')], error: { task_id: 't3', message: 'the merge of t3 failed without a conflict: boom' }, began_seq: 3 }),
    row('i-nt', 3500, { state: 'failed', task_ids: ['t7', 't8'], error: { code: 'E_INTERNAL', message: 'the checks could not be run: no shell' }, began_seq: 4 }),
    row('i-ab', 4000, { state: 'abandoned', task_ids: ['t4'], error: { message: 'abandoned: pid 9 ended mid-merge', taken_over: false }, began_seq: 5 }),
    row('i-mg', 5000, { state: 'merging', task_ids: ['t5'], stale: true, began_seq: 6 }),
    row('i-lv', 5500, { state: 'merging', task_ids: ['t9'], stale: false, began_seq: 7 }),
    row('i-rd', 6000, { head_sha: '99990000', task_ids: ['t6'], merged: [entry('t6', '12341234')], checks: [fail('t6')], passed: false, forced: { task_ids: ['t6'], reason: 'forced' }, began_seq: 8 }),
    row('i-em', 6500, { head_sha: '77', task_ids: ['t10'], merged: [entry('t10', '88', { empty: true })], began_seq: 9 }),
    row('other', 7000, { run_id: 'another-run', task_ids: ['t1'], merged: [entry('t1', 'zz')], began_seq: 10 }),
  ], RUN);
  const by = (state, task) => ev.find((e) => e.state === state && e.task_id === task);
  assert.ok(ev.every((e) => e.kind === 'merge' && e.run_id === RUN));
  const ok = by('merged', 't1');
  assert.deepStrictEqual([ok.branch, ok.into, ok.judged_commit, ok.merged_head, ok.rechecked, ok.ts], ['belay/t1', INTO, 'bbbb2222bbbb2222', 'aaaa1111aaaa1111', true, 1000]);
  assert.strictEqual(ev.filter((e) => e.task_id === 't1').length, 1, 'the landing a later row carries again is shown once, at its own row');
  assert.strictEqual(by('merged', 't6').rechecked, false);
  assert.strictEqual(by('merged', 't6').forced, true);
  assert.strictEqual(by('merged', 't10').empty, true);
  assert.match(summaryOf(by('merged', 't10')), /EMPTY/);
  assert.match(summaryOf(by('merged', 't6')), /forced/);
  assert.deepStrictEqual(by('conflict', 't2').files, ['a.js', 'b.js']);
  assert.match(by('failed', 't3').reason, /failed without a conflict: boom/);
  const nt = ev.find((e) => e.state === 'failed' && e.task_id === null);
  assert.deepStrictEqual(nt.task_ids, ['t7', 't8']);
  assert.match(summaryOf(nt), /tasks t7, t8 merge FAILED.*no shell/);
  assert.match(ev.find((e) => e.state === 'abandoned').reason, /pid 9 ended mid-merge/);
  assert.strictEqual(ev.find((e) => e.state === 'merging' && e.task_ids[0] === 't5').stale, true);
  assert.strictEqual(ev.find((e) => e.state === 'merging' && e.task_ids[0] === 't9').stale, false);
  assert.match(summaryOf(ev.find((e) => e.state === 'merging' && e.task_ids[0] === 't5')), /INTERRUPTED/);
  assert.deepStrictEqual(mergeEvents([], RUN), []);
});

test('mergeEvents: the merge onto the user\'s branch at the same commit shows beside the one onto the integration branch', () => {
  const ev = mergeEvents([
    row('i1', 1000, { task_ids: ['t2'], merged: [entry('t2', 'cafe')], began_seq: 1 }),
    row('u1', 2000, { into_branch: 'main', target: 'user', applied: 'ref', task_ids: ['t2'], merged: [entry('t2', 'cafe')], began_seq: 2 }),
  ], RUN);
  assert.deepStrictEqual(ev.map((e) => `${e.state}:${e.task_id}:${e.into}`), [`merged:t2:${INTO}`, 'merged:t2:main']);
});

test('mergeEvents: a user-branch merge whose re-check failed is a failed merge with its reason; a prepared one asks the operator with the recorded command', () => {
  const ev = mergeEvents([
    row('u1', 1000, { into_branch: 'main', target: 'user', applied: 'none', task_ids: ['t2'], merged: [], error: { message: 'a check failed on the merged head abc; main was not moved', merge_head: 'abc' }, checks: [fail('t2')], passed: false, began_seq: 1 }),
    row('u2', 2000, { into_branch: 'main', target: 'user', applied: 'prepared', task_ids: ['t3'], merged: [], checks: [pass('t3')], passed: true,
      prepared: { sha: 'f00dfeed', ref: 'refs/belay/prepared/u2', checkout: 'C:/repo', ff_command: 'git merge --ff-only f00dfeed', task_ids: ['t3'] }, began_seq: 2 }),
    row('u3', 3000, { into_branch: 'main', target: 'user', applied: 'prepared', task_ids: ['t4'], merged: [], prepared: { sha: 'aa', ref: 'r', ff_command: 'git merge --ff-only aa', task_ids: ['t4'], deleted_at: 5, deleted_why: 'contained in a later head' }, began_seq: 3 }),
  ], RUN);
  assert.deepStrictEqual(ev.map((e) => e.state), ['failed', 'prepared', 'prepared_taken'], 'a prepared merge whose ref is gone is worded from the recorded reason');
  assert.match(summaryOf(ev[1]), /if not yet taken.*\(re-check passed\)/);
  assert.match(summaryOf(ev[2]), /prepared merge into main LANDED: commit aa .*on the branch, a later head contains it/);
  const [gone] = mergeEvents([row('u4', 4000, { into_branch: 'main', target: 'user', applied: 'prepared', task_ids: ['t5'], merged: [], prepared: { sha: 'bb', ref: 'r', ff_command: 'x', task_ids: ['t5'], deleted_at: 6, deleted_why: 'removed' }, began_seq: 4 })], RUN);
  assert.strictEqual(gone.state, 'prepared_discarded');
  assert.match(summaryOf(gone), /prepared merge into main DISCARDED: commit bb .*never applied; its integration was removed/);
  assert.match(summaryOf(ev[0]), /merge FAILED into main: a check failed on the merged head abc; main was not moved/);
  assert.strictEqual(ev[1].ff_command, 'git merge --ff-only f00dfeed');
  assert.match(summaryOf(ev[1]), /PREPARED into main, waiting for you.*run git merge --ff-only f00dfeed/);
});

test('mergeEvents: a work merged with its fix is one notice, naming the fix it carries; forcing the fix alone still shows as forced', () => {
  const ev = mergeEvents([row('i1', 1, { task_ids: ['w', 'f'], merged: [entry('w', 'fixcommit', { judged_by: 'f' }), entry('f', 'fixcommit', { already: true, by_this_call: false })], forced: { task_ids: ['f'], reason: 'x' }, began_seq: 1 })], RUN);
  assert.strictEqual(ev.length, 1);
  assert.deepStrictEqual([ev[0].task_id, ev[0].merged_with, ev[0].forced], ['w', ['f'], true]);
  assert.match(summaryOf(ev[0]), /forced/);
  assert.doesNotMatch(summaryOf(ev[0]), /already on the branch/);
  const two = mergeEvents([row('i2', 1, { task_ids: ['a', 'b'], merged: [entry('a', 'c1'), entry('b', 'c2', { already: true })], began_seq: 1 })], RUN);
  assert.strictEqual(two.length, 2, 'an entry already on the branch at a different commit is its own landing');
});

test('mergeEvents: a work merged with two fix rounds is one notice naming both fixes; an unrelated task at the same commit stays its own', () => {
  const merged = [entry('w', 'fixcommit', { judged_by: 'f2' }), entry('f1', 'fixcommit', { already: true, judged_by: 'f2' }), entry('f2', 'fixcommit', { already: true, judged_by: 'f2' })];
  const ev = mergeEvents([row('i1', 1, { task_ids: ['w', 'f1', 'f2'], merged, began_seq: 1 })], RUN);
  assert.strictEqual(ev.length, 1);
  assert.deepStrictEqual([ev[0].task_id, ev[0].merged_with], ['w', ['f1', 'f2']]);
  const other = mergeEvents([row('i2', 1, { task_ids: ['w', 'f2', 'u'], merged: [merged[0], merged[2], entry('u', 'fixcommit', { already: true, judged_by: 'u' })], forced: { task_ids: ['u'], reason: 'x' }, began_seq: 1 })], RUN);
  assert.deepStrictEqual(other.map((e) => [e.task_id, e.merged_with || null, e.forced]), [['w', ['f2'], false], ['u', null, true]]);
});

test('mergeEvents: a work merged with its fix names whose judgement the commit carries', () => {
  const [e] = mergeEvents([row('i1', 1, { task_ids: ['w', 'f'], merged: [entry('w', 'fixcommit', { judged_by: 'f' })], began_seq: 1 })], RUN);
  assert.strictEqual(e.judged_by, 'f');
  assert.match(summaryOf(e), /task w merged.*commit fixcommit \(judged as task f's work, merged with it\)/);
});

async function planStore(dir) {
  const dataDir = `${dir}/.belay`;
  const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
  try { await orch.run.attach({ adapter_pid: process.pid }); } finally { await orch.shutdownOwner(); await orch.close(); }
  return dataDir;
}
const notices = (dataDir, json) => spawnSync(process.execPath, [CLI, 'notices', RUN, '--data', dataDir, ...(json ? ['--json'] : [])], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
const flat = (s) => s.replace(/\s+/g, ' ');

test('notices through the CLI: merges of a planted store come in text and json in the order the integrations began; a run with none prints no merge line', async () => {
  const dir = sandbox();
  const dirBare = sandbox();
  try {
    const bare = await planStore(dirBare);
    const none = notices(bare, false);
    assert.strictEqual(none.status, 0, none.stderr);
    assert.ok(!/ merge /.test(none.stdout) && !none.stdout.includes('search_log'), none.stdout);
    const dead = deadPid(); // a pid never issued to a process (an exited child's pid is reused on Windows)
    const dataDir = await planStore(dir);
    const db = new DatabaseSync(`${dataDir}/memory.db`);
    try {
      plant(db, row('i-ok', 1000, { head_sha: 'aaaa1111aaaa1111', task_ids: ['t1'], merged: [entry('t1', 'bbbb2222bbbb2222')], checks: [pass('t1')], passed: 1 }));
      plant(db, row('i-cf', 2000, { state: 'conflict', task_ids: ['t2'], conflict: { task_id: 't2', branch: 'belay/t2', files: ['a.js', 'b.js'] }, passed: 0 }));
      plant(db, row('i-fl', 3000, { state: 'failed', task_ids: ['t3'], error: { task_id: 't3', message: 'the merge of t3 failed without a conflict: boom' }, passed: 0 }));
      plant(db, row('i-ab', 4000, { state: 'abandoned', task_ids: ['t4'], error: { message: 'abandoned: pid 9 ended mid-merge' } }));
      plant(db, row('i-dead', 5000, { state: 'merging', task_ids: ['t5'], owner_pid: dead }));
      plant(db, row('i-live', 5500, { state: 'merging', task_ids: ['t9'], owner_pid: process.pid }));
      plant(db, row('i-rd', 6000, { head_sha: '99990000', task_ids: ['t6'], merged: [entry('t6', '12341234')], checks: [fail('t6')], passed: 0, forced: { task_ids: ['t6'], reason: 'forced' } }));
      plant(db, row('i-em', 6500, { head_sha: '77', task_ids: ['t10'], merged: [entry('t10', '88', { empty: true })] }));
    } finally { db.close(); }
    const j = JSON.parse(notices(dataDir, true).stdout);
    const m = j.events.filter((e) => e.kind === 'merge');
    assert.deepStrictEqual(m.map((e) => `${e.state}:${e.task_id}`), ['merged:t1', 'conflict:t2', 'failed:t3', 'abandoned:null', 'merging:null', 'merging:null', 'merged:t6', 'merged:t10']);
    assert.deepStrictEqual(m.filter((e) => e.state === 'merging').map((e) => e.stale), [true, false], 'a dead owner pid reads stale, a live one does not');
    const tx = flat(notices(dataDir, false).stdout);
    assert.match(tx, /task t1 merged into belay\/integrate\/x: branch belay\/t1, judged commit bbbb2222bbbb, merged head aaaa1111aaaa, re-check passed/);
    assert.match(tx, /task t2 CONFLICT.*a\.js, b\.js/);
    assert.match(tx, /task t3 merge FAILED.*boom/);
    assert.match(tx, /merge ABANDONED.*pid 9 ended mid-merge/);
    assert.match(tx, /merge INTERRUPTED/);
    assert.match(tx, /tasks t9 merge running/);
    assert.match(tx, /task t6 merged.*re-check FAILED.*forced/);
    assert.match(tx, /task t10 merged.*EMPTY/);
    assert.ok(!tx.includes('search_log'), 'no hint on a run that never searched memory');
  } finally { cleanup(dir); cleanup(dirBare); }
});

test('notices through the CLI: removing an integration\'s tree moves neither its landing nor its time, and a later row carrying the task adds nothing', async () => {
  const dir = sandbox();
  try {
    const dataDir = await planStore(dir);
    const db = new DatabaseSync(`${dataDir}/memory.db`);
    try {
      const i1 = row('I1', 1000, { head_sha: 'h1', task_ids: ['t1'], merged: [entry('t1', 'sha1')], checks: [pass('t1')], passed: 1 });
      plant(db, i1);
      plant(db, row('I2', 2000, { head_sha: 'h2', task_ids: ['t1', 't2'], merged: [carried('t1', 'sha1', 'I1'), entry('t2', 'sha2')], checks: [fail('t1'), fail('t2')], passed: 0 }));
      plant(db, { ...i1, removed_at: 9000, written_at: 9000 }); // integration.remove: the same row again, later, with its tree removed
    } finally { db.close(); }
    const m = JSON.parse(notices(dataDir, true).stdout).events.filter((e) => e.kind === 'merge');
    assert.deepStrictEqual(m.map((e) => `${e.task_id}@${e.ts}:${e.merged_head}:${e.rechecked}:${e.already}`), ['t1@1000:h1:true:false', 't2@2000:h2:false:false']);
  } finally { cleanup(dir); }
});

test('notices through the CLI: an integration read that fails is the command\'s failure, not an empty list; a store without the table has no merges', async () => {
  const dir = sandbox();
  const dir2 = sandbox();
  try {
    const dataDir = await planStore(dir);
    const db = new DatabaseSync(`${dataDir}/memory.db`);
    try { db.exec('ALTER TABLE integration RENAME COLUMN removed_at TO removed_gone'); } finally { db.close(); }
    const r = notices(dataDir, false);
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stdout + r.stderr, /belay notices: .*removed_at/);
    const d2 = await planStore(dir2);
    const db2 = new DatabaseSync(`${d2}/memory.db`);
    try { db2.exec('DROP TABLE integration'); } finally { db2.close(); }
    assert.strictEqual(notices(d2, false).status, 0);
  } finally { cleanup(dir); cleanup(dir2); }
});
