import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionSeq } from '@deepseek-ai/dsh-session'

/** Immutable prompt presentation frozen in a session segment. */
export interface FrozenPromptPresentation {
  sections: readonly unknown[]
  contexts: readonly unknown[]
  variables: Readonly<Record<string, string | undefined>>
}

/** One session segment's frozen prefix (kept across Turns until a refresh boundary). */
export interface FrozenTurnSnapshot {
  readonly sessionId: string
  readonly turn: number
  readonly turnKey: number | string | null
  readonly openTurnStartSeq: number | null
  readonly modelKey?: string
  readonly tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[]
  readonly toolNames: readonly string[]
  readonly presentation: FrozenPromptPresentation
  readonly restrictAllow?: readonly string[]
  requestControls: { maxTokens?: number; temperature?: number; stop?: string[] } | undefined
}

export declare class PrefixFreeze {
  readonly store: { readonly size: number }
  getSnapshot(sessionId: string): FrozenTurnSnapshot | undefined
  readonly snapshotCount: number
  sessionIds(): string[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    prefixFreeze: PrefixFreeze
  }
}

export declare const name: 'dsh-plugin-prefix-freeze'
export declare const inject: readonly string[]
export declare function apply(ctx: Context, config?: { enabled?: boolean; probeFile?: string }): void
