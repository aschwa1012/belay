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
  const words = s.split(' ');
  const hmax = Math.min(46, Math.floor(max * 0.75));
  let h = 0, head = '';
  while (h < words.length && bytes(head ? `${head} ${words[h]}` : words[h]) <= hmax) head = head ? `${head} ${words[h++]}` : words[h++];
  let t = words.length, tail = '';
  while (t > h && bytes(`${head} ... ${tail ? `${words[t - 1]} ${tail}` : words[t - 1]}`) <= max) tail = tail ? `${words[--t]} ${tail}` : words[--t]; // whole words only: no id or word is left as a fragment
  return tail ? `${head} ... ${tail}` : `${head} ...`;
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
  // A tier is { t, strong }: a strong one still names the reviewer and the cause, so it is kept under the full head (the trigger, which is the fix a re_review integrates,
  // stays in the wake); only when none fits does the caller drop the trigger, and a weak tier is the last resort.
  let tiers = [];
  const w = /E_SELF_REVIEW\b/.test(err) ? (/\bworker (\S+) (?:held|left|committed|wrote)\b/.exec(err) || [])[1] : null;
  if (w) { // the cause is long (the lease, the task, the advice the error already carries): the reviewer and "its own work" say it, with the code
    const who = `reviewer ${w}`, code = 'E_SELF_REVIEW: ';
    tiers = [[`${lead}${code}${who} cannot judge its own work; ${ways[0]}.`, 1], [` ${code}${up(who)} cannot judge its own work; ${ways[0]}.`, 1], [` ${code}${up(who)} cannot judge its own work; ${ways[1]}.`, 1], [` ${code}${up(who)} cannot judge its own work; assign another reviewer${again ? ', then integrate' : ''}.`, 1], [` ${code}The reviewer cannot judge its own work; ${ways[1]}.`, 0]]; // a long id goes before the advice does
  } else {
    const cause = (err || 'no reason').replace(/, so (?:give|integrate after)[^,;]*different worker(?: \([^)]*\))?$/, ''); // the error's own advice gives way to the wake's
    const tail = `. ${up(ways[1])}.`, budget = room - bytes(tail) - 1;
    tiers = [[`${lead}${cause}. ${up(ways[0])}.`, 1], [`${lead}${cause}. ${up(ways[1])}.`, 1], [` ${up(cause)}. ${up(ways[1])}.`, 1], [` ${up(cut(cause, Math.max(24, budget), bytes))}${tail}`, budget >= 48 ? 1 : 0]];
  }
  const hit = tiers.find(([t]) => bytes(t) <= room);
  const last = tiers[tiers.length - 1];
  return { body: (hit || last)[0], core: last[0], tight: !hit || !hit[1] };
}

module.exports = { of };
