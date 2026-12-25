import { mock, test as kitTest } from 'claude-code/testing'
// The plugin runner stops a test after 5000 ms of real time, and a test's body does real work (a render per fake-clock step), so a loaded
// host reaches that default. Every test here gets this bound instead: a hang guard, far above a quiet run's slowest (about 1.3 s), never an assertion.
export const TEST_TIMEOUT_MS = 30_000
export const test = (name: string, body: ($: any, on: any) => unknown) => kitTest(name, { timeoutMs: TEST_TIMEOUT_MS } as any, body as any)
export const T0 = 1_000_000_000_000
export const RUN = 'r-7f3a'
export const iso = (ms: number) => new Date(ms).toISOString()
// Fixtures in the shapes belay's commands print today (cmd-agents + agents-derive, cmd-notices,
// cmd-transcript, cmd-settings). The orchestrator is `alive` in the run row; its display_state is derived.
export const TASK4 = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
export const AGENTS = [
  { id: 'orchestrator', role: 'orchestrator', model: 'claude-opus-5-5', effort: 'high', state: 'alive', display_state: 'waiting', display_state_established_by: 'run alive; the last stream event is a call to worker_wait with no result after it', context_tokens: 380000, context_window: 1000000, context_pct: 38, cost_usd: 1.84, cost_source: 'stream', task: null, cache: { ttl_s: 3600, ttl_established_by: 'line uuid u1, message.usage.cache_creation.ephemeral_1h_input_tokens=9', last_request_at_ms: T0 - 12000, age_ms: 12000, left_ms: 3588000, state: 'warm' } },
  { id: 'coder-1', role: null, model: 'claude-sonnet-5-5', effort: 'medium', state: 'running', display_state: 'stalled', display_state_established_by: 'row state running, mid_turn, last event 340000 ms ago by stream mtime (over 300000 ms), pid 22016 alive', context_tokens: 610000, context_window: 1000000, context_pct: 61, cost_usd: 0.92, cost_source: 'worker row cost_usd', pid: 22016, permission_mode: 'auto', claude_code_version: '2.1.293', task: { id: TASK4, title: 'Fix the pid-poll null exit code', title_source: 'first non-empty line of the task spec', source: 'worker row task_id' }, cache: { ttl_s: 3600, ttl_established_by: 'line uuid u2, message.usage.cache_creation.ephemeral_1h_input_tokens=9', last_request_at_ms: T0 - 3000000, age_ms: 3000000, left_ms: 600000 - 1, state: 'low' } },
  { id: 'coder-2', role: null, model: 'claude-sonnet-5-5', effort: 'medium', state: 'running', display_state: 'permission', display_state_established_by: 'a pending permission row names this worker', context_pct: 22, cost_usd: 0.41, task: { id: 't-6', title: 'Add started_at' }, cache: { ttl_s: 300, left_ms: 170000, state: 'warm' } },
  { id: 'rev-1', role: 'reviewer', model: 'claude-opus-5-5', effort: 'high', state: 'running', display_state: 'running', display_state_established_by: 'row state running, mid_turn', context_pct: 80, cost_usd: null, task: { id: 't-5', title: 'Review t-4' }, cache: { ttl_s: 3600, left_ms: 0, state: 'cold' } },
  { id: 'coder-0', role: null, model: 'claude-sonnet-5-5', effort: 'medium', state: 'stopped', display_state: 'done', display_state_established_by: 'worker row state stopped', context_pct: 40, cost_usd: 0.71, task: { id: 't-1', title: 'Embedder warm-up guard' } },
]
export const FOOTER = { agents: 5, total_cost_usd: 3.88, cost_not_recorded: 1, as_of_ms: T0 - 60000, highest_context_pct: 80 }
export const EVENTS = [
  { kind: 'review_verdict', ts: T0 - 1560000, run_id: RUN, task_id: 't-2', executable: true, passed: true, verdict: 'holds', judged_by: 'rev-0' },
  { kind: 'worker_stopped', ts: T0 - 300000, run_id: RUN, worker_id: 'coder-0', exit_code: 0, exit_signal: null, death_established_by: null },
  { kind: 'worker_stalled', ts: T0 - 120000, run_id: RUN, worker_id: 'coder-1', state: 'running', last_event_age_ms: 340000, pid: 22016, pid_alive: true },
  { kind: 'permission_pending', ts: T0 - 60000, run_id: RUN, worker_id: 'coder-2', request_id: 'p-19', tool: 'Bash', age_ms: 60000 },
]
// Real-shaped long notices: a review verdict naming a UUID task, a dead worker with a long cause and "exit 1".
export const LONG_NOTICES = {
  run_id: RUN,
  events: [
    { kind: 'review_verdict', ts: T0 - 1560000, run_id: RUN, task_id: 'b18bb74e-9771-40b3-b4d1-0bb38cac0636', executable: true, passed: true, verdict: 'holds', judged_by: 'reviewer-1' },
    { kind: 'worker_dead', ts: T0 - 900000, run_id: RUN, worker_id: 'coder-0', exit_code: 1, exit_signal: null, death_established_by: 'pid not alive (process exit observed by the adapter)' },
    { kind: 'permission_pending', ts: T0 - 60000, run_id: RUN, worker_id: 'fixer-1', request_id: 'toolu_render_perm_1', tool: 'Bash', age_ms: 60000 },
    { kind: 'worker_stopped', ts: T0 - 300000, run_id: RUN, worker_id: 'reviewer-1', exit_code: 0, exit_signal: null, death_established_by: null },
  ],
}
export const NOTE_ID = '08954ec7-c37a-4f36-9ff5-641811cc54f9'
export const AWAITING = { total: 1, awaiting_operator: 1, entries: [{ note_id: NOTE_ID, project: 'acme', title: 'pid poll note', kind: 'wrong', ground: 'reported', awaiting_operator: true, undecided: { reason: 'cannot say' } }] }
export const NOTICES = { run_id: RUN, events: EVENTS }
const tool = (n: number) => ({ kind: 'tool', tool: 'mcp__belay__worker_wait', ids: { worker_id: `w-${n}` }, tool_use_id: `x${n}`, result: 'ok', error_code: null, ts: iso(T0 - 9000 + n * 100) })
// Words, then five tool calls: the last entries hold no words.
export const LONG_ENTRIES = [tool(1), tool(2), { kind: 'text', text: 'Reviewer 1 is done; creating the fix task.', ts: iso(T0 - 8000) }, tool(3), tool(4), tool(5), tool(6), tool(7)]
// Twelve texts; after text i come 3 tool calls (i odd) or 1 (i even).
export const MANY = Array.from({ length: 12 }, (_, k) => k + 1).flatMap(i => [
  { kind: 'text', text: `Step ${i} is under way.${i === 12 ? ` ${"y".repeat(700)} LAST WORD` : ""}`, ts: iso(T0 - 100000 + i * 1000) },
  ...Array.from({ length: i % 2 ? 3 : 1 }, (_, j) => tool(i * 10 + j)),
])
export const TRANSCRIPT = {
  run_id: RUN,
  entries: [
    { kind: 'text', text: 'Spawned rev-1 on t-5 against head 3e1de17.', ts: iso(T0 - 5000) },
    { kind: 'tool', tool: 'mcp__belay__worker_wait', ids: { worker_id: 'rev-1' }, tool_use_id: 'x', result: 'ok', error_code: null, ts: iso(T0 - 4000) },
  ],
}

export const DEFAULTS: Record<string, string> = { pane: 'docked', marks: 'shapes', cache: 'both', context: 'both', band: 'two-lines', task: 'kind' }
export const NOTICE = { code: 'memory_project_unset', title: 'Notes are on, but no project is set, so this run keeps no notes', why: 'Notes are on by default, but they are kept per project (memory.project) and belay never guesses a project name, so with none set nothing is saved or recalled.', short: 'set one: belay settings memory.project <name> · or turn notes off: belay settings memory.notes false', fix: 'Add "memory": { "project": "<name>" } to belay.config.json (or to the run spec), or run: belay settings memory.project <name>. A name is lowercase letters, digits, dot, underscore or dash (^[a-z0-9][a-z0-9._-]{0,63}$). To turn notes off and silence this: belay settings memory.notes false.', config_line: '"memory": { "project": "<name>" }', name_rule: '^[a-z0-9][a-z0-9._-]{0,63}$' }
export const SETTINGS = (mod: Record<string, string> = {}, memoryNotice: unknown = null, heavy = false) => ({
  found: true, path: 'C:/x/belay.config.json', parse_error: null, memory_notice: memoryNotice,
  settings: [
    ...Object.keys(DEFAULTS).map(k => ({ key: `mod.${k}`, value: mod[k] ?? DEFAULTS[k], source: 'default', allowed: [] })),
  ],
  memory_heavy: heavy,
})

// `belay memory menu --json` as the CLI prints it (src/core/memory-menu.cjs): the 2026-10 tables, a probed RTX 5060 and the 4B embedder three notes behind.
const E4 = 'Qwen/Qwen3-Embedding-4B-GGUF', E8 = 'Qwen/Qwen3-Embedding-8B-GGUF', R4 = 'giladgd/Qwen3-Reranker-4B-GGUF', R06 = 'ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF'
export const NANO = 'onnx-community/voyage-4-nano-ONNX', JINA = 'jinaai/jina-reranker-v1-tiny-en', GTE = 'Alibaba-NLP/gte-reranker-modernbert-base'
export const IDS = { E4, E8, R4, R06 }
const mdl = (id: string, kind: string, runtime: string, label: string, bytes: number, vram: number | null, state: string, o: Record<string, unknown> = {}) => ({
  id, kind, runtime, device: runtime === 'gguf' ? 'gpu' : 'cpu', label, bytes, vram_mb: vram, vram_source: vram === null ? null : 'reference', state, in_use: false, in_use_by: [], heavy: runtime === 'gguf' && kind === 'embedder', backlog: null, ...o,
})
const prof = (name: string, embedder: string, reranker: string | null, device: string, el: string, rl: string, time_s: number, vram_mb: number) => ({ name, embedder, reranker, device, embedder_label: el, reranker_label: rl, time_s, vram_mb })
export const MENU = (over: Record<string, unknown> = {}) => ({
  v: 1, config: 'C:/x/belay.config.json', config_error: null, project: 'acme', cache_root: 'C:/m',
  gpu: { state: 'probed', device: 'NVIDIA GeForce RTX 5060', free_mb: 7000, total_mb: 7899, ok: true, reason: null, at: '2026-10-21T14:02:00.000Z', runtime: { installed: true, ok: true, command: 'belay embedder fetch --gpu', problems: 0 } },
  levers: { profile: 'gpu-balanced', profile_cpu: 'cpu-rerank', on_heavy_failure: 'fallback', on_heavy_behind: 'wait', rerank_depth: 50, search_log: false, search_log_cap_mb: 500, vram_headroom_gb: 0.75, routing: null, routing_cpu: null },
  headroom_mb: 768,
  profiles: [
    prof('cpu-fast', NANO, null, 'cpu', 'voyage-4-nano', 'none', 0, 0), prof('cpu-rerank-light', NANO, JINA, 'cpu', 'voyage-4-nano', 'jina-reranker-v1-tiny-en int8', 0.3, 0),
    prof('cpu-rerank', NANO, GTE, 'cpu', 'voyage-4-nano', 'gte-reranker-modernbert-base int8', 3.6, 0), prof('gpu-rerank-fast', NANO, R06, 'gpu', 'voyage-4-nano', 'Qwen3-Reranker-0.6B Q8_0', 0.73, 879),
    prof('gpu-rerank', NANO, R4, 'gpu', 'voyage-4-nano', 'Qwen3-Reranker-4B Q4_K_M', 2.7, 2782), prof('gpu-balanced', E4, R4, 'gpu', 'Qwen3-Embedding-4B Q4_K_M', 'Qwen3-Reranker-4B Q4_K_M', 2.8, 5411),
    prof('gpu-recall-max', E8, R06, 'gpu', 'Qwen3-Embedding-8B Q4_K_M', 'Qwen3-Reranker-0.6B Q8_0', 0.8, 5621),
  ],
  models: [
    mdl(NANO, 'embedder', 'onnx', 'voyage-4-nano q4', 243_000_000, null, 'ready', { in_use: true, in_use_by: ['every note (the base)'] }),
    mdl(E4, 'embedder', 'gguf', 'Qwen3-Embedding-4B Q4_K_M', 2_496_703_776, 2629, 'ready', { in_use: true, in_use_by: ['next run (config)'], backlog: 3 }),
    mdl(E8, 'embedder', 'gguf', 'Qwen3-Embedding-8B Q4_K_M', 4_676_804_928, 4742, 'download'),
    mdl(JINA, 'reranker', 'onnx', 'jina-reranker-v1-tiny-en int8', 35_000_000, null, 'ready'),
    mdl(GTE, 'reranker', 'onnx', 'gte-reranker-modernbert-base int8', 155_000_000, null, 'download', { in_use: true, in_use_by: ['next run (config, CPU only)'] }),
    mdl(R06, 'reranker', 'gguf', 'Qwen3-Reranker-0.6B Q8_0', 639_153_184, 879, 'download'),
    mdl(R4, 'reranker', 'gguf', 'Qwen3-Reranker-4B Q4_K_M', 2_496_717_472, 2782, 'download', { in_use: true, in_use_by: ['next run (config)'] }),
  ],
  agent_types: { main: ['orchestrator', 'reviewer', 'coder'], advanced: ['tester', 'researcher'] },
  routing_gpu_models: [E4, R4], selected_profile: 'gpu-balanced', selected_embedder: E4, behind: 3, backlog_reason: null, disk: { bytes: 2_739_703_776, models: 3 },
  ...over,
})
export const FULL_RUNFILE = { role: 'orchestrator', run_id: RUN, data_dir: 'C:/d/.belay', belay_cli: 'C:/x/belay.cjs', node: 'C:/n/node.exe' }
export type World = {
  /** `retrieval_models` of the agents read: the run's pinned embedder and reranker with their state. */
  retrievalModels?: unknown
  file?: boolean; runFile?: unknown; repoCli?: boolean; watchId?: string
  mode?: string | null; mod?: Record<string, string>; notices?: unknown
  failAgents?: boolean; transcriptFail?: boolean; orchDisplay?: string; noDisplay?: boolean; noRun?: boolean
  extra?: string[]; paused?: number; ended?: number; maxFix?: number | null; hardCap?: number | null; rejectAfter?: { verb: string; ms: number; msg: string }; startedAgo?: number; honorTail?: boolean; toolsOnly?: boolean; nullTs?: boolean; manyTexts?: boolean; longTranscript?: boolean; runId?: string; launcher?: { exitCode: number; stdout: string; stderr: string }; longNotices?: boolean; noPlace?: boolean; coder2Left?: number; coder1Title?: string; hang?: string | null; slow?: number; memoryNotice?: boolean; orchNoCost?: boolean; orchBasis?: string; deadReview?: boolean; deadCoder?: boolean; orchTokensOnly?: boolean; orchCost?: number; awaitingFail?: boolean; awaitingHang?: boolean; agentIds?: string[]; footer?: unknown
  /** Answers the dialogs give, in order (the reason, then the confirm); an empty queue dismisses. */
  awaitingList?: unknown
  /** The notice kinds a round with --without-notes leaves out, as the real verb does. Without it every round answers in full. */
  leftOut?: string[]
  settleReject?: string
  /** What the clipboard call answers (default: copied); 'throws' is a Claude Code without the call. */
  copy?: { isCopied: boolean; reason?: string } | 'throws'
  /** The launcher's answers, one per start (the last one repeats). */
  /** The launcher's process call itself fails (a timeout, a rejection). */
  launcherReject?: string
  launchers?: { exitCode: number; stdout: string; stderr: string }[]
  /** Held inside the settle's process call: the test looks at the panel while the write is in flight. */
  settleHold?: Promise<void>
  /** Held at the settle's consuming write (the confirm press): the test changes the world meanwhile, then opens the gate. */
  settleGate?: Promise<void>
  settleOut?: { exitCode: number; stdout: string; stderr: string }
  /** Fields merged into one agent's row of the agents read, by id (a context percent, started_at_ms, exited_at_ms). */
  agentOver?: Record<string, Record<string, unknown>>
  /** The run's embedder word in the agents read. */
  embedder?: string
  /** The run's task counts in the agents read (default { done: 1, total: 3 }). */
  tasks?: unknown
  heavy?: boolean; menuSlow?: number; menu?: unknown | null; writeResult?: (argv: string[]) => { exitCode: number; stdout: string; stderr: string }
}

// The host beneath the plugin: a run file (or none), belay's read commands as fixtures, and a recorder
// of every call the panel makes. An event the panel does not expect has no hook, so the kit throws.
export function world(on: any, w: World) {
  const clock = mock.clock(on, { now: T0 })
  const ran: string[][] = []
  const writes: string[] = []
  const opened: string[] = []
  const openArgs: any[] = [] // every ui.open the panel makes, with its arguments
  const commands: string[] = []
  const toasts: string[] = []
  const menuReads: string[][] = [] // every `belay memory menu` the panel ran
  const menuWrites: string[][] = [] // every write the Memory menu ran: belay settings <memory key> <value>, belay embedder verify|delete
  const spawned: string[][] = [] // every review launcher (`... memory review --project p --start`) the panel runs: only the review button may run one
  const attempts: { verb: string; t: number; timeoutMs: number; cwd?: string; argv: string[] }[] = []
  const rounds: { t: number; timeoutMs: number; cwd?: string; argv: string[] }[] = [] // every `belay panel-read` process the panel starts: one per refresh
  const stat = { active: 0, maxActive: 0 }
  const settled: string[][] = [] // every `memory held settle` the panel runs: only the settle buttons may run one
  const asked: string[] = [] // every dialog question
  // The real session has no AskUserQuestion (the interactive orchestrator is launched with --tools Read,Glob,Grep,Edit,Write): an ask is
  // recorded and rejected as it is there, so a panel that asks a dialog cannot do its work in these tests.
  on('tool.call', { tool: 'AskUserQuestion' }, ($: any, e: any) => {
    asked.push(String(e.questions?.[0]?.question ?? ''))
    return { deny: 'no tool named "AskUserQuestion"; the session has Bash, Edit, Glob, Grep, Read, Write' }
  })
  on('session.start', ($: any, e: any) => ({ cwd: e.cwd }))
  on('fs.exists', ($: any, e: any) => ({ value: e.path.endsWith('belay-run.json') ? (w.file ?? false) : (w.repoCli ?? true) }))
  on('fs.read', () => ({ value: typeof w.runFile === 'string' ? w.runFile : JSON.stringify(w.runFile ?? FULL_RUNFILE) }))
  on('fs.write', ($: any, e: any) => { writes.push(e.path); return { value: undefined } })
  on('prompt.submit', () => { writes.push('prompt.submit'); return { value: undefined } })
  on('command.register', ($: any, e: any) => { commands.push(e.name); return { value: { command: e.name } } })
  on('ui.open', ($: any, e: any) => { opened.push(e.id); openArgs.push({ ...e }); return { value: { isPlaced: !w.noPlace } } })
  // A seam on the settle write's consuming step: the write waits here, after the confirm press and before anything is rechecked.
  let seamFired = false
  on('state.set', { plugin: 'belay', key: 'panelSettle' }, async ($: any, e: any, next: any) => {
    if (w.settleGate && !seamFired && e.value === null && e.previous && e.previous.stage === 'confirm') { seamFired = true; await w.settleGate }
    return next(e)
  })
  const copies: string[] = [] // every text the panel puts on the clipboard
  on('ui.copy', ($: any, e: any) => { copies.push(e.text); return w.copy === 'throws' ? { deny: 'no such call' } : { value: w.copy ?? { isCopied: true } } })
  on('ui.close', () => ({ value: undefined }))
  on('ui.toast', ($: any, e: any) => { toasts.push(e.text); return { value: undefined } })
  on('process.run', async ($: any, e: any) => {
    if (e.argv.includes('panel-read')) return panelRead(e)
    if (e.argv.includes('settle') || e.argv.includes('undo')) {
      settled.push([...e.argv])
      if (w.settleHold) await w.settleHold
      if (w.settleReject) return { deny: w.settleReject }
      return { value: w.settleOut ?? { exitCode: 0, stdout: JSON.stringify({ id: e.argv[e.argv.indexOf('settle') + 1], action: 'archive', outcome: 'archived', receipt: 'held-settle:x@1' }), stderr: '' } }
    }
    if (e.argv.includes('--awaiting')) {
      ran.push([...e.argv])
      if (w.awaitingHang) return { deny: 'timed out' }
      if (w.awaitingFail) return { value: { exitCode: 3, stdout: '', stderr: 'boom' } }
      return { value: { exitCode: 0, stdout: JSON.stringify(w.awaitingList ?? AWAITING), stderr: '' } }
    }
    if (e.argv.includes('--start')) {
      spawned.push([...e.argv])
      if (w.launcherReject) return { deny: w.launcherReject }
      if (w.launchers) return { value: w.launchers[Math.min(spawned.length - 1, w.launchers.length - 1)]! }
      return { value: w.launcher ?? { exitCode: 0, stdout: JSON.stringify({ started: true, project: 'acme', run_id: 'r-1', pid: 4242, job: 'archreview-r-1', claim_id: 'me-1' }), stderr: '' } }
    }
    if (e.argv.includes('memory') && e.argv.includes('menu')) {
      menuReads.push([...e.argv])
      if (w.menuSlow) await clock.sleep(w.menuSlow) // a slow store copy
      if (w.menu === null) return { value: { exitCode: 1, stdout: '', stderr: 'boom' } }
      const m: any = w.menu ?? MENU()
      if (e.argv.includes('--badge')) return { value: { exitCode: 0, stdout: JSON.stringify({ v: 1, badge: true, selected_embedder: m.selected_embedder, behind: m.behind, backlog_reason: null }), stderr: '' } }
      return { value: { exitCode: 0, stdout: JSON.stringify(m), stderr: '' } }
    }
    if ((e.argv.includes('settings') && e.argv.some((a: string) => a.startsWith('memory.'))) || e.argv.includes('embedder')) {
      menuWrites.push([...e.argv])
      if (w.writeResult) return { value: w.writeResult([...e.argv]) }
      const i = e.argv.indexOf('settings')
      if (i >= 0 && e.argv[i + 1] === '--set') return { value: { exitCode: 0, stdout: JSON.stringify({ keys: e.argv.filter((a: string, j: number) => e.argv[j - 1] === '--set'), results: [], path: 'C:/x/belay.config.json', created: false }), stderr: '' } }
      if (i >= 0) return { value: { exitCode: 0, stdout: JSON.stringify({ key: e.argv[i + 1], old: { value: 'cpu-fast', source: 'default' }, new: { value: e.argv[i + 2], source: 'C:/x/belay.config.json' }, path: 'C:/x/belay.config.json', created: false }), stderr: '' } }
      return { value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('delete') ? { removed: true, bytes: 35000000 } : { verified: true }), stderr: '' } }
    }
    ran.push([...e.argv])
    const verb = e.argv.find((a: string) => ['agents', 'notices', 'transcript', 'settings'].includes(a))
    attempts.push({ verb, t: clock.now(), timeoutMs: e.init?.timeoutMs, cwd: e.init?.cwd, argv: [...e.argv] })
    return answer(verb as string, e.argv)
  })
  // One belay read as the fixtures answer it: the old per-command handler, now called by panelRead for each part of a round.
  const answer = async (verb: string, argv: string[]): Promise<any> => {
    stat.active += 1
    stat.maxActive = Math.max(stat.maxActive, stat.active)
    try {
      if (w.slow) await clock.sleep(w.slow)
    } finally {
      stat.active -= 1
    }
    if (w.hang && w.hang === verb) return { deny: 'timed out' }
    if (w.rejectAfter && w.rejectAfter.verb === verb) {
      await clock.sleep(w.rejectAfter.ms)
      return { deny: w.rejectAfter.msg }
    }
    const agents = AGENTS.map(a => {
      const x: any = { ...a }
      if (a.id === 'orchestrator' && w.orchDisplay) x.display_state = w.orchDisplay
      if (a.id === 'orchestrator' && w.orchNoCost) x.cost_usd = null
      if (a.id === 'orchestrator' && w.orchCost !== undefined) x.cost_usd = w.orchCost
      if (a.id === 'orchestrator' && w.orchTokensOnly) { x.context_tokens = 18247; x.context_window = null; x.context_pct = null }
      if (a.id === 'orchestrator' && w.orchBasis) x.cost_basis = w.orchBasis
      if (a.id === 'coder-2' && w.coder2Left !== undefined) x.cache = { ttl_s: 300, left_ms: w.coder2Left, state: 'warm' }
      if (a.id === 'coder-1' && w.coder1Title) x.task = { ...a.task, title: w.coder1Title }
      if (w.noDisplay) delete x.display_state
      if (w.agentOver?.[a.id]) Object.assign(x, w.agentOver[a.id])
      return x
    })
    const extra = (w.extra ?? []).map(d => ({ id: `w-${d}`, role: null, model: 'claude-sonnet-5-5', state: d, display_state: d, display_state_established_by: `test ${d}`, context_pct: 5, cost_usd: null, task: null }))
    const dead = [...(w.deadReview ? ['archreview-r-7f3a-mvln6h2p'] : []), ...(w.deadCoder ? ['coder-dead'] : [])].map(id => ({ id, role: null, model: 'claude-opus-5-5', state: 'dead', display_state: 'dead', display_state_established_by: 'worker row state dead, death_established_by exit-event', pid: 23184, context_pct: null, cost_usd: 0.12, task: null }))
    const named = (w.agentIds ?? []).map(id => ({ id, role: null, model: 'claude-sonnet-5-5', state: 'running', display_state: 'running', display_state_established_by: 'test', context_pct: 5, cost_usd: 0.1, task: null }))
    const body: Record<string, unknown> = {
      agents: {
        run_id: w.noRun ? null : (w.runId ?? RUN), mode: 'mode' in w ? w.mode : 'headless', mode_source: 'test', started_at_ms: T0 - (w.startedAgo ?? 42 * 60000), paused_at_ms: w.paused ?? null, ended_at_ms: w.ended ?? null,
        tasks: 'tasks' in w ? w.tasks : { done: 1, total: 3 }, max_fix_rounds: 'maxFix' in w ? w.maxFix : 2, fix_hard_cap: 'hardCap' in w ? w.hardCap : null, memory_notice: w.memoryNotice ? NOTICE : null, ...(w.retrievalModels ? { retrieval_models: w.retrievalModels } : {}), ...(w.embedder ? { embedder: w.embedder } : {}), agents: w.noRun ? [] : [...agents, ...extra, ...named, ...dead], footer: 'footer' in w ? w.footer : FOOTER,
      },
      notices: w.notices ?? (w.longNotices ? LONG_NOTICES : NOTICES),
      transcript: w.nullTs ? { ...TRANSCRIPT, entries: TRANSCRIPT.entries.map(x => ({ ...x, ts: null })) } : w.manyTexts ? { run_id: RUN, entries: MANY } : w.toolsOnly ? { ...TRANSCRIPT, entries: TRANSCRIPT.entries.filter(x => x.kind !== 'text') } : w.longTranscript ? { run_id: RUN, entries: LONG_ENTRIES.slice(-Number(argv[argv.indexOf('--tail') + 1])) } : w.honorTail ? { ...TRANSCRIPT, entries: TRANSCRIPT.entries.slice(-Number(argv[argv.indexOf('--tail') + 1])) } : TRANSCRIPT,
      settings: SETTINGS(w.mod, w.memoryNotice ? NOTICE : null, w.heavy),
    }
    if ((verb === 'agents' && w.failAgents) || (verb === 'transcript' && w.transcriptFail)) return { value: { exitCode: verb === 'agents' ? 3 : 4, stdout: '', stderr: 'boom' } }
    return { value: { exitCode: 0, stdout: JSON.stringify(body[verb]), stderr: '' } }
  }
  // `belay panel-read`: the CLI's one batched read, as the fixtures answer it. It reads the same fixtures part by part, in the verb's order and with
  // its rules (a timed-out part ends the round; the awaiting list only while the notices say a note waits; the transcript for a headless run only;
  // settings only when asked), and records each part in `ran` and `attempts` under the argv the old per-command call would have had.
  const projectRootOf = (d: string) => d.replace(/\/+$/, '').replace(/\/\.belay$/, '') || '/'
  const panelRead = async (e: any): Promise<any> => {
    const a: string[] = e.argv
    const at = a.indexOf('panel-read')
    const val = (n: string) => (a.includes(n) ? a[a.indexOf(n) + 1] : undefined)
    const tailJson = a.slice(a.indexOf('--json'))
    const head = a.slice(0, at)
    rounds.push({ t: clock.now(), timeoutMs: e.init?.timeoutMs, cwd: e.init?.cwd, argv: [...a] })
    if (w.rejectAfter && w.rejectAfter.verb === 'panel-read') {
      await clock.sleep(w.rejectAfter.ms)
      return { deny: w.rejectAfter.msg }
    }
    const fixed = a.includes('--fixed')
    const data = val('--data')
    const part = async (label: string, verb: string, sub: string[], cwd: string | undefined): Promise<any> => {
      const lbl = verb === 'awaiting' ? 'memory held --awaiting' : [verb, ...sub].join(' ') // the command as typed, as the verb labels its errors
      const argv = [...head, ...(verb === 'awaiting' ? ['memory', 'held', '--awaiting'] : [verb]), ...sub, ...tailJson]
      ran.push([...argv])
      if (verb !== 'awaiting') attempts.push({ verb, t: clock.now(), timeoutMs: e.init?.timeoutMs, cwd, argv: [...argv] })
      let res: any
      if (verb === 'awaiting') {
        if (w.awaitingHang) res = { deny: 'timed out' }
        else if (w.awaitingFail) res = { value: { exitCode: 3, stdout: '', stderr: 'boom' } }
        else res = { value: { exitCode: 0, stdout: JSON.stringify(w.awaitingList ?? AWAITING), stderr: '' } }
      } else res = await answer(verb, argv)
      if ('deny' in res) return /time/i.test(res.deny) ? { error: `belay ${lbl} timed out`, timedOut: true } : { error: `belay ${lbl} did not run: ${res.deny}` }
      if (res.value.exitCode !== 0) return { error: `belay ${lbl} exit ${res.value.exitCode}` }
      return { json: JSON.parse(res.value.stdout) }
    }
    const parts: Record<string, any> = { agents: null, notices: null, awaiting: null, transcript: null, settings: null }
    const first = a[at + 1]
    const dir = val('--dir')
    parts.agents = await part('agents', 'agents', [...(first && !first.startsWith('--') ? [first] : []), ...(dir ? ['--dir', dir] : [])], e.init?.cwd)
    const runId: string | null = (first && !first.startsWith('--') ? first : null) ?? parts.agents.json?.run_id ?? val('--prev-run') ?? null
    const runArg = runId ? [runId] : []
    const done = () => ({ value: { exitCode: 0, stdout: JSON.stringify({ v: 1, at: clock.now(), run_id: runId, parts }), stderr: '' } })
    if (parts.agents.timedOut) return done()
    parts.notices = await part('notices', 'notices', runArg, e.init?.cwd)
    if (parts.notices.timedOut) return done()
    if (w.leftOut && a.includes('--without-notes') && parts.notices.json) parts.notices.json = { ...parts.notices.json, events: parts.notices.json.events.filter((x: any) => !w.leftOut!.includes(x.kind)), left_out: { kinds: w.leftOut } }
    const held = ((parts.notices.json?.events ?? []) as any[]).filter(x => x.kind === 'notes_held').at(-1)
    if (held && Math.min(Number(held.count) || 0, Number(held.awaiting_operator) || 0) + (Number(held.decided) || 0) > 0) {
      parts.awaiting = await part('memory held --awaiting', 'awaiting', [], e.init?.cwd)
      if (parts.awaiting.timedOut) return done()
    }
    const mode = fixed ? 'interactive' : parts.agents.json ? parts.agents.json.mode : val('--prev-mode')
    if (mode === 'headless') {
      parts.transcript = await part('transcript', 'transcript', [...runArg, ...(val('--tail') ? ['--tail', val('--tail') as string] : [])], e.init?.cwd)
      if (parts.transcript.timedOut) return done()
    }
    if (a.includes('--settings')) parts.settings = await part('settings', 'settings', [], fixed && data ? projectRootOf(data) : e.init?.cwd)
    return done()
  }
  return { clock, openArgs, copies, settled, asked, ran, writes, opened, commands, toasts, spawned, attempts, rounds, stat, menuReads, menuWrites, w }
}

export const START = { cwd: '/x', surface: 'terminal', isInteractive: true } as const
export const BAND_PROPS = { hasSurvey: false, isWorking: false, maxRows: 12, bodyColumns: 110, scroll: { offset: 0, bodyRows: 12 }, view: {} } as const
export const PANE_PROPS = { title: 'belay', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as const
export const PRES = { isFullscreen: true, columns: 110 }
export const cmd = ($: any, command: string, args = '') => $.command.run({ command, args, origin: { kind: 'composer' }, presentation: PRES })
// Every colour a drawing names, to prove they are all theme keys and none a fixed value.
export function colours(node: any, out: string[] = []): string[] {
  if (node && typeof node === 'object') {
    if (Array.isArray(node)) node.forEach(n => colours(n, out))
    else {
      for (const k of ['color', 'borderColor', 'backgroundColor']) if (typeof node.props?.[k] === 'string') out.push(node.props[k])
      colours(node.children, out)
    }
  }
  return out
}

// Everything a drawing shows, as one string: text children in document order.
export function words(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(words).join('')
  return (node.type === 'Button' ? String(node.props?.label ?? '') : '') + words(node.children)
}

// A watching session (no run file) by default: /belay watch, then the first tick reads belay.
export async function boot($: any, on: any, w: World = {}) {
  const wd = world(on, w)
  await $.session.start(START)
  if (!w.file) await cmd($, 'belay', `watch ${w.watchId ?? w.runId ?? RUN}`.trim())
  await wd.clock.advance(1000)
  await wd.clock.settle()
  return wd
}
export async function later(wd: any, ms: number) {
  await wd.clock.advance(ms)
  await wd.clock.settle()
}
export async function band($: any, surface = 'terminal', cols = 110) {
  const ui = await $.ui.mount({ plugin: 'belay', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: cols }, viewport: { columns: 110, rows: 40 } })
  return { ui, text: words(await ui.drawn()) }
}
// The kit refuses a second mount of requestId 'belay' while one is up. A test that reads the pane again after a later tick (or whose earlier
// assertion threw before its own unmount) would leave its mount behind, so the previous mount of this session is unmounted before a new one.
const mounted = new WeakMap<object, any>()
export async function pane($: any, surface = 'terminal', cols = 200, isFocused = false) {
  const prev = mounted.get($)
  mounted.delete($)
  if (prev) { try { await prev.unmount() } catch { /* the test unmounted it already */ } }
  const ui = await $.ui.mount({ plugin: 'belay', surface, component: 'Pane', requestId: 'belay', props: { ...PANE_PROPS, isFocused, bodyColumns: cols }, viewport: { columns: 70, rows: 40 } })
  mounted.set($, ui)
  return { ui, text: words(await ui.drawn()) }
}
export async function openPane($: any, wd: any) {
  await cmd($, 'orch')
  await later(wd, 2000)
}
export const READ_VERBS = ['agents', 'notices', 'transcript', 'settings']

// A flex row shrinks its items when they do not fit. This is the width each element asks for, so that a
// Box that asks for more than it has (and would squeeze its children) can be found: Text that wraps asks for
// nothing, a Box with a number width asks for that number.
export function widthOf(n: any): number {
  if (n === null || n === undefined || typeof n === 'boolean') return 0
  if (typeof n === 'string' || typeof n === 'number') return [...String(n)].length
  if (Array.isArray(n)) return n.reduce((t: number, x: any) => t + widthOf(x), 0)
  const p = n.props ?? {}
  if (n.type === 'Text') return p.wrap === 'wrap' ? 0 : widthOf(n.children)
  if (n.type === 'Button') return [...String(p.label ?? '')].length
  const extra = (p.paddingLeft ?? 0) + (p.paddingRight ?? 0) + (p.marginLeft ?? 0) + (p.marginRight ?? 0)
  if (typeof p.width === 'number') return p.width + extra
  const kids = Array.isArray(n.children) ? n.children : [n.children]
  const inner = p.flexDirection === 'column' ? Math.max(0, ...kids.map(widthOf)) : kids.reduce((t: number, k: any) => t + widthOf(k), 0)
  return p.flexGrow > 0 ? extra : inner + extra
}
// Every Box without a fixed width whose children ask for more than `room`: those are squeezed.
export function squeezed(n: any, room: number, out: string[] = []): string[] {
  if (n && typeof n === 'object') {
    if (Array.isArray(n)) n.forEach((x: any) => squeezed(x, room, out))
    else {
      if (n.type === 'Box' && typeof n.props?.width !== 'number' && widthOf(n) > room) out.push(`${widthOf(n)} > ${room}: ${words(n).slice(0, 60)}`)
      squeezed(n.children, room, out)
    }
  }
  return out
}
// Every text or button leaf, so a one-character-per-row wrap shows as a stray single letter.
export function leaves(n: any, out: string[] = []): string[] {
  if (n && typeof n === 'object') {
    if (Array.isArray(n)) n.forEach((x: any) => leaves(x, out))
    else if (n.type === 'Text') out.push(words(n))
    else if (n.type === 'Button') out.push(String(n.props?.label ?? ''))
    else leaves(n.children, out)
  }
  return out
}
