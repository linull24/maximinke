export interface RepeatGuardConfig {
  /** Default true. */
  enabled?: boolean
  /** Consecutive identical calls allowed before rejection; default 2 means the 3rd call is denied. */
  maxRepeats?: number
  /** State scope key; defaults to 'session' (per agent session). */
  scope?: 'session' | 'agent'
  /** Optional JSONL diagnostics file; empty string performs no file I/O. */
  probeFile?: string
}

export const name: 'dsh-plugin-repeat-guard'
export const inject: []

export declare function normalizeConfig(config?: RepeatGuardConfig): Required<RepeatGuardConfig>
export declare function apply(ctx: unknown, config?: RepeatGuardConfig): void
export declare function createRepeatCallGuard(options?: { maxRepeats?: number; scope?: 'session' | 'agent' }): {
  observe(exec: unknown): { allowed: boolean; toolName?: string; count?: number; nested?: boolean; reason?: string }
  releaseAgent(agent: unknown): number
  releaseSession(session: unknown): number
  clear(): number
  size(): number
}
