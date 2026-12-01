'use strict';
// tests/helpers/spawn-trace.cjs: loaded into every test-file process by scripts/test.cjs (`node --test --require`)
// ONLY when BELAY_TEST_SPAWN_TRACE names a directory. Every child process the process starts is written, as one JSON line
// at its start and one at its end, to <dir>/<pid>-<start ms>.jsonl, one file per process life (synchronous appends, so a killed process loses nothing).
// The first line of a file is a `process` line (this process's pid, parent pid, script and start time); a start line carries the child's pid as `child`.
// A child with a start line and no end line is one that never ended. Measurement only: arguments, options, return values
// and errors pass through untouched, and nothing here ever throws into the code under test. The environment is never recorded.
// Unset, this module does nothing at all.

const dir = process.env.BELAY_TEST_SPAWN_TRACE;
if (dir && !globalThis.__belaySpawnTrace) {
  try { install(dir); } catch { /* tracing is optional */ }
}

function install(traceDir) {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const { errorMonitor } = require('node:events');
  fs.mkdirSync(traceDir, { recursive: true });
  globalThis.__belaySpawnTrace = true;
  const file = path.join(traceDir, `${process.pid}-${Date.now()}.jsonl`);
  const append = fs.appendFileSync.bind(fs);
  const by = path.basename(String(process.argv[1] || ''));
  const base = (s) => String(s).replace(/^"|"$/g, '').split(/[\\/]/).pop();
  let seq = 0;
  let inside = false; // exec and execSync call execFile and spawnSync themselves: only the outer call is recorded
  const errorText = (e) => (e && (e.code || (e.status != null ? 'exit ' + e.status : String(e.message).split('\n')[0]))) || 'error';

  const emit = (o) => {
    try {
      // Every free-text field is capped so a line stays near 300 characters.
      const cap = (k, n) => (o[k] ? { [k]: String(o[k]).slice(0, n) } : {});
      append(file, JSON.stringify({ pid: process.pid, by: by.slice(0, 80), ...o, ...cap('args', 180), ...cap('prog', 80), ...cap('error', 120) }) + '\n');
    } catch { /* never into the code under test */ }
  };

  // One `process` line when the trace installs, so every process in a run can be named from its own file: its pid (on every line),
  // its parent's pid, the script it runs (the test file) and when it started.
  try { emit({ ev: 'process', ppid: process.ppid, argv1: String(process.argv[1] || '').slice(0, 300), t: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString() }); } catch { /* */ }

  // Program base name and the leading arguments of one call.
  const describe = (fn, first, second) => {
    if (fn === 'exec' || fn === 'execSync') {
      const m = /^\s*("[^"]*"|\S+)\s*([\s\S]*)$/.exec(String(first)) || [];
      return { prog: base(m[1] || first), args: m[2] || '' };
    }
    const list = Array.isArray(second) ? second.map(String) : [];
    if (fn === 'fork') return { prog: 'node', args: [String(first), ...list].join(' ') };
    return { prog: base(first), args: list.join(' ') };
  };

  const wrap = (fn, sync) => {
    const real = cp[fn];
    if (typeof real !== 'function') return;
    const outer = fn === 'exec' || fn === 'execSync';
    const wrapped = function (...a) {
      if (inside) return real.apply(this, a);
      const id = ++seq;
      const t0 = Date.now();
      let timeout = 0;
      let startLine = null;
      try {
        const opts = a.find((x, i) => i > 0 && x && typeof x === 'object' && !Array.isArray(x));
        timeout = (opts && Number(opts.timeout)) || 0;
        startLine = { ev: 'start', id, t: new Date(t0).toISOString(), fn, ...describe(fn, a[0], a[1]) };
      } catch { /* */ }
      // `child` is the started process's pid (null when there is none). An asynchronous spawn knows it as soon as the call returns, so its
      // start line is written then. A synchronous call may never return (the process can be killed inside it), so its start line is
      // written before the call, with child null, and the end line carries the pid spawnSync reports.
      const start = (childPid) => { if (startLine) { const l = startLine; startLine = null; emit({ ...l, child: childPid ?? null }); } };
      const end = (code, signal, error, childPid) => { start(null); emit({ ev: 'end', id, ms: Date.now() - t0, code: code ?? null, signal: signal || null, timedOut: error === 'ETIMEDOUT' || !!(timeout && signal && Date.now() - t0 >= timeout), ...(childPid != null ? { child: childPid } : {}), ...(error ? { error: String(error) } : {}) }); };
      if (sync) {
        try { start(null); } catch { /* */ }
        let res;
        try { inside = outer; res = real.apply(this, a); inside = false; } catch (e) {
          inside = false;
          try { end(e && e.status, e && e.signal, errorText(e)); } catch { /* */ }
          throw e;
        }
        try {
          if (fn === 'spawnSync') end(res && res.status, res && res.signal, res && res.error && errorText(res.error), res && res.pid);
          else end(0, null, null);
        } catch { /* */ }
        return res;
      }
      let child;
      try { inside = outer; child = real.apply(this, a); inside = false; } catch (e) {
        inside = false;
        try { end(null, null, errorText(e)); } catch { /* */ }
        throw e;
      }
      try { start(child && child.pid); } catch { /* */ }
      try {
        if (child && typeof child.once === 'function') {
          let done = false;
          const once = (code, signal, error) => { if (!done) { done = true; end(code, signal, error); } };
          child.once('exit', (code, signal) => once(code, signal, null));
          // errorMonitor sees an error without counting as a listener, so an unhandled spawn error still throws as before.
          child.on(errorMonitor, (e) => once(null, null, errorText(e)));
        }
      } catch { /* */ }
      return child;
    };
    // Keep what the original carries (util.promisify.custom on exec and execFile).
    for (const k of Reflect.ownKeys(real)) {
      if (k === 'length' || k === 'name' || k === 'prototype') continue;
      try { Object.defineProperty(wrapped, k, Object.getOwnPropertyDescriptor(real, k)); } catch { /* */ }
    }
    cp[fn] = wrapped;
  };

  for (const fn of ['spawn', 'execFile', 'exec', 'fork']) wrap(fn, false);
  for (const fn of ['spawnSync', 'execFileSync', 'execSync']) wrap(fn, true);
}
