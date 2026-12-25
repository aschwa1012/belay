'use strict';
// turn-error.cjs — a Claude Code turn that ended in an error, as the worker row's `turn_error` { turn, subtype, cause? }.
// Recorded only when belay did not cut the turn itself: a park's own interrupt (`afterInterrupt`, worker.cjs onTurnEnd) and a
// worker_message or stand-down interrupt (`w.interrupting`, set before the interrupt goes out, cleared only after the cut turn's
// own result has been handled) end a turn in `error_during_execution` that is not a failure. The stream cannot tell a cut from an
// execution error that coincided, so one that coincides with belay's own interrupt reads as a cut. `e.at` is the parse time of the
// result, compared with the interrupt's own start, so a later turn, parsed after the interrupt returned, is judged on its own.
// The subtype is Claude Code's own word (error_during_execution, error_max_turns, ...); anything else is dropped to null, and so is
// `success`, which is what a turn that failed on the API carries beside `is_error`: its message is in `result`.
//
// `cause` is one of the fixed words below, read from that message and the HTTP status. The message itself is never kept: it can
// hold account details. A message no rule knows gives no cause. A 429 alone is no usage limit: a short rate limit is one too.
const WORDS = { usage_limit: 'usage limit', sign_in: 'sign-in failed', overloaded: 'Claude overloaded', api_error: 'API error' };
const USAGE = /\byou['’]ve (?:hit|reached) your\b.{0,60}\b(?:limit|budget)\b|\b(?:usage|session|weekly|spend) limit reached\b|\bout of (?:extra )?usage\b|\busage credits ran out\b|\bcredit balance (?:is )?too low\b/i;
const SIGN_IN = /\bnot logged in\b|\brun \/login\b|\binvalid api key\b|\binvalid auth token\b|\blogin expired\b|\bauthentication required\b|\bfailed to authenticate\b|\bcould not resolve authentication\b/i;
const OVERLOADED = /\boverloaded\b|\bexperiencing high load\b|\btemporarily limiting requests\b/i;

function causeOf(e) {
  if (e.subtype !== 'success') return null; // an error subtype says it itself, and its `errors` are a diagnostic list, not the turn's message
  const text = String(e.text || '');
  const status = Number.isInteger(e.api_error_status) ? e.api_error_status : null;
  if (USAGE.test(text)) return 'usage_limit';
  if (status === 401 || SIGN_IN.test(text)) return 'sign_in';
  if (status === 529 || OVERLOADED.test(text)) return 'overloaded';
  return status !== null || /^\s*API Error\b/i.test(text) ? 'api_error' : null;
}

// The turn was cut so that a message could follow it (or a stand-down's notice).
const cutForMessage = (w, e) => !!(e.is_error && w.interrupting && e.at >= w.interrupting.at);

function of(w, e, afterInterrupt) {
  if (!e.is_error || afterInterrupt || cutForMessage(w, e)) return null;
  const cause = causeOf(e);
  return { turn: w.turns, subtype: typeof e.subtype === 'string' && e.subtype !== 'success' && /^[a-z][a-z_]{0,47}$/.test(e.subtype) ? e.subtype : null, ...(cause ? { cause } : {}) };
}

// What the wake puts in its parenthesis, or null. A row stored before the cause was kept can still say `success`.
const wordsOf = (te) => (Object.hasOwn(WORDS, te.cause || '') ? WORDS[te.cause] : te.subtype && te.subtype !== 'success' ? te.subtype : null);

module.exports = { of, wordsOf, cutForMessage };
