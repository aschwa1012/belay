'use strict';
// run-close-stages.cjs — `belay run`'s call to the run-close stages (the Haiku scrubber, then the Opus archive reviewer). The workers
// are closed and run.end has not been written: the run process still owns the store, so the stages' reads and applies are in-process
// calls on its harness view (ADR 0044 decision 6). With notes off this loads nothing. A failure is never the run's failure: each
// stage records its own receipt and the exit code does not change.

const RI = require('./run-interactive.cjs');

const REAP_WAIT_MS = 1500; // the longest a reap waits for the pids to go when no close budget applies
const REAP_MIN_MS = 100;
const ID_MAX_MS = 5000; // the longest the reap waits for its identity answer (a real snapshot takes about a second)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The exact-pid kills of ADR 0039, all from ONE process snapshot (killMany): each recorded child's worker row gives its creation time and
// image, and a pid they do not match is refused. Under a console close the snapshot is the one the SIGHUP started.
async function resolveTargets(core, recs) {
  const PR = require('../core/process.cjs');
  return Promise.all(recs.map(async (rec) => {
    let row = null;
    try { const got = await core.worker.get({ worker_id: rec.worker_id }); row = got && (got.worker || got); } catch { row = null; }
    return PR.rowTarget(row && row.pid === rec.pid ? row : { pid: rec.pid, pid_created: null });
  }));
}
async function defaultKill(core, recs, ce) {
  const PR = require('../core/process.cjs');
  // The snapshot killMany judges by is kept, so each refusal can say which creation time it found at the pid (the reap's proof of a reused pid).
  let used = null;
  const opts = ce && ce.snapshot ? { snapshot: async () => { const r = await ce.snapshot(0); used = r; return r; } } : {};
  const out = await PR.killMany(await resolveTargets(core, recs), opts);
  const snap = used instanceof Map ? used : (used && used.snap) || null;
  return out.map((k) => (k.refused === 'identity' && k.kind === 'mismatch' && snap && snap.get(k.pid) ? { ...k, found_created: snap.get(k.pid).created } : k));
}
// A survivor is the process recorded (same pid, creation time and image, by the check the kill uses) still alive after the kill and the wait.
// A pid that check shows is another process (or none) is not ours: it is named in sink.refused with why, never in sink.survivors. A pid the
// check cannot settle (no creation time recorded, snapshot unreadable) proves nothing, so it stays a survivor, as the kill treats it.
// Seams (all optional): alive(pid), snapshot() -> Map | { snap }, targets(core, recs), now(), sleep(ms), cutoff(ms).
async function reap(core, sink, kill, ce, seam = {}) {
  const PR = require('../core/process.cjs');
  const ID = require('../core/proc-identity.cjs');
  const alive = seam.alive || require('../core/lock.cjs').pidAlive;
  const nap = seam.sleep || sleep;
  const now = seam.now || Date.now;
  // A FRESH snapshot (the gate's next one to start, after the alive check): the console close's older one may predate a child still
  // starting, and 'absent' or 'mismatch' from it would call a live child not ours.
  const takeSnap = seam.snapshot || (() => PR.snapshotShared({ kind: 'liveness' }));
  const cutoff = seam.cutoff || sleep;
  const verdicts = async (recs, byPid) => { // pid -> check result, one snapshot; null when nothing can be checked
    if (!recs.some((r) => byPid.get(r.pid) && Number.isFinite(byPid.get(r.pid).created))) return new Map(recs.map((r) => [r.pid, { ok: false, kind: 'unverifiable', detail: `no recorded creation time for pid ${r.pid}` }]));
    let snap = null;
    try { const r = await takeSnap(); snap = r instanceof Map ? r : (r && r.snap) || null; } catch { snap = null; }
    return new Map(recs.map((r) => [r.pid, ID.checkIdentity(r.pid, byPid.get(r.pid) || { created: null }, snap)]));
  };
  const live = sink.pids.filter((r) => !sink.survivors.includes(r.pid) && alive(r.pid));
  if (!live.length) return;
  const budget = ce && ce.leftMs ? Math.min(REAP_WAIT_MS, Math.max(REAP_MIN_MS, ce.leftMs(RI.SHUTDOWN_RESERVE_MS))) : REAP_WAIT_MS;
  const t0 = now();
  let byPid = new Map();
  try { byPid = new Map((await (seam.targets || resolveTargets)(core, live)).map((t) => [t.pid, t])); } catch { /* unverifiable below */ }
  const ours = new Set(live.map((r) => r.pid)); // the pids still to wait for
  const refuse = (r, c) => { if (ours.delete(r.pid)) sink.refused.push({ pid: r.pid, kind: c.kind, detail: c.detail }); };
  const gone = (c) => !!c && !c.ok && (c.kind === 'mismatch' || c.kind === 'absent');
  // How long the identity answer may take: what the close has left before its end reserve (so nothing is added at a real console cut, where that
  // is 0), never past ID_MAX_MS; with no close budget (headless Ctrl-C) ID_MAX_MS. The wait loop below is unchanged.
  const idMs = ce && ce.leftMs ? Math.min(ID_MAX_MS, Math.max(budget, ce.leftMs(RI.END_RESERVE_MS))) : ID_MAX_MS;
  let fresh = null; // the verdicts of a snapshot started AFTER the kill, for the pids still alive when the wait ends
  const work = (async () => {
    let res = null;
    try { res = await kill(core, live, ce); } catch { /* the identity checks decide */ }
    // (A) The kill's own verdict per pid, from the snapshot it judged by (no second snapshot, none started here). A pid it refused because a process
    // CREATED AFTER the recorded one holds it (found_created) is proof ours is gone, whatever the age of that snapshot: refused, not waited for. A refusal
    // that only says 'absent', or that finds an older process, may come from a snapshot that predates a child still starting: it proves nothing here.
    for (const k of Array.isArray(res) ? res : []) {
      const rec = live.find((r) => r.pid === k.pid); const t = byPid.get(k.pid);
      if (rec && k.refused === 'identity' && k.kind === 'mismatch' && t && Number.isFinite(t.created) && Number.isFinite(k.found_created) && k.found_created > t.created) refuse(rec, { kind: 'mismatch', detail: k.detail });
    }
    // (B) A fresh snapshot, started now (after the kill) and beside the wait, settles the rest.
    const rest = live.filter((r) => ours.has(r.pid) && alive(r.pid));
    if (rest.length) fresh = verdicts(rest, byPid).then((m) => { for (const r of rest) if (gone(m.get(r.pid))) refuse(r, m.get(r.pid)); return m; });
    while ([...ours].some((p) => alive(p)) && now() - t0 < budget) await nap(25);
  })();
  await Promise.race([work, cutoff(budget)]); // the cutoff is the wall-clock bound; a test's seam never fires it, its fake clock ends the loop
  // A pid still alive gets what is left of the identity bound; unanswered, it stays a survivor, flagged unconfirmed (never dropped).
  const left0 = live.filter((r) => ours.has(r.pid) && alive(r.pid));
  let answer = new Map();
  const bounded = (p) => Promise.race([p, cutoff(Math.max(0, idMs - (now() - t0))).then(() => null)]).catch(() => null);
  if (left0.length) {
    const first = await bounded(Promise.resolve(work).then(() => fresh)); // (B)'s answer, if it has not landed yet
    answer = first || new Map();
    // (C) A pid (B) found ours may have been freed and taken by another process during the wait: ask once more, from a snapshot started now.
    const again = left0.filter((r) => answer.get(r.pid) && answer.get(r.pid).ok);
    if (again.length) {
      const m2 = await bounded(verdicts(again, byPid));
      if (m2) for (const r of again) answer.set(r.pid, m2.get(r.pid));
    }
  }
  for (const r of live) {
    if (!ours.has(r.pid) || !alive(r.pid)) continue;
    const c = answer.get(r.pid);
    if (gone(c)) { refuse(r, c); continue; }
    sink.survivors.push(r.pid);
    if (c && c.ok) sink.identities.push({ pid: r.pid, created: c.identity.created, image: c.identity.image });
    else sink.unconfirmed.push(r.pid);
  }
}

// `levers` is the parsed spec's lever block (`memory_levers` present only when it differs from the defaults).
async function runCloseStages({ core, runId, levers, dataDir, worktree = null, goal = null, summary = null, ce = null, late = () => {}, stages = null, deps = {}, log = null, interrupted = null, killPid = null, reapSeam = null }) {
  const lv = levers && levers.memory_levers;
  if (!lv || !lv.notes) return null;
  const S = stages || require('../run/close-stages.cjs');
  // `fast`: a console closing (SIGHUP) or Ctrl-C (`interrupted`, set by cmd-run's SIGINT and SIGBREAK listener). Either way no stage spawns and a
  // running child is killed by its exact pid. `sink` keeps the pids of children that survived their kill, even when the stage is cut off.
  const sink = { survivors: [], pids: [], refused: [], identities: [], unconfirmed: [] };
  const fast = () => !!((ce && ce.hupSeen()) || (interrupted && interrupted()));
  // A cut leaves the stage running behind it. Its core is gated: once the cut is declared, nothing the stage has not yet sent reaches
  // the store, so no receipt or apply can be written after the owner's shutdown (it would elect a stray owner). A child's exit
  // fill-in and the stage's own receipts are among the refused.
  const gate = { aborted: false };
  const gated = require('../run/gated-core.cjs').gatedCore(core.harness ? core.harness() : core, gate, 'the run-close stage');
  const cutLate = (m) => { gate.aborted = true; late(m); };
  const sweep = () => require('../run/note-review.cjs').reviewSweep({ core: gated, runId, levers: lv });
  const out = await RI.within(ce, S.closeStages({ core: gated, runId, levers: lv, dataDir, worktree, goal, summary, fast, log, sink, sweep, ...deps }), 'the run-close stages', { cut: true }, cutLate, RI.END_RESERVE_MS);
  if (out && out.cut) await reap(core, sink, killPid || defaultKill, ce, reapSeam || {}); // a cut stage's children are found by the pids recorded at spawn
  if (!out || !out.cut) return out;
  return { ...out, ...(sink.survivors.length ? { survivors: sink.survivors } : {}), ...(sink.identities.length ? { survivor_identities: sink.identities } : {}), ...(sink.unconfirmed.length ? { unconfirmed: sink.unconfirmed } : {}), ...(sink.refused.length ? { refused: sink.refused } : {}) };
}

module.exports = { runCloseStages, reap, defaultKill };
