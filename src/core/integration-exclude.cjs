'use strict';
// integration-exclude.cjs — what counts as work "merged in from the run" when a task is judged on what it changed itself (files_within_owned,
// the commit-message check).
//
// Trusted: the heads belay RECORDED in the run's integration rows (the newest 50, of any branch). The run's live integration branch `belay/integrate/<run>`
// is a ref every worktree of the repository shares, so a worker could move it over its own commits to hide them; it is used only when belay's record
// explains it: it equals a recorded head, or is behind the newest one recorded for that branch, or an integrate of the run into that branch is open
// (state merging, its process alive) and the live head descends from the head that merge began at (the final head is written only after its checks,
// minutes later). Otherwise it is ignored and the evaluation says the branch is not where belay left it (`anomaly`, shown in the evaluation's `warning`
// and `integration_anomaly`).
// `resolve` -> { exclude: [sha] for `git log --not`, heads: [sha], the candidates for the head a task merged in (the run's own branch first, newest
// first), anomaly: null | {...} }. A run with no integration row costs no git call.

const rows = require('./rows.cjs');
const { safeGit } = require('./git-safe.cjs');
const { stale } = require('./integration-state.cjs');

const SHA = /^[0-9a-f]{40,64}$/;
const KEEP = 50;

const isAncestor = async (a, b, worktree) => {
  const r = await safeGit(['merge-base', '--is-ancestor', a, b], worktree, 30000, {});
  return r.executable && r.exit_code === 0;
};

async function resolve(E, task, worktree) {
  const run = task && task.run_id;
  if (!run) return { exclude: [], heads: [], anomaly: null };
  const branch = `belay/integrate/${run}`;
  const mine = rows.currentAll(E.store, 'integration').filter((i) => i.run_id === run);
  if (!mine.length) return { exclude: [], heads: [], anomaly: null };
  const shas = (i) => [i.head_after, i.head_sha].filter((x) => SHA.test(String(x || ''))); // a merge into a user's branch records where it left the branch in head_after
  const all = mine.filter((i) => shas(i).length);
  const recorded = all.flatMap(shas).slice(-KEEP);
  const own = all.filter((i) => i.into_branch === branch).flatMap((i) => shas(i).reverse());
  const other = all.filter((i) => i.into_branch !== branch).flatMap((i) => shas(i).reverse());
  const newest = own.length ? own[own.length - 1] : null;
  const heads = [...new Set([...own].reverse().concat([...other].reverse()))].slice(0, KEEP);
  let anomaly = null;
  const live = await safeGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], worktree, 30000, {});
  const sha = live.executable && live.exit_code === 0 ? String(live.stdout).trim() : '';
  if (sha && SHA.test(sha) && !recorded.includes(sha)) {
    const open = mine.filter((i) => i.into_branch === branch && i.state === 'merging' && stale(i) !== true && SHA.test(String(i.base_sha || '')));
    if (newest && await isAncestor(sha, newest, worktree)) heads.push(sha); // behind belay's newest head: contained in it
    else if (open.length && (await Promise.all(open.map((i) => isAncestor(i.base_sha, sha, worktree)))).some(Boolean)) heads.unshift(sha); // an open merge explains it: it is the newest head
    else anomaly = { branch, live: sha, recorded: newest, message: `the run's integration branch ${branch} is at ${sha.slice(0, 12)}, not where belay left it${newest ? ` (${newest.slice(0, 12)})` : ' (belay recorded no merge into it)'}; merged work is judged by belay's record only` };
  }
  return { exclude: [...new Set([...recorded, ...heads])], heads, anomaly };
}

module.exports = { resolve };
