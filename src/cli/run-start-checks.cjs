'use strict';
// run-start-checks.cjs — what `belay run` settles after it holds the store and before it spawns anything: whether the
// embedder is needed and warmed, and the end of earlier runs whose processes are gone. Moved out of cmd-run.cjs for its line budget.

const { warmEmbedder } = require('../run/embedder-guard.cjs');
const { warmupSkipped } = require('./run-args.cjs');
const { memoryIsOff } = require('./embedder-required.cjs'); // the one rule, shared with doctor and init
const RI = require('./run-interactive.cjs');

// A run with memory off has nothing that needs the model: `required` would only pause it for a legacy tool call, so it runs as keyword.
// Returns true when the run's memory is off. Call before the embedder guard is made.
function applyMemoryOff(levers) {
  const off = memoryIsOff(levers);
  if (off && levers.on_embedder_failure === 'required') levers.on_embedder_failure = 'keyword';
  return off;
}

// The model is loaded and its canary passed before the orchestrator or any worker exists, so a run never starts on a host that
// cannot do what its memory tools promise. A run with memory off does not warm it. Nothing has been written.
// Under required a failed warm-up refuses the run (`refused` is the receipt); under keyword or off the run starts in that mode and
// the failure is recorded as its first embedder event. Resolves { warm, refused }.
async function warmAtStart({ core, guard, memOff, refusal, renderText }) {
  const skipped = warmupSkipped() || (memOff ? 'memory is off for this run' : null);
  const warm = skipped ? { ok: true, skipped } : await warmEmbedder(core);
  if (!warm.ok && guard.mode() !== 'required') {
    guard.noteWarmFailure(warm);
    warm.proceeded_as = guard.mode();
  }
  if (!warm.ok && guard.mode() === 'required') {
    let sd = null;
    try { sd = await core.shutdownOwner(); } catch (e) { sd = { error: (e && e.message) || String(e) }; }
    const endedBy = `the embedder could not be warmed, so the run did not start: ${warm.code}: ${warm.message}; fix: ${warm.fix}; ${require('../core/embedder-mode.cjs').withoutEmbedderAdvice()}`;
    const receipt = refusal(endedBy, process.pid, 'embedder warm-up failed before any spawn');
    receipt.embedder = warm;
    receipt.store.shutdown = sd;
    return { warm, refused: { code: 1, text: renderText(receipt), json: receipt } };
  }
  return { warm, refused: null };
}

// Earlier runs whose processes are proven gone (a restart or a kill wrote no end) get their end recorded now; one line per run. Never fails the start.
// Resolves { ended: [run ids], error? } for the receipt, or null when there is nothing to say.
async function recordLapsed({ core, ctx }) {
  try {
    const gone = await core.run.endLapsed({});
    if (!ctx.json) for (const e of gone.ended) RI.printer(ctx)(`recorded the end of run ${e.run_id}: its processes were gone\n`);
    return gone.ended.length ? { ended: gone.ended.map((e) => e.run_id) } : null;
  } catch (e) {
    const out = { ended: [], error: (e && e.message) || String(e) };
    if (!ctx.json) RI.printer(ctx)(`could not record the end of earlier runs whose processes are gone: ${out.error}\n`);
    return out;
  }
}

// The reviewers' scratch that ended runs left in the data folder goes (review-scratch.cjs startRun). Called after recordLapsed, by the
// process that holds the store: only a run whose row says it ended is touched, so a run whose processes cannot be proven gone keeps its own.
// Resolves the receipt's block, or null when there was nothing. Never fails the start.
const OVER = ['stopped', 'dead', 'forgotten'];
async function oldScratch({ core, ctx, dataDir, runId, levers }) {
  try {
    const RS = require('../run/review-scratch.cjs');
    const ended = ((await core.run.list({})).runs || []).filter((r) => r.ended_at != null).map((r) => r.id);
    const busy = ((await core.worker.list({})).workers || []).filter((w) => !OVER.includes(w.state) || w.pid_alive === true).map((w) => w.id); // a run's end can mark a worker dead whose process it could not end
    const got = RS.startRun(dataDir, runId, levers, { ended, busy, before: (n) => { if (!ctx.json) RI.printer(ctx)(`belay: removing the reviewers' scratch of ${n} ended run${n === 1 ? '' : 's'}\n`); } });
    if (!ctx.json) for (const l of RS.leftLines(got.left)) RI.printer(ctx)(`${l}\n`);
    return got.removed || got.left.length ? got : null;
  } catch (e) { return { error: (e && e.message) || String(e) }; }
}

module.exports = { applyMemoryOff, warmAtStart, recordLapsed, oldScratch };
