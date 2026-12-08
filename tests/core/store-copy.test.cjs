'use strict';
require('../helpers/tmp.cjs');
// store-copy.test.cjs — a read opens the throwaway copy of the store read-only: rows that only the copied -wal holds are read, and the copy's
// database file is not rewritten (a read-write open folds the -wal into it on close). A copy stamped by another schema or build is still
// opened read-write, so the self-heal of an older store keeps working.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../../src/core/store.cjs');
const { withCopy } = require('../../src/core/copy-read.cjs');
const { openCopy } = require('../../src/core/store-copy.cjs');

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-store-copy-')).split('\\').join('/');
  return { dir, close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('a read of a copy returns rows only the -wal holds and leaves the copy database file as it was', async () => {
  const s = scratch();
  const writer = new Store(`${s.dir}/memory.db`, { stamp: true });
  try {
    writer.db.exec('PRAGMA wal_autocheckpoint=0');
    const put = writer.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
    for (let i = 0; i < 40; i++) put.run(`wal-only-${i}`, 'x'.repeat(4000)); // grows the file when checkpointed
    const seen = await withCopy(s.dir, async (copy) => {
      const store = openCopy(copy);
      let n, before, after;
      try {
        assert.ok(fs.statSync(`${copy}-wal`).size > 0, 'the copy carries a non-empty -wal');
        before = sha(copy);
        n = Number(store.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'wal-only-%'").get().n);
      } finally { store.close(); }
      after = sha(copy);
      return { n, same: before === after };
    });
    assert.equal(seen.n, 40, 'the rows that exist only in the log are read');
    assert.ok(seen.same, 'closing the copy did not checkpoint the log into it');
  } finally { writer.close(); s.close(); }
});

test('a copy stamped with an older schema is opened read-write and still heals', async () => {
  const s = scratch();
  const writer = new Store(`${s.dir}/memory.db`, { stamp: true });
  try {
    writer.db.exec("DROP TABLE check_flake; UPDATE meta SET value = '2' WHERE key = 'schema_version'");
    const count = await withCopy(s.dir, async (copy) => {
      const store = openCopy(copy);
      try { return Number(store.db.prepare('SELECT COUNT(*) AS n FROM check_flake').get().n); } finally { store.close(); }
    });
    assert.equal(count, 0, 'the table the older store lacked was made on the copy');
  } finally { writer.close(); s.close(); }
});
