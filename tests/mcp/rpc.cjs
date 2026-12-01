// rpc.cjs — spawns the adapter as a child process and drives it over stdio, the way Claude Code and
// Codex do. Every child is killed by its exact pid at the end of a test, never by matching a command
// line. Not a test file: `node --test tests/mcp` will not pick this name up.
'use strict';

require('../helpers/tmp.cjs'); // the suite's temp isolation, first: a bare `node --test file` of any test that loads this uses a scratch temp dir, and sandboxDir below never lands in the real one
const guard = require('../helpers/no-real-session-guard.cjs');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..').split('\\').join('/');
const BIN = `${ROOT}/src/mcp/belay-mcp.cjs`;
const FAKE = `${ROOT}/tests/mcp/fake-core.cjs`;

// A fresh sandbox data dir under the OS temp dir. Never the repository's own store.
function sandboxDir(tag = 'mcp') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `belay-${tag}-`)).split('\\').join('/');
}

class Adapter {
  constructor(child) {
    this.child = child;
    this.pid = child.pid;
    this.pending = new Map();
    this.stderr = '';
    this.exited = new Promise((resolve) => {
      child.on('exit', (code, signal) => { this.exitCode = code; this.exitSignal = signal; resolve({ code, signal }); });
    });
    this._buf = '';
    child.stdout.on('data', (d) => {
      this._buf += d.toString('utf8');
      let i;
      while ((i = this._buf.indexOf('\n')) >= 0) {
        const line = this._buf.slice(0, i);
        this._buf = this._buf.slice(i + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        const p = this.pending.get(m.id);
        if (p) { this.pending.delete(m.id); p.resolve(m); }
      }
    });
    child.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this._nextId = 1;
  }

  send(method, params, timeoutMs = 20000) {
    const id = this._nextId++;
    const p = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`timeout waiting for ${method} id ${id}`)); }
      }, timeoutMs).unref();
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  }

  async initialize() {
    return this.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  }

  async list() {
    const r = await this.send('tools/list', {});
    return r.result.tools;
  }

  async call(name, args = {}, timeoutMs = 20000) {
    const r = await this.send('tools/call', { name, arguments: args }, timeoutMs);
    return r.result;
  }

  // End stdin, which is how a client detaches, and wait for exit. Falls back to a kill by exact pid.
  async close(ms = 5000) {
    if (this.exitCode !== undefined) return this.exitCode;
    this.child.stdin.end();
    const timer = new Promise((r) => setTimeout(() => r('timeout'), ms).unref());
    const which = await Promise.race([this.exited, timer]);
    if (which === 'timeout') this.kill();
    return this.exitCode;
  }

  kill() {
    if (this.exitCode === undefined && this.pid) {
      try { process.kill(this.pid); } catch { /* already gone */ }
    }
  }
}

// argv is the whole identity; nothing else is passed. `fake` injects the stand-in core through the one
// environment variable the binary honours.
function launch({ role = 'orchestrator', run = 'run-1', data, workerId, noEmbed = true, log, fake = true, extra = [], cwd, env: extraEnv } = {}) {
  const argv = [BIN, '--role', role, '--run', run];
  if (data) argv.push('--data', data);
  if (workerId) argv.push('--worker-id', workerId);
  if (noEmbed) argv.push('--no-embed');
  if (log) argv.push('--log', log);
  argv.push(...extra);
  const env = { ...process.env };
  if (fake) env.BELAY_FAKE_CORE = FAKE; else delete env.BELAY_FAKE_CORE;
  Object.assign(env, extraEnv || {});
  guard.checkEnv(env, 'launch()'); // a named executable must be a fake of the tests
  const child = spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'pipe'], env, ...(cwd ? { cwd } : {}) });
  return new Adapter(child);
}

// Runs the binary to completion with an immediately closed stdin, for the argv cases. A refusal exits
// before it ever reads stdin; an accepted argv line takes the stdin-end shutdown path and exits too,
// so this never waits on a live adapter. Bounded anyway, and the timeout kill is by exact pid.
function runArgv(args, env = {}, ms = 15000) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, ...env };
    guard.checkEnv(childEnv, 'runArgv()');
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv });
    let out = ''; let err = ''; let timedOut = false;
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(child.pid); } catch { /* already gone */ }
    }, ms);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, err, pid: child.pid, timedOut }); });
    child.stdin.end();
  });
}

// Waits, through the adapter's own `status`, for the real event a test needs from a worker: its `n`th turn has ended (the row shows
// `turns` >= n and no turn in flight). The status call is the check an orchestrator has now; no timer decides it. -> the worker's status entry.
// `ids` waits for several workers and answers the entries in the same order.
async function waitTurn(adapter, ids, n = 1, { deadlineMs } = {}) {
  const { waitFor } = require('../helpers/wait.cjs');
  const list = Array.isArray(ids) ? ids : [ids];
  const entries = await waitFor(async () => {
    const workers = (await adapter.call('status', {})).structuredContent.workers || [];
    const got = list.map((id) => workers.find((w) => w.id === id));
    return got.every((w) => w && w.turns >= n && !w.mid_turn) ? got : null;
  }, { label: `${list.join(', ')}: turn ${n} ended`, ...(deadlineMs ? { deadlineMs } : {}) });
  return Array.isArray(ids) ? entries : entries[0];
}

module.exports = { Adapter, launch, runArgv, sandboxDir, ROOT, BIN, FAKE, waitTurn };
