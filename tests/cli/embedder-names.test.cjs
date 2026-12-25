'use strict';
require('../helpers/tmp.cjs');
process.env.BELAY_TEST_MODE = '1';
// embedder-names.test.cjs — `belay embedder` takes a model by its full id, its label or its short name; an unknown name says what was wrong.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveModelName } = require('../../src/core/model-names.cjs');
const { ONNX_RERANKER_TABLE } = require('../../src/core/onnx-rerankers.cjs');
const embedder = require('../../src/cli/cmd-embedder.cjs');

const GTE = 'Alibaba-NLP/gte-reranker-modernbert-base';
let root, env0;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-embnames-'));
  env0 = process.env.BELAY_MODEL_CACHE;
  process.env.BELAY_MODEL_CACHE = path.join(root, 'models');
  fs.mkdirSync(process.env.BELAY_MODEL_CACHE, { recursive: true });
});
after(() => {
  if (env0 === undefined) delete process.env.BELAY_MODEL_CACHE; else process.env.BELAY_MODEL_CACHE = env0;
  fs.rmSync(root, { recursive: true, force: true });
});
const ctx = (argv) => ({ argv, cwd: root.split(path.sep).join('/'), dataDir: `${root.split(path.sep).join('/')}/.belay`, dataDirGiven: false, json: true });

test('a model resolves by id, label, label word or id without owner, and an ambiguous or unknown name does not', () => {
  assert.deepStrictEqual(resolveModelName(GTE, ONNX_RERANKER_TABLE), { id: GTE });
  assert.deepStrictEqual(resolveModelName('gte-reranker-modernbert-base', ONNX_RERANKER_TABLE), { id: GTE });
  assert.deepStrictEqual(resolveModelName('GTE-Reranker-ModernBERT-Base int8', ONNX_RERANKER_TABLE), { id: GTE });
  assert.strictEqual(resolveModelName('reranker', ONNX_RERANKER_TABLE), null, 'a fragment is not a name');
  const two = { 'a/x': { label: 'x q4' }, 'b/x': { label: 'x q8' } };
  assert.deepStrictEqual(resolveModelName('x', two), { ambiguous: ['a/x', 'b/x'] });
  assert.deepStrictEqual(resolveModelName('a/x', two), { id: 'a/x' });
});

test('verify --reranker takes the short name', async () => {
  for (const name of ['gte-reranker-modernbert-base', 'gte-reranker-modernbert-base int8']) {
    const r = await embedder.run(ctx(['verify', '--reranker', name]));
    assert.ok(!(r.json.error && /unknown/.test(r.json.error)), `${name}: ${r.json.error}`);
    assert.match(JSON.stringify(r.json), /gte-reranker-modernbert-base/);
  }
  const bad = await embedder.run(ctx(['verify', '--reranker', 'nope']));
  assert.strictEqual(bad.code, 2);
  assert.match(bad.json.error, /unknown CPU reranker "nope"/);
});

test('with --gpu a fetch error says GPU model', async () => {
  const r = await embedder.run(ctx(['verify', '--gpu', '--model', 'nope']));
  assert.match(r.json.error, /unknown GPU model "nope"/);
});
