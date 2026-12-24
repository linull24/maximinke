import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

export interface MonitorEventPayload {
  version: 1
  monitorId: string
  jobId: string | null
  ownerSessionId: string | null
  sourceType: 'command' | 'websocket' | null
  eventKind: 'line' | 'deadline' | 'cancelled' | 'closed'
  lineIndex: number | null
  channel: string | null
  text: string
  rawBytes: number | null
  spillLocator: string | null
  at: number
}

export interface WakePayload {
  version: 1
  wakeId: string
  reason: string
  sourceKind: string
  outcome: 'followup' | 'inject' | 'steer' | 'degraded' | 'deduped' | 'backoff' | 'no-agent'
  delivery: string
  messageId: string | null
  dedupeKey: string | null
  sourceEventSeq: number | null
  silentEligible: boolean
  at: number
}

export interface TurnMetaPayload {
  version: 1
  turn: number
  silent: boolean
  wakeReasons: string[]
  consumedUserInput: boolean
  visibleText: boolean
  at: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:async/monitor-event': MonitorEventPayload
    'plugin:async/wake': WakePayload
    'plugin:async/turn-meta': TurnMetaPayload
  }
}

export declare const ASYNC_PROJECTION_KEY: 'async'
export declare const ASYNC_STATE_VERSION: 1
export declare const MONITOR_EVENT_RECORD: 'plugin:async/monitor-event'
export declare const WAKE_RECORD: 'plugin:async/wake'
export declare const TURN_META_RECORD: 'plugin:async/turn-meta'

export interface AsyncProjectionState {
  wakeCount: number
  wakeOutcomes: Record<string, number>
  wakeReasons: Record<string, number>
  wakeRecords: Array<WakePayload & { seq: number }>
  monitorEvents: Array<MonitorEventPayload & { seq: number }>
  monitors: Record<string, {
    eventCount: number
    lineCount: number
    deadlineCount: number
    closedCount: number
    cancelledCount: number
    lastEventKind: string | null
    lastSeq: number | null
  }>
  silentTurns: Array<TurnMetaPayload & { seq: number }>
  inheritedEventCount: number
}

export declare class WaitService {
  wait(options: {
    agent?: unknown
    kind: string
    target?: string
    source?: string
    timeoutMs?: number
    reason?: string
    signal?: AbortSignal
    rootCallId?: string
  }): Promise<Record<string, unknown>>
  stats(): { edges: number; waiters: number; activeWaits: number; activeTimers: number }
  dispose(): { edges: number; waiters: number; activeWaits: number; activeTimers: number }
}

export declare class Monitors {
  start(options: {
    agent: unknown
    source: { type: 'command'; command: string } | { type: 'websocket'; url: string }
    label?: string
    ttlMs?: number
    toolCallId?: string
    rootCallId?: string
  }): Promise<Record<string, unknown>>
  get(monitorId: string, ownerId?: string): Record<string, unknown> | undefined
  list(ownerId?: string): Array<Record<string, unknown>>
  wait(monitorId: string, options?: { agentId?: string; signal?: AbortSignal }): Promise<Record<string, unknown>>
  cancel(monitorId: string, options?: { agentId?: string; reason?: string }): Promise<Record<string, unknown>>
  cancelByOwner(ownerSessionId: string, reason: string): number
  stats(): { monitors: number; childProcesses: number; webSockets: number; timers: number; waiters: number }
  dispose(): Promise<{ monitors: number; childProcesses: number; webSockets: number; timers: number; waiters: number }>
}

export declare class WakeService {
  deliver(options: Record<string, unknown>): Promise<Record<string, unknown>>
  resetBudget(agent: unknown): void
  onUserClaim(agent: unknown, message?: { source?: { kind?: string } }): void
  onAgentDisposed(agent: unknown): void
  onTurnStopping(payload: Record<string, unknown>): Promise<void>
  getMetrics(): Record<string, number>
  stats(): Record<string, unknown>
  dispose(): Record<string, unknown>
}

export declare class AsyncService {
  readonly wait: WaitService
  readonly monitors: Monitors
  readonly wake: WakeService
  projectionState(session: Session): AsyncProjectionState | undefined
  stats(): Record<string, unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    asyncRuntime: AsyncService
    waitRuntime: WaitService
    monitorRuntime: Monitors
    wakeRuntime: WakeService
  }
}

export declare const name: 'dsh-plugin-async'
export declare const inject: readonly ['tools', 'sessionProjections']
export declare function apply(ctx: Context, config?: Record<string, unknown>): Promise<void>
export declare function createAsyncProjectionDefinition(): ProjectionDefinition<'async', AsyncProjectionState>
export declare const SYSTEM_WAKE_REASONS: readonly string[]
export declare const SILENCEABLE_WAKE_REASONS: readonly string[]
