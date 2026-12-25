'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// memory-export-import.test.cjs — `belay memory export` and `belay memory import` (ADR 0043 section 3).
//
// Most cases run the command module in process against a fake core (the `ctx.openCore` seam that
// tests/cli/memory.test.cjs's production code honours under BELAY_TEST_MODE), so a case controls exactly
// what memory.store answers and what it was asked. The fake store does what ADR 0040 says memory.store
// does for an import: it redacts secrets, keeps title/type/body/tags, stamps source and provenance, never
// takes a status from the caller, and converges on (namespace, text).
//
// Cases marked REAL run the real core. Their assertions that depend on the write path of ADR 0040
// (title, body, source and redaction stored) hold only once memory.store has it, so they run when the
// store's source mentions redaction and are reported as skipped until then.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const memory = require('../../src/cli/cmd-memory.cjs');
const R = require('../../src/cli/memory-render.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { SCHEMA_VERSION } = require('../../src/core/schema-stamp.cjs');
const { ROOT, CLI, sandbox, cleanup, listRecursive } = require('./stop-helpers.cjs');

const REAL_WRITE_PATH = /redact/i.test(fs.readFileSync(`${ROOT}/src/core/methods-memory.cjs`, 'utf8'));
const vec = (seed) => Array.from({ length: 384 }, (_, i) => (((i + seed) % 7) + 1) / 10);
const SECRET = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('-'); // assembled, so the public-export scan does not read it as a leak

// ---- the fake core -----------------------------------------------------------------------------------------

function fakeCore(seedRows = []) {
  const rows = new Map(seedRows.map(r => [r.id, { status: 'unverified', ...r }]));
  const calls = { store: [], list: [], shutdown: 0, closed: 0 };
  let n = 0;
  const core = {
    rows, calls,
    run: { list: async () => ({ runs: [{ id: 'r1', alive: false }] }) },
    memory: {
      store: async (a) => {
        calls.store.push(a);
        if (a.text.includes('EXPLODE')) { const e = new Error('the embedder fell over'); e.code = 'E_TIMEOUT'; throw e; }
        const text = a.text.split(SECRET).join('[REDACTED:anthropic_key]');
        const dup = [...rows.values()].find(r => r.namespace === a.namespace && r.text === text);
        if (dup) { Object.assign(dup, { type: a.type || dup.type, tags: a.tags || dup.tags, provenance: a.provenance }); return { id: dup.id, action: 'updated', namespace: a.namespace }; }
        const id = `m-${(n += 1)}`;
        rows.set(id, { id, namespace: a.namespace, text, type: a.type || 'fact', title: a.title || null, body: a.body || null, tags: a.tags || null,
          status: 'unverified', source: a.source, provenance: a.provenance, has_embedding: !a.embed === false, created_at: 1000 + n });
        return { id, action: 'inserted', namespace: a.namespace };
      },
      list: async (a) => {
        calls.list.push(a);
        const ns = a.namespaces || [a.namespace];
        const since = a.filter && a.filter.since_ms;
        const all = [...rows.values()].filter(r => ns.includes(r.namespace) && (since === undefined || r.created_at >= since))
          .sort((x, y) => x.created_at - y.created_at);
        const page = all.slice(a.offset || 0, (a.offset || 0) + Math.min(a.limit || 50, 500));
        return { rows: page.map(r => ({ id: r.id, namespace: r.namespace, status: r.status, supersedes: r.supersedes || null, ttl_at: r.ttl_at ?? null })), total: all.length };
      },
      get_many: async ({ ids }) => {
        if (ids.length > 50) throw new Error('get_many takes at most 50 ids');
        return { rows: ids.map(id => (rows.has(id) ? { ...rows.get(id), found: true } : { id, found: false })), found: 0, missing: [] };
      },
    },
    isOwner: () => true,
    shutdownOwner: async () => { calls.shutdown += 1; },
    close: async () => { calls.closed += 1; },
  };
  return core;
}

async function run(dir, argv, core) {
  let opened = 0;
  const ctx = { argv, cwd: dir, dataDir: `${dir}/.belay`, dataDirGiven: true, json: false, openCore: async () => { opened += 1; return core; } };
  const r = await memory.run(ctx);
  return { ...r, opened };
}

const seed = () => [
  { id: 'a1', namespace: 'run/r1', type: 'finding', title: 'TZ is read at load', text: 'src/dates.cjs reads TZ at module load', tags: ['tz'], body: { file: 'src/dates.cjs' }, status: 'verified', status_receipt: 'test:x', created_at: 10 },
  { id: 'a2', namespace: 'run/r1', type: 'decision', title: null, text: 'use stable() for output', tags: null, body: null, created_at: 20 },
  { id: 'a3', namespace: 'run/r1', type: 'fact', title: 'third', text: 'third row text', tags: ['x', 'y'], body: null, created_at: 30 },
];

const lines = text => text.split('\n').filter(Boolean).map(l => JSON.parse(l));

// ---- export ------------------------------------------------------------------------------------------------

test('export: a header line, then the full rows oldest first, no vectors; the same rows give the same bytes', async () => {
  const dir = sandbox();
  try {
    const core = fakeCore(seed().map(r => ({ ...r, has_embedding: true })));
    const a = await run(dir, ['export', '--namespace', 'run/r1'], core);
    assert.strictEqual(a.code, 0);
    const [header, ...rows] = lines(a.text);
    assert.deepStrictEqual(header, { export: 1, written_by: 'operator', schema_version: SCHEMA_VERSION, rows: 'live', count: 3 });
    assert.deepStrictEqual(rows.map(r => r.id), ['a1', 'a2', 'a3']);
    assert.strictEqual(rows[0].text, 'src/dates.cjs reads TZ at module load');
    assert.deepStrictEqual(rows[0].body, { file: 'src/dates.cjs' });
    for (const r of rows) { assert.ok(!('has_embedding' in r) && !('embedding' in r) && !('found' in r), 'no vector and no read-side fields'); }
    const b = await run(dir, ['export', '--namespace', 'run/r1'], core);
    assert.strictEqual(b.text, a.text, 'no clock in the output');
    assert.deepStrictEqual(a.json.header, header);
    assert.strictEqual(a.json.rows.length, 3);
  } finally { cleanup(dir); }
});

test('export: --since filters by created_at, --out writes the file and a receipt, and an existing file is never overwritten', async () => {
  const dir = sandbox();
  try {
    const core = fakeCore(seed());
    const r = await run(dir, ['export', '--namespace', 'run/r1', '--since', '20', '--out', 'seed.jsonl'], core);
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual(core.calls.list[0].filter, { since_ms: 20 });
    const file = fs.readFileSync(`${dir}/seed.jsonl`);
    assert.deepStrictEqual(lines(file.toString()).map(x => x.id || x.count), [2, 'a2', 'a3']);
    assert.strictEqual(r.json.sha256, crypto.createHash('sha256').update(file).digest('hex'));
    assert.strictEqual(r.json.bytes, file.length);
    assert.match(r.text, /exported 2 rows to .*seed\.jsonl/);
    const again = await run(dir, ['export', '--namespace', 'run/r1', '--out', 'seed.jsonl'], core);
    assert.strictEqual(again.code, 1);
    assert.match(again.text, /exists; export never overwrites/);
    assert.deepStrictEqual(fs.readFileSync(`${dir}/seed.jsonl`), file, 'the first file is untouched');
  } finally { cleanup(dir); }
});

test('export: with no --namespace a run with notes exports its whole project namespace; the receipt says where it looked, the exported lines do not', async () => {
  const dir = sandbox();
  try {
    const core = fakeCore([
      { id: 'n1', namespace: 'project/acme', type: 'note', text: 'a note', created_at: 1 },
      { id: 'd1', namespace: 'project/acme', type: 'decision', text: 'a decision', created_at: 2 },
      { id: 'r1', namespace: 'run/run-p', type: 'fact', text: 'a run record', created_at: 3 },
    ]);
    core.run.list = async () => ({ runs: [{ id: 'run-p', alive: false, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: true }) }] });
    const out = await run(dir, ['export'], core);
    assert.deepStrictEqual(lines(out.text).map(x => x.id || x.count), [2, 'n1', 'd1'], 'every line of the output is a row or the header');
    assert.strictEqual(out.json.scope, 'project');
    const file = await run(dir, ['export', '--out', 'notes.jsonl'], core);
    assert.match(file.text, /exported project\/acme \(/);
    assert.strictEqual(fs.readFileSync(`${dir}/notes.jsonl`, 'utf8'), out.text);
  } finally { cleanup(dir); }
});

test('export: more rows than one list page and one get_many chunk are all exported once', async () => {
  const dir = sandbox();
  try {
    const many = Array.from({ length: 1203 }, (_, i) => ({ id: `r${String(i).padStart(4, '0')}`, namespace: 'project/p', type: 'fact', text: `row ${i}`, created_at: i }));
    const core = fakeCore(many);
    const r = await run(dir, ['export', '--namespace', 'project/p'], core);
    assert.strictEqual(r.code, 0);
    const [header, ...rows] = lines(r.text);
    assert.strictEqual(header.count, 1203);
    assert.deepStrictEqual(rows.map(x => x.id), many.map(x => x.id));
    assert.strictEqual(core.calls.list.length, 3, 'three pages of at most 500');
  } finally { cleanup(dir); }
});

// ---- import ------------------------------------------------------------------------------------------------

test('import: round trip. An export imports into another store with the namespace map applied, title/body/tags kept, type imported (the file\'s type in body.imported_type), source import, provenance from the file hash and the original id, status not imported', async () => {
  const dir = sandbox();
  try {
    await run(dir, ['export', '--namespace', 'run/r1', '--out', 'x.jsonl'], fakeCore(seed()));
    const sha12 = crypto.createHash('sha256').update(fs.readFileSync(`${dir}/x.jsonl`)).digest('hex').slice(0, 12);
    const target = fakeCore();
    const r = await run(dir, ['import', 'x.jsonl', '--namespace-map', 'run/r1=project/tally'], target);
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual([r.json.inserted, r.json.updated, r.json.refused], [3, 0, []]);
    assert.strictEqual(r.json.status_ignored, 1, 'the verified row carried a status that was not imported');
    assert.match(r.text, /inserted: 3  updated: 0  refused: 0  status ignored on 1 row/);
    const stored = [...target.rows.values()];
    assert.deepStrictEqual(stored.map(x => x.namespace), ['project/tally', 'project/tally', 'project/tally']);
    const a1 = stored[0];
    assert.deepStrictEqual([a1.type, a1.title, a1.tags, a1.body], ['imported', 'TZ is read at load', ['tz'], { file: 'src/dates.cjs', imported_type: 'finding' }]);
    assert.strictEqual(a1.source, 'import');
    assert.ok(stored.every(x => x.type === 'imported'), 'no line of a file arrives as a decision or a summary');
    assert.strictEqual(a1.provenance, `import:${sha12}:a1`);
    assert.ok(stored.every(x => x.status === 'unverified'), 'a verified row arrives unverified');
    assert.ok(target.calls.store.every(a => !('status' in a) && !('id' in a) && !('created_at' in a)), 'no status, id or time is passed to memory.store');
    assert.strictEqual(r.json.rows.length, 3);
    assert.deepStrictEqual(r.json.rows.map(x => x.action), ['inserted', 'inserted', 'inserted']);
    assert.strictEqual(target.calls.shutdown, 1, 'the owner this command elected is shut down');
    assert.strictEqual(target.calls.closed, 1);

    const again = await run(dir, ['import', 'x.jsonl', '--namespace-map', 'run/r1=project/tally'], target);
    assert.deepStrictEqual([again.json.inserted, again.json.updated], [0, 3], 'importing twice converges on the same rows');
    assert.strictEqual(target.rows.size, 3);
  } finally { cleanup(dir); }
});

test('import: redaction is the core\'s, applied to what the file holds (the store sees the raw line; the fake redacts as ADR 0040 says; REAL variant below)', async () => {
  const dir = sandbox();
  try {
    fs.writeFileSync(`${dir}/s.jsonl`, `${JSON.stringify({ namespace: 'project/t', type: 'finding', text: `calls need key ${SECRET} to work` })}\n`);
    const target = fakeCore();
    const r = await run(dir, ['import', 's.jsonl', '--namespace', 'project/t'], target);
    assert.strictEqual(r.code, 0, r.text);
    assert.ok(target.calls.store[0].text.includes(SECRET), 'the CLI hands the text to memory.store unchanged: redaction is not done twice or skipped here');
    const row = [...target.rows.values()][0];
    assert.ok(!row.text.includes(SECRET));
    assert.match(row.text, /\[REDACTED:anthropic_key\]/);
  } finally { cleanup(dir); }
});

test('import: tags are scrubbed by the CLI, since the store keeps tags as given; a tag that held a secret is dropped', async () => {
  const dir = sandbox();
  try {
    const rows = [
      { namespace: 'project/t', text: 'row one', tags: ['tz', `key:${SECRET}`, 'dates'] },
      { namespace: 'project/t', text: 'row two', tags: [SECRET] },
    ];
    fs.writeFileSync(`${dir}/s.jsonl`, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    const target = fakeCore();
    const r = await run(dir, ['import', 's.jsonl', '--namespace', 'project/t'], target);
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual(target.calls.store[0].tags, ['tz', 'dates']);
    assert.ok(!('tags' in target.calls.store[1]), 'no tags left: none are sent');
    assert.ok(!JSON.stringify(target.calls.store).includes(SECRET));
  } finally { cleanup(dir); }
});

test('import: a header-less seed file, --namespace as the default, --no-embed, and rows the file cannot make are listed by line', async () => {
  const dir = sandbox();
  try {
    const file = [
      JSON.stringify({ type: 'finding', title: 'one', text: 'first seed' }), // no namespace: the default
      '{ not json',
      JSON.stringify({ namespace: 'project/t', type: 'fact' }), // no text
      '',
      JSON.stringify({ namespace: 'project/t', text: 'EXPLODE in the store' }),
      JSON.stringify({ namespace: 'project/t', text: 'x', tags: 'not-an-array' }),
      JSON.stringify({ namespace: 'project/t', text: 'y', body: [1] }),
      JSON.stringify([1, 2]),
      JSON.stringify({ text: 'z', status: 'verified' }), // default ns, status ignored
    ].join('\n');
    fs.writeFileSync(`${dir}/seed.jsonl`, file);
    const target = fakeCore();
    const r = await run(dir, ['import', 'seed.jsonl', '--namespace', 'project/default', '--namespace-map', 'project/t=project/t', '--no-embed'], target);
    assert.strictEqual(r.code, 1, 'a refused line makes the exit non-zero');
    assert.deepStrictEqual([r.json.inserted, r.json.updated], [2, 0]);
    assert.deepStrictEqual(r.json.refused.map(x => [x.line, x.code]), [[2, 'E_PARSE'], [3, 'E_ARGS'], [5, 'E_TIMEOUT'], [6, 'E_ARGS'], [7, 'E_ARGS'], [8, 'E_ARGS']]);
    assert.match(r.json.refused[1].message, /text must be a non-empty string/);
    assert.match(r.text, /refused line 5: E_TIMEOUT \(the embedder fell over\)/);
    assert.deepStrictEqual([...target.rows.values()].map(x => x.namespace), ['project/default', 'project/default']);
    assert.ok(target.calls.store.filter(a => a.text !== 'EXPLODE in the store').every(a => a.embed === false), '--no-embed passes embed: false');
    assert.strictEqual(r.json.status_ignored, 1);
  } finally { cleanup(dir); }
});

test('import: without --no-embed the store is asked to embed (no embed argument at all)', async () => {
  const dir = sandbox();
  try {
    fs.writeFileSync(`${dir}/e.jsonl`, `${JSON.stringify({ namespace: 'project/t', text: 'embed me' })}\n`);
    const target = fakeCore();
    await run(dir, ['import', 'e.jsonl', '--namespace', 'project/t'], target);
    assert.ok(!('embed' in target.calls.store[0]));
  } finally { cleanup(dir); }
});

test('import: a missing file, an empty file, an unsupported header and a newer schema fail before any store is opened', async () => {
  const dir = sandbox();
  try {
    const target = fakeCore();
    const cases = [
      [['import', 'nope.jsonl'], /cannot read .*nope\.jsonl: ENOENT/, null],
      [['import', 'empty.jsonl'], /holds no rows/, ''],
      [['import', 'only-header.jsonl'], /holds no rows/, `${JSON.stringify({ export: 1, written_by: 'operator', schema_version: 1, count: 0 })}\n`],
      [['import', 'v2.jsonl'], /unsupported export version 2/, `${JSON.stringify({ export: 2, schema_version: 1 })}\n${JSON.stringify({ text: 'a', namespace: 'n' })}\n`],
      [['import', 'new.jsonl'], new RegExp(`schema 9, newer than this build's ${SCHEMA_VERSION};`), `${JSON.stringify({ export: 1, schema_version: 9 })}\n${JSON.stringify({ text: 'a', namespace: 'n' })}\n`],
    ];
    for (const [argv, re, content] of cases) {
      if (content !== null) fs.writeFileSync(`${dir}/${argv[1]}`, content);
      const r = await run(dir, argv, target);
      assert.strictEqual(r.code, 1, argv.join(' '));
      assert.match(r.text, re);
      assert.strictEqual(r.opened, 0, `${argv[1]}: no core was opened`);
    }
    assert.strictEqual(target.calls.store.length, 0);
  } finally { cleanup(dir); }
});

test('import and export: usage errors exit 2 and open nothing', async () => {
  const dir = sandbox();
  try {
    const target = fakeCore();
    for (const argv of [
      ['import'], ['import', 'a', 'b'], ['import', 'a', '--namespace-map', 'nope'], ['import', 'a', '--namespace-map', '=x'], ['import', 'a', '--namespace-map', 'x='],
      ['import', 'a', '--namespace-map', 'x=y', '--namespace-map', 'x=z'], ['import', 'a', '--namespace', 'p', '--namespace', 'q'], ['import', 'a', '--out', 'b'],
      ['export', '--no-embed'], ['export', '--namespace-map', 'a=b'], ['export', '--since', 'yesterday'], ['export', '--out'], ['export', 'a', 'b'],
    ]) {
      const r = await run(dir, argv, target);
      assert.strictEqual(r.code, 2, argv.join(' '));
      assert.strictEqual(r.opened, 0);
    }
  } finally { cleanup(dir); }
});

test('mapNamespace: an exact match, else the longest mapped prefix, else the row\'s own', () => {
  const m = new Map([['run/r1', 'project/tally'], ['run', 'old'], ['seed', 'project/seed'], ['seed/deep', 'x']]);
  assert.strictEqual(R.mapNamespace('run/r1', m), 'project/tally');
  assert.strictEqual(R.mapNamespace('run/r2', m), 'old/r2');
  assert.strictEqual(R.mapNamespace('seed/a/b', m), 'project/seed/a/b');
  assert.strictEqual(R.mapNamespace('seed/deep/z', m), 'x/z');
  assert.strictEqual(R.mapNamespace('seeded', m), 'seeded', 'a prefix must end at a slash');
  assert.strictEqual(R.mapNamespace('project/other', m), 'project/other');
});

// ---- the real core -----------------------------------------------------------------------------------------

async function plantReal(dataDir) {
  const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-x', pid: process.pid } });
  const ids = [];
  try {
    await core.run.attach({ adapter_pid: process.pid });
    for (const [i, text] of ['first finding about dates', 'second finding about money', 'third, with a tag'].entries()) {
      const s = await core.memory.store({ namespace: 'run/run-x', text, type: i === 1 ? 'decision' : 'finding', tags: i === 2 ? ['t'] : undefined, embedding: vec(i), embedding_model: 'fixture', dim: 384 });
      ids.push(s.id);
    }
  } finally { await core.shutdownOwner(); await core.close(); }
  return ids;
}

// The real core answers import's stores with a supplied vector, so no model is needed. Everything else the
// command sends reaches the real memory.store.
function realWithVectors(dataDir) {
  return async (opts) => {
    const core = await openCore(opts);
    const store = core.memory.store.bind(core.memory);
    let n = 0;
    core.memory.store = (a) => store({ ...a, embedding: vec((n += 1) + 10), embedding_model: 'fixture', dim: 384 });
    return core;
  };
}

test('REAL export: a dead store is read from its copy, creating nothing, and the rows come out whole without vectors', async () => {
  const dir = sandbox();
  const dataDir = `${dir}/.belay`;
  try {
    const ids = await plantReal(dataDir);
    const before = listRecursive(dataDir);
    const r = spawnSync(process.execPath, [CLI, 'memory', 'export', 'run-x', '--data', dataDir], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `${r.stdout} / ${r.stderr}`);
    assert.deepStrictEqual(listRecursive(dataDir), before, 'reading never writes');
    const [header, ...rows] = lines(r.stdout);
    assert.strictEqual(header.count, 3);
    assert.deepStrictEqual(rows.map(x => x.id).sort(), [...ids].sort());
    // Oldest first means by created_at, ties by id: rows stored in one millisecond (a fast host) come out in id
    // order, not the order they were stored, so the order is checked by created_at and the rows by their text.
    for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i - 1].created_at <= rows[i].created_at, 'oldest first');
    const byText = Object.fromEntries(rows.map(x => [x.text, x.type]));
    assert.deepStrictEqual(byText, { 'first finding about dates': 'finding', 'second finding about money': 'decision', 'third, with a tag': 'finding' });
    for (const x of rows) assert.ok(!('embedding' in x) && !('has_embedding' in x));
  } finally { cleanup(dir); }
});

test('REAL export of a project says how many records of the run it leaves out: on stderr beside clean lines, in the receipt and in the JSON', async () => {
  const dir = sandbox();
  const dataDir = `${dir}/.belay`;
  try {
    const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-p', pid: process.pid } });
    try {
      await core.run.attach({ adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: true }) });
      await core.memory.store({ namespace: 'run/run-p', text: 'decision: keep the old port', type: 'decision', embed: false });
    } finally { await core.shutdownOwner(); await core.close(); }
    const cli = (...a) => spawnSync(process.execPath, [CLI, 'memory', 'export', ...a, '--data', dataDir], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
    const said = /1 record of run run-p .*belay memory export --namespace run\/run-p/;
    const plain = cli();
    assert.strictEqual(lines(plain.stdout).length, 1, 'only the header: the project has no rows');
    assert.match(plain.stderr, said);
    assert.match(cli('--out', `${dir}/x.jsonl`).stdout, said);
    assert.strictEqual(JSON.parse(cli('--json').stdout).run_records_left_out, 1);
    assert.strictEqual(cli('--namespace', 'run/run-p').stderr, '');
  } finally { cleanup(dir); }
});

test('REAL import: an exported file round trips into another data dir through the real memory.store', async () => {
  const dir = sandbox();
  try {
    await plantReal(`${dir}/a/.belay`);
    const out = spawnSync(process.execPath, [CLI, 'memory', 'export', 'run-x', '--out', `${dir}/x.jsonl`, '--data', `${dir}/a/.belay`], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(out.status, 0, out.stderr);
    const target = `${dir}/b/.belay`;
    const ctx = { argv: ['import', `${dir}/x.jsonl`, '--namespace-map', 'run/run-x=project/tally'], cwd: dir, dataDir: target, dataDirGiven: true, json: false, openCore: realWithVectors(target) };
    const r = await memory.run(ctx);
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual([r.json.inserted, r.json.updated, r.json.refused.length], [3, 0, 0]);

    const core = await openCore({ dataDir: target, caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
    try {
      const { rows } = await core.memory.list({ namespace: 'project/tally', limit: 10 });
      assert.strictEqual(rows.length, 3);
      const got = await core.memory.get_many({ ids: rows.map(x => x.id) });
      const byText = Object.fromEntries(got.rows.map(x => [x.text, x]));
      assert.strictEqual(byText['second finding about money'].type, 'imported');
      assert.strictEqual(byText['second finding about money'].body.imported_type, 'decision');
      assert.ok(got.rows.every(x => x.source === 'import'));
      assert.deepStrictEqual(byText['third, with a tag'].tags, ['t']);
      assert.match(byText['first finding about dates'].provenance, /^import:[0-9a-f]{12}:/);
      assert.ok(got.rows.every(x => (x.status || 'unverified') === 'unverified'));
    } finally { await core.shutdownOwner(); await core.close(); }

    const again = await memory.run({ ...ctx, openCore: realWithVectors(target) });
    assert.deepStrictEqual([again.json.inserted, again.json.updated], [0, 3], 'a second import converges');
    const owner = fs.existsSync(`${target}/owner.lock`);
    assert.strictEqual(owner, false, 'no owner outlives the command');
  } finally { cleanup(dir); }
});

test('REAL import: the stored row carries source import, the title, the body and the redacted text (needs the ADR 0040 write path)', { skip: REAL_WRITE_PATH ? false : 'memory.store has no write path for title, body, source and redaction yet; re-run once it lands' }, async () => {
  const dir = sandbox();
  try {
    const target = `${dir}/.belay`;
    fs.writeFileSync(`${dir}/s.jsonl`, `${JSON.stringify({ namespace: 'project/t', type: 'finding', title: 'a title', body: { file: 'a.cjs' }, text: `needs ${SECRET} here`, status: 'verified' })}\n`);
    const r = await memory.run({ argv: ['import', `${dir}/s.jsonl`, '--namespace', 'project/t'], cwd: dir, dataDir: target, dataDirGiven: true, json: false, openCore: realWithVectors(target) });
    assert.strictEqual(r.code, 0, r.text);
    const core = await openCore({ dataDir: target, caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
    try {
      const row = (await core.memory.get_many({ ids: [r.json.rows[0].id] })).rows[0];
      assert.strictEqual(row.source, 'import');
      assert.strictEqual(row.type, 'imported');
      assert.strictEqual(row.title, 'a title');
      assert.deepStrictEqual(row.body, { file: 'a.cjs', imported_type: 'finding' });
      assert.ok(!row.text.includes(SECRET), 'the secret is not stored');
      assert.match(row.text, /\[REDACTED:/);
      assert.ok(row.redactions && Object.keys(row.redactions).length, 'the redaction is recorded on the row');
      assert.strictEqual(row.status, 'unverified');
    } finally { await core.shutdownOwner(); await core.close(); }
  } finally { cleanup(dir); }
});

// ---- live rows only (a dead row must not come back live through a file) ----------------------------------

const deadSeed = () => [
  { id: 'old', namespace: 'run/r1', type: 'decision', text: 'use port 80', created_at: 10 },
  { id: 'new', namespace: 'run/r1', type: 'decision', text: 'use port 8080', supersedes: 'old', created_at: 20 },
  { id: 'bad', namespace: 'run/r1', type: 'summary', text: 'a summary that was wrong', status: 'refuted', created_at: 30 },
  { id: 'gone', namespace: 'run/r1', type: 'fact', text: 'expired fact', ttl_at: 1, created_at: 40 },
  { id: 'ok', namespace: 'run/r1', type: 'fact', text: 'a live fact', created_at: 50 },
];

test('export: only live rows by default, the rest counted; --all keeps them; import skips the refuted and superseded', async () => {
  const dir = sandbox();
  try {
    const live = await run(dir, ['export', 'r1', '--out', 'live.jsonl'], fakeCore(deadSeed()));
    assert.strictEqual(live.code, 0, live.text);
    assert.deepStrictEqual(live.json.skipped, { refuted: 1, superseded: 1, expired: 1 });
    assert.match(live.text, /left out 3 rows that are not live: refuted 1, superseded 1, expired 1 \(--all exports them\)/);
    const [h1, ...r1] = lines(fs.readFileSync(`${dir}/live.jsonl`, 'utf8'));
    assert.strictEqual(h1.rows, 'live');
    assert.deepStrictEqual(r1.map(x => x.id), ['new', 'ok']);
    // A filter that leaves out the newer row still leaves out the row it superseded.
    const filtered = await run(dir, ['export', 'r1', '--since', '5'], fakeCore(deadSeed()));
    assert.deepStrictEqual(lines(filtered.text).slice(1).map(x => x.id), ['new', 'ok']);

    const all = await run(dir, ['export', 'r1', '--all', '--out', 'all.jsonl'], fakeCore(deadSeed()));
    assert.strictEqual(all.json.skipped, undefined);
    const [h2, ...r2] = lines(fs.readFileSync(`${dir}/all.jsonl`, 'utf8'));
    assert.strictEqual(h2.rows, 'all');
    assert.deepStrictEqual(r2.map(x => x.id), ['old', 'new', 'bad', 'gone', 'ok']);

    const target = fakeCore();
    const imp = await run(dir, ['import', 'all.jsonl', '--namespace-map', 'run/r1=project/r1'], target);
    assert.strictEqual(imp.code, 0, imp.text);
    assert.deepStrictEqual(imp.json.skipped, { refuted: 1, superseded: 1 });
    assert.match(imp.text, /skipped \(not live in the file\): refuted 1, superseded 1/);
    assert.deepStrictEqual(target.calls.store.map(a => a.text), ['use port 8080', 'expired fact', 'a live fact']);
  } finally { cleanup(dir); }
});

test('REAL export then import: superseded and refuted rows do not come back live, and an imported row is not lasting until verified', async () => {
  const dir = sandbox();
  const src = `${dir}/a/.belay`, dst = `${dir}/b/.belay`;
  const caller = { role: 'orchestrator', run_id: 'run-q', pid: process.pid };
  const lasting = async (dataDir) => {
    const c = await openCore({ dataDir, caller: { ...caller, role: 'operator' } });
    try {
      const ix = await c.memory.index({ namespaces: ['run/run-q'] });
      return { index: ix.row_ids.length };
    } finally { await c.close(); }
  };
  try {
    const c = await openCore({ dataDir: src, caller });
    try {
      const ns = 'run/run-q';
      const a = await c.memory.store({ namespace: ns, text: 'decision: use port 80', type: 'decision', embed: false });
      await c.memory.store({ namespace: ns, text: 'decision: use port 8080', type: 'decision', embed: false, supersedes: a.id });
      const r = await c.memory.store({ namespace: ns, text: 'summary that was wrong', type: 'summary', embed: false });
      await c.memory.setStatus({ id: r.id, status: 'refuted', receipt: 'test:it was wrong' });
    } finally { await c.shutdownOwner(); await c.close(); }
    assert.deepStrictEqual(await lasting(src), { index: 1 });
    for (const [file, extra] of [['live.jsonl', []], ['all.jsonl', ['--all']]]) {
      const out = spawnSync(process.execPath, [CLI, 'memory', 'export', '--namespace', 'run/run-q', '--out', `${dir}/${file}`, '--data', src, ...extra], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
      assert.strictEqual(out.status, 0, out.stderr);
    }
    assert.strictEqual(lines(fs.readFileSync(`${dir}/live.jsonl`, 'utf8')).length - 1, 1, 'only the live decision is exported');
    const imp = spawnSync(process.execPath, [CLI, 'memory', 'import', `${dir}/all.jsonl`, '--no-embed', '--namespace-map', 'run/run-q=run/run-q', '--data', dst, '--json'], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(imp.status, 0, `${imp.stdout} / ${imp.stderr}`);
    const got = JSON.parse(imp.stdout);
    assert.deepStrictEqual([got.inserted, got.skipped], [1, { refuted: 1, superseded: 1 }], 'only the one live row is written');
    assert.deepStrictEqual(await lasting(dst), { index: 0 }, 'an imported row is a claim until it is verified here');
    const v = spawnSync(process.execPath, [CLI, 'memory', 'verify', got.rows[0].id, '--status', 'verified', '--receipt', 'test:checked by hand', '--data', dst], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(v.status, 0, `${v.stdout} / ${v.stderr}`);
    assert.deepStrictEqual(await lasting(dst), { index: 1 }, 'verified, it is lasting, as the source row was');
  } finally { cleanup(dir); }
});

test('import text: rows written to a project/ namespace carry the note that a run with notes on does not show them to its agents; other namespaces and unchanged rows do not', () => {
  const R = require('../../src/cli/memory-render.cjs');
  const base = { file: 'f.jsonl', sha256: 'a'.repeat(64), lines: 1, inserted: 1, updated: 0, unchanged: 0, refused: [], skipped: {} };
  const text = (rows) => R.renderImportText({ ...base, rows });
  assert.match(text([{ line: 1, id: 'x', action: 'inserted', namespace: 'project/p' }]), /note: imported rows are not notes; in a run with notes on, a worker or the orchestrator cannot search or read/);
  assert.ok(!text([{ line: 1, id: 'x', action: 'inserted', namespace: 'run/r' }]).includes('note: imported rows'));
  assert.ok(!text([{ line: 1, id: 'x', action: 'unchanged', namespace: 'project/p' }]).includes('note: imported rows'));
});
