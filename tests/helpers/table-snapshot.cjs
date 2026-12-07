'use strict';
// table-snapshot.cjs — every row of the five orchestration tables as one string, read from an in-process owner core's store. A test that
// says "this refusal wrote nothing" compares two of these.

const TABLES = ['run', 'worker', 'task', 'lease', 'checkpoint'];

function snapshot(core) {
  const store = core.owner.engine.store;
  return JSON.stringify(TABLES.map((t) => store.p(`SELECT * FROM ${t} ORDER BY seq`).all()), (k, v) => (typeof v === 'bigint' ? String(v) : v));
}

module.exports = { snapshot };
