'use strict';
// commit-wake.cjs: the words a release wake uses for a failed commit of a hand-back (git's reason, who can clear it, the tail that quotes it). Split from release-eval.cjs; no behaviour of its own.
const reviewWake = require('./review-wake.cjs');

// Git's words for a failed commit, as one short quoted fact for a wake: its first line only, an absolute path cut to its last two segments (the file name and its parent),
// control and invisible characters, quotes and a look-alike of belay's own wake line removed (review-wake.cjs `clean`, the one cleaning of words that are data), at most `max`.
// A hook's output is in git's stderr and is text the worker can write: it is never a line of belay's.
const PATH_RE = /(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/]+[\\/])+([^\s'"\\/]+[\\/][^\s'"\\/]+)/g;
function gitWords(text, max = 120) {
  const first = String(text == null ? '' : text).split(/\r\n|[\n\r]/).map((l) => l.trim()).find((l) => l) || '';
  return reviewWake.clean(first.replace(PATH_RE, '.../$1'), max);
}

// Who can clear a failed commit. The worker can fix what is in its own tree (a secret-looking path, a refusing hook, a commit message, the time bound); it cannot clear a stale lock or
// a detached HEAD, give itself an identity or signing, or leave the folder it runs in (its sandbox does not reach .git), and the orchestrator has no git tool: that is the operator's, or
// a Claude Code worker's (it has Bash, and belay's guard only refuses kill, push, stash and drive-root temp).
const WORKER_FIXES = new Set(['secret', 'hook', 'hook-msg', 'bound']);
const commitWho = (e, full) => (WORKER_FIXES.has(e.commit_why) ? 'the worker' : full ? 'the operator (or a Claude Code worker)' : 'the operator');
// ` (git: "<words>")` in what room is left, or '' when there is none worth showing.
function commitReasonTail(e, spare) {
  const words = e.reason ? String(e.reason) : '';
  const open = ' (git: "', close = '")';
  const avail = spare - Buffer.byteLength(open + close, 'utf8');
  if (!words || avail < 12) return '';
  return `${open}${reviewWake.cut(words, avail)}${close}`;
}

// What a recorded E_COMMIT failure says: git's words (already cleaned when recorded), the reason code, and the worker whose release it was. The event's message is { turn, by, why }.
function commitFacts(f) {
  let m = null;
  try { m = JSON.parse(f.message); } catch { m = null; }
  const words = m && typeof m.by === 'string' && m.by ? gitWords(m.by) : null;
  return { ...(words ? { reason: words } : {}), ...(m && typeof m.why === 'string' ? { commit_why: m.why } : {}), ...(f.worker_id ? { worker_id: f.worker_id } : {}) };
}

module.exports = { gitWords, commitWho, commitReasonTail, commitFacts };
