import type { Context } from '@deepseek-ai/cordis'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** One transformation provider registered on toolView. */
export interface ToolViewProvider {
  readonly id: string
  readonly priority?: number
  readonly transform: (
    definitions: readonly object[],
    context: {
      readonly scope?: unknown
      readonly session?: unknown
      readonly sessionId?: string
      readonly turnKey?: number | string | null
      readonly providerIds: readonly string[]
    },
  ) => readonly object[]
}

/** Complete post-change activation payload persisted by tools/post-execute. */
export interface ToolActivationState {
  version: number
  callId: string
  turnKey?: number | string
  activeTools: string[]
  added: string[]
  search?: { query?: string; regex?: string; total?: number; returned?: number }
}

/** State folded by the host-only `toolActivations` projection. */
export interface ToolActivationProjectionState {
  activeTools: string[]
  added: string[]
  lastCallId: string | null
  lastSeq: number | null
  recordCount: number
  inheritedEventCount: number
}

/** Serialized tool-view transformation registry exposed as `toolView`. */
export declare class ToolView {
  readonly providerCount: number
  readonly generation: number
  providerIds(): string[]
  registerProvider(provider: ToolViewProvider): () => void
  resolve(
    definitions: readonly object[],
    context?: Record<string, unknown>,
  ): { definitions: readonly object[]; providerIds: string[]; generation: number }
  subscribe(listener: (event: { type: string; id: string; generation: number }) => void): () => void
  dispose(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolView: ToolView
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Logical upstream tool-activation event (complete post-change active list). */
    'tool-search/tool-activation': ToolActivationState
  }
  interface PluginRecordMap {
    /** Durable ignorable carrier named plugin:tool-search/tool-activation in dsh. */
    'plugin:tool-search/tool-activation': ToolActivationState
  }
}

export declare const name: 'dsh-plugin-tool-search'
export declare const inject: readonly ['tools', 'sessionProjections']
export declare const SEARCH_TOOLS_NAME: 'search_tools'
export declare const TOOL_VIEW_SERVICE: 'toolView'
export declare const TOOL_ACTIVATION_EVENT: 'tool-search/tool-activation'
export declare const TOOL_ACTIVATION_RECORD: 'plugin:tool-search/tool-activation'
export declare const TOOL_ACTIVATION_PROJECTION_KEY: 'toolActivations'
export declare function createToolActivationProjectionDefinition(): ProjectionDefinition<'toolActivations', ToolActivationProjectionState>
export declare function apply(ctx: Context, config?: {
  enabled?: boolean
  probeFile?: string
  minTools?: number
  maxInlineTools?: number
  minDeferCount?: number
  schemaWindowRatio?: number
  thresholdPct?: number
  deferBudgetTokens?: number
  catalog?: boolean
  catalogBudgetTokens?: number
  contextWindowFallback?: number
  topKDefault?: number
  topKMax?: number
  maxSchemaTextLen?: number
  maxResultChars?: number
}): Promise<void>
