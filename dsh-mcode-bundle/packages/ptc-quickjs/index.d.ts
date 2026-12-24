import type { Context } from '@deepseek-ai/cordis'

/** One stored key/value change documented beside the complete state map. */
export interface PtcStoreWrite {
  key: string
  desc?: string
}

/** Complete post-change store state persisted by tools/post-execute. */
export interface PtcStoreState {
  version: number
  callId: string
  /** Complete key to JSON value-text map after this run_code call. */
  entries: Record<string, string>
  writes: PtcStoreWrite[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Logical upstream PTC store state event (complete post-change state). */
    'ptc-quickjs/ptc-store': PtcStoreState
  }
  interface PluginRecordMap {
    /** Durable ignorable carrier named plugin:ptc-quickjs/ptc-store in dsh. */
    'plugin:ptc-quickjs/ptc-store': PtcStoreState
  }
}

export declare const name: 'dsh-plugin-ptc-quickjs'
export declare const inject: readonly ['tools', 'prefixFreeze']
export declare const PTC_STORE_EVENT: 'ptc-quickjs/ptc-store'
export declare const PTC_STORE_RECORD: 'plugin:ptc-quickjs/ptc-store'
export declare function apply(ctx: Context, config?: {
  enabled?: boolean
  probeFile?: string
  timeoutMs?: number
  memoryLimitBytes?: number
  maxToolCalls?: number
  maxStoreKeyLength?: number
  maxStoreBytes?: number
  maxOutputBytes?: number
  maxProgramChars?: number
  /** Output types longer than this become a named result alias carrying the complete type (never degraded to JsonValue). */
  maxReturnTypeChars?: number
  /** Wall-clock ms before an unfinished run_code is moved to a background monitor (default 300000; 0 disables). */
  autoBackgroundAfterMs?: number
  /** Optional 5A monitor TTL for backgrounded run_code (0/omitted uses the 5A monitor default 1800000). */
  autoBackgroundMonitorTtlMs?: number
}): void
