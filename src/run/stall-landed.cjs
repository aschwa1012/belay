'use strict';
// stall-landed.cjs — what has landed since the run was last told it is done, as the closing words of the stall wake's time check (stall-wake.cjs). The done wake
// waits for every task of the run, so while one task is halted, parked or left open it says of nothing that it landed; this wake comes anyway and can say it.
// It changes no wake's time and causes none. What a stall wake says stays first: the words here take the room that is left, and to be named as a count they
// may take the place of some ids of open or unlanded work, never of a halted task, of what lifts its halt, or of any other fact of the stall.

const PW = require('./policy-wakes.cjs');
const SQ = require('./stall-quiet.cjs');
const ST = require('./stall-text.cjs');

const bytes = (s) => Buffer.byteLength(s, 'utf8');

// When the run was last told it is done (the `run_done` record of the done wake, ms), 0 when it never was, null when that cannot be read.
async function lastDoneAt(core, runId) {
  try { return Math.max(0, ...(await core.memory.events({ run_id: runId, kinds: ['run_done'] })).events.map((e) => Number(e.written_at) || 0)); } catch { return null; }
}

// The works that landed after `since`, their checks not failed: neither reviews nor fixes, which are part of a work. A task's `integration.at` is no help: every
// later merge writes the works already on the branch into its own row again. So it is read from the entries a merge made itself (`by_this_call`): one into
// the run's own branch that names the work, or a fix of it, after `since`; or, when nothing had landed the work before, one that only covers it (another task on
// its branch) or that went into another branch. A work that was told of and is then merged into the user's branch is not news.
function landedOf(snap, since) {
  const byId = new Map(snap.tasks.map((t) => [t.id, t])), made = [];
  for (const i of snap.integrations || []) {
    const late = Number(i.outcome_at ?? i.written_at) > since, own = !i.into_branch || i.into_branch === `belay/integrate/${snap.runId}`;
    for (const m of Array.isArray(i.merged) ? i.merged : []) if (m && m.by_this_call === true) made.push({ m, late, own });
  }
  const names = (m, t) => m.task_id === t.id || (!m.empty && !!(byId.get(m.task_id) || {}).repairs && PW.rootOf(byId.get(m.task_id), byId).id === t.id);
  const brings = (m, t) => names(m, t) || (Array.isArray(m.covers) && m.covers.includes(t.id));
  const landed = (t) => made.some((x) => x.late && x.own && names(x.m, t)) || (made.some((x) => x.late && brings(x.m, t)) && !made.some((x) => !x.late && brings(x.m, t)));
  return snap.tasks.filter((t) => t.run_id === snap.runId && t.state === 'done' && !t.repairs && !(t.acceptance && t.acceptance.verdict === true) && PW.mergedOk(t) && landed(t)).map((t) => t.id).sort();
}

const has = (text, id) => text.split(/[\s,;:()]+/).some((w) => w === id || w === `${id}.`); // the whole id, not a part of a longer one

// `parts`: what the wake's text was composed of (stall-text.cjs compose). -> the text with the landed works, or as it is when there are none, they cannot be read, or there is no room.
async function withLanded(text, parts, { core, runId, snap }) {
  const since = await lastDoneAt(core, runId);
  const ids = since === null ? [] : landedOf(snap, since);
  if (!ids.length) return text;
  const head = since ? 'Landed since the last done wake' : 'Landed so far';
  const tails = [];
  for (let k = Math.min(ST.IDS, ids.length); k > 0; k -= 1) tails.push(` ${head}: ${ST.names(ids, k)}.`);
  tails.push(` ${head}: ${ids.length}.`, ` Landed: ${ids.length}.`);
  const whole = text.endsWith('.') ? text : `${text}.`; // a text that was cut has no stop
  const room = PW.WAKE_TEXT_MAX - bytes(whole), free = tails.find((t) => bytes(t) <= room);
  if (free) return whole + free;
  const { st, halts } = parts;
  const facts = halts.map((h) => `${h.task} (${h.kind}`).concat(halts.length ? SQ.liftWords(halts) : [], st.waiting, st.paused, st.due.concat(st.onPause, st.unknown).map((x) => x.text)).filter((s) => s && text.includes(s));
  const halted = halts.map((h) => h.task).filter((id) => has(text, id));
  const said = (s) => s.split('; ').length;
  const kept = (t) => facts.every((s) => t.includes(s)) && halted.every((id) => has(t, id)) && said(t) >= said(text);
  return tails.slice(-2).map((tail) => ({ tail, t: ST.compose({ ...parts, tail }) })).filter((x) => x.t.endsWith(`.${x.tail}`) && kept(x.t)).map((x) => x.t)[0] || text;
}

module.exports = { withLanded };
