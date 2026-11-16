'use strict';
// policy-revisions-read.cjs -- read the plan revisions of a set of tasks to the end, whatever the size of their history. The core answers at most
// `limit` versions a call (5000 by default) and says `truncated`; an answer cut off is never read as "no amend", and it is not given up on either:
// a cut-off call is split in halves (each half is a smaller read) and a single task cut off is read again at the core's largest limit. Only a read
// that still cannot be completed, or that fails, is a failure, and it is named (`failed`) so a reader can say so instead of reading "not lifted".
// Costs nothing extra when no call is cut off (the same calls as before); a cut-off chunk of n ids costs at most about 2n further calls.
const MAX_LIMIT = 20000; // policy-revisions.cjs MAX_LIMIT

// call(args) -> policy.revisions' answer. -> { revisions: [..] | undefined (nothing to read or failed), failed: string | null }
async function readRevisionsTo(call, ids, chunk) {
  const out = [];
  const readIds = async (part, limit) => {
    const r = await call(limit ? { task_ids: part, limit } : { task_ids: part });
    if (!r || !Array.isArray(r.revisions)) throw new Error('policy.revisions gave no answer');
    if (!r.truncated) { out.push(...r.revisions); return; }
    if (part.length > 1) { const h = part.length >> 1; await readIds(part.slice(0, h)); await readIds(part.slice(h)); return; }
    if (!limit) return readIds(part, MAX_LIMIT);
    throw new Error(`the history of task ${part[0]} is longer than ${MAX_LIMIT} versions`);
  };
  try { for (let i = 0; i < ids.length; i += chunk) await readIds(ids.slice(i, i + chunk)); } catch (e) { return { revisions: undefined, failed: String((e && e.message) || e).slice(0, 160) }; }
  return { revisions: out.length ? out : undefined, failed: null };
}

module.exports = { readRevisionsTo, MAX_LIMIT };
