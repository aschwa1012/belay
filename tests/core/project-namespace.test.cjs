'use strict';
// project-namespace.test.cjs — ADR 0041 §5: the "project" namespace alias. The name comes from the run row's project column and
// nothing else; with no project the literal "project" namespace is what it has always been. Verifying a run row copies nothing
// into the project, and a status change still reaches the copies an older run made.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const { Engine } = core('engine.cjs');

let dir, store, E;
const proj = callerFor('orchestrator', { run_id: 'r-proj' });         // project "acme"
const none = callerFor('orchestrator', { run_id: 'r-none' });         // no project at all
const call = (method, caller, args = {}) => E.handle(method, { caller, ...args });
const dbRow = id => store.p('SELECT * FROM memory_entries WHERE id = ?').get(id);
const vec = (x, y) => ({ embedding: [x, y], embedding_model: 'fake', embedding_revision: 'r', dim: 2 });
const count = () => store.p('SELECT COUNT(*) AS n FROM memory_entries').get().n;
let n = 0;
const fresh = (caller, extra = {}) => call('memory.store', caller, { text: `fact ${++n}`, ...(extra.embedding ? {} : { embed: false }), ...extra });

before(async () => {
  dir = sandbox();
  store = new Store(`${dir}/memory.db`, { stamp: true });
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  // notes off: these cases are the project index of a run without notes (with a project, notes now default on and list notes only)
  await call('run.attach', proj, { adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: false }) });
  await call('run.attach', none, { adapter_pid: process.pid });
});
after(() => { store.close(); cleanup(dir); });

test('with no project the literal "project" namespace is what it always was', async () => {
  const w = await fresh(none, { namespace: 'project' });
  assert.strictEqual(w.namespace, 'project');
  const l = await call('memory.list', none, { namespace: 'project' });
  assert.deepStrictEqual(l.rows.map(r => r.id), [w.id]);
  assert.deepStrictEqual(l.searched.namespaces, ['project']);
  const s = await call('memory.search', none, { query: 'fact', mode: 'keyword', namespace: 'project' });
  assert.deepStrictEqual(s.searched.namespaces, ['project']);
});

test('with a project the alias resolves to project/<name> on write, list and search, and is reported', async () => {
  const w = await fresh(proj, { namespace: 'project', text: 'the deploy script is scripts/ship.sh' });
  assert.strictEqual(w.namespace, 'project/acme');
  assert.strictEqual(dbRow(w.id).namespace, 'project/acme');
  const l = await call('memory.list', proj, { namespace: 'project' });
  assert.deepStrictEqual(l.rows.map(r => r.id), [w.id]);
  assert.deepStrictEqual(l.searched.namespaces, ['project/acme']);
  const s = await call('memory.search', proj, { query: 'deploy script', mode: 'keyword', namespaces: ['project', `run/${proj.run_id}`] });
  assert.deepStrictEqual(s.searched.namespaces, ['project/acme', 'run/r-proj']);
  assert.ok(s.results.some(r => r.id === w.id && r.namespace === 'project/acme'));
  // The literal namespace of a run with no project is a different place and holds none of this.
  const lit = await call('memory.list', none, { namespace: 'project' });
  assert.ok(!lit.rows.some(r => r.id === w.id));
});

test('a semantic search through the alias embeds once and reports the resolved namespace', async () => {
  const getEmbedder = async () => ({ embed: async () => vec(1, 0) });
  const E2 = new Engine({ dataDir: dir, store, getEmbedder, owner: null, establishedBy: 'test' });
  const w = await E2.handle('memory.store', { caller: proj, namespace: 'project', text: 'vector fact', ...vec(1, 0) });
  const s = await E2.handle('memory.search', { caller: proj, query: 'anything', namespace: 'project' });
  assert.deepStrictEqual(s.searched.namespaces, ['project/acme']);
  assert.strictEqual(s.results[0].id, w.id);
});

test('an explicit project namespace and other names pass through untouched', async () => {
  // The run manager (harness channel) writes where it is told; the orchestrator's own tool writes only its project's notes (ADR 0047 amendment of 2026-10-22).
  await assert.rejects(fresh(proj, { namespace: 'project/other' }), (e) => e.code === 'E_ROLE');
  const w = await fresh({ ...proj, channel: 'harness' }, { namespace: 'project/other' });
  assert.strictEqual(w.namespace, 'project/other');
  const d = await fresh(proj);
  assert.strictEqual(d.namespace, 'run/r-proj');
});

test('the project name is never derived from the cwd or the call', async () => {
  // A caller that says what its project is changes nothing; only the run row names it.
  const w = await fresh(none, { namespace: 'project', project: 'acme' }).then(r => r, e => e);
  assert.notStrictEqual(w.namespace, 'project/acme');
  // A caller with no run at all keeps the literal.
  const { resolveNamespace } = core('methods-memory.cjs');
  assert.strictEqual(resolveNamespace(E, { role: 'operator', pid: process.pid }, 'project'), 'project');
  assert.strictEqual(resolveNamespace(E, proj, 'project'), 'project/acme');
  // The source of the alias is the run row, not the process: methods-memory reads the column and no path.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'src', 'core', 'methods-memory.cjs'), 'utf8');
  assert.ok(!/process\.cwd\(|path\.basename\(|execSync|spawnSync/.test(src));
});

test('verifying a run row copies nothing into the project', async () => {
  const src = await fresh(proj, { text: 'run-scoped finding about retries' });
  const before = count();
  const out = await call('memory.setStatus', proj, { id: src.id, status: 'verified', receipt: 'commit:abc1234' });
  assert.strictEqual(out.status, 'verified');
  assert.strictEqual(out.project_copy, undefined);
  assert.strictEqual(count(), before);
});

test('a source refuted after an older run copied it refutes the copy too: the project index drops it', async () => {
  const src = await fresh(proj, { text: 'the cache is safe to share', type: 'fact' });
  // The copy an older run made: a row in the project with copy-of provenance, verified with the source's receipt.
  const copy = store.store({ namespace: 'project/acme', worker_id: 'orchestrator', written_by: 'orchestrator', type: 'fact', text: 'the cache is safe to share', provenance: `copy-of:${src.id}`, run_id: 'r-proj' });
  store.setStatus(copy.id, { status: 'verified', receipt: 'test:looked fine', by: 'orchestrator', at: Date.now() });
  const inIndex = async () => (await call('memory.index', proj, { namespaces: ['project/acme'] })).row_ids.includes(copy.id);
  assert.ok(await inIndex(), 'the verified copy is in the project index');
  const r = await call('memory.setStatus', proj, { id: src.id, status: 'refuted', receipt: 'test:race found' });
  assert.deepStrictEqual(r.copies, [{ ok: true, id: copy.id, namespace: 'project/acme', status: 'refuted', source_id: src.id }]);
  assert.strictEqual(dbRow(copy.id).status_receipt, 'test:race found');
  assert.strictEqual(await inIndex(), false, 'a refuted copy is never injected into a later run');
});

test('methods-memory exports the shared embedding phase and holds no read methods', () => {
  const m = core('methods-memory.cjs');
  assert.strictEqual(typeof m.withEmbedding, 'function');
  assert.strictEqual(typeof m.notifyEmbedderFailure, 'function');
  for (const dead of ['get', 'search', 'list']) assert.strictEqual(m[dead], undefined, dead);
});
