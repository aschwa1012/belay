'use strict';
// run-continue.cjs — how to go on after a headless run whose orchestrator failed (its turn failed, it exited by itself, or it went silent). The run
// has ended, so nothing resumes it. What is true instead:
//   - with every task done no command is given: the same one would do the work a second time. That is never called complete: belay knows the tasks
//     the run made, not whether its orchestrator had planned more. The line names the done work that no review holds or that belay has not merged, as a
//     fact (a plan may want neither), and leaves the rest to a new run whose brief names it;
//   - else the same command starts a new run. Its orchestrator lists only its own run's tasks, so it knows of this run only what its brief says;
//   - a spec that names a run_id is refused once that run has ended, unless --continue is given: that starts a new orchestrator under the same
//     id, with the run's tasks still in its list. Only then is --continue printed (with no run_id in the spec it does nothing);
//   - `belay tasks <run>` lists an ended run's tasks, and what was merged stays on belay/integrate/<run>.

const { pathArgOf } = require('./shell-arg.cjs'); // what may stand in a command the user pastes
const PW = require('../run/policy-wakes.cjs');

// What the run left: { tasks (how many, cancelled ones apart), unfinished: [{ task, why }], merged_any, loose: [{ task, facts }] }, or null when the read fails. Unfinished: a task not
// done; done work its review refuted with no done fix that answers it; done work not merged that still waits for a review its plan or a made review asks for.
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
    return { tasks: mine.length, unfinished: work.concat(reviews.map((t) => ({ task: t.id, why: t.state }))), merged_any: mine.some(merged), loose };
  } catch { return null; }
}

// The command that starts it again: the arguments as given, the spec by its full path. null when a part of it is not safe to paste.
function commandOf({ argv, positional, specPath, sameId, data }) {
  const args = argv.filter((a) => a !== '--continue').map((a) => (a === positional && specPath ? pathArgOf(specPath) : /^(--)?[a-z]+(-[a-z]+)*(=[a-z]+)?$/.test(a) ? a : null));
  return args.includes(null) ? null : ['belay', 'run', ...args, ...(sameId ? ['--continue'] : [])].join(' ') + data;
}

// -> the receipt's `continue` block. `left`: leftOf's answer; `attention`: the receipt's block (a red head).
function blockOf({ runId, argv, positional, specPath, runIdGiven, dataDir = null, left, attention = {} }) {
  const folder = dataDir ? pathArgOf(dataDir) : null;
  const data = folder ? ` --data ${folder}` : '';
  const out = { all_done: !!left && left.tasks > 0 && !left.unfinished.length, tasks: `belay tasks ${runId}${data}`, merged_into: left && left.merged_any ? `belay/integrate/${runId}` : null, ...(dataDir && !folder ? { add_data: true } : {}) };
  if (!out.all_done) return { ...out, read: !!left, any_task: !left || left.tasks > 0, command: commandOf({ argv, positional, specPath, sameId: runIdGiven, data }), same_run_id: !!runIdGiven };
  return { ...out, look_at: left.loose, red_head: !!attention.red_head };
}

function lineOf(c, runId) {
  if (!c) return null;
  const add = c.add_data ? ' (add --data and the data folder the run was started with to each belay command)' : '';
  if (c.all_done) {
    const names = c.look_at.slice(0, 5).map((x) => `${x.task.length > 28 ? `${x.task.slice(0, 25)}...` : x.task} (${x.facts.join(', ')})`).concat(c.look_at.length > 5 ? [`${c.look_at.length - 5} more`] : []);
    const look = [...(c.red_head ? ['the merged code, which failed its checks'] : []), ...names];
    return `to continue: this run has ended and cannot be resumed. Every task made so far is done; belay cannot tell whether more was planned. ${look.length ? `Look first at ${look.join(', ')}. ` : ''}${c.merged_into ? `Merged work is on ${c.merged_into}. ` : ''}For anything still missing, start a new run whose brief names run ${runId} and only what is left (${c.tasks} lists the tasks)${add}`;
  }
  const start = 'to continue: this run has ended and cannot be resumed. Clear the cause, then start';
  const cmd = c.command || `the same belay run command as before${c.same_run_id ? ', with --continue' : ''}`;
  if (c.same_run_id) return `${start} it again: ${cmd} (a new orchestrator under the same run id: the run's tasks stay in its list, but it is not told what this run did, so say in the brief that the run goes on; its receipt replaces this one)${add}`;
  if (!c.any_task) return `${start} a new run: ${cmd} (this one has no task to go on with)${add}`;
  return `${start} a new run: ${cmd} (it does not know what this run did, so name run ${runId} in its brief; ${c.tasks} lists the tasks${c.read ? '' : ', which could not be read here'}; ${c.merged_into ? `merged work is on ${c.merged_into}, and the rest` : 'finished work'} is on each task's own branch)${add}`;
}

module.exports = { leftOf, blockOf, lineOf };
