'use strict';
// tree-modules.cjs — what a new tree gets from the main checkout beside git's files. node_modules is copied, so nothing done in the
// tree (a clean install, a delete, a tool that patches a package) reaches the user's own folder. When a copy cannot be made (no time
// left, little disk space, a file that cannot be read) the tree gets a link to the user's folder instead, recorded in `junctions`
// with the reason and the time the try took; check-unlink.cjs guards such a tree. Any other folder the operator names is a link, as asked.

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { err } = require('./errors.cjs');
const G = require('./git.cjs');

const ROOM_MS = 100000; // of the 120 s a tool call has: the copy, or a copy cut at its limit and the deletion of what it made
const COPY_SHARE = 0.55; // of the room, the copy's limit: deleting a partial copy took up to 0.6 of the time spent copying it

// Copies <top>/<rel> to <wtPath>/<rel>, which exists and is empty. Throws, with nothing left behind but an empty place, when it cannot.
async function copyModules(top, wtPath, rel, ms) {
  const stop = new Int32Array(new SharedArrayBuffer(4)), t0 = Date.now();
  let late = false, answer = null, failed = null;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { late = true; Atomics.store(stop, 0, 1); }, ms);
    new Worker(require('./tree-modules-copy.cjs').file, { workerData: { top, tree: path.resolve(wtPath), rel, stop } })
      .on('message', (m) => { answer = m; }).on('error', (e) => { failed = e.message; }).on('exit', () => { clearTimeout(timer); resolve(); });
  });
  const why = late ? `the copy was not done in ${Math.round(ms / 1000)} s` : failed || (answer ? answer.error : 'the copy ended without an answer');
  if (!why) return { path: G.fwd(path.join(wtPath, rel)), ...answer, ms: Date.now() - t0 };
  await fs.promises.rm(path.join(wtPath, rel), { recursive: true, force: true, maxRetries: 5 }); // takes links inside as links
  throw new Error(why);
}

// Gives the tree each folder of `list` that the main checkout has and git ignores in the tree. `rec` ({ junctions, junctions_skipped?,
// copied? }) is filled as each is made, so a failure part way leaves the caller's rollback a full list. `roomMs`: the time the call has left
// for this. Listed as in flight until it is done, so a run that ends on its own does not cut it.
const fillTree = (...args) => require('./git-inflight.cjs').track(['copy of node_modules'], fill(...args));
async function fill(top, wtPath, list, rec, { roomMs = ROOM_MS } = {}) {
  const copyMs = Math.min(roomMs, ROOM_MS) * COPY_SHARE;
  const skip = (p, reason) => { if (rec.junctions_skipped) rec.junctions_skipped.push({ path: p, reason }); };
  const ignored = async (rel) => { if ((await G.run(wtPath, ['check-ignore', '-q', '--', rel])).ok) return true; skip(rel, 'git does not ignore it here, so git status would list its contents'); return false; };
  for (const rel of list) {
    const target = path.join(top, rel), place = path.join(wtPath, rel);
    if (!fs.existsSync(target)) continue; // nothing to give: not a skip worth recording, so the reply stays silent about it
    if (fs.existsSync(place)) { skip(rel, 'the worktree already has this path from git'); continue; }
    fs.mkdirSync(path.dirname(place), { recursive: true });
    const t0 = Date.now();
    let failed = null;
    if (path.basename(rel) === 'node_modules') {
      fs.mkdirSync(place);
      if (!(await ignored(rel))) { fs.rmdirSync(place); continue; }
      try {
        if (copyMs <= 0) { fs.rmdirSync(place); throw new Error('the call had no time left for a copy'); }
        const made = await copyModules(top, wtPath, rel, copyMs);
        (rec.copied = rec.copied || []).push(made);
        if (made.unbuilt) { made.unbuilt = await require('./unbuilt-packages.cjs').ignored(wtPath, made.unbuilt); if (!made.unbuilt.length) delete made.unbuilt; }
        continue;
      } catch (e) { failed = { reason: e.message, ms: Date.now() - t0 }; }
    }
    fs.symlinkSync(target, place, process.platform === 'win32' ? 'junction' : 'dir');
    if (!(await ignored(rel))) { fs.unlinkSync(place); continue; }
    rec.junctions.push({ path: G.fwd(place), target: G.fwd(target), ...failed });
  }
  return rec;
}

// The recorded junctions that are still a link, or gone. One that is a real folder now (npm install puts its own node_modules in the
// link's place) is ordinary content of the tree: the removal's link walk goes into it.
function stillLinks(junctions) {
  return (junctions || []).filter((j) => {
    try { return fs.lstatSync(j.path).isSymbolicLink(); } catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  });
}

// `inTree` (a removal's, tree-guards.cjs treeCheck) throws when a path is reached through a link, so it is not in the tree.
function unlinkJunctions(junctions, inTree = () => {}) {
  const unlinked = [];
  for (const j of junctions || []) {
    let st;
    try { st = fs.lstatSync(j.path); inTree(j.path); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!st.isSymbolicLink()) throw err('E_PRECONDITION', `${j.path} is not a link; belay removes nothing under it`, { path: j.path });
    fs.unlinkSync(j.path);
    if (fs.existsSync(j.path)) throw err('E_INTERNAL', `${j.path} is still there after its unlink`, { path: j.path });
    unlinked.push(j.path);
  }
  return unlinked;
}

module.exports = { fillTree, stillLinks, unlinkJunctions, ROOM_MS, COPY_SHARE };
