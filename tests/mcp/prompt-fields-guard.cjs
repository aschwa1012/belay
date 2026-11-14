'use strict';
// prompt-fields-guard.cjs — the pure half of the guard in viewed-answers-keep-prompt-fields.test.cjs (not a test file).
//
// For each orchestrator tool whose answer the prompts describe field by field, SPEC holds: the sentence(s) of the prompt that describe that answer
// (found by an anchor, so a word elsewhere in the prompt proves nothing), the backticked names such a sentence may carry that are not answer fields,
// and every field the answer must carry with how to find it in the viewed answer. Two directions are checked:
//   promptProblems(text, tool)  a backticked field in the tool's sentence that SPEC does not know (a field the prompt NEWLY names), and a field in SPEC
//                               that the sentence no longer names (by its backticked name, or for a prose field by its words);
//   answerProblems(tool, answers)  a field SPEC lists that the viewed answer does not carry.
// A field a prompt starts to name must be added to SPEC with a getter, or the test fails.

const norm = (text) => String(text).replace(/\s+/g, ' ');

// The text of one anchored sentence, from the start match to the end match, in the whitespace-normalised prompt. null when the anchor is gone.
function sentenceOf(text, { start, end }) {
  const t = norm(text);
  const s = start.exec(t);
  if (!s) return null;
  const rest = t.slice(s.index);
  const e = end.exec(rest);
  return e ? rest.slice(0, e.index + e[0].length) : null;
}

const tokensOf = (sentence, notFields) => [...sentence.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((x) => /^[a-z][a-z_]*$/.test(x) && !x.startsWith('mcp__') && !notFields.has(x));

const has = (v) => v !== undefined;
const rows = (a) => (a && Array.isArray(a.tasks) ? a.tasks : []);

// field -> { name: how the prompt names it ('token' = backticked in the anchored sentence, or a regex over the sentence for a prose name), get(answers) }
const SPEC = {
  task_create: {
    anchors: [{ start: /`mcp__belay__task_create` answers per task/, end: /read them\./ }],
    notFields: new Set(['now', 'depends_on']),
    fields: {
      start: { get: ({ batch }) => rows(batch)[0] && rows(batch)[0].start },
      side_by_side: { get: ({ batch }) => rows(batch).map((t) => t.side_by_side).find(has) },
      agents: { get: ({ batch }) => batch.agents },
      per_follow_up: { get: ({ batch }) => batch.agents && batch.agents.per_follow_up },
      live_workers: { get: ({ batch }) => batch.agents && batch.agents.live_workers },
      parked_workers: { get: ({ batch }) => batch.agents && batch.agents.parked_workers },
      pending_spawns: { get: ({ batch }) => batch.agents && batch.agents.pending_spawns },
    },
  },
  // The sentence about a preview: its getters read the PREVIEW answer (a real create's figures prove nothing about it).
  task_create_preview: {
    anchors: [{ start: /With `preview: true` it writes nothing/, end: /a plan names \(`named_workers`\)\./ }],
    notFields: new Set(),
    fields: {
      preview: { prose: /With `preview: true` it writes nothing/, get: ({ preview }) => preview.preview },
      start: { get: ({ preview }) => rows(preview)[0] && rows(preview)[0].start },
      side_by_side: { get: ({ preview }) => rows(preview).map((t) => t.side_by_side).find(has) },
      agents: { get: ({ preview }) => preview.agents && preview.agents.builders },
      refused: { get: ({ refused }) => refused.refused },
      named_workers: { get: ({ preview }) => (preview.named_workers || [])[0] },
      state: { prose: /the state and context size of each worker a plan names/, get: ({ preview }) => (preview.named_workers || []).map((w) => w.state).find(has) },
      'context size': { prose: /the state and context size of each worker a plan names/, get: ({ preview }) => (preview.named_workers || []).map((w) => w.context_tokens).find(has) },
    },
  },
  // The sentence about a further review of a work: its getter reads the answer to a second review task of a work that already has one.
  task_create_review: {
    anchors: [{ start: /A review you create yourself can judge several tasks/, end: /`review_notice` says how many;/ }],
    notFields: new Set(),
    fields: {
      review_notice: { get: ({ review2 }) => review2 && review2.review_notice },
    },
  },
  status: {
    anchors: [
      { start: /The rest of the done result is `last_done` in the answer of `mcp__belay__status`/, end: /gives the whole record when there is no report\./ },
      { start: /Use `mcp__belay__status` to see what is alive/, end: /shows none\)\./ },
      { start: /At the end, read `status \{ done_full: true \}`/, end: /any merge-check changes\./ },
    ],
    notFields: new Set(['status', 'task_list']),
    fields: {
      last_done: { get: ({ plain }) => plain.last_done },
      current: { prose: /its current says whether it is still the present result/, get: ({ plain }) => plain.last_done && plain.last_done.current },
      closing_report: { get: ({ closing }) => closing.closing_report }, // the answer to `status { done_full: true }` while the run's done record is current
      no_closing_report: { get: ({ full }) => full.no_closing_report }, // the same call once the run has moved on after its record
      orchestrator_basis: { get: ({ closing }) => closing.closing_report && closing.closing_report.cost && closing.closing_report.cost.orchestrator_basis },
      // the third closing sentence: `last_done` beside the report holds the agents and any merge-check changes
      'closing agents': { prose: /holds the agents and any merge-check changes/, get: ({ closing }) => closing.last_done && closing.last_done.agents },
      'closing merge checks': { prose: /holds the agents and any merge-check changes/, get: ({ closing }) => closing.last_done && closing.last_done.merge_checks },
      done_full: { get: ({ full }) => full.last_done && full.last_done.merged }, // an input: asked for, the whole record comes back
      'agent type': { prose: /each worker's agent type/, get: ({ plain }) => (plain.workers.find((w) => w.agent_type) || {}).agent_type },
      'tasks done': { prose: /tasks done in this run \(fixes and reviews count\)/, get: ({ plain }) => (plain.workers.find((w) => w.tasks_done !== undefined) || {}).tasks_done },
      cost: { prose: /, cost and context size/, get: ({ plain }) => (plain.workers.find((w) => w.cost_usd !== undefined) || { cost_usd: plain.workers.length ? null : undefined }).cost_usd },
      'context size': { prose: /context size \(a stopped worker keeps its last figure/, get: ({ plain }) => (plain.workers.find((w) => w.context_tokens !== undefined) || {}).context_tokens },
    },
  },
  task_list: {
    anchors: [
      { start: /Read a worker's hand-back as the task's `handoff` in `mcp__belay__task_list`/, end: /whole row\)/ },
      { start: /The `review` of a task shows both counts/, end: /as `run_caps`\./ },
    ],
    notFields: new Set(['fix_hard_cap', 'task_ids']),
    fields: {
      handoff: { get: ({ detail }) => rows(detail).map((t) => t.handoff).find(has) },
      run_caps: { prose: /come once as run_caps/, get: ({ list }) => list.run_caps },
      plan: { prose: /gives it once as plan/, get: ({ open }) => open.plan }, // a listing of rows that all carry the run's default plan
      review: { get: ({ list }) => rows(list).map((t) => t.review).find(has) },
      fix: { get: ({ list }) => rows(list).map((t) => t.review && t.review.fix).find(has) },
      conflict: { get: ({ list }) => rows(list).map((t) => t.review && t.review.conflict).find(has) },
    },
  },
  fix_from_review: {
    anchors: [{ start: /A fix you create yourself past it is still made/, end: /with the count;/ }],
    notFields: new Set(),
    fields: {
      fix_notice: { get: ({ fix }) => fix.fix_notice },
    },
  },
};

// Fields named in the prompt's anchored sentence(s) of a tool but unknown to SPEC (newly named), SPEC fields the sentence no longer names, and anchors gone.
function promptProblems(text, tool) {
  const spec = SPEC[tool];
  const out = { unknown: [], gone: [], noAnchor: [] };
  const named = new Set();
  let prose = '';
  for (const a of spec.anchors) {
    const s = sentenceOf(text, a);
    if (s === null) { out.noAnchor.push(String(a.start)); continue; }
    prose += ` ${s}`;
    for (const t of tokensOf(s, spec.notFields)) { named.add(t); if (!(t in spec.fields)) out.unknown.push(t); }
  }
  for (const [name, f] of Object.entries(spec.fields)) {
    const ok = f.prose ? f.prose.test(prose) : named.has(name);
    if (!ok) out.gone.push(name);
  }
  return out;
}

// SPEC fields whose getter finds nothing in the viewed answers.
function answerProblems(tool, answers) {
  const out = [];
  for (const [name, f] of Object.entries(SPEC[tool].fields)) {
    let v;
    try { v = f.get(answers); } catch { v = undefined; }
    if (v === undefined) out.push(name);
  }
  return out;
}

module.exports = { SPEC, promptProblems, answerProblems, sentenceOf, tokensOf, norm };
