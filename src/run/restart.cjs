'use strict';
// restart.cjs — build step 6c, design item 2. `decideBranch`
// and `restartFirstText` moved verbatim out of manager.cjs, along with the two resume-window constants,
// to bring that file under the repository's 500-line rule. Bodies unchanged (contract §5, ADR 0007 §5);
// `restartFirstText` takes `core` as a parameter now instead of closing over manager.cjs's own.

const fs = require('node:fs');
const LT = require('./lost-tasks.cjs');
const crypto = require('node:crypto');
const path = require('node:path');
const L = require('./launch.cjs');

const CLAUDE_RESUME_WINDOW_MS = 55 * 60 * 1000; // ADR 0001 §6/§7: 1 h cache, 5 min of margin
const CODEX_RESUME_WINDOW_MS = 25 * 60 * 1000; // ~30 min server-side window, 5 min of margin
const now = () => Date.now();

// Contract §5 branch rule: a session or thread id that exists is resumed, whatever its age. The window is only how long the prompt cache lives, and it must be
// repaid either way, so it informs the receipt (`cache_cold`) and decides nothing. `replace` is for no session id, or for `forceReplace`: the resume itself failed
// (resume-fallback.cjs), its reason in the string. `reason` states the numbers it decided on.
function decideBranch(w, forceReplace = null) {
  const window_ms = w.substrate === 'codex' ? CODEX_RESUME_WINDOW_MS : CLAUDE_RESUME_WINDOW_MS;
  const age_ms = w.lastEventAt ? now() - w.lastEventAt : null;
  if (forceReplace) return { branch: 'replace', reason: forceReplace, age_ms, window_ms };
  if (!w.sessionId) return { branch: 'replace', reason: 'no session or thread id is known for this worker', age_ms, window_ms };
  const cold = age_ms !== null && age_ms > window_ms;
  return { branch: 'resume', reason: `a ${w.substrate} session is known; last event ${age_ms === null ? 'never seen' : `${age_ms} ms ago`}${cold ? `, past the ${window_ms} ms cache window: the cache is likely cold and is written again` : `, inside the ${window_ms} ms cache window`}`, age_ms, window_ms, cache_cold: cold };
}

const OBS_MAX = 200; // observations fetched for a bottle: the newest turns matter most, and the page is bounded
const GET_MANY_MAX = 50;

// The turn observations stored for this worker's task, oldest first, for the bottle's exit data. Never throws:
// an unavailable store gives `{ rows: [], note }` and the bottle is built without them, which the event says.
async function storedObservations(w, core, lv) {
  if (!lv.observations) return { rows: [], note: 'observations lever off' };
  if (!w.taskId) return { rows: [], note: 'no task, so no observations are looked up' };
  try {
    const listed = await core.memory.list({ filter: { types: ['observation'], task_id: w.taskId }, order: 'newest', limit: OBS_MAX, view: 'index' });
    const ids = ((listed && listed.rows) || []).map((r) => r.id).reverse();
    const rows = [];
    for (let i = 0; i < ids.length; i += GET_MANY_MAX) {
      const got = await core.memory.get_many({ ids: ids.slice(i, i + GET_MANY_MAX), view: 'full' });
      for (const r of (got && got.rows) || []) if (r && r.found !== false) rows.push(r);
    }
    return { rows, note: `${rows.length} observations` };
  } catch (e) {
    w.lastError = { where: 'memory.list', code: e && e.code, message: e && e.message };
    return { rows: [], note: `observations unavailable (${(e && e.code) || 'E_INTERNAL'})` };
  }
}

// ADR 0042 decision 4: on the replace branch with `memory.bottle` on, resume.md is the bottle, written
// atomically. True when it was written; false when the caller must fall back to today's resume document, and
// then a `bottle` event with ok 0 names why. Every outcome is a receipt; nothing is silent.
async function writeBottle(w, ctx, core, lv) {
  const B = require('./bottle.cjs');
  const SL = require('./sent-log.cjs');
  const event = async (fields) => {
    try { await core.memory.recordEvent({ worker_id: w.id, task_id: w.taskId || undefined, kind: 'bottle', ...fields }); }
    catch (e) { w.lastError = { where: 'memory.recordEvent', code: e && e.code, message: e && e.message }; }
  };
  await SL.flush(w, ctx);
  const obs = await storedObservations(w, core, lv);
  const built = B.buildBottle({ streamPath: w.streamPath, sentPath: SL.sentPath(w), observations: obs.rows, maxBytes: lv.bottle_bytes });
  const detail = `user_messages=${built.user_messages}; ${obs.note}`;
  if (built.fallback) {
    await event({ ok: 0, code: built.fallback, dropped: built.dropped > 0 ? 1 : 0, over_budget: built.over_budget ? 1 : 0, message: `fell back to the resume document; ${detail}` });
    return false;
  }
  try {
    B.writeAtomic(L.fwd(path.join(w.dir, 'resume.md')), built.text);
  } catch (e) {
    w.lastError = { where: 'bottle.writeAtomic', code: e && e.code, message: e && e.message };
    await event({ ok: 0, code: 'E_BOTTLE_WRITE', message: `fell back to the resume document; ${detail}` });
    return false;
  }
  w.bottleCarriesFirst = built.spec_pinned === true; // only a bottle that holds the recorded first message carries the opening index
  w.bottleText = built.text; // the memory preface keeps only the shown rows whose lines this text holds
  await event({
    ok: 1, bytes: built.bytes, sha256: crypto.createHash('sha256').update(built.text).digest('hex'),
    dropped: built.dropped > 0 ? 1 : 0, over_budget: 0,
    message: `${detail}; messages=${built.messages}; tool_calls=${built.tool_calls_replaced}; dropped=${built.dropped}`,
  });
  return true;
}

const TAIL_BYTES = 262144; // the stream's tail read for a restart's recent turns
const RECENT_TURNS = 10, TURN_CHARS = 160; // the bounds of the rows section this stands in for
const RECENT_BYTES = 1024; // and the section's own cap, on top of the document's 4,096 bytes: resume.md stays under 5,120 bytes
// The final text of the worker's last turns: the `result` events at the tail of its stream file, oldest first. Without a stream file, or with
// none readable, the turns the manager kept in memory. Reading is bounded to the tail; a first line cut by the bound is dropped.
function recentTurns(w) {
  const clip = (t) => String(t).replace(/\s+/g, ' ').trim().slice(0, TURN_CHARS);
  try {
    const fd = fs.openSync(w.streamPath, 'r');
    try {
      const size = fs.fstatSync(fd).size, len = Math.min(size, TAIL_BYTES), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      if (size > len) lines.shift();
      lines.pop(); // a last line without its newline may be half written
      const out = [];
      for (const l of lines) { try { const e = JSON.parse(l); if (e && e.type === 'result' && typeof e.result === 'string' && e.result.trim()) out.push(clip(e.result)); } catch { /* a damaged line is skipped */ } }
      if (out.length) return out.slice(-RECENT_TURNS);
    } finally { fs.closeSync(fd); }
  } catch { /* no stream file: the in-memory record below */ }
  return Array.isArray(w.recentTurns) ? w.recentTurns.map((t) => t.text) : [];
}

// The section appended to the resume document: the newest turns that fit RECENT_BYTES, oldest first. A reused worker's tail can hold the
// turns of a task before this one, which the stream does not tag; the heading says so.
function recentSection(w, turns) {
  const head = ['', '', `## recent turns of ${w.id} (from its own stream; a reused worker's earlier task may show)`].join('\n');
  const keep = [];
  let bytes = Buffer.byteLength(head) + 1;
  for (const t of turns.slice().reverse()) {
    const line = `- [${w.id}] ${t}`;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > RECENT_BYTES) break;
    keep.unshift(line);
  }
  return keep.length ? [head, ...keep, ''].join('\n') : '';
}

// `ctx` is optional: without it (or with `memory.bottle` off) the replace branch is exactly what it was.
async function restartFirstText(w, branch, { core, ctx, hold }) {
  if (branch === 'resume') {
    const rl = w.taskId ? await core.continuity.resumeLine({ task_id: w.taskId }).catch(() => null) : null;
    return ((w.lostNote || LT.toldAndHoldsNothing(w)) && !w.taskId ? 'You were interrupted and resumed.' : 'You were interrupted and resumed. Continue from where you left off.') + (rl && rl.text ? '\n\n' + rl.text : '');
  }
  const noTask = (!!w.lostNote || LT.toldAndHoldsNothing(w)) && !w.taskId; // it lost its task: the core resolves a worker id through the worker row, which still names it, so nothing is keyed on the worker
  const key = w.taskId ? { task_id: w.taskId } : { worker_id: w.id };
  w.bottleText = null;
  w.bottleCarriesFirst = false; // set true by writeBottle only; every other replace starts a conversation that holds nothing of the old one's index
  const lv = ctx ? await require('./memory-preface.cjs').levers(ctx, w) : null;
  const bottled = !!(lv && lv.bottle) && await writeBottle(w, ctx, core, lv);
  if (!bottled && !noTask) {
    try {
      const doc = await core.continuity.resumeDoc(key);
      if (doc && doc.text) {
        // With turn rows off the document's rows section is empty; the worker's own last turns, read from the tail of its stream file, stand in.
        const turns = lv && lv.turn_rows ? [] : recentTurns(w);
        const recent = recentSection(w, turns);
        fs.writeFileSync(L.fwd(path.join(w.dir, 'resume.md')), doc.text + recent);
      }
    } catch (e) {
      w.lastError = { where: 'continuity.resumeDoc', code: e && e.code, message: e && e.message };
    }
  }
  const rl = noTask ? null : await core.continuity.resumeLine(key).catch(() => null);
  return (rl && rl.text ? rl.text + '\n\n' : '') +
    (noTask ? (w.lostUnknown ? (bottled ? 'This is a fresh session replacing an interrupted one. Read resume.md in your worker directory for the conversation so far; belay could not tell which task you hold (below), so do not continue the work it describes until task_list shows it is yours.' : 'This is a fresh session replacing an interrupted one; belay could not tell which task you hold (below): check task_list before you work.')
      : bottled ? 'This is a fresh session replacing an interrupted one. Read resume.md in your worker directory for the conversation so far; you hold no task, so do not continue the work it describes.' : 'This is a fresh session replacing an interrupted one; you hold no task.')
      : 'This is a fresh session replacing an interrupted one. Read resume.md in your worker directory, then continue.') + require('./task-body.cjs').PROCESS_LINE + require('./task-body.cjs').toolsLine(w) + (await currentRule(w, core, hold)); // a new session has not seen the standing line or the hand-back rule (and its required fields)
}

// A relaunch whose lease was not given back: its death-released lease was taken by another holder (`lease_lost`), or the task's tree has another worker's work
// lease (`tree_leased`, one work lease per tree). Either way the worker holds no lease on the task and is told so.
const lostHold = (hold) => !!hold && (hold.reason === 'lease_lost' || hold.reason === 'tree_leased');

// The hand-back rule for the task this worker holds now, rebuilt from the core: the spawn's rule names the spawn task's lease, which a
// death, a hand-back or a task_assign since has changed. Empty unless a lease on the task is unreleased and held by this worker and the
// relaunch did not report it lost. The held task is found among the run's tasks (a task_assign moves it; `w.taskId` stays the spawn's).
async function currentRule(w, core, hold) {
  if (!w.taskId || lostHold(hold)) return '';
  try {
    const task = (await heldTask(w, core)) || heldBy(w, await core.task.get({ task_id: w.taskId }));
    if (!task) return '';
    const full = (await core.task.get({ task_id: task.id })) || task;
    const HB = require('./handback.cjs'), assigned = { task: full, new_lease: full.lease };
    return HB.rule(assigned, await HB.facts((id) => core.task.get({ task_id: id }), assigned, () => core.run.get({})), w.substrate);
  } catch { return ''; }
}

// The task this worker holds, derived from its lease (invariant 4), not from what was remembered at spawn: a task_assign through the CLI,
// from another adapter, or to an adopted record leaves `w.taskId` behind. A held lease implies `assigned`. Null when it holds none.
const heldBy = (w, t) => (t && t.lease && t.lease.holder === w.id && t.lease.holder_role === 'worker' && !t.lease.released_at ? t : null);
async function heldTask(w, core) {
  if (!core.task || typeof core.task.list !== 'function') return null;
  try { return (((await core.task.list({ states: ['assigned'] })) || {}).tasks || []).filter((t) => heldBy(w, t)).pop() || null; } catch { return null; }
}

// ADR 0046 decision 1: a worker launched again (restart, resume, a Codex turn) may have been adopted from a run that has
// ended. Before any process starts, the core makes its task's files held for this adapter's live run (the task and its
// lease move here), or refuses E_FILES_OVERLAP / E_RUN_NOT_LIVE and nothing is launched.
// Returns ensureHold's answer (null without a task). ADR 0026 amendment 2: a worker whose death released its lease gets it back
// (`regranted`) when nobody has been given the task since, and is otherwise told it holds none (`lease_lost`).
async function holdForLaunch(w, core) {
  const held = await heldTask(w, core);
  LT.noteWorked(w); // before the record follows the lease: a task it leaves is one it may have lost
  if (held && held.id !== w.taskId) w.taskId = held.id; // the record follows the lease before anything reads it (the first text, the bottle, the hold)
  const hold = w.taskId ? await core.task.ensureHold({ task_id: w.taskId, worker_id: w.id, ...(w.resumingFrom ? { after_park: true } : {}) }) : null; // a parked worker's resume: its lease may have run out under the park (core/lease-park.cjs)
  if (hold && hold.reason === 'tree_leased') LT.add(w, hold.task_id, { why: `its tree is leased to ${hold.holder}` }); // the released lease reads as the worker's own, so the loss is recorded here: the record drops the task
  await LT.apply(w, core, lostHold(hold) ? hold.task_id : null, held ? held.id : (hold && hold.held === true ? hold.task_id : null)); // a task whose lease another holder has now is not this worker's: the record drops it and the first text says so (lost-tasks.cjs); a death-released lease has its own note (leaseNote)
  return hold;
}

// What the relaunch's receipt says about the lease its death released: granted back, or lost. Empty otherwise.
function leaseField(hold) {
  if (!hold || !(hold.regranted || lostHold(hold))) return {};
  const tree = hold.reason === 'tree_leased';
  return { lease: { task_id: hold.task_id, lease_id: hold.lease_id, regranted: !!hold.regranted, ...(hold.regranted ? {} : { task_state: hold.task_state, current_holder: tree ? hold.holder : hold.current_holder, ...(tree ? { tree: hold.tree, tree_leased: true } : {}), note: tree ? `released when the previous process died; the task's tree is leased to ${hold.holder} (one work lease per tree), so this worker holds no lease and must not hand the task back` : 'released when the previous process died; this worker holds no lease and must not hand the task back' }) } };
}

// The line the worker's first text gains when it lost its lease: it must not act as the task's holder.
function leaseNote(hold) {
  if (hold && hold.reason === 'tree_leased') {
    return `

Your lease ${hold.lease_id} on task ${hold.task_id} was released when your previous process died, and the task's tree ${hold.tree} is now leased to ${hold.holder} (lease ${hold.holder_lease_id}, task ${hold.holder_task_id}); a tree has one work lease at a time. You hold no lease on it: do not hand it back (lease_release), write checkpoints for it or write in that tree.`;
  }
  if (!hold || hold.reason !== 'lease_lost') return '';
  return `

Your lease ${hold.lease_id} on task ${hold.task_id} was released when your previous process died, and the task is now ${hold.task_state}${hold.current_holder ? `, leased to ${hold.current_holder}` : ''}. You hold no lease on it: do not hand it back (lease_release) or write checkpoints for it.`;
}

// The lost-tasks note for the first text of a relaunch: '' when the worker lost nothing.
const lostNote = (w) => w.lostNote || '';

module.exports = { lostNote, decideBranch, restartFirstText, holdForLaunch, leaseField, leaseNote, CLAUDE_RESUME_WINDOW_MS, CODEX_RESUME_WINDOW_MS };
