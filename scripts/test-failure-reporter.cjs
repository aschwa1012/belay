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
const { pathToFileURL } = require('node:url');

const isFileLevel = (name, file) => !!file && (name === file || name === path.basename(file));

// The root files that have a frame on the stack. A frame names its file as a path or a file URL.
function rootsOnStack(stack, roots) {
  const forms = [...roots].map((r) => [r, [r, r.replace(/\\/g, '/'), pathToFileURL(r).href].map((s) => s.toLowerCase())]);
  const hit = new Set();
  for (const line of String(stack || '').split(/\r?\n/)) {
    if (!/^\s*at\s/.test(line)) continue;
    const l = line.toLowerCase();
    for (const [r, names] of forms) if (names.some((s) => l.includes(s))) hit.add(r);
  }
  return [...hit];
}

module.exports = async function* failureReporter(source) {
  const files = {};
  const roots = new Set();
  const suites = new Set();
  const entry =(file) => (files[file] = files[file] || { duration_ms: 0, passed: 0, skipped: 0, passed_keys: [], failures: [], parents: [], seen: {} });
  for await (const ev of source) {
    const top = ev.data || {};
    // node announces every file it was given as a top-level test named after the file (its enqueue event, always); that file is a root
    if ((Number(top.nesting) || 0) === 0 && top.file && (isFileLevel(String(top.name || ''), String(top.file)) || path.resolve(String(top.name || '')) === top.file)) roots.add(String(top.file));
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
    const rec = { key, name, message: String(cause.message || err.message || ''), failure_type: String(err.failureType || ''), stack: `${cause.stack || ''}\n${err.stack || ''}` };
    (rec.failure_type === 'subtestsFailed' ? e.parents : e.failures).push(rec);
  }
  // A test registered through a helper module is reported with the HELPER as its file (node names the file of the `test(` call).
  // Re-running the helper runs nothing, so such a failure is moved to the test file it belongs to. A file is a root (a file node was
  // given) when it has its own file-level event. The move happens only when it is certain, and otherwise the failure is left without
  // a file (the retry then does not run and the job stays red):
  //   - exactly one root file has frames on the stack (frames of two test files: the test lives in one and calls the other);
  //   - no other test of the same name was registered at that helper line and column in the whole run. The occurrence number of the
  //     key counts the helper's tests of every file together and cannot be matched on a re-run of one file, and a same-named test
  //     beside it could pass in the failed test's place.
  // A moved failure keeps its key, which the re-run then has to pass exactly.
  for (const [file, e] of Object.entries(files)) {
    if (!file || roots.has(file)) continue;
    const moved = [...e.failures.map((f) => [f, 'failures']), ...e.parents.map((f) => [f, 'parents'])];
    e.failures = [];
    e.parents = [];
    for (const [f, list] of moved) {
      const stacked = rootsOnStack(f.stack, roots);
      const unique = e.seen[f.key.replace(/#\d+$/, '')] === 1;
      if (stacked.length === 1 && unique) entry(stacked[0])[list].push(f);
      else entry('').failures.push(f);
    }
  }
  for (const e of Object.values(files)) if (!e.failures.length) e.failures = e.parents; // a describe whose only cause is a subtest listed itself
  for (const e of Object.values(files)) { for (const f of e.failures) delete f.stack; delete e.parents; delete e.seen; }
  if (files[''] && !files[''].failures.length) delete files['']; // '' is kept only as a failure that names no file
  yield JSON.stringify({ files });
};
