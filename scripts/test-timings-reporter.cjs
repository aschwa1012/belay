'use strict';
// A node test reporter that records how long each test file took, for scripts/test-timings.json (see scripts/test-deal.cjs).
// scripts/test.cjs adds it when BELAY_TEST_TIMINGS_OUT names a destination file. It yields the committed timings with the
// files of this run replaced by their new seconds (rounded, at least 1: a file's process start is not in the reporter's
// durations), minus any file that no longer exists, in the file's own format.
const fs = require('node:fs');
const path = require('node:path');
const { loadTimings, formatTimings } = require('./test-deal.cjs');

const ROOT = path.join(__dirname, '..');

module.exports = async function* timingsReporter(source) {
  const ms = {};
  for await (const ev of source) {
    const d = ev.data || {};
    if ((ev.type === 'test:pass' || ev.type === 'test:fail') && d.file && (Number(d.nesting) || 0) === 0) {
      const rel = path.relative(ROOT, d.file).split(path.sep).join('/');
      ms[rel] = (ms[rel] || 0) + (Number((d.details || {}).duration_ms) || 0);
    }
  }
  const out = {};
  for (const [f, s] of Object.entries(loadTimings())) if (fs.existsSync(path.join(ROOT, f))) out[f] = s;
  for (const [f, m] of Object.entries(ms)) if (fs.existsSync(path.join(ROOT, f))) out[f] = Math.max(1, Math.round(m / 1000));
  yield formatTimings(out);
};
