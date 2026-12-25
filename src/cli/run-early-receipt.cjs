'use strict';
// run-early-receipt.cjs — the receipt of a headless run as it stands when its orchestrator has ended, written to run.closing.json before the
// close begins. A last Ctrl-C ends belay in the middle of the close (run-interrupt.cjs), and a held key cannot always be told from presses, so
// what the run did and cost is on disk before anything a press can cut. It has a name of its own because run.json means that the run is over;
// it goes once run.json is written. Nothing in belay reads it.

const fs = require('node:fs');
const C = require('./run-cost.cjs');

// `facts`: the receipt's fields known by now. `partial`: the orchestrator loop's result, null when it threw (`crashedBy` says why). Never throws.
async function write({ core, runId, dir, facts, partial, crashedBy, attachRow, interrupt }) {
  const file = fileIn(dir);
  let saved = null;
  try {
    const { orchestrator = null, ended_by = crashedBy, ...rest } = partial || {};
    const cutShort = !orchestrator || !!orchestrator.killed_after_close || !!orchestrator.kill || orchestrator.exit_code !== 0; // as the full receipt judges it
    const earlier = attachRow ? await core.run.get().then((r) => require('../core/run-lives.cjs').earlierFrom(r.epochs)).catch(() => null) : null; // a run that was carried on: what its earlier orchestrators cost
    const cost = await C.costBlock({ core, runId, usage: orchestrator ? orchestrator.usage : null, cutShort, earlier, reattached: !!(attachRow && attachRow.reattached) });
    const store = { owner_pid: process.pid, attach: attachRow ? { epoch: attachRow.epoch, reattached: attachRow.reattached } : null, ended: null };
    fs.writeFileSync(file, `${JSON.stringify({ closing: true, run_id: runId, ...facts, ended_by, cost, orchestrator, store, ...rest, receipt_path: file }, null, 2)}\n`);
    saved = { file, cost: C.costLine(cost) };
  } catch { /* the close still writes its own */ }
  interrupt.receipt(saved);
}

const fileIn = (dir) => `${dir}/run.closing.json`;
// Once run.json is on disk: this run's early receipt, or one an earlier process of the run left.
function remove(dir) { try { fs.rmSync(fileIn(dir), { force: true }); } catch { /* left: `closing: true` still says what it is */ } }

module.exports = { write, remove };
