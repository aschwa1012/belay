'use strict';
// policy-stale.cjs — which `merging` integration rows have no merge behind them. integration.list marks a row stale when its owner pid is not
// running; a pid the operating system gave to another process since still answers, so the plan's integrate would wait on it for ever. The core
// settles that case by comparing the process's creation time with the row's `owner_boot` (methods-integration.cjs ownerGone); this does the same
// check for the executor, so due() (pure) can read `stale`. A creation time costs a process snapshot, and every live merge has a merging row
// for as long as it runs, so a snapshot is taken only when it cannot be avoided:
//   - a row written by the store owner this client is attached to is judged from the owner's own creation time (`ownerInfo`, the lock's, or
//     this process's when it holds the lock): live when they agree, a reused pid when they differ; no snapshot either way;
//   - any other row is looked up once per (pid, owner_boot) and the verdict kept for VERDICT_MS;
//   - a row that records no creation time (owner_boot null) cannot be judged by the pid at all. It is bounded instead: once it is older than
//     UNPROVEN_MS the plan's integrate is let through to the core, which refuses a pid it cannot prove gone (E_BUSY, the operator's take_over)
//     and so raises the exception wake, where before it waited for ever and woke nobody.

const PROC = require('./process.cjs');

const VERDICT_MS = 60000;
const UNPROVEN_MS = 30 * 60 * 1000; // a merge with its checks takes minutes; a row this old with no creation time is not trusted to still be one
const verdicts = new Map(); // `${pid}|${boot}` -> { at, stale }

// `opts.ownerInfo()`: the store owner ({ pid, created? }) or null. `opts.ownCreated()`: this process's creation time (cached by the caller).
// -> the rows, with `stale: true` added to a merging row whose pid now names a process created at another time than the row records.
async function markStale(integrations, { createdOf = PROC.createdOf, ownerInfo = null, ownCreated = null, now = Date.now } = {}) {
  const rows = Array.isArray(integrations) ? integrations : [];
  const open = rows.filter((i) => i && i.state === 'merging' && i.stale !== true && i.owner_pid != null && i.owner_boot != null);
  const unproven = rows.filter((i) => i && i.state === 'merging' && i.stale !== true && i.owner_pid != null && i.owner_boot == null && Number.isFinite(Number(i.written_at)) && now() - Number(i.written_at) > UNPROVEN_MS);
  if (!open.length && !unproven.length) return rows;
  let owner = null;
  try { owner = ownerInfo ? ownerInfo() : null; } catch { owner = null; }
  let ownerCreated = owner && Number.isFinite(owner.created) ? Number(owner.created) : null;
  if (owner && ownerCreated == null && owner.pid === process.pid && ownCreated) { try { const c = await ownCreated(); ownerCreated = c == null ? null : Number(c); /* a time that could not be read proves nothing */ } catch { ownerCreated = null; } }
  const stale = new Set(unproven);
  const t = now();
  for (const i of open) {
    const pid = Number(i.owner_pid), boot = Number(i.owner_boot);
    if (owner && Number.isFinite(ownerCreated) && pid === Number(owner.pid)) { if (boot !== ownerCreated) stale.add(i); continue; } // the live owner's own row, or a dead life's that shares its pid
    const key = `${pid}|${boot}`;
    let v = verdicts.get(key);
    if (!v || t - v.at > VERDICT_MS) {
      const c = await createdOf(pid).catch(() => null); // a creation time that cannot be read is not proof: the row keeps its gate (and is asked again)
      if (!c || c.created == null) continue;
      v = { at: t, stale: Number(c.created) !== boot };
      verdicts.set(key, v);
    }
    if (v.stale) stale.add(i);
  }
  return rows.map((i) => (stale.has(i) ? { ...i, stale: true } : i));
}

module.exports = { markStale, VERDICT_MS, UNPROVEN_MS, clearVerdicts: () => verdicts.clear() };
