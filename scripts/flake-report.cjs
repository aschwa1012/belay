'use strict';
// Reads the per-job flake records that scripts/test-retry.cjs writes (BELAY_TEST_FLAKE_DIR) and reports them on the run page:
//   node scripts/flake-report.cjs <dir>
// prints one `::warning` annotation per flaky test file, appends a table of them to $GITHUB_STEP_SUMMARY when that is set, and
// writes `flaky=true` to $GITHUB_OUTPUT when there is at least one (the workflow then keeps the job's spawn trace).
// A folder with no records prints nothing and exits 0. Only the files' own records are read; nothing is run.
const fs = require('node:fs');
const path = require('node:path');

const escData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function readRecords(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const n of names) { try { out.push({ name: n, ...JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) }); } catch { /* an unreadable record is skipped, not fatal */ } }
  return out;
}

// { annotations: [string], markdown: string } for a list of records.
function render(records) {
  const rows = [];
  const annotations = [];
  for (const r of records) {
    const shard = r.shard ? `${r.shard.index}/${r.shard.count}` : 'all';
    for (const f of r.flakes || []) {
      const first = (f.tests || [])[0] || { name: f.file, first_line: '' };
      rows.push(`| ${cell(shard)} | \`${cell(f.file)}\` | ${cell(first.name)} | ${cell(first.first_line)} | ${f.first_attempt_ms} / ${f.retry_ms} |`);
      annotations.push(`::warning file=${escProp(f.file)},title=${escProp('Flaky test (passed only on retry)')}::${escData(`${first.name}: ${first.first_line}`)}`);
    }
  }
  const markdown = rows.length
    ? ['### Flaky tests (failed once, passed when run again alone)', '', '| Shard | File | Test | First line of the failure | ms (first / retry) |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n')
    : '';
  return { annotations, markdown };
}

function main(argv, env = process.env) {
  const dir = argv[0];
  if (!dir) { console.error('usage: node scripts/flake-report.cjs <flake record folder>'); return 2; }
  const { annotations, markdown } = render(readRecords(dir));
  for (const a of annotations) console.log(a);
  if (markdown && env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + '\n');
  if (annotations.length && env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, 'flaky=true\n');
  return 0;
}

module.exports = { readRecords, render, main };
if (require.main === module) process.exit(main(process.argv.slice(2)));
