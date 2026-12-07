'use strict';
// How scripts/test.cjs deals phase-1 test files to CI shards: by measured time, not by name.
//
// scripts/test-timings.json holds each test file's seconds, rounded, sorted and grouped by folder.
// dealFiles puts the files longest first, each into the shard with the least time so far (ties: the lower shard, then the
// lower file name), so the shards carry about equal time. It is deterministic: the same files and timings give the same
// shards on every runner, and every file lands in exactly one shard.
//   - A file with no recorded time (a new test file) counts as the median of the recorded times of the files in the list,
//     so a new test never needs this file edited and never breaks the deal.
//   - A recorded file that is not in the list (deleted or moved) is ignored.
//   - A shard runs its files in sorted order, as it did when files were dealt round-robin.
//
// Refreshing the times (rarely: when the shards drift apart; stale times only cost balance, never a test):
//   BELAY_TEST_TIMINGS_OUT=<some path outside the repo> BELAY_TEST_PHASES=1 npm test
// runs phase 1 whole and writes the merged times there (scripts/test-timings-reporter.cjs); copy that file over
// scripts/test-timings.json. A shard run (BELAY_TEST_SHARD) refreshes only its own files and keeps the rest.
const fs = require('node:fs');
const path = require('node:path');

const TIMINGS_FILE = path.join(__dirname, 'test-timings.json');

// { file: seconds }. The file groups names by folder ({ "tests/core": { "a.test.cjs": 3, ... } }, several entries to a line) to
// stay short. A missing or unreadable file is no timings (every file then counts the same, and the deal is by name).
function loadTimings(file = TIMINGS_FILE) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const flat = {};
    for (const [dir, names] of Object.entries(doc)) for (const [name, s] of Object.entries(names)) flat[`${dir}/${name}`] = s;
    return flat;
  } catch { return {}; }
}

// The text of the timings file for { file: seconds }: sorted, grouped by folder, wrapped at 130 characters.
function formatTimings(flat) {
  const dirs = {};
  for (const f of Object.keys(flat).sort()) (dirs[path.posix.dirname(f)] = dirs[path.posix.dirname(f)] || []).push(`${JSON.stringify(path.posix.basename(f))}: ${flat[f]}`);
  const blocks = Object.entries(dirs).map(([dir, items]) => {
    const lines = [];
    for (const it of items) { const last = lines.length - 1; if (last >= 0 && lines[last].length + it.length < 126) lines[last] += `, ${it}`; else lines.push(it); }
    return ` ${JSON.stringify(dir)}: {\n  ${lines.join(',\n  ')}\n }`;
  });
  return `{\n${blocks.join(',\n')}\n}\n`;
}

const usable = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function median(values) {
  if (!values.length) return 1;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// The files dealt into `count` shards: an array of `count` sorted arrays.
function dealFiles(files, count, timings = loadTimings()) {
  const own = Object.prototype.hasOwnProperty;
  const sorted = [...files].sort();
  const dflt = median(sorted.filter((f) => own.call(timings, f) && usable(timings[f])).map((f) => timings[f]));
  const secs = (f) => (own.call(timings, f) && usable(timings[f]) ? timings[f] : dflt);
  const order = sorted.map((f) => [f, secs(f)]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const shards = Array.from({ length: count }, () => ({ load: 0, files: [] }));
  for (const [f, s] of order) {
    let best = shards[0];
    for (const sh of shards) if (sh.load < best.load) best = sh;
    best.load += s;
    best.files.push(f);
  }
  return shards.map((sh) => sh.files.sort());
}

module.exports = { TIMINGS_FILE, loadTimings, formatTimings, dealFiles };
