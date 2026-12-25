'use strict';
// finding-quote.cjs -- the findings a fix's or a follow-up's spec quotes from its reviews. All the reviews share one byte cap. Blocking
// findings are placed first, a finding is quoted whole or left out, and what is left out is counted per review with the call that reads it.
// The call is task_list with task_ids: the one listing every worker has (src/mcp/tools.cjs), and it answers a review's hand-back whole.

const MAX = 4096; // bytes of findings: a hand-back's own limit (methods-task.cjs), so one review's findings fit and only several reviews can pass it
const CUT = ' ... (cut short)';

const isBlocking = (f) => !!f && typeof f === 'object' && typeof f.severity === 'string' && f.severity.trim().toLowerCase() === 'blocking';

// At most `max` bytes of `text`, never ending inside a character.
function clip(text, max) {
  const b = Buffer.from(text, 'utf8');
  let n = Math.min(max, b.length);
  while (n > 0 && (b[n] & 0xc0) === 0x80) n -= 1;
  return b.subarray(0, n).toString('utf8');
}

function pointer(review_id, left, cut) {
  if (!left.length && !cut) return [];
  const blocking = left.filter((x) => x.blocking).length;
  const more = left.length ? `${left.length} more finding${left.length === 1 ? '' : 's'}${blocking ? ` (${blocking} blocking)` : ''} not quoted here` : 'One finding is cut short';
  return [`${more}: call task_list with task_ids ["${review_id}"] and read handoff.result before you start.`];
}

// `groups`: [{ review_id, findings }], one per review; `lineOf` renders a finding as text. -> one text per group ('' when it has no finding).
function quoteFindings(groups, lineOf, max = MAX) {
  const items = groups.flatMap((g, group) => g.findings.map((f, at) => ({ group, at, blocking: isBlocking(f), text: lineOf(f) })).filter((x) => x.text));
  // Blocking first; then each review's first finding, each one's second, so a long review does not keep another's out.
  items.sort((a, b) => (b.blocking - a.blocking) || (a.at - b.at) || (a.group - b.group));
  let used = 0, blockingLeft = false;
  for (const x of items) {
    x.line = `- ${x.text}`;
    if (!used && Buffer.byteLength(x.line, 'utf8') > max) { x.line = `${clip(x.line, max - CUT.length)}${CUT}`; x.cut = true; } // over the cap on its own: cut and marked, never dropped
    const size = Buffer.byteLength(x.line, 'utf8') + (used ? 1 : 0);
    x.shown = used + size <= max && (x.blocking || !blockingLeft); // a lesser finding never takes the place of a blocking one that did not fit
    if (x.shown) used += size; else if (x.blocking) blockingLeft = true;
  }
  return groups.map((g, group) => {
    const own = items.filter((x) => x.group === group);
    const shown = own.filter((x) => x.shown);
    return [...shown.map((x) => x.line), ...pointer(g.review_id, own.filter((x) => !x.shown), shown.some((x) => x.cut))].join('\n');
  });
}

module.exports = { quoteFindings, isBlocking, MAX };
