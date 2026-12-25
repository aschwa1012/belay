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
//
// A Codex turn that fails (`turn.failed`) is recorded too. It is no finished turn, so `turn` is one more than the row's `turns`: that is how a reader
// tells the turn a Codex worker died in from an earlier error. `subtype` is null. The causes are read from Codex's message by the words below; those of a
// limit and of a sign-in stand in the program file of Codex 0.172, and no real failed turn was seen. Codex's message is in the worker's stream, and
// worker_last_reply returns it as it is.
const WORDS = { usage_limit: 'usage limit', sign_in: 'sign-in failed', overloaded: 'Claude overloaded', api_error: 'API error', model_refused: 'model refused' };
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

const CODEX_USAGE = /\b(?:out of credits|hit your spend cap|has reached its spend limit)\b|^\s*quota exceeded\b/i; // beside USAGE, whose "You've hit your usage limit" Codex says too
const CODEX_SIGN_IN = /\blog out and sign in again\b|\b401 unauthorized\b|\bnot logged in\b/i;
const CODEX_MODEL = /\bmodel\b.{0,100}\b(?:is not supported|does not exist)\b/i;

// Codex's own message of a failed turn (`error` of its `turn.failed`), as it is; '' when it gave none.
const messageOf = (error) => (typeof error === 'string' ? error : error && typeof error.message === 'string' ? error.message : '');
function ofFailed(w, e) {
  if (w.stopRequested || w.parkRequested) return null; // belay is ending the process: the end of its turn is no failure
  const text = messageOf(e.error);
  const cause = USAGE.test(text) || CODEX_USAGE.test(text) ? 'usage_limit' : CODEX_SIGN_IN.test(text) ? 'sign_in' : CODEX_MODEL.test(text) ? 'model_refused' : null;
  return { turn: w.turns + 1, subtype: null, ...(cause ? { cause } : {}) };
}

// The failed turn a worker row's process ended in, or null. A Claude Code turn that ended in an error is one of the row's finished turns, so it is never this.
const failedIn = (row) => (row && row.turn_error && Number(row.turn_error.turn) > (Number(row.turns) || 0) ? row.turn_error : null);
// Whether a restart would only fail the same way: the turn failed on a usage limit or on the sign-in, and only time or the user mends those.
const restartIsVain = (row) => { const te = failedIn(row); return !!te && (te.cause === 'usage_limit' || te.cause === 'sign_in'); };

// What the wake puts in its parenthesis, or null. A row stored before the cause was kept can still say `success`.
const wordsOf = (te) => (Object.hasOwn(WORDS, te.cause || '') ? WORDS[te.cause] : te.subtype && te.subtype !== 'success' ? te.subtype : null);

module.exports = { of, ofFailed, messageOf, failedIn, restartIsVain, wordsOf, cutForMessage };
