'use strict';
// notices-unread.cjs: what `belay notices` says when it could not read the notes. The memory reads need the operator check (src/core/operator-check.cjs);
// permissions, workers, verdicts and merges do not. So a refusal costs the notes part only: the rest is answered, with
//
//   not_read  { what, code, cause, why, do }   what is missing, the error's code and the check's cause, why in words, and what the user can do
//
// The exit code stays 0: everything listed is true, and the gap is said in the text and in the JSON. Any other failed read is still the command's failure,
// except the held notes', which never was one: it is said here too.

const refused = (e) => !!(e && e.detail && e.detail.reason === 'operator_check');
const ALL = 'notes, search failures, changes of the merge checks and files changed while a researcher ran commands';
const START = 'Run belay notices in another terminal, opened from the Start menu, or here once the run has ended'; // the check is the live owner's: with no owner there is none

function describe(e, what) {
  const code = (e && e.code) || 'E_INTERNAL';
  if (!refused(e)) return { what, code, cause: null, why: String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 300), do: 'Run belay notices again' };
  const { operator_cause: cause = null, operator_reason: reason = null, hint = null } = e.detail;
  if (!cause) return { what, code, cause, why: `belay could not check who runs this terminal${reason ? ` (${String(reason).slice(0, 200)})` : ''}`, do: 'Run belay notices again; it is checked anew each time' };
  return { what, code, cause, why: 'belay cannot tell this terminal from one of its workers', do: hint || START };
}

// `--without-notes`: the caller (the panel, between its full reads) asked for the answer without the parts that need the operator check, so the owner lists no
// connections and processes for it. The answer names the kinds it did not look for in `left_out.kinds`; the caller keeps those from its last full read. Never `not_read`:
// nothing failed. step_queued and review_unassigned need no check, but are left out with the rest and come with the full read.
const LEFT_OUT = ['notes_unembedded', 'holds_unreadable', 'notes_held', 'run_disputed', 'review_running', 'review_ended', 'reports_unjudged', 'notes_stranded', 'memory_wrapup',
  'scrub_alarm', 'scrub_owed', 'scrub_failed', 'scrub_dropped', 'stage_overrun', 'merge_checks_changed', 'researcher_changed', ...require('./notices-searchlog.cjs').KINDS, 'step_queued', 'review_unassigned'];

// The memory reads of one command. After a refusal the rest are not asked: each would cost another check of about a second and get the same answer.
function reader({ leaveOut = false } = {}) {
  let stop = leaveOut;
  let gap = null;
  return {
    leftOut: () => (leaveOut ? { left_out: { kinds: LEFT_OUT } } : {}),
    async read(fn, empty, { optional = null } = {}) {
      if (stop) return empty;
      try { return await fn(); } catch (e) {
        if (refused(e)) { stop = true; gap = describe(e, ALL); return empty; }
        if (!optional || (e && e.code === 'E_OWNER_LOST')) throw e; // a lost owner is the batch's to take again (read-batch.cjs)
        gap = describe(e, optional);
        return empty;
      }
    },
    gap: () => gap,
  };
}

const text = (g) => `NOT READ: ${g.what}. ${g.why.replace(/\.$/, '')}. ${g.do.replace(/\.$/, '')}.`;

const LEFT_OUT_TEXT = `left out as asked (--without-notes): ${ALL}, and plan steps and reviews that have waited long`;

module.exports = { reader, text, LEFT_OUT_TEXT };
