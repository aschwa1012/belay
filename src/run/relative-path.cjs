'use strict';
const path = require('node:path');
// relative-path.cjs — a path under a worktree root as the worktree-relative path notes name files by.

// One spelling: forward slashes, a \\?\ long-path prefix dropped, '.' and '..' resolved, no trailing slash.
function normPath(p) {
  let f = String(p).replace(/\\/g, '/').replace(/^\/\/[?.]\//, '');
  const unc = /^\/\/[^/]/.test(f);
  f = path.posix.normalize(f);
  if (unc && !f.startsWith('//')) f = '/' + f;
  return f.length > 1 ? f.replace(/\/+$/, '') : f;
}

// A path under the worktree root is returned relative to it, in forward slashes; a path outside it stays absolute, in forward
// slashes, and so never matches a worktree-relative entry. A Windows root (drive letter or UNC) compares without regard to case.
// A relative path is only normalised.
function relativeTo(p, root) {
  const f = normPath(p);
  if (typeof root !== 'string' || !root) return f;
  const r = normPath(root);
  const fold = /^([A-Za-z]:|\/\/)/.test(r);
  const a = fold ? f.toLowerCase() : f;
  const b = fold ? r.toLowerCase() : r;
  if (a === b) return '.';
  return a.startsWith(b.endsWith('/') ? b : b + '/') ? f.slice(b.endsWith('/') ? r.length : r.length + 1) : f;
}

module.exports = { relativeTo };
