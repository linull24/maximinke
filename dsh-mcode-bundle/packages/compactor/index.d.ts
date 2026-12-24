import type { Context } from '@deepseek-ai/cordis'
import type { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Complete post-change state carried by one compaction commit. */
export interface CompactionCommitted {
  summary: string
  cutSeq: SessionSeq
  inheritedEventCount: SessionLogOffset
  compactionId: string
  summarySeq: SessionSeq
  shadowedRange: { start: SessionSeq; end: SessionSeq }
  shadowedSeqs: SessionSeq[]
  tokensBefore: number
  tokensAfter: number
  provider: string
  model: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Logical upstream compaction commit event (complete post-change state). */
    'compactor/compaction-committed': CompactionCommitted
  }
  interface PluginRecordMap {
    /** Durable ignorable carrier named plugin:compactor/compaction-committed in dsh. */
    'plugin:compactor/compaction-committed': CompactionCommitted
  }
}

export declare const name: 'dsh-plugin-compactor'
export declare const inject: readonly string[]
export declare const COMPACTION_KEY: 'compaction'
export declare const COMPACTION_EVENT: 'compactor/compaction-committed'
export declare const COMPACTION_RECORD: 'plugin:compactor/compaction-committed'
export declare function createCompactionProjectionDefinition(): ProjectionDefinition<'compaction', CompactionCommitted>
export declare function apply(ctx: Context, config?: Record<string, unknown>): Promise<void>
