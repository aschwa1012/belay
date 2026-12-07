'use strict';
// worker-cost.cjs -- pure. What a worker row's cost_usd means, in one place. Claude Code reports dollars (`total_cost_usd`); Codex reports tokens
// and no dollars, so a Codex row's cost is not reported, whatever number an older row holds (a store written before this wrote 0 for it). A reader
// that sums or shows a worker's cost asks `reported(row)`: a number for a worker whose substrate reported one, else null ("not priced"), never 0.

const isCodex = (row) => !!row && row.substrate === 'codex';

// The reported cost of a worker row, or null when its substrate reports none or the row records none.
function reported(row) {
  if (!row || isCodex(row) || row.cost_usd == null || !Number.isFinite(Number(row.cost_usd))) return null;
  return Number(row.cost_usd);
}

// A token column as the row records it: a number, or null when it was never recorded (never 0 for a column that is absent).
const n = (x) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? null : Number(x));

// The tokens of a Codex row, uncached input apart from cached input, as the row records them.
const tokensOf = (row) => ({ input_tokens: n(row.input_tokens), cache_read_tokens: n(row.cache_read_tokens), output_tokens: n(row.output_tokens) });

// What a Codex worker's missing dollars are shown as: the tokens it did report; a column it never recorded reads "not recorded", never 0. null for any other row.
function note(row) {
  if (!isCodex(row)) return null;
  const t = tokensOf(row);
  const part = (v, what) => (v == null ? `${what} not recorded` : `${v} ${what}`);
  if (t.input_tokens == null && t.cache_read_tokens == null && t.output_tokens == null) return 'Codex reports tokens, not dollars: tokens not recorded';
  return `Codex reports tokens, not dollars: ${part(t.input_tokens, 'input')}, ${part(t.cache_read_tokens, 'cached')}, ${part(t.output_tokens, 'output')}`;
}

// The workers a total leaves out because they are not priced: { workers, input_tokens, cache_read_tokens, output_tokens } over the Codex rows.
// The token fields add what the rows recorded; a row that recorded none adds nothing and is counted in `unrecorded` (present only when there is one),
// so a total says how many of its workers it could count.
function unpriced(rows) {
  const out = { workers: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 };
  for (const r of rows || []) {
    if (!isCodex(r)) continue;
    const t = tokensOf(r);
    if (t.input_tokens == null && t.cache_read_tokens == null && t.output_tokens == null) out.unrecorded = (out.unrecorded || 0) + 1;
    out.workers += 1; out.input_tokens += t.input_tokens || 0; out.cache_read_tokens += t.cache_read_tokens || 0; out.output_tokens += t.output_tokens || 0;
  }
  return out;
}

module.exports = { reported, note, unpriced, isCodex };
