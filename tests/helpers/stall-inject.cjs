'use strict';
// tests/helpers/stall-inject.cjs: a preload that delays calls at random, with a seed, to find tests that depend on timing.
//
// Why: a hosted Windows runner sometimes stalls one process start or one file operation for a second or more. A test that
// assumes the step is instant then fails once in a hundred runs. Delaying calls at random across the whole suite makes
// that failure routine, off the pull-request path (.github/workflows/stall.yml, `npm run test:stall`).
//
// Off unless BELAY_TEST_STALL is set, to a spec such as `seed=7,p=0.01,ms=200-1500,kinds=spawn+fs`:
//   seed   integer; the same seed, the same test file (its path in the repository) and the same call order give the same stalls
//   p      probability that one call is delayed (default 0.01)
//   ms     delay range in milliseconds, drawn uniformly (default 200-1500)
//   kinds  spawn (the seven child_process entry points), fs (writeFileSync, renameSync, rmSync, unlinkSync);
//          write, rename or rm select one file operation (default spawn+fs)
//   gap    the fewest wrapped calls between two stalls in one process (default 0, none; the runner, scripts/test-stall.cjs,
//          passes 200). Without it the stalls pile into the files that make the most calls and the light files get none.
//          A draw that would land inside the gap is spent and dropped, so the same seed and call order still give the same
//          stalls (the stream is drawn the same for every call).
// What is delayed, all by blocking the process (Atomics.wait) just before the real call, which is what a stalled
// CreateProcess or file call looks like to the caller: the returned object, its events and its order are the real ones.
//   spawn, spawnSync, exec, execSync, execFile, execFileSync, fork: the start of the child.
//   writeFileSync (appendFileSync reaches it inside Node, so an append is one call too) to a path that does not exist yet,
//     with the default flags: the file is created empty, the delay runs, then the real write runs with the caller's own
//     arguments, so the final content is unchanged and a reader in the gap sees "exists but empty". An existing file, a
//     descriptor, an append or an exclusive write is delayed before the write instead, so a failing write never truncates.
//   renameSync, rmSync, unlinkSync: delayed before the call.
//   Writes under BELAY_TEST_SPAWN_TRACE and BELAY_TEST_STALL_LOG are never counted or stalled: the trace writes a line per
//   child, and counting those would make the stream depend on scheduling.
// Not delayed: the promise forms of fs, streams, and any call made from inside a native module. The same stalls come again
// only when the calls come in the same order: a test whose calls are ordered differently draws differently.
// Each stall is one JSON line {ev:'stall', file, pid, t, n, kind, fn, target, ms} in <BELAY_TEST_STALL_LOG>/<test file path>-<pid>.jsonl
// (/ written as __): t is the UTC time (ISO 8601) at which the stall began and ms how long it lasted, so a failure can be matched
// with the stalls that preceded it. The running test's name is not recorded: node's test context does not expose it to a
// preload without wrapping `test`. Each process ends with one {ev:'summary'} line counting its calls. Nothing here throws into
// the code under test. Only a test file's own process is delayed (it carries NODE_TEST_CONTEXT): never the runner, and never
// the processes a test starts. The process that installs the wrappers marks its environment (BELAY_TEST_STALL_ACTIVE), so a
// test that runs a nested `node --test` or scripts/test.cjs with the environment it was given does not stall that run's files.

const path = require('node:path');

const DEFAULTS = { p: 0.01, min: 200, max: 1500, kinds: ['spawn', 'fs'], gap: 0 };

// Returns { seed, p, min, max, kinds: Set, gap } or null when the text is not a usable spec.
function parseSpec(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const o = {};
  for (const part of raw.split(',')) {
    const m = /^\s*([a-z]+)\s*=\s*(.+?)\s*$/.exec(part);
    if (!m) return null;
    o[m[1]] = m[2];
  }
  if (!/^-?\d+$/.test(o.seed || '')) return null;
  const p = o.p === undefined ? DEFAULTS.p : Number(o.p);
  if (!(p >= 0 && p <= 1)) return null;
  let min = DEFAULTS.min;
  let max = DEFAULTS.max;
  if (o.ms !== undefined) {
    const r = /^(\d+)(?:-(\d+))?$/.exec(o.ms);
    if (!r) return null;
    min = Number(r[1]);
    max = r[2] === undefined ? min : Number(r[2]);
    if (max < min) return null;
  }
  const kinds = new Set((o.kinds === undefined ? DEFAULTS.kinds.join('+') : o.kinds).split('+').map((k) => k.trim()));
  if (kinds.has('fs')) { kinds.add('write'); kinds.add('rename'); kinds.add('rm'); }
  for (const k of kinds) if (!['spawn', 'fs', 'write', 'rename', 'rm'].includes(k)) return null;
  if (o.gap !== undefined && !/^\d+$/.test(o.gap)) return null;
  const gap = o.gap === undefined ? DEFAULTS.gap : Number(o.gap);
  return { seed: Number(o.seed), p, min, max, kinds, gap };
}

// FNV-1a over the seed and the file name, then mulberry32: small, fast and the same on every machine.
function stream(seed, name) {
  let h = 2166136261;
  for (const c of `${seed}:${name}`) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const blockFor = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* a stall is optional */ } };
const baseName = (s) => String(s).replace(/^"|"$/g, '').split(/[\\/]/).pop().slice(0, 80);
const SPAWN_FNS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
const norm = (p) => path.resolve(String(p)).split('\\').join('/').toLowerCase();

// The key of one process's stream and of its log lines: the script's path relative to the repository (two test files can share a
// base name), or its base name when it lies outside the repository.
function fileKey(script, root) {
  if (!script) return 'node';
  const rel = path.relative(root, path.resolve(String(script))).split('\\').join('/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(String(script));
}

// Wraps the functions of `cp` and `fs` (stand-ins in the tests). Returns the counters.
// skipDirs: writes under these folders (the spawn trace and the stall log) are neither counted, drawn for nor stalled, so the
// stream does not depend on how many trace lines the run happened to write.
function install(spec, { cp, fs, name = 'node', logDir = null, skipDirs = [], sleep = blockFor, pid = process.pid, summary = true, now = () => new Date() } = {}) {
  const rng = stream(spec.seed, name);
  // The log goes through the real fs by descriptor: appendFileSync calls writeFileSync inside Node, which would stall the log itself.
  const real = require('node:fs');
  const append = (file, text) => { const fd = real.openSync(file, 'a'); try { real.writeSync(fd, text); } finally { real.closeSync(fd); } };
  const state = { calls: { spawn: 0, write: 0, rename: 0, rm: 0 }, stalls: 0, ms: 0 };
  let logFile = null;
  if (logDir) { try { real.mkdirSync(logDir, { recursive: true }); logFile = `${logDir}/${name.split('/').join('__')}-${pid}.jsonl`; } catch { /* no log, still stalls */ } }
  const log = (o) => { if (logFile) { try { append(logFile, JSON.stringify({ file: name, pid, ...o }) + '\n'); } catch { /* */ } } };
  const skip = skipDirs.filter(Boolean).map((d) => norm(d) + '/');
  const skipped = (target) => { if (!skip.length || typeof target !== 'string') return false; try { const t = norm(target) + '/'; return skip.some((d) => t.startsWith(d)); } catch { return false; } };
  let n = 0;
  let lastStall = -Infinity; // the call number of the last stall, for the gap
  let busy = false; // held across the real call: a wrapped call made from inside one (exec runs execFile) is not a second call

  // The stall for one call, or 0. Always draws two numbers, so one seed lines up across different p.
  const decide = (kind, fn, target) => {
    n += 1;
    state.calls[kind] += 1;
    try {
      const r1 = rng();
      const r2 = rng();
      if (!(r1 < spec.p)) return 0;
      if (n - lastStall < (spec.gap || 0)) return 0; // too close to the last stall: the draw is spent, nothing is delayed
      const ms = spec.min + Math.floor(r2 * (spec.max - spec.min + 1));
      lastStall = n;
      state.stalls += 1;
      state.ms += ms;
      log({ ev: 'stall', t: now().toISOString(), n, kind, fn, target: baseName(target), ms });
      return ms;
    } catch { return 0; }
  };

  const keep = (wrapped, orig) => {
    for (const k of Reflect.ownKeys(orig)) {
      if (k === 'length' || k === 'name' || k === 'prototype') continue;
      try { Object.defineProperty(wrapped, k, Object.getOwnPropertyDescriptor(orig, k)); } catch { /* */ }
    }
  };

  // One wrapped call: decide and stall (unless nested or skipped), then run the real one with the same arguments.
  const guarded = (orig, self, a, kind, fn, target, before) => {
    if (busy || skipped(target)) return orig.apply(self, a);
    busy = true;
    try {
      try { const ms = decide(kind, fn, target); if (ms) { if (before) before(); sleep(ms); } } catch { /* */ }
      return orig.apply(self, a);
    } finally { busy = false; }
  };

  if (spec.kinds.has('spawn')) {
    for (const fn of SPAWN_FNS) {
      const orig = cp[fn];
      if (typeof orig !== 'function') continue;
      const wrapped = function (...a) { return guarded(orig, this, a, 'spawn', fn, a[0]); };
      keep(wrapped, orig);
      cp[fn] = wrapped;
    }
  }

  const fsOps = [['writeFileSync', 'write'], ['renameSync', 'rename'], ['rmSync', 'rm'], ['unlinkSync', 'rm']];
  for (const [fn, kind] of fsOps) {
    const orig = fs[fn];
    if (!spec.kinds.has(kind) || typeof orig !== 'function') continue;
    const wrapped = function (...a) {
      const self = this;
      // A write to a path that does not exist yet is created empty first, so a reader in the gap sees "exists but empty". An existing
      // file is not truncated early: a write that then fails would otherwise lose its content.
      const before = () => {
        const flag = a[2] && typeof a[2] === 'object' ? a[2].flag : undefined;
        if (fn === 'writeFileSync' && typeof a[0] === 'string' && (flag === undefined || flag === 'w') && !real.existsSync(a[0])) {
          try { orig.call(self, a[0], ''); } catch { /* the real call below reports its own error */ }
        }
      };
      return guarded(orig, self, a, kind, fn, a[0] !== undefined && typeof a[0] !== 'number' ? a[0] : '(fd)', before);
    };
    keep(wrapped, orig);
    fs[fn] = wrapped;
  }

  if (summary) process.once('exit', () => log({ ev: 'summary', calls: state.calls, stalls: state.stalls, stalled_ms: state.ms }));
  return state;
}

// Only a test file's own process carries NODE_TEST_CONTEXT: the runner and scripts/test.cjs never stall.
function installFromEnv(env = process.env, targets = { cp: require('node:child_process'), fs: require('node:fs') }) {
  // BELAY_TEST_STALL_ACTIVE is set by the process that installed the wrappers, so a test process started from it (a nested test
  // run that inherited the environment, and NODE_TEST_CONTEXT with it) does not install them again.
  if (!env.BELAY_TEST_STALL || globalThis.__belayStall || !env.NODE_TEST_CONTEXT || env.BELAY_TEST_STALL_ACTIVE) return null;
  const spec = parseSpec(env.BELAY_TEST_STALL);
  if (!spec) return null;
  globalThis.__belayStall = true;
  // The marker also reaches the product processes a test starts. That is deliberate: this preload is not loaded in them, so
  // nothing there reads it, and a nested test run is the one thing that must see it.
  env.BELAY_TEST_STALL_ACTIVE = '1';
  const name = fileKey(process.argv[1], path.join(__dirname, '..', '..'));
  return install(spec, { ...targets, name, logDir: env.BELAY_TEST_STALL_LOG || null, skipDirs: [env.BELAY_TEST_SPAWN_TRACE, env.BELAY_TEST_STALL_LOG] });
}

try { installFromEnv(); } catch { /* the stall run is optional */ }

module.exports = { parseSpec, stream, install, installFromEnv, fileKey, DEFAULTS };