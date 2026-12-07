'use strict';
require('../helpers/tmp.cjs');
// store-invariants-review.test.cjs — the review round: S1 (an errored rule is not a pass) and S3 (evaluated counts).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { checkStore } = require('../helpers/store-invariants.cjs');
const F = require('../helpers/store-invariants-fixture.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-inv-test-'));
const withStore = (fx, fn) => {
  const d = tmp();
  try { F.materialize(fx, d); return fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); }
};

const SWEEP = path.join(__dirname, '..', '..', 'scripts', 'sweep-store-invariants.cjs');

test('S1: a table that exists without a column a rule reads is an error, not a pass and not "absent"', () => {
  const d = tmp();
  try {
    const db = new DatabaseSync(path.join(d, 'memory.db'));
    db.exec('CREATE TABLE run(seq INTEGER PRIMARY KEY, id TEXT, ended_at INTEGER, written_by TEXT); CREATE TABLE worker(seq INTEGER PRIMARY KEY, id TEXT, state TEXT)');
    db.close();
    const r = checkStore(d);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'incomplete');
    assert.deepStrictEqual(r.errors.map((e) => e.rule).sort(), ['run_single_end', 'worker_no_zombie']);
    assert.match(r.errors[0].reason, /lacks column/);
    assert.ok(r.skipped.some((s) => s.rule === 'lease_single_live'), 'an absent table is still only skipped');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('S3: every rule reports what it evaluated, and the clean fixture evaluates every rule', () => {
  withStore(F.load('clean'), (d) => {
    const r = checkStore(d);
    assert.deepStrictEqual(r.evaluated, { quick_check: 1, lease_single_live: 4, lease_supersedes: 3, done_evidence: 1, run_single_end: 1, worker_no_zombie: 1 });
    assert.ok(r.extra.supersede_exclusions >= 1);
  });
});

test('S5: the sweep never removes or empties the --scratch path it is given, only its own sweep-* folder', () => {
  const root = tmp(), keep = tmp();
  try {
    F.materialize(F.load('clean'), path.join(root, 'run-a', 'store'));
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.join(root, 'run-a', 'store', 'memory.db'), old, old);
    fs.writeFileSync(path.join(keep, 'precious.txt'), 'keep');
    fs.mkdirSync(path.join(keep, 'sub'));
    fs.writeFileSync(path.join(keep, 'sub', 'also.txt'), 'keep');
    const p = spawnSync(process.execPath, [SWEEP, '--root', root, '--scratch', keep], { encoding: 'utf8' });
    assert.strictEqual(p.status, 0, p.stderr);
    assert.strictEqual(fs.readFileSync(path.join(keep, 'precious.txt'), 'utf8'), 'keep');
    assert.strictEqual(fs.readFileSync(path.join(keep, 'sub', 'also.txt'), 'utf8'), 'keep');
    assert.deepStrictEqual(fs.readdirSync(keep).sort(), ['precious.txt', 'sub'], 'no sweep-* folder is left behind');
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(keep, { recursive: true, force: true }); }
});
