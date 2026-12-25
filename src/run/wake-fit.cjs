'use strict';
// wake-fit.cjs — a policy wake's text, fitted to the wake cap with its delivery ref inside it.
//
// The mod's text budget is WAKE_TEXT_MAX (221 bytes) and a claimed wake adds ` (ref xxxxxxxx)` (wake-ref.cjs), so the text itself gets CAP.
// A text built for 221 bytes was cut at its end by the ref, which took the remedy. Here the head (what it is, the task ids whole) and the
// remedy are fixed, and only the quoted middle (a worker's reason, an error's detail) gives way, cut with an ellipsis.

const REF_TAIL_BYTES = 15; // ' (ref xxxxxxxx)'
const WAKE_TEXT_MAX = 221;
const CAP = WAKE_TEXT_MAX - REF_TAIL_BYTES;
const QUOTE_FLOOR = 40; // the room a wording should leave a worker's reason before a shorter wording of the exit is tried
const MIN_QUOTE = 12; // a quoted reason shorter than this says nothing: it is left out and the remedy keeps the room
const bytes = (s) => Buffer.byteLength(s, 'utf8');

// The escalation wake (a worker's own words, quoted). `cut`: review-wake.cjs's. Names the work only when the ids all fit.
function escalationText(e, cut) {
  const d = e.detail;
  const by = d.by || 'a worker';
  const heads = [`belay: escalation (${d.kind}) from ${by}, task ${d.task}${d.task !== e.task_id ? ` (work ${e.task_id})` : ''}`, `belay: escalation (${d.kind}) from ${by}, task ${d.task}`, `belay: escalation (${d.kind}) from a worker, task ${d.task}`]; // the exit words come before the worker's id and the work's id
  const other = d.task !== e.task_id, EX = require('./explain.cjs');
  const exits = d.planned === false ? ['No plan: answer as you see fit.'] : EX.escalationExits(other); // the exit words come from explain.cjs (true in every state the task can reach), not from a list of their own
  const forms = d.planned === false ? [[heads, exits]] : [[other ? heads.slice(1) : heads, EX.escalationExits(other, e.task_id)], [heads, exits]]; // first the words that name the task whose plan to amend (the head then need not name the work too)
  const reason = require('./review-wake.cjs').clean(d.reason || 'no reason', Infinity) || 'no reason'; // the worker's words, as data: the shared cleaner (review-wake.cjs), so no quote look-alike closes the quote and no "belay:" speaks
  const size = bytes(reason);
  // Per form: the first wording that leaves the reason whole; only when none does, the first that leaves it the floor. Then, for either form, the least room that still says something.
  for (const [hs, xs, need] of [...forms.flatMap(([hs, xs]) => [[hs, xs, size], [hs, xs, QUOTE_FLOOR]]), ...forms.map(([hs, xs]) => [hs, [...xs].reverse(), MIN_QUOTE])]) {
    for (const head of new Set(hs)) for (const ex of xs) {
      const room = CAP - bytes(`${head}: "". ${ex}`);
      if (room >= Math.min(need, size)) return `${head}: "${cut(reason, room)}". ${ex}`;
    }
  }
  return cut(`${heads[heads.length - 1]}. ${exits[exits.length - 1]}`, CAP);
}

// A cause cut to `max` bytes with the start (its code) and the end (its final clause, often the remedy) kept; the cut falls on spaces, so no word or id is cut.
function endCut(t, max, cut) {
  if (bytes(t) <= max) return t;
  const words = String(t).split(/\s+/).filter(Boolean);
  const first = words[0] || '';
  if (words.length < 2 || bytes(first) + 4 > max) return wordCut(t, max);
  // Whole words only, so an id in the error is whole or absent: the end first (up to its share, or the last word if that is longer), then the start with what is left.
  const avail = max - 3 - bytes(first);
  const tail = [];
  let tb = 0;
  const share = Math.max(Math.floor(max * 0.45), bytes(words[words.length - 1]) + 1);
  for (let k = words.length - 1; k > 0; k -= 1) { const add = bytes(words[k]) + (tail.length ? 1 : 0) + 1; if (tb + add > Math.min(share, avail)) break; tail.unshift(words[k]); tb += add; }
  const head = [first];
  let hb = bytes(first);
  for (let k = 1; k < words.length - tail.length; k += 1) { const add = bytes(words[k]) + 1; if (hb + add + 3 + tb > max) break; head.push(words[k]); hb += add; }
  return `${head.join(' ')}...${tail.length ? ` ${tail.join(' ')}` : ''}`;
}

// An evaluation's left-out clause `N/M reason (task_list): id, id, ...`: the count, the reason and the pointer stay whole, the list of ids gives way (whole ids, then `...`).
function leftCut(text, max, fallback) {
  const m = /^(.*?\(task_list\))(: .*)?$/.exec(String(text));
  if (!m || bytes(m[1]) > max) return fallback(text, max);
  if (bytes(text) <= max) return text;
  const room = max - bytes(m[1]) - 5;
  if (!m[2] || room < 8) return m[1];
  const ids = m[2].slice(2).split(', ');
  const kept = [];
  for (const id of ids) { if (bytes(`${m[1]}: ${[...kept, id].join(', ')}`) + 3 > max) break; kept.push(id); }
  return kept.length ? `${m[1]}: ${kept.join(', ')}...` : m[1];
}

// The free-text middle (a worker's reason, an error's detail, a title list) is the only thing cut, and it is cut at a word boundary: a whole word is kept or dropped,
// so an id inside it is whole or absent. `cut` for every middle in policy-wakes.cjs; nothing outside a middle is ever altered.
function wordCut(s, max) {
  s = String(s);
  if (bytes(s) <= max) return s;
  if (max <= 3) return '';
  let c = Buffer.from(s, 'utf8').subarray(0, max - 3).toString('utf8').replace(/\uFFFD+$/, '');
  if (c.length < s.length && !/\s/.test(s[c.length])) c = c.replace(/\S+$/, ''); // the cut fell inside a word: that word goes whole
  return `${c.trimEnd()}...`;
}

// A merge refused for a sharer that is not held ends its error with `; sharer <id>`: the id whole when it fits, else left out, and the way out takes what is left.
function sharerBody(error, room) {
  const m = /; sharer (\S+)$/.exec(String(error || ''));
  if (!m) return null;
  const tiers = [`sharer ${m[1]} not held; fix and re-review it, or list it, then integrate again`, `sharer ${m[1]} not held; fix and re-review it or list it`, `sharer ${m[1]} not held; fix or list it`, `sharer ${m[1]} not held`, 'a sharer is not held; fix or list it', 'a sharer is not held'];
  return tiers.find((t) => bytes(t) <= room) || tiers[tiers.length - 1];
}

// A merge refused only for uncommitted changes on top of committed work (integration-policy.cjs refusalText): what is in the way and the way out, whole.
function changesBody(error, room) {
  if (!/^E_PRECONDITION: the judged work of .*those uncommitted changes, then integrate again$/s.test(String(error || ''))) return null;
  const tiers = ['its work is committed, but uncommitted changes in its worktree block the merge: undo or commit them, then integrate again', 'uncommitted changes in its worktree block the merge: undo or commit them, then integrate again', 'undo or commit the uncommitted changes in its worktree, then integrate again', 'undo or commit the changes in its worktree, integrate again'];
  return tiers.find((t) => bytes(t) <= room) || tiers[tiers.length - 1];
}

module.exports = { wordCut, sharerBody, changesBody, CAP, REF_TAIL_BYTES, escalationText, endCut, leftCut };
