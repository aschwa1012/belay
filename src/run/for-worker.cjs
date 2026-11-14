'use strict';
// for-worker.cjs — the manager's `forWorker`: a worker this process launched, or one found in the store and adopted (moved out of manager.cjs, which is at its line
// budget). `adopting` coalesces per id: concurrent callers share one `w`.

const W = require('./worker.cjs');
const I = require('./instructions.cjs'); // ADR 0024 amendment 1: the spawn-time CLAUDE.md copy
const MP = require('./memory-preface.cjs'); // ADR 0042: the first-message preface and the memory hooks
const NM = require('./native-memory.cjs'); // ADR 0024 amendment 3

function createForWorker({ workers, adopting, core, root, runId, ctx, writeFilesFor }) {
  // `workers` holds only what this process launched; an unknown id is looked up in the store rather
  // than refused (ADR 0009's A3 row), lazily, so touching no old id costs nothing and creates nothing.
  async function forWorker(workerId) {
    const known = workers.get(workerId);
    if (known) return known;
    if (adopting.has(workerId)) return adopting.get(workerId);
    const p = W.adopt({ core, workerId, dataDir: root, runId }).then(async (w) => {
      workers.set(workerId, w); await require('./lease-set.cjs').rebuild(w, core); // the leases it holds, from the store // no launch guard: a stop must always go through, and writeFilesFor below regenerates settings.json from the record
      await MP.levers(ctx, w, { receipt: true }); // ADR 0047: the argv written below carries the notes lever
      const denied = await NM.adoptDenied(w, runId, ctx.memoryLevers, core); // another run's native_memory is never written into this run's settings; the record stays, the relaunch is refused
      if (denied) { w.adoptRefusal = denied; const rec = w.nativeMemory; w.nativeMemory = null; try { writeFilesFor(w); } catch (e) { w.lastError = { where: 'adopt.settings', code: e && e.code, message: e && e.message }; } finally { w.nativeMemory = rec; } } // the refusal is set first and kept whatever the rewrite does: a stop still goes through, a launch never reaches the old settings
      else try { writeFilesFor(w); } catch (e) { if (w.nativeMemory == null) throw e; w.adoptRefusal = e; } // mcp.json, settings.json, the log path; with the lever on ANY failure here (a folder that cannot be made, a refused record) is kept for checkLaunch to throw on a launch, never on a stop
      if (w.substrate === 'claude-code') w.instructions = I.existingInstructions(w.dir); // never the worktree
      return w;
    });
    adopting.set(workerId, p);
    try { return await p; } finally { if (adopting.get(workerId) === p) adopting.delete(workerId); }
  }
  return forWorker;
}

module.exports = { createForWorker };
