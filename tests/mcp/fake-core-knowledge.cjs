// fake-core-knowledge.cjs — the stand-in core of fake-core.cjs plus a run.get that answers the run's memory
// levers, for the adapter's notes and first-message-index listing gate. Used only through BELAY_FAKE_CORE.
//   BELAY_FAKE_LEVERS     JSON of the run row's memory_levers (absent: the row has none)
//   BELAY_FAKE_RUNGET     'fail' makes run.get reject; 'hang' makes it never answer
//   BELAY_FAKE_COUNT_FILE a line is appended here for every run.get, so a test can count the reads
// Its run.attach row carries the same levers, as the real one does.
'use strict';

const fs = require('node:fs');
const base = require('./fake-core.cjs');

async function openCore(opts) {
  const core = await base.openCore(opts);
  const attach = core.run.attach;
  core.run.attach = async (a) => {
    const got = await attach(a);
    return { ...got, run: { ...got.run, memory_levers: process.env.BELAY_FAKE_LEVERS || null } };
  };
  core.run.get = async () => {
    if (process.env.BELAY_FAKE_COUNT_FILE) fs.appendFileSync(process.env.BELAY_FAKE_COUNT_FILE, 'run.get\n');
    if (process.env.BELAY_FAKE_RUNGET === 'fail') throw Object.assign(new Error('fake run.get failure'), { code: 'E_INTERNAL' });
    if (process.env.BELAY_FAKE_RUNGET === 'hang') await new Promise(() => {});
    const levers = process.env.BELAY_FAKE_LEVERS || null;
    return { run: { id: opts.caller.run_id, epoch: 1, memory_levers: levers }, epochs: [] };
  };
  return core;
}

module.exports = { openCore, createRunManager: base.createRunManager, CoreError: base.CoreError };
