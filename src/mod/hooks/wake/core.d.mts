export const PLUGIN_NAME: string
export const FRAME_BUDGET: number
export function byteLength(s: string): number
export function maxTextBytes(name?: string): number
export function capText(text: string, max?: number): string
export type WakeConfig = { role: 'orchestrator'; run_id: string; data_dir: string; belay_cli: string; node: string; orchestrator_dir: string; wake_nonce: string }
export function activeConfig(jsonText: string): WakeConfig | null
export function streamArgv(c: WakeConfig): string[]
export function deliveredPath(c: WakeConfig): string
export type Parsed = { kind: 'wake'; id: string; text: string } | { kind: 'hb' } | { kind: 'ignore' }
export function parseLine(line: string): Parsed
export function parseDelivered(fileText: string): Set<string>
export function errorsPath(c: WakeConfig): string
export type DeliveryIo = { write(file: string, content: string): Promise<unknown>; submit(text: string): Promise<unknown>; log(entry: { at: number; id: string; stage: 'write' | 'submit' | 'held' | 'released' | 'retried' | 'dropped' | 'dropped-final'; held?: boolean; error?: string; retries?: number; reason?: string; resent?: boolean }): void }
export function isMissing(e: unknown): boolean
export function isUnboundSubmit(message: unknown): boolean
export const HELD_RETRY_MS: number
export function isClaimedWake(text: string): boolean
export function heldNotice(n: number): string
export const RETRY_MIN_MS: number
export const RETRY_MAX_MS: number
export function nextRetryMs(failed: number): number
export function createTimerPlan(): { plan(now: number, pause: number | null): { gen: number; ms: number } | null; fire(gen: number): boolean; done(): void }
export function retriedNotice(n: number, longestMs: number): string
export function retryNotice(n: number, error: string | null): string
export function nextPause(o: { backoffMs: number; held?: number; waiting?: boolean; dueIn?: number | null }): number | null
export const DOWN_AFTER_CONNECTS: number
export function downNotice(): string
export function releasedNotice(n: number, longestMs: number): string
export function readDelivered(o: { read(): Promise<unknown>; sleep(ms: number): Promise<void>; tries?: number; delayMs?: number }): Promise<string | null>
export function createDelivery(o: { file: string; initial?: string; io: DeliveryIo; now?: () => number; cap?: (t: string) => string }): { delivered: Set<string>; pending: Map<string, string>; held: Map<string, number>; unrecorded: Set<string>; retry: Map<string, { text: string; retries: number; nextAt: number; since: number; error: string; dropped: boolean }>; retryError(): string | null; retryCount(): number; hookDropped(): { n: number; reason: string | null }; retryDueIn(): number | null; takeReleased(): { n: number; longestMs: number }; takeRetried(): { n: number; longestMs: number }; retryPending(): Promise<number>; deliver(id: string, text: string): Promise<'skip' | 'held' | 'write-failed' | 'queued' | 'submit-failed' | 'submitted' | 'retrying' | 'dropped'> }
export function deliveredLine(id: string, at: number, dropped?: string): string
export function droppedNotice(n: number, reason: string | null): string
export function lineSplitter(): (chunk: string) => string[]
export function decide(parsed: Parsed, delivered: Set<string>): 'submit' | 'skip' | 'none'
