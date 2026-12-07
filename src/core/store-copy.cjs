'use strict';
// store-copy.cjs — how a read opens the throwaway copy of the store that copy-read.cjs made.
//
// The copy is only read and then deleted, so it is opened read-only: SQLite then recovers the copied -wal
// into the copy's -shm and never folds it into the copy, which a read-write open does on close (about 250 ms per 70 MB of
// log). The one thing a read-write open of a copy did that a read needs is the self-heal of an older store:
// ensureSchema adds the tables and columns this build selects. So the copy is read-only only when its stamp
// says this very build wrote it (same schema version, same written_by); a copy with an older stamp, another
// build's stamp or none is opened read-write as it always was. The live store is never opened here.

const { DatabaseSync } = require('node:sqlite');
const { Store } = require('./store.cjs');
const { SCHEMA_VERSION, checkSchema, metaGet, writtenBy } = require('./schema-stamp.cjs');

class ReadOnlyStore extends Store {
  _open() {
    this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      this.db.exec(`PRAGMA busy_timeout=${this.opts.busyTimeoutMs}; PRAGMA temp_store=MEMORY;`);
      checkSchema(this.db, this.dbPath); // refuses a newer store exactly as the read-write open does
    } catch (e) { try { this.db.close(); } catch { /* already closed */ } throw e; }
  }
  close() { // no checkpoint: a read-only handle has nothing to fold in
    this._stmts.clear();
    this.db.close();
  }
}

const stampIsCurrent = (db) => metaGet(db, 'schema_version') === String(SCHEMA_VERSION) && metaGet(db, 'written_by') === writtenBy();

// The Store for a read of the copy at `dbPath`: read-only when nothing needs healing, else read-write.
function openCopy(dbPath) {
  let ro = null;
  try { ro = new ReadOnlyStore(dbPath); } catch (e) { if (e && e.code === 'E_SCHEMA_NEWER') throw e; }
  if (ro) {
    let current = false;
    try { current = stampIsCurrent(ro.db); } catch { /* unreadable: the read-write open decides */ }
    if (current) return ro;
    try { ro.close(); } catch { /* already closed */ }
  }
  return new Store(dbPath);
}

module.exports = { openCopy, stampIsCurrent };
