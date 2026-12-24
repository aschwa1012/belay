'use strict';
// run-continue.cjs — the end of a run that left work, however it ended, or whose orchestrator failed: what it left, and the command that carries it on.
// That is the same command with `--continue <run-id>` (run-carry-on.cjs): a new orchestrator under the same run id, told what is unfinished.
//   - With every task done the line never says the run is complete: belay knows the tasks the run made, not whether its orchestrator had planned
//     more. It names the done work that no review holds or that belay has not merged, as a fact (a plan may want neither).
//   - `belay tasks <run>` lists an ended run's tasks, and what was merged stays on belay/integrate/<run>.

const { pathArgOf } = require('./shell-arg.cjs'); // what may stand in a command the user pastes
const PW = require('../run/policy-wakes.cjs');

// What the run left: { tasks (how many, cancelled ones apart), unfinished: [{ task, why }], merged_any, loose: [{ task, facts }] }, or null when the read fails. Unfinished: a task not
// done; done work its review refuted with no done fix that answers it; done work not merged that still waits for a review its plan or a made review asks for.
// in_review: the work a review not yet handed back judges.
// Loose: done work, whatever its plan, with no holding review (`not reviewed`) or merged by belay into neither the run's branch nor one of the user's (`not merged`).
async function leftOf(core, runId) {
  try {
    const { tasks: all } = await core.task.list({});
    const byId = new Map(all.map((t) => [t.id, t]));
    const mine = all.filter((t) => t.run_id === runId && t.state !== 'cancelled');
    const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
    const merged = (t) => !!t.integration && [t.integration, ...(t.integration.elsewhere || [])].some((f) => f.into === `belay/integrate/${runId}` && f.state === 'merged');
    const whyOf = (t) => {
      if (t.state !== 'done') return t.state;
      if (t.repairs) return null; // its work says where the chain stands
      const r = t.review;
      if (r && r.state === 'refuted' && !all.some((f) => f.repairs && f.state === 'done' && Array.isArray(f.answers) && f.answers.includes(r.review_id))) return 'refuted';
      return !merged(t) && (r ? r.state !== 'holds' : !!(PW.policyOf(t, byId) || {}).review) ? 'not reviewed' : null;
    };
    const work = mine.filter((t) => !isReview(t)).map((t) => ({ task: t.id, why: whyOf(t) })).filter((x) => x.why);
    const named = new Set(work.map((x) => x.task));
    const reviews = mine.filter((t) => isReview(t) && t.state !== 'done' && !(t.depends_on || []).some((d) => byId.get(d) && named.has(PW.rootOf(byId.get(d), byId).id))); // a review of work named here adds nothing
    const landed = (t) => merged(t) || (!!t.integration && [t.integration, ...(t.integration.elsewhere || [])].some((f) => f.state === 'merged' && !String(f.into).startsWith('belay/')));
    const hasWork = (t) => !!t.integration && !(t.worktree && t.results && t.results.head_sha && t.results.head_sha === t.worktree.base_sha); // a task with no branch, or no commit on it, has nothing to merge
    const loose = mine.filter((t) => t.state === 'done' && !isReview(t) && !t.repairs).map((t) => ({ task: t.id, facts: [...(t.review && t.review.state === 'holds' ? [] : ['not reviewed']), ...(hasWork(t) && !landed(t) ? ['not merged'] : [])] })).filter((x) => x.facts.length);
    const inReview = [...new Set(mine.filter((t) => isReview(t) && ['open', 'assigned'].includes(t.state)).flatMap((t) => (t.depends_on || []).map((d) => byId.get(d)).filter(Boolean).map((d) => PW.rootOf(d, byId).id)))];
    return { tasks: mine.length, in_review: inReview, unfinished: work.concat(reviews.map((t) => ({ task: t.id, why: t.state }))), merged_any: mine.some(merged), loose };
  } catch { return null; }
}

// The command that carries it on: the arguments as given (`argv` without --continue), the spec by its full path. null when a part of it is not safe to paste.
function commandOf({ argv, positional, specPath, runId, data }) {
  const args = argv.map((a) => (a === positional && specPath ? pathArgOf(specPath) : /^(--)?[a-z]+(-[a-z]+)*(=[a-z]+)?$/.test(a) ? a : null));
  return args.includes(null) ? null : ['belay', 'run', ...args, '--continue', runId].join(' ') + data;
}

// -> the receipt's `continue` block. `left`: leftOf's answer; `attention`: the receipt's block (a red head, and how many merges waited for the user's approval at the end).
function blockOf({ runId, argv, positional, specPath, dataDir = null, left, attention = {} }) {
  const expired = attention.merges_expired;
  const folder = dataDir ? pathArgOf(dataDir) : null;
  const data = folder ? ` --data ${folder}` : '';
  const out = { all_done: !!left && left.tasks > 0 && !left.unfinished.length, tasks: `belay tasks ${runId}${data}`, merged_into: left && left.merged_any ? `belay/integrate/${runId}` : null, command: commandOf({ argv, positional, specPath, runId, data }), ...(expired ? { merges_expired: expired } : {}), ...(dataDir && !folder ? { add_data: true } : {}) };
  return out.all_done ? { ...out, look_at: left.loose, red_head: !!attention.red_head } : { ...out, read: !!left };
}

function lineOf(c, runId) {
  if (!c) return null;
  const add = c.add_data ? ' (add --data and the data folder the run was started with to each belay command)' : '';
  const cmd = c.command || `the same belay run command as before, with --continue ${runId}`;
  const asked = c.merges_expired ? `${c.merges_expired === 1 ? 'A merge that waited' : `${c.merges_expired} merges that waited`} for your approval expired with the run. ` : '';
  if (c.all_done) {
    const names = c.look_at.slice(0, 5).map((x) => `${x.task.length > 28 ? `${x.task.slice(0, 25)}...` : x.task} (${x.facts.join(', ')})`).concat(c.look_at.length > 5 ? [`${c.look_at.length - 5} more`] : []);
    const look = [...(c.red_head ? ['the merged code, which failed its checks'] : []), ...names];
    return `to continue: Every task made so far is done; belay cannot tell whether more was planned. ${look.length ? `Look first at ${look.join(', ')}. ` : ''}${c.merged_into ? `Merged work is on ${c.merged_into}. ` : ''}${asked}For anything still missing, add it to the brief and carry this run on: ${cmd} (${c.tasks} lists the tasks)${add}`;
  }
  return `to continue: carry this run on: ${cmd} (a new orchestrator goes on with the run's tasks and is told what is unfinished; ${c.tasks} lists them${c.read ? '' : ', which could not be read here'}). ${asked}If something stopped the run, clear it first${add}`;
}

module.exports = { leftOf, blockOf, lineOf };
