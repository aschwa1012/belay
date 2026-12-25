'use strict';
// run-lives.cjs — the lives of a run that was carried on (`belay run --continue`), read from its run rows, and what the orchestrators of the earlier ones
// cost. Pure: nothing is stored for it, since each life's own rows already hold the figure. A new orchestrator counts its cost from zero.
//
// Where an earlier life's figure comes from, one source for each life and never two:
//   reported   the row its end wrote (orch_cost_usd, that orchestrator alone), when it finished a turn;
//   reported   else (it died, so no end wrote one) the budget record of a run with a limit. That record is CUMULATIVE (base + last: every life the guard knew),
//              so it replaces the sum so far when it is larger and is never added to it;
//   estimated  else what the next start of the run read from the interactive session's finished transcript: `earlier_estimates` in the present row's budget record,
//              by the epoch of the life's last row (run-orch-cost.cjs lastSession, budget-guard.cjs loadAttach);
//   estimated  else the estimate the life's own budget record held, which can be older than its last turns. A record carried unchanged into the next life is
//              known by its `at` and counted once;
//   unknown    else. Never $0.

const parse = (v) => { if (typeof v !== 'string') return v || null; try { return JSON.parse(v); } catch { return null; } };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const CLEAN_END = /^orchestrator ended a turn with no worker mid-turn/; // any other end may have cut a turn whose cost was never reported

// The rows of each life, oldest first. A new life starts after an end, or where another `belay run` attached: only the run process attaches as the operator, and each
// attach is a new epoch. Its own orchestrator's adapter may have attached just before it (the same orchestrator_pid): that is one life. Whether the process of the life
// before still seemed to be there (`revived_epoch`, a pid check) is not asked: a pid that is reused would hide a life.
function livesOf(rows) {
  const lives = [];
  let prev = null;
  const launched = (r) => r.written_by === 'operator' && Number(r.epoch) > Number(prev.epoch) && !(r.orchestrator_pid != null && r.orchestrator_pid === prev.orchestrator_pid);
  for (const r of rows || []) {
    const starts = !prev || (r.ended_at == null && (prev.ended_at != null || launched(r) || (r.revived_epoch != null && r.revived_epoch !== prev.revived_epoch)));
    if (starts) lives.push([]);
    lives[lives.length - 1].push(r);
    prev = r;
  }
  return lives;
}

// `finals`: the last row of each earlier life, oldest first -> null when there is none, else { sessions, usd (reported), estimated_usd (or null), unknown (lives
// with no figure), at_least }. The two dollar figures are of different lives, so a reader may add them, and must then call the sum an estimate.
// `present`: the run's newest row, whose record holds what was read of the earlier sessions.
function earlierOf(finals, present) {
  if (!finals || !finals.length) return null;
  const read = (parse(present && present.budget) || {}).earlier_estimates || {};
  let usd = 0, estimated = null, unknown = 0, atLeast = false, seenAt = null;
  for (const r of finals) {
    const o = (parse(r.budget) || {}).orchestrator || {};
    if (r.orch_cost_usd != null && Number(r.orch_turns) > 0) { usd += Number(r.orch_cost_usd); if (!CLEAN_END.test(r.exit_reason || '')) atLeast = true; }
    else if (o.counted === true && num(o.base) + num(o.last) > usd) { usd = num(o.base) + num(o.last); atLeast = true; }
    else if (Number.isFinite(read[r.epoch])) { estimated = (estimated || 0) + read[r.epoch]; atLeast = true; }
    else if (o.estimate === true && o.priced !== false && Number.isFinite(o.usd) && o.at !== seenAt) { estimated = (estimated || 0) + o.usd; atLeast = true; }
    else { unknown += 1; atLeast = true; }
    if (o.estimate === true) seenAt = o.at;
  }
  return { sessions: finals.length, usd, estimated_usd: estimated, unknown, at_least: atLeast };
}

const lastOf = (life) => life[life.length - 1];
// From run.get's `epochs`: the lives before the present one; `all`: every life, before a new one is attached.
const earlierFrom = (epochs, { all = false } = {}) => { const lives = livesOf(epochs); return earlierOf((all ? lives : lives.slice(0, -1)).map(lastOf), (epochs || []).slice(-1)[0]); };

// A stream result line's own time, else that of the line before it (agents-scan.cjs); whether it belongs to the life that began at `since`. The orchestrator's
// stream file goes on over the lives, so until the new orchestrator ends a turn its newest result line is the one before's.
function ofThisLife(scan, since) {
  const at = Date.parse((scan.result && scan.result.written_at) || '') || scan.result_ts_ms;
  return Number.isFinite(at) && at >= since;
}

const money = (n) => `$${Number(n).toFixed(2)}`;
// "1 earlier session $0.13", for the readers that print the parts.
function earlierText(e) {
  const known = e.estimated_usd == null ? money(e.usd) : e.usd > 0 ? `${money(e.usd)} reported + ${money(e.estimated_usd)} estimated` : `${money(e.estimated_usd)} estimated`;
  const n = `${e.sessions} earlier session${e.sessions === 1 ? '' : 's'}`;
  if (e.unknown === e.sessions) return `${n}, cost not known`;
  return `${n} ${e.at_least ? 'at least ' : ''}${known}${e.unknown ? `, ${e.unknown} of them not known` : ''}`;
}
const totalOf = (e) => (e && e.unknown < e.sessions ? e.usd + (e.estimated_usd || 0) : null);

module.exports = { livesOf, earlierOf, earlierFrom, ofThisLife, earlierText, totalOf };
