import type { Context } from '@deepseek-ai/cordis'
import type { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Complete post-change state carried by one compaction commit. */
export interface McodeCompactionCommitted {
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
    /** Logical MCode compaction commit event (complete post-change state). */
    'mcode/compaction-committed': McodeCompactionCommitted
  }
  interface PluginRecordMap {
    /** Durable ignorable carrier named plugin:mcode/compaction-committed in dsh. */
    'plugin:mcode/compaction-committed': McodeCompactionCommitted
  }
}

export declare const name: 'dsh-plugin-mcode-compactor'
export declare const inject: readonly string[]
export declare const MCODE_COMPACTION_KEY: 'mcode.compaction'
export declare const MCODE_COMPACTION_EVENT: 'mcode/compaction-committed'
export declare const MCODE_COMPACTION_RECORD: 'plugin:mcode/compaction-committed'
export declare function createCompactionProjectionDefinition(): ProjectionDefinition<'mcode.compaction', McodeCompactionCommitted>
export declare function apply(ctx: Context, config?: Record<string, unknown>): Promise<void>
