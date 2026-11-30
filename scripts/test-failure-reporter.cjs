'use strict';
// A node test reporter for scripts/test.cjs: it keeps what each test file did, in a machine-readable form, so that the retry
// (scripts/test-retry.cjs) never has to read the human output. It is given beside the usual reporter (`--test-reporter=spec`
// stays on stdout); its own destination is a file, and it writes ONE JSON document to it when the run's event stream ends:
//   { files: { "<absolute test file>": { duration_ms, passed, skipped, passed_keys, failures: [{ key, name, message, failure_type }] } } }
// A test is identified by its place: key = "<line>:<column>:<name>#<n>" (node's own event data; n counts the same place and name
// again, as a loop makes), never by its bare name, so a test of the same name elsewhere in the file is another test.
// passed_keys lists the key of every non-skipped pass.
// passed counts only tests (never suites, which node announces as type "suite") that ran and passed: a skipped or todo test, and the pass node reports for a file that
// registered no test at all (a pseudo-test named after the file) are not counted. A todo test that fails does not fail the run and
// is not listed as a failure. A file that crashed or timed out as a whole shows up as a failure named after the file itself.
// A failure whose only cause is a failing subtest is left out when the subtest itself is listed, so each failing test appears once.
const path = require('node:path');

const isFileLevel = (name, file) => !!file && (name === file || name === path.basename(file));

module.exports = async function* failureReporter(source) {
  const files = {};
  const suites = new Set();
  const entry =(file) => (files[file] = files[file] || { duration_ms: 0, passed: 0, skipped: 0, passed_keys: [], failures: [], parents: [], seen: {} });
  for await (const ev of source) {
    if (ev.type === 'test:enqueue') { if ((ev.data || {}).type === 'suite') suites.add((ev.data || {}).testId); continue; }
    if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue;
    const d = ev.data || {};
    const file = d.file || '';
    const e = entry(file);
    const details = d.details || {};
    const nesting = Number(d.nesting) || 0;
    if (nesting === 0) e.duration_ms += Number(details.duration_ms) || 0;
    const leaf = !suites.has(d.testId); // node announces a suite (describe) as type "suite" when it queues it; an empty one still reports a pass
    const name = String(d.name || '');
    const place = `${d.line}:${d.column}:${name}`;
    const nth = e.seen[place] = (e.seen[place] || 0) + 1; // the same place and name again (a loop): the 2nd run is its own test
    const key = `${place}#${nth}`;
    const skipped = d.skip !== undefined || d.todo !== undefined;
    if (ev.type === 'test:pass') {
      if (skipped) e.skipped++;
      else {
        if (!(leaf && nesting === 0 && isFileLevel(name, file))) { e.passed_keys.push(key); if (leaf) e.passed++; }
      }
      continue;
    }
    if (d.todo !== undefined) { e.skipped++; continue; } // a failing todo test does not fail the run
    const err = details.error || {};
    const cause = err.cause && typeof err.cause === 'object' ? err.cause : err;
    const rec = { key, name, message: String(cause.message || err.message || ''), failure_type: String(err.failureType || '') };
    (rec.failure_type === 'subtestsFailed' ? e.parents : e.failures).push(rec);
  }
  for (const e of Object.values(files)) { if (!e.failures.length) e.failures = e.parents; delete e.parents; delete e.seen; }
  if (files[''] && !files[''].failures.length) delete files['']; // '' is kept only as a failure that names no file
  yield JSON.stringify({ files });
};
