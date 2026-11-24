'use strict';
require('../helpers/tmp.cjs'); // the suite's temp isolation, first: a bare `node --test` of this file keeps its temp dirs out of the real temp dir
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// Every source file under src/mod must parse: a change there cannot merge unparsed. The checker and its limits are in parse-check.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkSource, walk } = require('./parse-check.cjs');

const ROOT = path.join(__dirname, '..', '..');
const MOD = path.join(ROOT, 'src', 'mod');
const FIX = path.join(ROOT, 'tests', 'fixtures');
const read = (p) => fs.readFileSync(p, 'utf8');
const fixture = (name) => { const f = path.join(FIX, name); return checkSource(f, read(f)); };

test('every file under src/mod parses', () => {
  const files = walk(MOD);
  const exts = new Set(files.map((f) => path.extname(f)));
  for (const e of ['.ts', '.tsx', '.mjs', '.json']) assert.ok(exts.has(e), `the walk of src/mod found no ${e} file`);
  const bad = [];
  for (const f of files) { const err = checkSource(f, read(f)); if (err) bad.push(path.relative(ROOT, f).split(path.sep).join('/') + ': ' + err.message); }
  assert.deepEqual(bad, [], 'files that do not parse:\n' + bad.join('\n'));
});

test('a .ts file that does not parse fails, naming the file and the position', () => {
  const err = fixture('mod-parse-bad.ts');
  assert.ok(err, 'must fail');
  assert.match(err.message, /^mod-parse-bad\.ts: .* at \d+:\d+/);
});

test('a .tsx file with a bad expression fails, on the right line', () => {
  const err = fixture('mod-parse-bad.tsx');
  assert.ok(err, 'must fail');
  assert.match(err.message, /^mod-parse-bad\.tsx: .* at 4:\d+/);
});

test('a .tsx file with a mismatched closing tag fails, naming the position', () => {
  const err = fixture('mod-parse-bad-unclosed.tsx');
  assert.ok(err, 'must fail');
  assert.match(err.message, /^mod-parse-bad-unclosed\.tsx: Expected a closing tag for 'Text', found 'Box' at 4:\d+/);
});

test('small .tsx and .json faults are caught', () => {
  for (const [name, src] of [['unclosed.tsx', 'const a = <div>\n'], ['str.tsx', 'const a = <div x="y>hi</div>\n'], ['brace.tsx', 'const a = <div>{1</div>\n'], ['tpl.tsx', 'const a = `x\n'], ['json.json', '{"a":}']]) {
    assert.ok(checkSource(name, src), name + ' must fail');
  }
});

test('a tricky valid .tsx passes', () => {
  const err = fixture('mod-parse-ok.tsx');
  assert.equal(err, null, err && err.message);
});

test('the walk is bounded', () => {
  assert.throws(() => walk(MOD, { maxEntries: 3 }), /passed 3 entries/);
});

test('an error at the end of the file is reported at the last line', () => {
  for (const [name, src] of [['eof.ts', 'export function f() {\n  return 1\n'], ['eof.tsx', 'const a = <div>{() => {\n  return 1\n</div>']]) {
    const err = checkSource(name, src);
    assert.ok(err, name + ' must fail');
    assert.match(err.message, /at \d+:\d+/, name);
  }
});

test('the walk skips what Claude Code writes into a loaded plugin directory', () => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-walk-'));
  try {
    const put = (rel, body) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
    put('hooks/a.ts', 'export const a = 1\n');
    put('tsconfig.json', '{ // jsonc\n "a": 1, }\n');
    put('.claude-plugin/types/.gitignore', '*\n');
    put('.claude-plugin/types/x/y.d.ts', 'declare const q: number\n');
    put('.claude-plugin/types/tsconfig.json', '{ /* c */ }\n');
    const rel = walk(root).map((p) => path.relative(root, p).split(path.sep).join('/'));
    assert.deepEqual(rel, ['hooks/a.ts']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a valid generic arrow with a default parses in .tsx', () => {
  assert.equal(checkSource('g.tsx', 'const f = <T = string,>(x: T) => x\nconst g = <T = string>(x: T) => x\n'), null);
});
