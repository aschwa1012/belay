'use strict';
// stall-text.cjs — the words of a stall wake, shared by the time wake and the headless idle close (stall-wake.cjs): the readings of stall-quiet.cjs
// (`st`: stallOf's answer filled out, `halts`: haltedOf's) put into one text within the wake cap, fewer ids named and the rest counted, an id never cut.

const PW = require('./policy-wakes.cjs');
const SQ = require('./stall-quiet.cjs');

const IDS = 8; // task ids named in one wake; the rest are counted
const names = (ids, k) => `${ids.slice(0, k).join(', ')}${ids.length > k ? `, and ${ids.length - k} more` : ''}`;

// A text over the cap, cut back to the last segment that fits whole: an id is never cut in the middle.
function wholeCut(text) {
  const cap = PW.WAKE_TEXT_MAX;
  if (Buffer.byteLength(text) <= cap) return text;
  const parts = text.replace(/\.$/, '').split('; ');
  let n = parts.length;
  while (n > 1 && Buffer.byteLength(`${parts.slice(0, n).join('; ')}; and ${parts.length - n} more`) > cap) n -= 1; // whole parts only, the rest counted
  const out = `${parts.slice(0, n).join('; ')}; and ${parts.length - n} more`;
  return Buffer.byteLength(out) <= cap ? out : require('./review-wake.cjs').cut(text, cap);
}

const NONE = { open: [], handed: [], unmerged: [], waiting: [], paused: [], due: [], onPause: [], unknown: [] };
// Every task id a reading names, once.
function idsOf(st, halts) {
  const more = st.due.concat(st.onPause, st.unknown).map((x) => x.id).filter(Boolean);
  const waitIds = st.waiting.concat(st.paused).map((w) => w.split(' ')[1]).filter(Boolean); // a held step names its task: ids come from the step rows
  const ids = st.open.concat(st.handed, st.unmerged, more, waitIds, halts.map((h) => h.task), st.waiting.map(heldTask).filter((id) => id && (st.runTasks || []).includes(id))).filter((id, i, a) => a.indexOf(id) === i);
  return ids;
}
// A held step whose wait names a busy worker. These readings exist only when no worker of the run moves (stall-quiet.cjs quietOf), so that holder
// is not moving: between turns (idle, stopped, dead) or mid-turn by its row on a stream past its bound (silent, a Codex command over twenty minutes).
// The words say "not moving", which is true of all of those, never "not mid-turn". A wait on a tree keeps its own wording.
const onHolder = (w) => /\(\S+ busy with \S+\)$/.test(w);
const heldTask = (w) => (/\(\S+ busy with (\S+)\)$/.exec(w) || [])[1]; // the task the busy holder still holds: named with the step's own

// -> the text. `lead`: its opening, `stale`: a worker is mid-turn on a stream gone quiet, `tail`: closing words counted in the cap, `everyKind`: when the cap would drop a whole kind of work, name every kind with fewer ids (the close; the time wake keeps its counted parts).
function compose({ st, halts, lead, stale = false, tail = '', everyKind = false }) {
  const ids = idsOf(st, halts);
  const KINDS = [[st.open.length + st.handed.length, 'open or handed back', st.open.concat(st.handed)], [st.unmerged.length, 'done, not landed', st.unmerged], [st.waiting.length + st.paused.length, 'held steps', []], [st.due.length, 'due steps', st.due.map((x) => x.id).filter(Boolean)], [st.onPause.length, 'on a pause', st.onPause.map((x) => x.id).filter(Boolean)], [st.unknown.length, 'cause unknown', st.unknown.map((x) => x.id).filter(Boolean)]];
  const build = (k, short = false, counted = false) => {
    const seg = [];
    if (st.open.length || st.handed.length) seg.push(`${st.open.length + st.handed.length} open or handed back, nobody assigned (waits on you): ${names(st.open.concat(st.handed), k)}`);
    if (st.unmerged.length) seg.push(`${st.unmerged.length} done, not landed${k >= IDS && !short && !counted ? ' (not merged, or merged with checks failed or unfinished)' : ''}, no step or fix round at work (waits on you): ${names(st.unmerged, k)}`);
    if (st.paused.length) seg.push(`step held on E_NOT_NOW, waits on the pause: ${st.paused.slice(0, k).join(', ')}`);
    if (st.waiting.length) seg.push(`step held on E_NOT_NOW (waits on ${st.waiting.some(onHolder) ? 'you: its holder is not moving' : 'belay'}): ${st.waiting.slice(0, k).map((w) => (short ? w.replace(/, tree of \S+\)/, ')') : w)).join(', ')}`);
    if (st.waiting.some((w) => / \(tree_\w+/.test(w))) seg.unshift(seg.pop()); // a wait on a tree names its holder: first, so the wake's cap cuts the open tasks and not it
    const list = (xs) => `${xs.slice(0, k).map((x) => x.text).join(', ')}${xs.length > k ? `, and ${xs.length - k} more` : ''}`;
    if (st.due.length) seg.push(`${st.due.length} step due, not taken (waits on belay): ${list(st.due)}`);
    if (st.onPause.length) seg.unshift(`waits on the pause: ${list(st.onPause)}`); // first: the cap cuts the open tasks, not what is held on a person's pause
    if (st.unknown.length) seg.push(`cause unknown: ${list(st.unknown)}`);
    if (counted) { // the other kinds as counts (`counted` an array: that many ids of each kind put back), so a halted id keeps its remedy
      seg.length = 0;
      seg.push(...KINDS.map(([c, label, xs], j) => [c, label, xs, (Array.isArray(counted) && counted[j]) || 0]).filter((x) => x[0]).map(([c, label, xs, t]) => `${c} ${label}${t ? `: ${xs.slice(0, t).join(', ')}${c > t ? `, and ${c - t} more` : ''}` : ''}`));
    }
    if (halts.length) { const hs = halts.slice(0, k).map((h) => `${h.task} (${h.kind}${h.on ? ` on ${h.on}` : ''}${h.state === 'done' ? ', done' : ''})`); seg.unshift(`halted, unanswered (waits on you): ${hs.join(', ')}${halts.length > k ? `, and ${halts.length - k} more` : ''}${short ? '' : `; ${SQ.liftWords(halts)}`}`); }
    return `${lead}, ${stale ? 'no worker with a fresh stream' : 'no worker mid-turn'}${st.due.length ? '' : ', no step due'}; ${seg.join('; ')}.${tail}`;
  };
  let k = IDS, text = build(k);
  while (k > 1 && Buffer.byteLength(text) > PW.WAKE_TEXT_MAX) text = build(--k); // fewer ids named, the rest counted
  let countedAt = 0;
  for (let n = IDS; halts.length && n > 0 && Buffer.byteLength(text) > PW.WAKE_TEXT_MAX; n--) { const t = build(n, false, true); if (Buffer.byteLength(t) <= PW.WAKE_TEXT_MAX) { text = t; countedAt = n; } } // other kinds give up their ids before the remedy goes
  if (countedAt) { // then the room left: one more id of each kind in turn, each only while the text fits
    const take = KINDS.map(() => 0);
    for (let round = 1; round <= IDS; round++) for (let j = 0; j < KINDS.length; j++) { const was = take[j]; for (const to of [was + 1, KINDS[j][2].length]) if (to > was && to <= KINDS[j][2].length) { take[j] = to; if (Buffer.byteLength(build(countedAt, false, take)) <= PW.WAKE_TEXT_MAX) break; take[j] = was; } } // the next id, else the whole list (no "and more")
    text = build(countedAt, false, take);
  }
  for (let s = IDS; Buffer.byteLength(text) > PW.WAKE_TEXT_MAX && s > 0; s--) text = build(s, true); // then without the tree names and the lift words
  if (Buffer.byteLength(text) > PW.WAKE_TEXT_MAX && wholeCut(text).split('; ').length <= 2) { // the cut keeps no task at all: counts by kind and whole ids, no explanation
    const kinds = [[st.open.length + st.handed.length, 'open or handed back'], [st.unmerged.length, 'done, not landed'], [st.waiting.length + st.paused.length, 'held steps'], [st.due.length, 'due steps'], [st.onPause.length, 'on a pause'], [st.unknown.length, 'cause unknown'], [halts.length, 'halted']].filter((x) => x[0]).map((x) => `${x[0]} ${x[1]}`).join(', ');
    for (let n = ids.length; n >= 0; n--) { text = `${lead}; ${kinds}: ${names(ids, n)}.${tail}`; if (n === 0 || Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX) break; }
  }
  if (everyKind && Buffer.byteLength(text) > PW.WAKE_TEXT_MAX) { // still over the cap: if the cut would drop a whole kind of work, name every kind with fewer ids each
    const per = [['halted', halts.map((h) => h.task)], ['open or handed back', st.open.concat(st.handed)], ['done, not landed', st.unmerged], ['held steps', st.waiting.concat(st.paused).map((w) => w.split(' ')[1])], ['due steps', st.due.map((x) => x.id)], ['on a pause', st.onPause.map((x) => x.id)], ['cause unknown', st.unknown.map((x) => x.id)]]
      .map(([label, xs]) => [label, xs.length, xs.filter(Boolean)]).filter((x) => x[1]);
    const cut = wholeCut(text);
    if (per.some((p) => p[2][0] && !cut.includes(p[2][0]))) {
      // Counts by kind first, then ids kind by kind, one more id of each in turn, each only while the text fits; the closing words last, if they fit.
      const render = (take, end) => `${lead}; ${per.map(([label, c, xs], j) => `${c} ${label}${take[j] ? `: ${xs.slice(0, take[j]).join(', ')}${c > take[j] ? `, and ${c - take[j]} more` : ''}` : ''}`).join('; ')}.${end}`;
      const fits = (take, end) => Buffer.byteLength(render(take, end)) <= PW.WAKE_TEXT_MAX;
      const take = per.map(() => 0);
      for (let round = 1; round <= IDS; round++) for (let j = 0; j < per.length; j++) if (take[j] < per[j][2].length) { take[j] += 1; if (!fits(take, '')) take[j] -= 1; }
      text = render(take, fits(take, tail) ? tail : '');
    }
  }
  return wholeCut(text);
}

module.exports = { compose, idsOf, names, wholeCut, NONE, IDS };
