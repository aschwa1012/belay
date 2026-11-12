'use strict';
// store-copy.cjs — a test's copy of a LIVE store (the database and its -wal and -shm), taken the way the product takes it (src/core/copy-read.cjs):
//   - through a plain Node open, never fs.copyFileSync: on Windows CopyFileW opens its source without write sharing, so a test that copied a store
//     while an owner held it could make the owner's next write fail "attempt to write a readonly database";
//   - each file retried a bounded number of times when the copy is refused busy (EBUSY, EPERM, EACCES): a live owner holds -shm as a memory mapping,
//     and a copy of it fails intermittently exactly when there is an owner worth reading around;
//   - a -shm still busy after the retries is left behind (SQLite rebuilds it from the -wal when the copy is opened); the database and the -wal are
//     raised, as the product raises them.
// So a helper built on this cannot fail where the product's own read would have succeeded.

const CR = require('../../src/core/copy-read.cjs');

// Copies `<src>`, `<src>-wal` and `<src>-shm` to `<dst>`, `<dst>-wal`, `<dst>-shm`. Returns whether the database file itself was copied.
function copyStore(src, dst) {
  let present = false;
  for (const suffix of CR.SUFFIXES) {
    const copied = CR.copyWithRetry(src + suffix, dst + suffix, suffix === '-shm');
    if (copied && suffix === '') present = true;
  }
  return present;
}

module.exports = { copyStore };
