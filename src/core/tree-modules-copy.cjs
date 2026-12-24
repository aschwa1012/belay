'use strict';
// tree-modules-copy.cjs — the copying behind tree-modules.cjs, in threads of its own so the store owner keeps answering. The first
// thread walks the user's node_modules, makes the folders, starts the copying threads and makes the links; it posts one answer:
// { files, links, left_out, unbuilt? } or { error }. `stop` is shared: set, every thread ends at its next file.
// Files are copied, never hard-linked: a hard link shares its content, and patch-package, ts-patch, `>>` and most editors' plain
// writes change a file in place, which would change the user's. Where the file system can clone a file, the copy costs no space.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { look } = require('./unbuilt-packages.cjs');

const THREADS = Math.min(8, os.availableParallelism());
const JOB = 200; // files a thread takes at a time
const MIN_FREE = 2 * 1024 ** 3; // a copy never takes the drive's last 2 GB
// A name in node_modules that starts with a dot belongs to a tool. These are part of the installation; any other is a cache (.cache,
// .vite, .tmp), which the tree starts for itself.
const KEEP = new Set(['.bin', '.prisma', '.zenstack','.package-lock.json', '.package-map.json', '.pnpm', '.modules.yaml', '.yarn-integrity', '.yarn-state.yml', '.store', '.bun', '.deno']);

const stopped = (stop) => Atomics.load(stop, 0) === 1;

// The place of `target` in `root` ('' for `root` itself), or null when it is not in it.
function under(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : null;
}

function copyJobs({ jobs, next, stop }) {
  for (let i; !stopped(stop) && (i = Atomics.add(next, 0, 1)) < jobs.length;) {
    const [from, to, names] = jobs[i], disk = fs.statfsSync(to);
    if (disk.bavail * disk.bsize < MIN_FREE) throw new Error('the drive has less than 2 GB free');
    for (const n of names) {
      if (stopped(stop)) return;
      fs.copyFileSync(path.join(from, n), path.join(to, n), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    }
  }
}

const runThreads = (data) => Promise.all(Array.from({ length: Math.min(THREADS, data.jobs.length) }, () => new Promise((resolve) => {
  let error = null;
  new Worker(__filename, { workerData: data }).on('error', (e) => { error = e; Atomics.store(data.stop, 0, 1); }).on('exit', () => resolve(error));
}))).then((all) => { const e = all.find(Boolean); if (e) throw e; });

// A link that leads into the repository leads to the same place in the tree; one that leads elsewhere, or to something the tree does
// not have (an ignored folder), leads where it did.
function makeLink(from, to, w) {
  let target;
  try { target = fs.realpathSync.native(from); } catch { return false; } // broken in the user's folder too
  const inModules = under(w.src, target), inRepo = under(w.top, target);
  if (inModules !== null) {
    target = path.join(w.dst, inModules);
    if (!fs.existsSync(target)) return false; // it led to a cache that was left out
  } else if (inRepo !== null && fs.existsSync(path.join(w.tree, inRepo))) target = path.join(w.tree, inRepo);
  const folder = fs.statSync(target).isDirectory();
  if (folder && inModules === null && inRepo !== null && under(w.tree, target) !== null) w.packages.add(inRepo);
  if (process.platform !== 'win32') fs.symlinkSync(under(w.tree, target) !== null ? path.relative(path.dirname(to), target) : target, to);
  else if (folder) fs.symlinkSync(target, to, 'junction');
  else fs.copyFileSync(target, to); // Windows makes no link to a file without a special right
  return true;
}

async function copyAll({ top, tree, rel, stop }) {
  const w = { src: fs.realpathSync.native(path.join(top, rel)), dst: path.join(tree, rel), top: fs.realpathSync.native(top), tree, packages: new Set() };
  const jobs = [], links = [], leftOut = [];
  let files = 0;
  const walk = (from, to, first) => {
    if (stopped(stop)) return;
    fs.mkdirSync(to, { recursive: true });
    const names = [];
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (first && e.name.startsWith('.') && !KEEP.has(e.name)) leftOut.push(e.name);
      else if (e.isSymbolicLink()) links.push([path.join(from, e.name), path.join(to, e.name)]);
      else if (e.isDirectory()) walk(path.join(from, e.name), path.join(to, e.name), false);
      else if (e.isFile()) names.push(e.name);
    }
    files += names.length;
    for (let i = 0; i < names.length; i += JOB) jobs.push([from, to, names.slice(i, i + JOB)]);
  };
  walk(w.src, w.dst, true);
  await runThreads({ jobs, next: new Int32Array(new SharedArrayBuffer(4)), stop });
  let made = 0;
  for (const [from, to] of links) { if (stopped(stop)) break; if (makeLink(from, to, w)) made++; }
  // pnpm writes down where its folder is, and refuses to add a package when it finds it elsewhere.
  const record = path.join(w.dst, '.modules.yaml');
  if (!stopped(stop) && fs.existsSync(record)) {
    const esc = (s) => JSON.stringify(s).slice(1, -1);
    fs.writeFileSync(record, fs.readFileSync(record, 'utf8').replaceAll(esc(w.src), esc(path.resolve(w.dst))));
  }
  const unbuilt = [...w.packages].map((dir) => look(tree, dir)).filter(Boolean);
  return { files, links: made, left_out: leftOut, ...(unbuilt.length ? { unbuilt } : {}) };
}

if (!isMainThread) {
  if (workerData.jobs) copyJobs(workerData);
  else copyAll(workerData).then((r) => parentPort.postMessage(r), (e) => { parentPort.postMessage({ error: String(e.code === 'ENOSPC' ? 'the drive is full' : e.message || e) }); });
}

module.exports = { file: __filename };
