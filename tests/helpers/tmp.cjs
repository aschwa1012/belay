'use strict';
// tests/helpers/tmp.cjs — loaded into every test-file process by scripts/test.cjs (`node --test --require`).
// Every directory a test makes with fs.mkdtemp* under the OS temp dir is recorded and removed when the
// process exits, on pass, fail and throw alike. A store owner or worker a test left holding files is given a
// single removal attempt at exit; a directory still held (by a child that outlived its test) is left in place,
// so the suite-level guard reports it, and nothing is killed or waited on to make a removal succeed. The suite-level guard in scripts/test.cjs
// reports whatever still remains. Idempotent when required twice.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A belay worker that runs `npm test` carries BELAY_WORKER_ID (src/run/env.cjs), and the CLI refuses its write verbs under it.
// The suite's own CLI children must act as the operator, so the marker does not pass into them. A test of the guard sets it itself.
delete process.env.BELAY_WORKER_ID;

// A process whose temp dir is not already a scratch dir of the tests (the suite's `belay-suite-tmp-*`, or one this helper made for
// an earlier process of the same run: `belay-test-tmp-*`) points TEMP/TMP/TMPDIR at a fresh scratch dir of its own and removes it
// when it exits. A targeted `node --test --require tests/helpers/tmp.cjs file` therefore never writes into the real temp dir. Child
// processes and nested runs inherit the variables, see a scratch name, and make no second one. Under scripts/test.cjs, which sets
// TEMP itself, nothing changes. BELAY_TEST_TMP_ISOLATE=0 turns the redirect off (a test of this helper that must watch a given temp dir).
// A temp root inside the user's home (Projects, eval-lines, ...) is refused first and replaced by the real OS temp dir
// (tests/helpers/temp-root.cjs), so a TEMP an agent pointed at an indexed folder never receives the sandboxes.
require('./temp-root.cjs').enforceSafeTemp(process.env);

// The no-real-session guard (executables, per-process stub log) is loaded by temp-root.cjs above, as it is for every accepted first require.

require('./locked-default.cjs'); // the worker_surface a config leaves out reads `locked` in a test process (the file says why)
if (!/locked-default\.cjs/.test(process.env.NODE_OPTIONS || '')) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--require ${JSON.stringify(path.join(__dirname, 'locked-default.cjs').replace(/\\/g, '/'))}`; // and in the node children a test starts

let ownScratch = null;
if (process.env.BELAY_TEST_TMP_ISOLATE !== '0' && !/^belay-(suite|test)-tmp-/.test(path.basename(os.tmpdir()))) {
  try {
    ownScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-test-tmp-'));
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = ownScratch;
  } catch { ownScratch = null; /* the real temp dir stays in use */ }
}
require('./no-real-session-guard.cjs').settle(); // the stub's log goes in the temp dir the tests now use

const KEY = Symbol.for('belay.tests.tmp');
if (!globalThis[KEY]) {
  const made = new Set();
  const root = path.resolve(os.tmpdir()).toLowerCase();
  const record = (p) => {
    try {
      const abs = path.resolve(String(p));
      if (path.dirname(abs).toLowerCase() === root) made.add(abs);
    } catch { /* not a path */ }
    return p;
  };
  const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB */ } };

  const origSync = fs.mkdtempSync;
  fs.mkdtempSync = function mkdtempSync(...a) { return record(origSync.apply(this, a)); };
  const origCb = fs.mkdtemp;
  fs.mkdtemp = function mkdtemp(...a) {
    const cb = a[a.length - 1];
    if (typeof cb === 'function') a[a.length - 1] = (err, p) => { if (!err) record(p); cb(err, p); };
    return origCb.apply(this, a);
  };
  const origP = fs.promises.mkdtemp;
  fs.promises.mkdtemp = async function mkdtemp(...a) { return record(await origP.apply(this, a)); };

  // The machine-wide spawn register (src/core/spawn-register.cjs) is this process's own for the run of the tests: a worker one test
  // starts is never taken for the ancestor of another test's operator, and nothing is left in the real register.
  // `node --test --require` loads this helper in the runner too, and every test file's process inherits the runner's variable, so a bare
  // "only if unset" gave all concurrent files one register: a fake orchestrator one file registers covers the invented process roots of
  // another file's operator check. The helper marks the register it made with its own pid and path; a process that inherits that pair
  // from another process makes a register of its own, and an explicit value (a test's or the operator's) is kept.
  // A process that inherits such a pair makes its register INSIDE the inherited one, so the registers of all the processes of a run hang
  // under the one directory the runner made (the only one in the temp dir's top level). The runner removes the whole tree when it exits,
  // which also takes the registers of processes that were killed and could not remove their own; each process still removes its own.
  const madeBy = (process.env.BELAY_TEST_SPAWN_REGISTRY_MADE_BY || '').split('|');
  const inherited = !!madeBy[1] && madeBy[1] === process.env.BELAY_SPAWN_REGISTRY && madeBy[0] !== String(process.pid);
  if (!process.env.BELAY_SPAWN_REGISTRY || inherited) {
    const parent = inherited ? process.env.BELAY_SPAWN_REGISTRY : os.tmpdir();
    fs.mkdirSync(parent, { recursive: true });
    const own = fs.mkdtempSync(path.join(parent, 'belay-spawned-test-'));
    process.env.BELAY_SPAWN_REGISTRY = own;
    process.env.BELAY_TEST_SPAWN_REGISTRY_MADE_BY = `${process.pid}|${own}`;
    if (inherited) process.on('exit', () => { try { fs.rmSync(own, { recursive: true, force: true }); } catch { /* the runner's removal of the tree follows */ } });
  }

  // Every git a test or the product code under test starts ignores the developer's global git config and any inherited GIT_DIR and
  // the like (tests/helpers/git-env.cjs). Test files that start git also require it themselves, so a run without --require is isolated
  // too. It is loaded after the spawn register above exists: when this helper made that register, the config file lives inside it,
  // which the runner removes with the tree even when this process is killed; otherwise git-env.cjs uses its own belay-gitcfg-* dir.
  require('./git-env.cjs');

  // A worker's temp folder (src/run/worker-temp.cjs) is <temp>/belay/<run>/<worker>, made by whichever process launched the worker: the
  // test process, or an adapter or manager process it spawned and then killed. A test whose manager is never shut down leaves it. Only when
  // the temp dir is a scratch dir of the tests (the suite's or this helper's own) is a run folder removed, and only when every owner file in
  // it is plainly ours to judge: valid, naming the run the folder is called and the pid in its own name, and each pid is either this
  // process (with its start time) or not alive. A folder with one live launcher, one odd owner file or another process's live pid is left. A
  // folder with no owner file at all (a launch cut off between its two steps) goes once it is a minute old. An empty belay/ goes too. A
  // real-looking temp dir is never touched. Several test processes share the suite's temp dir, so a folder whose launcher is alive in
  // another test process stays; the last process to exit sweeps what the earlier ones' dead children left.
  function removeOwnRunFolders() {
    if (!/^belay-(suite|test)-tmp-/.test(path.basename(os.tmpdir()))) return;
    const top = path.join(os.tmpdir(), 'belay');
    const started = Date.now() - process.uptime() * 1000;
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };
    let runs = [];
    try { runs = fs.readdirSync(top); } catch { return; }
    for (const run of runs) {
      const dir = path.join(top, run);
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const owners = fs.readdirSync(dir).filter((n) => /^\.owner-\d+\.json$/.test(n));
        if (!owners.length) { if (Date.now() - st.mtimeMs > 60000) fs.rmSync(dir, { recursive: true, force: true }); continue; }
        const ours = owners.every((n) => {
          const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
          if (!m || m.run_id !== run || n !== `.owner-${m.pid}.json`) return false;
          return m.pid === process.pid ? Math.abs(m.created - started) < 5000 : !alive(m.pid);
        });
        if (ours) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* busy, gone or not ours */ }
    }
    try { fs.rmdirSync(top); } catch { /* not empty: folders of live launchers */ }
  }

  // One attempt per directory when budgetMs is 0; otherwise retried within the budget. Returns what remains.
  function cleanup(budgetMs = 3000) {
    const deadline = Date.now() + budgetMs;
    removeOwnRunFolders();
    let left = [...made];
    for (let wait = 25; left.length; wait = Math.min(wait * 2, 400)) {
      left = left.filter((p) => {
        try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* busy: retry */ }
        return fs.existsSync(p);
      });
      if (!left.length || Date.now() >= deadline) break;
      sleep(wait);
    }
    made.clear();
    return left;
  }
  process.on('exit', () => { try { cleanup(0); } catch { /* exiting */ } });
  if (ownScratch) process.on('exit', () => { try { fs.rmSync(ownScratch, { recursive: true, force: true }); } catch { /* held by a surviving child */ } });
  globalThis[KEY] = { cleanup, made, removeOwnRunFolders };
}
module.exports = globalThis[KEY];
