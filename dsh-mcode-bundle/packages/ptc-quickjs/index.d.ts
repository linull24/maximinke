import type { Context } from '@deepseek-ai/cordis'

/** One stored key/value change documented beside the complete state map. */
export interface McodePtcStoreWrite {
  key: string
  desc?: string
}

/** Complete post-change store state persisted by tools/post-execute. */
export interface McodePtcStoreState {
  version: number
  callId: string
  /** Complete key to JSON value-text map after this run_code call. */
  entries: Record<string, string>
  writes: McodePtcStoreWrite[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Logical MCode PTC store state event (complete post-change state). */
    'mcode/ptc-store': McodePtcStoreState
  }
  interface PluginRecordMap {
    /** Durable ignorable carrier named plugin:mcode/ptc-store in dsh. */
    'plugin:mcode/ptc-store': McodePtcStoreState
  }
}

export declare const name: 'dsh-plugin-mcode-ptc-quickjs'
export declare const inject: readonly ['tools', 'mcodePrefixFreeze']
export declare const MCODE_PTC_STORE_EVENT: 'mcode/ptc-store'
export declare const MCODE_PTC_STORE_RECORD: 'plugin:mcode/ptc-store'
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
  maxReturnTypeChars?: number
}): void
