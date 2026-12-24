'use strict';
// researcher-changes.cjs: the read side of the `researcher_changed` events the run manager writes (src/run/researcher-watch.cjs): files that changed while a
// researcher ran commands. A fact that names nobody. Nothing is woken for it: it is in what the orchestrator reads when the researcher reports (the turn's
// wake, the task in task_list), and in `belay notices` and the panel. Under a plan, whose hand-backs wake nobody, the task carries it.

const KIND = 'researcher_changed';
const PATHS_MAX = 20;

// An event -> { id, ts, worker_id, turn, folder, own, count, paths, workers, tasks }, or null when it cannot be read. `own`: the researcher's own task's tree.
function parse(ev) {
  let m;
  try { m = JSON.parse(ev.message); } catch { return null; }
  if (ev.kind !== KIND || !m || !Array.isArray(m.paths) || !m.paths.length || !Array.isArray(m.workers)) return null;
  return { id: ev.id, ts: Number(ev.written_at) || null, worker_id: ev.worker_id, turn: Number(m.turn), folder: m.folder, own: m.own === true, count: Number(m.count) || m.paths.length, paths: m.paths, workers: m.workers, tasks: Array.isArray(m.tasks) ? m.tasks : [] };
}

// The run's changes, oldest first; [] when they cannot be read. `events`: the core's memory.events.
async function read(events, runId) {
  try { return (((await events({ run_id: runId, kinds: [KIND] })) || {}).events || []).map(parse).filter(Boolean); } catch { return []; }
}

const files = (n) => `${n} file${n === 1 ? '' : 's'}`;

// What a turn's wake and a task's row carry for some changes: the files and what is known of them, or null for none. In its own tree a change counts
// whether or not a command ran, so `where` never says that one did.
function factOf(changes) {
  if (!changes.length) return null;
  const paths = [...new Set(changes.flatMap((c) => c.paths))], own = changes.filter((c) => c.own).length;
  const where = [own ? 'in the researcher\'s own tree' : '', own < changes.length ? 'while the researcher ran commands' : ''].filter(Boolean).join(' or ');
  return { count: Math.max(paths.length, ...changes.map((c) => c.count)), paths: paths.slice(0, PATHS_MAX), workers: [...new Set(changes.flatMap((c) => c.workers))], where, note: 'who changed them is not known, so look before you rely on them' };
}

// Each turn_end event of a researcher gets `files_changed`: the change its own turn recorded. `workers`: the poll's worker rows.
async function onTurnEnds(core, runId, events, workers) {
  const types = new Map((workers || []).map((w) => [w.id, w.agent_type]));
  const ends = events.filter((e) => e.event === 'turn_end' && types.get(e.worker_id) === 'researcher');
  if (!ends.length) return events;
  const all = await read((a) => core.memory.events(a), runId);
  for (const e of ends) {
    const fact = factOf(all.filter((c) => c.worker_id === e.worker_id && c.turn <= e.turn && c.turn >= e.turn - (e.turns_skipped || 0)));
    if (fact) e.files_changed = fact;
  }
  return events;
}

// The wake's tail, at most `room` bytes: the first whole names, then the count alone, which is never dropped.
function tail(f, room) {
  const head = ` ${files(f.count)} changed ${f.where} (by whom is not known)`;
  const { qPath } = require('../run/review-wake.cjs');
  for (let k = Math.min(3, f.paths.length); k > 0; k -= 1) {
    const t = `${head}: ${f.paths.slice(0, k).map((p) => qPath(p, Infinity)).join(', ')}${f.count > k ? ` +${f.count - k}` : ''}.`;
    if (Buffer.byteLength(t, 'utf8') <= room) return t;
  }
  return `${head}.`;
}

module.exports = { KIND, PATHS_MAX, parse, read, files, factOf, onTurnEnds, tail };
