'use strict';
// for-worker.cjs — the manager's `forWorker`: a worker this process launched, or one found in the store and adopted (moved out of manager.cjs, which is at its line
// budget). `adopting` coalesces per id: concurrent callers share one `w`.

const W = require('./worker.cjs');
const I = require('./instructions.cjs'); // ADR 0024 amendment 1: the spawn-time CLAUDE.md copy
const MP = require('./memory-preface.cjs'); // ADR 0042: the first-message preface and the memory hooks

function createForWorker({ workers, adopting, core, root, runId, ctx, writeFilesFor, agentDefaults = null }) {
  // `workers` holds only what this process launched; an unknown id is looked up in the store rather
  // than refused (ADR 0009's A3 row), lazily, so touching no old id costs nothing and creates nothing.
  async function forWorker(workerId) {
    const known = workers.get(workerId);
    if (known) return known;
    if (adopting.has(workerId)) return adopting.get(workerId);
    const p = W.adopt({ core, workerId, dataDir: root, runId }).then(async (w) => {
      workers.set(workerId, w); await require('./lease-set.cjs').rebuild(w, core); // the leases it holds, from the store // no launch guard: a stop must always go through, and writeFilesFor below regenerates settings.json from the record
      await MP.levers(ctx, w, { receipt: true }); // ADR 0047: the argv written below carries the notes lever
      const s = await require('./pass-argv.cjs').surfaceFor({ defaults: agentDefaults, agentType: w.agentType, substrate: w.substrate, id: w.id, row: w, readsTree: () => require('./trusted-instructions.cjs').readsReviewedTree({ core, agentType: w.agentType, taskId: w.taskId }) }); w.surfaceMode = s.mode; w.surfaceUser = s.user; // computed as the spawn did, from the row and the run's agent defaults; never from a file the worker can write
      require('./deny-tools.cjs').restore(w); // a pass worker's spawn narrowing, from the row
      writeFilesFor(w); // mcp.json, settings.json, the log path
      if (w.substrate === 'claude-code') w.instructions = I.existingInstructions(w.dir); // never the worktree
      return w;
    });
    adopting.set(workerId, p);
    try { return await p; } finally { if (adopting.get(workerId) === p) adopting.delete(workerId); }
  }
  return forWorker;
}

module.exports = { createForWorker };
