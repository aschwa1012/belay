'use strict';
// scripts/spawn-trace-top.cjs <trace dir>: reads the *.jsonl files tests/helpers/spawn-trace.cjs wrote (BELAY_TEST_SPAWN_TRACE)
// and prints the 20 longest children, then every child that started and never ended.
// Run it on the folder a failed CI job uploaded.

const fs = require('node:fs');
const path = require('node:path');

function load(dir) {
  const open = new Map();
  const done = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      let o;
      try { o = JSON.parse(line); } catch { continue; } // a torn last line of a killed process, last in its file
      const key = `${f}/${o.id}`; // starts pair with ends inside one file (one file per process life);
      if (o.ev === 'start') open.set(key, o);
      else if (o.ev === 'end' && open.has(key)) { done.push({ ...open.get(key), ...o, ev: 'end' }); open.delete(key); }
    }
  }
  return { done, unended: [...open.values()] };
}

const show = (o, ms) => `${String(ms === undefined ? '' : ms).padStart(7)} ms  ${o.t}  ${o.fn} ${o.prog} ${o.args || ''}  [pid ${o.pid} ${o.by || ''}${o.signal ? ', ' + o.signal : ''}${o.code ? ', exit ' + o.code : ''}${o.timedOut ? ', timed out' : ''}${o.error ? ', ' + o.error : ''}]`;

function main(dir) {
  if (!dir || !fs.existsSync(dir)) { console.error('usage: node scripts/spawn-trace-top.cjs <trace dir>'); return 2; }
  const { done, unended } = load(dir);
  console.log(`${done.length} children ended, ${unended.length} started and never ended`);
  console.log('longest 20:');
  for (const o of done.sort((a, b) => b.ms - a.ms).slice(0, 20)) console.log(show(o, o.ms));
  console.log('never ended:');
  for (const o of unended.sort((a, b) => String(a.t).localeCompare(String(b.t)))) console.log(show(o, 'no end'));
  return 0;
}

if (require.main === module) process.exit(main(process.argv[2]));
module.exports = { load, main };
