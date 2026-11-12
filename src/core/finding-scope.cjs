'use strict';
// finding-scope.cjs — which of a review's findings a task's fix or follow-up carries when the review judged several tasks. One review has one
// list of findings, and a fix for one of the covered tasks that quotes all of them sends its builder after another task's code. A finding that
// names a path (file, path, location or where, a trailing :line removed) belongs to the covered tasks whose files own that path, or whose
// worktree holds it; a finding that names no path, or a path no covered task owns, belongs to every covered task, so none is ever dropped.
// A review that judged one task is not scoped at all. Pure but for the task rows it is given.

const { within, normalise } = require('./evaluate.cjs');

const WHERE = ['file', 'path', 'location', 'where'];
const arr = (v) => (Array.isArray(v) ? v : []);

const strip = (p) => p.trim().replace(/\\/g, '/').replace(/[.,;)\]]+$/, '').replace(/:\d+(?::\d+)?(?:-\d+)?$/, '').replace(/^[(\[]+/, '');
// Every path a finding names: each of its path fields whole (a path may hold spaces), and, when a field names several (`src/a/x.cjs:3 and src/b/y.cjs:9`),
// each path-like word of it (one with a slash, or an extension). A finding is owned by the union over all of them, so a field naming two tasks' files reaches both.
function pathsOf(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return [];
  const out = new Set();
  for (const k of WHERE) {
    const v = f[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    out.add(strip(v));
    for (const w of v.split(/[\s,;]+/)) if (/[\\/]|\.[A-Za-z0-9]+(?::\d+)?$/.test(w)) out.add(strip(w));
  }
  return [...out].filter(Boolean);
}
const pathOf = (f) => pathsOf(f)[0] || null;

// True when `p` is inside task `t`: its worktree (an absolute path under it) or one of its owned paths (a relative one).
function inTask(p, t) {
  const wt = t && t.worktree && typeof t.worktree.path === 'string' ? normalise(t.worktree.path) : null;
  const np = normalise(p);
  if (wt && (np === wt || np.startsWith(`${wt}/`))) return true;
  return within(p, arr(t && t.files_owned));
}

// -> { findings: the ones task `mine` carries, others: how many name another covered task's files only, n: covered tasks }.
// `covered`: the rows of the review's depends_on (members); `mine`: the member this fix or follow-up is for.
function scope(findings, covered, mine, perTask = false) {
  const all = arr(findings);
  const n = covered.length;
  if (n < 2) return { findings: all, others: 0, n };
  if (perTask) return { findings: all, others: 0, n, perTask: true }; // the reviewer assigned them: this task's own verdict, not scoped by path
  const out = [];
  let others = 0;
  for (const f of all) {
    const ps = pathsOf(f);
    const owners = ps.length ? covered.filter((t) => ps.some((p) => inTask(p, t))) : [];
    if (!owners.length || owners.some((t) => t.id === mine.id)) out.push(f);
    else others += 1;
  }
  return { findings: out, others, n };
}

// What a task is given, in words: the one definition the fix, the follow-up and the re-review all say.
const CONCERN = 'those naming a path in its files or tree, those naming no path, and those naming a path no covered task owns';

// The sentence that tells a builder what it was and was not given, or '' for a review of one task.
function header(review, covered, mine, s) {
  if (s.n < 2) return '';
  if (s.perTask) return `Review ${review.id} judged ${s.n} tasks (${covered.map((t) => t.id).join(', ')}); this task is ${mine.id}, and below is its verdict on it.\n`;
  const more = s.others ? ` ${s.others} finding${s.others === 1 ? '' : 's'} name${s.others === 1 ? 's' : ''} only files of the other task${s.n > 2 ? 's' : ''} and ${s.others === 1 ? 'is' : 'are'} not quoted here.` : '';
  const none = s.findings.length ? '' : ` No finding concerns this task's files: check this task against the review's summary and hand back, and the re-review judges it.`;
  return `Review ${review.id} judged ${s.n} tasks (${covered.map((t) => t.id).join(', ')}); this task is ${mine.id}. Below are the findings that concern it: ${CONCERN}.${more}${none}\n`;
}

module.exports = { scope, header, pathOf, pathsOf, inTask, CONCERN };
