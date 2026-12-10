'use strict';
// The words of the E8 wake when a review or re_review step fails (the reviewer judged the work, or cannot take the task: dead, missing, no tree). Belay hands the
// review to nobody else: the wake names the reviewer and the cause and says what the orchestrator does. For a re_review that includes integrating the fix once the
// new review holds, because the plan does not merge it after another reviewer's hold. Pure; policy-wakes.cjs calls it for these two steps and uses its general E8 words
// when it answers null. `tight` says the text did not fit under the full head, so the caller tries again with the head that leaves out the trigger.

const STEPS = new Set(['review', 're_review']);
const up = (s) => s[0].toUpperCase() + s.slice(1);

// The cause cut to `max` bytes, keeping its start (which reviewer) and its end (a cause names itself last), cut at word boundaries.
function cut(s, max, bytes) {
  if (bytes(s) <= max) return s;
  const head = s.slice(0, Math.min(40, Math.floor(max * 0.6))).replace(/\s+\S*$/, '');
  let tail = s.slice(-Math.max(8, max - bytes(head) - 5));
  while (bytes(`${head} ... ${tail}`) > max && tail.length > 1) tail = tail.slice(1);
  const sp = tail.indexOf(' ');
  return `${head} ... ${sp > -1 && sp < tail.length - 6 ? tail.slice(sp + 1) : tail}`;
}

function of(d, room, bytes) {
  if (!d || !STEPS.has(d.step)) return null;
  const err = String(d.error || '').replace(/\s+/g, ' ').trim();
  if (/(?:stopped|killed) by [^;]+; (?:task_assign the task|lifted by)/.test(err)) return null; // a stop belay does not undo has its own way out (task_assign), told by the general words
  const again = d.step === 're_review';
  const ways = /has no belay worktree/.test(err)
    ? [`assign a named reviewer${again ? ', then integrate the fix once it holds' : ''}`, `assign a named reviewer${again ? ', then integrate' : ''}`]
    : [`spawn or assign another reviewer${again ? ', then integrate the fix once it holds' : ''}`, `assign another reviewer${again ? ', then integrate once it holds' : ''}`];
  const lead = ` Step ${d.step} failed: `;
  let tiers = [];
  if (/E_SELF_REVIEW\b/.test(err)) {
    const w = (/\bworker (\S+) (?:held|left|committed|wrote)\b/.exec(err) || [])[1];
    const who = w ? `reviewer ${w}` : 'the reviewer';
    tiers = [`${lead}${who} cannot judge its own work; ${ways[0]}.`, ` ${up(who)} cannot judge its own work; ${ways[0]}.`, ` ${up(who)} cannot judge its own work; ${ways[1]}.`, ` ${up(who)} judged its own work; ${ways[1]}.`, ` The reviewer cannot judge its own work; ${ways[1]}.`]; // a long id goes before the advice does
  } else {
    const cause = err || 'no reason';
    tiers = [`${lead}${cause}. ${up(ways[0])}.`, `${lead}${cause}. ${up(ways[1])}.`, ` ${cause[0].toUpperCase() + cause.slice(1)}. ${up(ways[1])}.`];
    const tail = `. ${up(ways[1])}.`;
    tiers.push(` ${up(cut(cause, Math.max(24, room - bytes(tail) - 1), bytes))}${tail}`);
  }
  const body = tiers.find((t) => bytes(t) <= room);
  return { body: body || tiers[tiers.length - 1], core: tiers[tiers.length - 1], tight: body !== tiers[0] };
}

module.exports = { of };
