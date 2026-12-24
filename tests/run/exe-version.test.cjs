'use strict';
require('../helpers/tmp.cjs');
// exe-version.test.cjs - the version read from an executable's version resource, and what `belay doctor` says about it.
// The executables are made up here: headers, one section and one version resource, so no install is needed.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeVersion } = require('../../src/run/exe-version.cjs');
const { MIN_CLAUDE_CODE_VERSION: FLOOR } = require('../../src/run/ready.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs');

function madeUpExe(version, product) {
  const [a, b, c] = version.split('.').map(Number);
  const b32 = (...n) => { const x = Buffer.alloc(n.length * 4); n.forEach((v, i) => x.writeUInt32LE(v >>> 0, i * 4)); return x; };
  const info = Buffer.concat([b32(0xfeef04bd, 0x10000, (a << 16) | b, c << 16), Buffer.from(`ProductName\0\0${product}\0`, 'utf16le')]);
  const DIR = 0x80000000; const ADDRESS = 0x1000; const AT = 0x200;
  const level = (id, offset) => b32(0, 0, 0, 1 << 16, id, offset); // a directory with one numbered entry
  const resources = Buffer.concat([level(16, DIR + 24), level(1, DIR + 48), level(1033, 72), b32(ADDRESS + 88, info.length, 0, 0), info]);
  const head = Buffer.alloc(AT);
  head.write('MZ', 0, 'latin1'); head.writeUInt32LE(0x40, 0x3c);
  head.write('PE\0\0', 0x40, 'latin1'); head.writeUInt16LE(1, 0x46); head.writeUInt16LE(240, 0x54); // one section, optional header size
  head.writeUInt16LE(0x20b, 0x58); head.writeUInt32LE(ADDRESS, 0x58 + 112 + 16); // PE32+, the resource directory's address
  b32(resources.length, ADDRESS, resources.length, AT).copy(head, 0x58 + 240 + 8);
  return Buffer.concat([head, resources]);
}

test('doctor reads the version of claude.exe from the file: too old is not ready to run, unreadable claims nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-exe-version-')).split(path.sep).join('/');
  const saved = process.env.BELAY_CLAUDE_EXE;
  const write = (name, bytes) => { fs.writeFileSync(`${dir}/${name}`, bytes); return `${dir}/${name}`; };
  const doctor = async (exe) => {
    process.env.BELAY_CLAUDE_EXE = exe;
    const r = await require('../../src/cli/cmd-doctor.cjs').run({ argv: [], cwd: dir, dataDir: `${dir}/.belay`, dataDirGiven: false, json: true });
    return { row: r.json.checks.find((c) => c.check === 'claude-binary'), blocking: r.json.blocking || [] };
  };
  try {
    write('belay.config.json', '{}');
    const old = await doctor(write('old.exe', madeUpExe('2.1.268', 'Claude Code')));
    assert.strictEqual(old.row.verdict, 'error');
    assert.ok(old.row.evidence.includes('2.1.268') && old.row.evidence.includes(FLOOR), old.row.evidence);
    assert.match(old.row.evidence, /update Claude Code/);
    assert.ok(old.blocking.includes('claude-binary'));

    const current = await doctor(write('current.exe', madeUpExe(FLOOR, 'Claude Code')));
    assert.deepStrictEqual([current.row.verdict, current.row.version], ['ok', FLOOR]);

    // Another program's version is not Claude Code's; a script, a cut-off file and a missing one have none.
    const others = [write('node.exe', madeUpExe('1.2.3', 'Node.js')), FAKE, write('cut.exe', madeUpExe(FLOOR, 'Claude Code').subarray(0, 0x210)), `${dir}/none.exe`];
    for (const f of others) assert.strictEqual(claudeVersion(f), null, f);
    const unread = await doctor(others[0]);
    assert.deepStrictEqual([unread.row.verdict, unread.row.version], ['ok', null]);
    assert.match(unread.row.evidence, /does not establish/);
  } finally {
    if (saved === undefined) delete process.env.BELAY_CLAUDE_EXE; else process.env.BELAY_CLAUDE_EXE = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
