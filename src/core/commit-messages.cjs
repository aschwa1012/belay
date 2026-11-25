'use strict';
// commit-messages.cjs — the hand-back check on commit messages (decision 0058). A commit a task added (base..HEAD of its tree, less
// what a belay integration branch already holds) whose message carries a `Co-Authored-By` trailer or a "Generated with [Claude Code]"
// footer fails the evaluation, naming the commits and giving the rewrite. On by default; a run that wants such lines states
// allow_commit_attribution. It runs one bounded `git log` and writes nothing. A tree that is not a repository, or a base that does not
// resolve, is not judged here (files_within_owned reports an unresolvable base); a pass is a small fact on the results, never a check,
// so a task's checks are what they were.

const { safeGit } = require('./git-safe.cjs');

const LIMIT = 500; // commits read; a longer range is judged on the newest ones and says so
const LIST_TAIL = 4 * 1024 * 1024;
// A test seam, honoured only when BELAY_TEST_SEAMS=1: a smaller output limit, so a log past it can be made without 4 MB of messages.
const tailLimit = () => (process.env.BELAY_TEST_SEAMS === '1' && Number(process.env.BELAY_COMMIT_LOG_TAIL) > 0 ? Number(process.env.BELAY_COMMIT_LOG_TAIL) : LIST_TAIL);
const TRAILER = /^\s*co-authored-by\s*:/i;
const GENERATED = /^[^A-Za-z0-9]*generated with \[?claude code\]?/i; // the footer form, with its optional emoji; a subject that mentions it is not one

// The lines of one message that carry attribution: [{ line, kind }].
function linesIn(message) {
  const out = [];
  for (const raw of String(message).split(/\r?\n/)) {
    const line = raw.trim();
    if (TRAILER.test(line)) out.push({ line: line.slice(0, 160), kind: 'co-authored-by' });
    else if (GENERATED.test(line)) out.push({ line: line.slice(0, 160), kind: 'generated-with' });
  }
  return out;
}

// The commits the task added: base..HEAD, but not what the run's own integration branch holds or an integration row of the run recorded (`exclude`: refs
// and shas, missing ones ignored), so commits it merged in from the run's branch (which it cannot rewrite) are not charged to it. -> { notJudged: reason } when git cannot say (its output passed the limit, or it failed), else { checked, commits, truncated }.
async function scan(worktree, baseSha, headSha, exclude = []) {
  const r = await safeGit(['log', '--ignore-missing', `-n${LIMIT + 1}`, '--format=%H%x1f%P%x1f%B%x1e', `${baseSha}..${headSha}`, ...(exclude.length ? ['--not', ...exclude] : [])], worktree, 30000, { tail: tailLimit() });
  if (r.truncated) return { notJudged: `git log listed more than ${tailLimit()} bytes of commit messages, so they are not known whole` };
  if (!r.executable || r.exit_code !== 0) return { notJudged: `git log failed${r.exit_code != null ? ` (exit ${r.exit_code})` : ''}` };
  const recs = String(r.stdout).split('\x1e').map((x) => x.replace(/^\s+/, '')).filter(Boolean);
  const truncated = recs.length > LIMIT;
  const commits = [], records = [];
  for (const rec of recs.slice(0, LIMIT)) {
    const [sha, parents, ...rest] = rec.split('\x1f'), msg = rest.join('\x1f');
    records.push({ sha, parents: String(parents).trim().split(/\s+/).filter(Boolean).length, message: msg }); // for commit-convention.cjs
    const lines = linesIn(msg);
    if (lines.length) commits.push({ sha, subject: msg.split(/\r?\n/)[0].slice(0, 120), lines });
  }
  return { checked: Math.min(recs.length, LIMIT), commits, records, truncated };
}

// A way out that needs no editor and no terminal, with the base filled in. Only the commits that carry a line are rewritten, and merges are kept
// (--rebase-merges), so a merge of the run's branch stays a merge and the other branch's commits keep their shas. Tried in Git Bash.
const PATTERN = '^[[:space:]]*co-authored-by[[:space:]]*:|^[^A-Za-z0-9]*generated with \\[?claude code';
const REWRITE = `if git log -1 --format=%B | LC_ALL=C grep -qiE '${PATTERN}'; then git log -1 --format=%B | LC_ALL=C grep -viE '${PATTERN}' | git commit --amend -F -; fi`;
const remedy = (baseSha, n) => `Rewrite ${n === 1 ? 'that commit message' : 'those commit messages'} without such lines. For the last commit alone: git commit --amend -m "<the message without them>". For several: git rebase --rebase-merges ${String(baseSha).slice(0, 12)} --exec "${REWRITE}" (no editor is needed; never git rebase -i). If a message is only the trailer, nothing is left of it and the rebase stops there: run git commit --amend -m "<a subject>" and then git rebase --continue. Then hand back again. This run does not allow such lines; a run that wants them states allow_commit_attribution: true in its spec`;

// The check to add to an evaluation, or { fact } for the results when it passed, or null when not judged.
// opts.attribution false (a run that allows such lines) leaves the attribution check and fact out; `convention` (commit-convention.cjs, a fact only) is
// returned either way, as is whatever else the call returns. opts.belayHeads: the shas belay itself committed for a Codex worker.
async function check(worktree, refs, exclude = [], opts = {}) {
  if (!refs || refs.failed) return null;
  const t0 = Date.now();
  const s = await scan(worktree, refs.base_sha, refs.head_sha, exclude);
  if (s.notJudged && opts.attribution === false) return { convention: { judged: 0, count: 0, rules: require('./commit-convention.cjs').RULES, not_judged: s.notJudged } }; // the run allows such lines: nothing to fail, only a note
  if (s.notJudged) { // as files_within_owned does when it cannot know the changed set whole: a check that could not judge, which does not pass
    return { check: { kind: 'commit_messages', executable: false, ms: Date.now() - t0, passed: false, detail: { reason: `commit messages not judged: ${s.notJudged}`, base_sha: refs.base_sha, head_sha: refs.head_sha } } };
  }
  const common = { base_sha: refs.base_sha, head_sha: refs.head_sha, ...(s.truncated ? { truncated: true } : {}) };
  const convention = { ...require('./commit-convention.cjs').evaluate(s.records, opts.belayHeads || []), ...(s.truncated ? { truncated: true } : {}) };
  if (opts.attribution === false) return { convention };
  if (!s.commits.length) return { fact: { checked: s.checked, ...common }, convention };
  const first = s.commits[0];
  return {
    convention,
    check: {
      kind: 'commit_messages', executable: true, ms: Date.now() - t0, passed: false,
      detail: {
        reason: `${s.commits.length} commit${s.commits.length === 1 ? '' : 's'} added by this task carr${s.commits.length === 1 ? 'ies' : 'y'} a Co-Authored-By or "Generated with" line (${first.sha.slice(0, 8)} "${first.subject}": ${first.lines[0].line}). ${remedy(refs.base_sha, s.commits.length)}`,
        commits: s.commits.slice(0, 20), ...common,
      },
    },
  };
}

module.exports = { check, linesIn, scan, remedy, REWRITE };
