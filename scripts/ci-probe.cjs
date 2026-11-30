'use strict';
// Measurement only: times process starts and file operations on the runner, so a run's log shows
// whether they are slower early in a job than late. It decides nothing and never fails the job.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const label = process.argv[2] || 'unlabelled';

function ms(start) {
  const d = process.hrtime(start);
  return d[0] * 1000 + d[1] / 1e6;
}

function report(kind, times, total) {
  const s = times.slice().sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  const f = (n) => n.toFixed(1);
  console.log(`ci-probe ${label} ${kind} n=${s.length} p50=${f(at(0.5))} p90=${f(at(0.9))} p99=${f(at(0.99))} max=${f(s[s.length - 1])} total=${f(total)}`);
}

function timed(kind, n, fn) {
  try {
    const times = [];
    const all = process.hrtime();
    for (let i = 0; i < n; i++) {
      const t = process.hrtime();
      fn(i);
      times.push(ms(t));
    }
    report(kind, times, ms(all));
  } catch (e) {
    console.log(`ci-probe ${label} ${kind} error=${String((e && e.message) || e).replace(/\s+/g, ' ')}`);
  }
}

function run(cmd, args, timeout) {
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout });
  if (r.error) throw r.error;
}

try {
  timed('git-version', 100, () => run('git', ['--version'], 30000));
  timed('node-start', 100, () => run(process.execPath, ['-e', '0'], 30000));
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-probe-'));
    timed('file-cycle', 50, (i) => {
      const a = path.join(dir, `f${i}.tmp`);
      const b = path.join(dir, `g${i}.tmp`);
      fs.writeFileSync(a, 'x');
      fs.renameSync(a, b);
      fs.unlinkSync(b);
    });
  } catch (e) {
    console.log(`ci-probe ${label} file-cycle error=${String((e && e.message) || e).replace(/\s+/g, ' ')}`);
  } finally {
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* measurement only */ }
  }
  timed('powershell-cim', 1, () => run('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_Process).Count'], 60000));
  console.log(`ci-probe ${label} uptime seconds=${Math.round(os.uptime())}`);
} catch (e) {
  console.log(`ci-probe ${label} error=${String((e && e.message) || e).replace(/\s+/g, ' ')}`);
}
process.exit(0);
