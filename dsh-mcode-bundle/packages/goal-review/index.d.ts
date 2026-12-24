import type { Context } from '@deepseek-ai/cordis'

export declare const name: 'dsh-plugin-goal-review'
export declare const inject: readonly ['agents', 'goals', 'llm', 'tools']

export interface GoalReviewConfig {
  enabled?: boolean
  probeFile?: string
  reviewProvider?: string
  reviewModel?: string
  reviewReasoningEffort?: string
  reviewMaxAttempts?: number
  checkinDefaultMs?: number
  maxIdleCheckins?: number
  continuationBlockCap?: number
  maxTranscriptChars?: number
  maxBlockChars?: number
}

export declare function normalizeConfig(config?: GoalReviewConfig): Required<GoalReviewConfig>
export declare function selectReviewRoute(cfg: Required<GoalReviewConfig>, agent: unknown): { provider: string; model: string; independent: boolean } | undefined
export declare function selectReviewControls(controls: Record<string, unknown>, model: unknown, configuredEffort?: string): Record<string, unknown>
export declare function reviewSystem(goal: { objective: string }): string
export type GoalReviewVerdict =
  | { verdict: 'met'; reason: string }
  | { verdict: 'not_met'; reason: string; instruction: string }
  | { verdict: 'impossible'; reason: string }
export declare function parseVerdict(text: string): GoalReviewVerdict
export declare function renderTranscript(agent: unknown, limits?: { maxTranscriptChars?: number; maxBlockChars?: number }): string
export declare function renderNextStepPrompt(input: { goal: { objective: string; maxGoalRounds: number }; round: number; reason: string; instruction: string }): string
export declare function renderCheckinPrompt(input: { goal: { objective: string }; minutes: number; tasks: readonly Record<string, unknown>[]; checkinIndex: number; maxCheckins: number }): string
export declare function inspectColdState(ctx: Context, agent: unknown, session: unknown): {
  cold: boolean
  agentIdle: boolean
  inboxPending: boolean
  waitingInbox: boolean
  waitingUser: boolean
  backgroundTasks: ReadonlyArray<{ type: string; id: string; kind: string; label: string; status: string; progress: string; detail: string }>
  reasons: readonly string[]
}
export declare function apply(ctx: Context, config?: GoalReviewConfig): void
