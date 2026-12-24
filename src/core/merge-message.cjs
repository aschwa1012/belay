'use strict';
// merge-message.cjs — the message of a merge commit belay makes. It starts with git's own words for a merge, quotes included,
// because commit message checkers let those pass (commitlint skips "Merge branch ..." by default) and hand-written hooks often do.
// The rest comes from the subjects of the commits the merge brings in. They are in the history already, so they are only cut,
// never rewritten: nothing of a task's own text, which stays in the store, is published here.

const G = require('./git.cjs');

const SUBJECT_MAX = 100; // characters; a task id may be a 36-character uuid, so 72 would leave almost nothing for the title
const TITLE_MIN = 12; // a shorter piece of a title says nothing: it is left out
const LISTED_MAX = 20;

const cut = (s, max) => { const c = Array.from(s); return c.length <= max ? s : `${c.slice(0, max - 3).join('').trimEnd()}...`; };

// The subjects of the commits a merge of `sha` adds to HEAD, oldest first. What an earlier merge brought in is not among them, nor
// is a merge commit, whose subject says nothing about the change. [] when git cannot say: the message is then git's line alone.
async function subjectsOf(tree, sha) {
  const r = await G.run(tree, ['log', '--no-merges', '--topo-order', '--reverse', '--no-show-signature', '--encoding=UTF-8', '--format=%s', `HEAD..${sha}`]);
  return r.ok ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

// One commit gives the title; several are listed in the body.
function mergeMessage(branch, subjects) {
  const git = `Merge branch '${branch}'`;
  if (subjects.length > 1) {
    const more = subjects.length - LISTED_MAX;
    return `${git}\n\n${subjects.slice(0, LISTED_MAX).map((s) => cut(`- ${s}`, SUBJECT_MAX)).join('\n')}${more > 0 ? `\n- and ${more} more` : ''}`;
  }
  const room = SUBJECT_MAX - Array.from(git).length - 2;
  const [title] = subjects;
  return title && (room >= TITLE_MIN || Array.from(title).length <= room) ? `${git}: ${cut(title, room)}` : git;
}

module.exports = { mergeMessage, subjectsOf, SUBJECT_MAX };
