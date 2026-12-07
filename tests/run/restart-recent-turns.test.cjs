'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
require('../helpers/tmp.cjs'); // every test process gets its own tmp dir and cleanup, however it is run
// restart-recent-turns.test.cjs — a replace restart carries the worker's last turns into resume.md: from the tail of its
// own stream file, bounded, and from the manager's own record of them when there is no stream file to read.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TR = require('../../src/run/turn-record.cjs');
const { restartFirstText } = require('../../src/run/restart.cjs');
const { DEFAULTS } = require('../../src/run/memory-levers.cjs');

const core = { continuity: { resumeDoc: async () => ({ text: '# resume\n' }), resumeLine: async () => ({ text: 'LINE' }) } };

test('a replace restart with no stream file to read still carries the last turns, from the worker\'s own record', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-recent-turns-'));
  try {
    const ctx = { core: {}, shutdownFlags: { closed: false }, memoryLevers: { ...DEFAULTS } };
    const w = { id: 'w1', taskId: 't1', dir, turns: 0, costUsd: 0, lastTurnUsage: null, streamPath: dir.split(path.sep).join('/') + '/stream.jsonl' };
    for (const text of ['first turn text', 'the last turn text']) {
      w.turns += 1; w.lastAssistantText = text;
      TR.queueMemory(w, { kind: 'turn_end', text }, ctx, 4000, null);
    }
    await restartFirstText(w, 'replace', { core });
    const md = fs.readFileSync(path.join(dir, 'resume.md'), 'utf8');
    assert.ok(md.includes('- [w1] the last turn text'));
    assert.ok(md.includes('- [w1] first turn text'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a restart in a new adapter process (no in-memory turns) reads the last turns from the tail of the stream file, bounded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-recent-turns-'));
  try {
    const streamPath = dir.split(path.sep).join('/') + '/stream.jsonl';
    const lines = [JSON.stringify({ type: 'system', subtype: 'init', pad: 'x'.repeat(300000) })];
    for (let i = 1; i <= 14; i += 1) lines.push(JSON.stringify({ type: 'result', result: `answer ${i} ${'y'.repeat(400)}` }));
    fs.writeFileSync(streamPath, lines.join('\n') + '\n');
    const w = { id: 'w1', taskId: 't1', dir, streamPath };
    await restartFirstText(w, 'replace', { core });
    const md = fs.readFileSync(path.join(dir, 'resume.md'), 'utf8');
    const got = md.split('\n').filter((l) => l.startsWith('- [w1] '));
    assert.ok(got.length >= 4 && got.length <= 10, 'the newest turns that fit the section cap');
    assert.ok(got[got.length - 1].startsWith('- [w1] answer 14 '), 'the newest turn is kept, oldest first');
    assert.ok(got.every((l) => l.length <= 160 + '- [w1] '.length), 'each clipped to 160 characters');
    assert.ok(Buffer.byteLength(md) - Buffer.byteLength('# resume\n') <= 1024, 'the section is within its own 1,024 byte cap, on top of the document');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
