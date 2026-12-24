/**
 * dsh-plugin-goal-review — event-driven goal completion review for dsh.
 *
 * Mirrors Claude Code's /goal evaluator without touching dsh core:
 * - After a completed turn ends while a goal is active and armed, the plugin
 *   synchronously disarms continuation so the native goal-round-driver cannot
 *   start another turn, then waits for true session cold.
 * - Cold means: the owning agent is idle with no maintenance task, empty
 *   inbox, no live owned jobs, no running async monitors, no running subagent
 *   descendants, no pending user question, and no unmatched approval request.
 * - Cold is re-checked only from events (session/event, agent/status,
 *   job/settled, monitor settle, goal/changed) and one-shot deadlines. There is
 *   no setInterval, no polling loop, and no repeated setTimeout loop.
 * - A fresh, tool-less evaluator request returns met, not_met, or impossible.
 *   met completes the goal; impossible blocks it with the blocker reason;
 *   not_met queues a new model-visible turn carrying the evaluator's concrete
 *   next step and re-arms the goal.
 * - When background work keeps the goal waiting, evaluation is deferred and a
 *   single one-shot check-in deadline defaults to 30 minutes (1,800,000 ms),
 *   backing off 2x/4x with at most three idle check-ins between human prompts,
 *   matching Claude Code's background-work deferral behavior.
 * - update_goal complete/blocked calls from the working model are denied while
 *   the goal is active so completion remains an independent-review decision.
 */

import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import {
  normalizeConfig,
  selectReviewRoute,
  selectReviewControls,
  reviewSystem,
  parseVerdict,
  renderTranscript,
  renderNextStepPrompt,
  renderCheckinPrompt,
  denyCompleteInstruction,
  denyBlockedInstruction,
  REVIEW_PURPOSE,
} from './src/policy.js'
import { inspectColdState, sessionAncestors } from './src/cold.js'

export const name = 'dsh-plugin-goal-review'
export const inject = ['agents', 'goals', 'llm', 'tools']

const CHECKIN_MULTIPLIERS = [1, 2, 4]
const REARM_OPERATIONS = new Set(['resume'])

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function freezeDeep(value) {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const child of Object.values(value)) freezeDeep(child)
  return value
}

/** Same runtime shape as dsh createUserMessage, without a package import. */
function makeUserMessage(input) {
  return freezeDeep({
    role: 'user',
    id: randomUUID(),
    content: input.content,
    source: input.source,
  })
}

async function collectText(stream) {
  let text = ''
  let finished = false
  for await (const chunk of stream) {
    if (chunk === undefined || chunk === null) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk.type === 'finish') {
      finished = true
      const kind = chunk.reason?.kind
      if (kind !== 'stop') throw new Error('goal-review: evaluator ended with ' + String(kind ?? 'unknown'))
    }
  }
  if (!finished) throw new Error('goal-review: evaluator emitted no terminal finish')
  return text
}

/**
 * One fresh, tool-less evaluator request. The prepared call binds the exact
 * reviewer route plus its least reasoning effort (or configured effort), and
 * is dispatched once. No tools, subagent, or session turn are created.
 */
async function reviewOnce(ctx, agent, goal, cfg, signal) {
  const llm = ctx.get('llm')
  if (llm === undefined || llm === null) throw new Error('goal-review: llm service is unavailable')
  const route = selectReviewRoute(cfg, agent)
  if (route === undefined) throw new Error('goal-review: no reviewer route is available')
  const prepared = await llm.prepareCall(
    { provider: route.provider, model: route.model },
    signal,
    (controls, model) => selectReviewControls(controls, model, cfg.reviewReasoningEffort),
  )
  const options = {
    ...prepared.config,
    system: reviewSystem(goal),
    messages: [{ role: 'user', content: [{ type: 'text', text: renderTranscript(agent, cfg) }] }],
    sessionId: agent.session.id,
    purpose: REVIEW_PURPOSE,
    signal,
  }
  const stream = typeof prepared.stream === 'function' ? prepared.stream(options) : llm.stream(options)
  const text = await collectText(stream)
  return { verdict: parseVerdict(text), route }
}

async function reviewWithRetries(ctx, agent, goal, cfg, signal, probe) {
  let lastError
  for (let attempt = 1; attempt <= cfg.reviewMaxAttempts; attempt += 1) {
    if (signal.aborted) throw signal.reason ?? new Error('goal-review: aborted')
    try {
      const result = await reviewOnce(ctx, agent, goal, cfg, signal)
      probe({
        event: 'review-verdict',
        attempt,
        provider: result.route.provider,
        model: result.route.model,
        independent: result.route.independent,
        verdict: result.verdict.verdict,
      })
      return result.verdict
    } catch (error) {
      lastError = error
      if (signal.aborted) throw error
      probe({ event: 'review-attempt-failed', attempt, error: errorText(error).slice(0, 240) })
    }
  }
  throw lastError ?? new Error('goal-review: evaluator failed')
}

function countManagedRounds(session, goalId) {
  let count = 0
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    if (!Array.isArray(events)) return 0
    for (const event of events) {
      if (event?.type !== 'user/message') continue
      const source = event.data?.source
      if ((source?.kind === 'goal-review' || source?.kind === 'mcode-goal-review') && String(source.goalId) === String(goalId)) count += 1
    }
  } catch {
    return 0
  }
  return count
}

function lastTurnHadToolUse(session) {
  let events
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  } catch {
    return false
  }
  if (!Array.isArray(events)) return false
  let start = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') {
      start = index
      break
    }
  }
  for (let index = start; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'tool/call' || type === 'tool/result') return true
  }
  return false
}

/**
 * Install the event-driven cold goal review gate. Every listener, deadline
 * timer, and in-flight review is owned by one Cordis effect and disposed with
 * the plugin.
 */
export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const states = new Map()
  const lifecycle = new AbortController()
  let disposed = false

  const probe = (record) => {
    if (!cfg.probeFile) return
    try {
      appendFileSync(cfg.probeFile, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
    } catch {
      // Diagnostics must never break plugin activation or a turn.
    }
  }

  probe({
    event: 'apply',
    enabled: cfg.enabled,
    reviewProvider: cfg.reviewProvider,
    reviewModel: cfg.reviewModel,
    checkinDefaultMs: cfg.checkinDefaultMs,
    maxCheckinCount: cfg.maxIdleCheckins,
  })

  const agentsService = () => ctx.get('agents')
  const goalsService = () => ctx.get('goals')

  function agentForSession(session) {
    const agents = agentsService()
    if (agents === undefined || agents === null || typeof agents.get !== 'function') return undefined
    const agent = agents.get(session.id)
    if (agent === undefined || agent === null || agent.session !== session) return undefined
    return agent
  }

  function goalFor(agent) {
    const goals = goalsService()
    if (goals === undefined || goals === null || typeof goals.get !== 'function') return undefined
    try {
      return goals.get(agent)
    } catch {
      return undefined
    }
  }

  function createState(agent, goal, hadTool) {
    const sessionId = String(agent.session.id)
    const state = {
      sessionId,
      agent,
      session: agent.session,
      goalId: goal.id,
      phase: 'pending',
      token: 0,
      recheckSeq: 0,
      deadlineSeq: 0,
      abort: undefined,
      deadlineTimer: undefined,
      pendingSince: Date.now(),
      backgroundSince: undefined,
      checkinCount: 0,
      consecutiveBlocks: 0,
      lastTurnHadTool: hadTool === true,
    }
    states.set(sessionId, state)
    return state
  }

  function clearDeadline(state) {
    if (state.deadlineTimer !== undefined) {
      clearTimeout(state.deadlineTimer)
      state.deadlineTimer = undefined
    }
    state.deadlineSeq = (state.deadlineSeq ?? 0) + 1
  }

  function abortInFlightReview(state, reason) {
    if (state.abort !== undefined) {
      try {
        state.abort.abort(new Error(reason))
      } catch {
        // Already aborted.
      }
      state.abort = undefined
    }
    state.token = (state.token ?? 0) + 1
  }

  function cancelState(state, reason, options = {}) {
    if (state === undefined) return
    const current = states.get(state.sessionId) === state
    clearDeadline(state)
    abortInFlightReview(state, reason)
    state.recheckSeq = (state.recheckSeq ?? 0) + 1
    if (current) states.delete(state.sessionId)
    if (options.silent !== true) probe({ event: 'state-canceled', sessionId: state.sessionId, goalId: state.goalId, reason })
  }

  /**
   * One-shot check-in deadline. There is at most one armed timer per pending
   * goal wait; events never reset an armed timer and no timer is ever looped.
   */
  function armCheckinDeadline(state) {
    if (cfg.checkinDefaultMs <= 0) return
    if (state.checkinCount >= cfg.maxIdleCheckins) return
    if (state.deadlineTimer !== undefined) return
    const multiplier = CHECKIN_MULTIPLIERS[Math.min(state.checkinCount, CHECKIN_MULTIPLIERS.length - 1)]
    const delay = cfg.checkinDefaultMs * multiplier
    if (!Number.isFinite(delay) || delay <= 0) return
    const seq = (state.deadlineSeq ?? 0) + 1
    state.deadlineSeq = seq
    probe({
      event: 'deadline-armed',
      sessionId: state.sessionId,
      goalId: state.goalId,
      delayMs: delay,
      checkinCount: state.checkinCount,
    })
    const timer = setTimeout(() => {
      state.deadlineTimer = undefined
      if (disposed) return
      if (states.get(state.sessionId) !== state) return
      if (state.phase !== 'pending') return
      if (state.deadlineSeq !== seq) return
      onCheckinDeadline(state).catch((error) => {
        probe({ event: 'deadline-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      })
    }, delay)
    if (typeof timer?.unref === 'function') timer.unref()
    state.deadlineTimer = timer
  }

  function recheckNow(state, trigger) {
    try {
      if (disposed) return
      if (states.get(state.sessionId) !== state) return
      if (state.phase !== 'pending') return
      const agents = agentsService()
      if (agents === undefined || agents.get(state.agent.id) !== state.agent || state.agent.session !== state.session) {
        cancelState(state, 'agent-not-live')
        return
      }
      const goal = goalFor(state.agent)
      if (goal === undefined || goal.phase !== 'active' || goal.id !== state.goalId) {
        cancelState(state, 'goal-not-active')
        return
      }
      const info = inspectColdState(ctx, state.agent, state.session)
      probe({
        event: 'cold-check',
        sessionId: state.sessionId,
        goalId: state.goalId,
        trigger,
        cold: info.cold,
        reasons: info.reasons,
        backgroundTasks: info.backgroundTasks.map(task => task.type + ':' + task.id),
      })
      if (!info.cold) {
        if (info.backgroundTasks.length > 0 && info.agentIdle && !info.inboxPending && !info.waitingUser) {
          if (state.backgroundSince === undefined) state.backgroundSince = Date.now()
          armCheckinDeadline(state)
        } else {
          clearDeadline(state)
        }
        return
      }
      clearDeadline(state)
      state.backgroundSince = undefined
      const seq = (state.recheckSeq ?? 0) + 1
      state.recheckSeq = seq
      const token = state.token
      const agent = state.agent
      if (typeof agent.whenIdle !== 'function') {
        void startReview(state, trigger)
        return
      }
      Promise.resolve(agent.whenIdle()).then(() => {
        if (disposed) return
        if (states.get(state.sessionId) !== state) return
        if (state.phase !== 'pending') return
        if (state.recheckSeq !== seq || state.token !== token) return
        const after = inspectColdState(ctx, state.agent, state.session)
        if (!after.cold) {
          recheckNow(state, 'after-when-idle')
          return
        }
        void startReview(state, 'after-when-idle')
      }, (error) => {
        probe({ event: 'when-idle-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      })
    } catch (error) {
      probe({ event: 'recheck-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
    }
  }

  function onCheckinDeadline(state) {
    return Promise.resolve().then(() => {
      if (disposed) return
      if (states.get(state.sessionId) !== state) return
      if (state.phase !== 'pending') return
      const goal = goalFor(state.agent)
      if (goal === undefined || goal.phase !== 'active' || goal.id !== state.goalId) {
        cancelState(state, 'goal-not-active')
        return
      }
      probe({ event: 'deadline-fired', sessionId: state.sessionId, goalId: state.goalId, checkinCount: state.checkinCount })
      const info = inspectColdState(ctx, state.agent, state.session)
      if (info.cold) {
        recheckNow(state, 'deadline-cold')
        return
      }
      const eligible = info.backgroundTasks.length > 0 && info.agentIdle && !info.inboxPending && !info.waitingUser
      if (!eligible) {
        recheckNow(state, 'deadline-waiting')
        return
      }
      if (state.checkinCount >= cfg.maxIdleCheckins) {
        probe({ event: 'checkins-paused', sessionId: state.sessionId, goalId: state.goalId })
        return
      }
      queueCheckin(state, goal, info)
    })
  }

  function queueCheckin(state, goal, info) {
    const checkinIndex = state.checkinCount + 1
    const now = Date.now()
    const since = state.backgroundSince ?? state.pendingSince ?? now
    const minutes = Math.max(1, Math.round((now - since) / 60_000))
    const text = renderCheckinPrompt({
      goal,
      minutes,
      tasks: info.backgroundTasks,
      checkinIndex,
      maxCheckins: cfg.maxIdleCheckins,
    })
    const message = makeUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'goal-checkin', goalId: goal.id, checkin: checkinIndex },
    })
    clearDeadline(state)
    state.checkinCount = checkinIndex
    state.phase = 'checkin-running'
    state.backgroundSince = undefined
    state.abort = undefined
    state.token = (state.token ?? 0) + 1
    probe({
      event: 'checkin-queued',
      sessionId: state.sessionId,
      goalId: state.goalId,
      checkinIndex,
      minutes,
      tasks: info.backgroundTasks.map(task => task.type + ':' + task.id),
    })
    try {
      state.agent.followup(message)
    } catch (error) {
      state.checkinCount = checkinIndex - 1
      state.phase = 'pending'
      probe({ event: 'checkin-enqueue-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      return
    }
    try {
      const current = goalFor(state.agent)
      if (current !== undefined && current.phase === 'active' && current.id === state.goalId && current.activation === 'disarmed') {
        const goals = goalsService()
        goals.resume(state.agent, { id: current.id, revision: current.revision })
        probe({ event: 'goal-rearmed', sessionId: state.sessionId, goalId: state.goalId, operation: 'checkin' })
      }
    } catch (error) {
      probe({ event: 'rearm-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
    }
  }

  async function startReview(state, trigger) {
    if (disposed) return
    if (states.get(state.sessionId) !== state) return
    if (state.phase !== 'pending') return
    const agents = agentsService()
    if (agents === undefined || agents.get(state.agent.id) !== state.agent || state.agent.session !== state.session) {
      cancelState(state, 'agent-not-live')
      return
    }
    let goal = goalFor(state.agent)
    if (goal === undefined || goal.phase !== 'active' || goal.id !== state.goalId) {
      cancelState(state, 'goal-not-active')
      return
    }
    // Keep the native goal-round-driver quiet while evaluation is pending.
    if (goal.activation === 'armed') {
      try {
        goalsService().disarm(state.agent)
        probe({ event: 'disarmed-for-review', sessionId: state.sessionId, goalId: state.goalId })
      } catch (error) {
        probe({ event: 'disarm-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      }
      goal = goalFor(state.agent) ?? goal
    }
    clearDeadline(state)
    const reviewBase = { revision: goal.revision, objective: goal.objective }
    const token = (state.token ?? 0) + 1
    state.token = token
    const controller = new AbortController()
    state.abort = controller
    state.phase = 'reviewing'
    state.token = token
    probe({ event: 'review-start', sessionId: state.sessionId, goalId: state.goalId, trigger, revision: goal.revision })
    let verdict
    try {
      verdict = await reviewWithRetries(ctx, state.agent, goal, cfg, controller.signal, probe)
    } catch (error) {
      if (disposed || states.get(state.sessionId) !== state || state.token !== token) return
      state.abort = undefined
      if (controller.signal.aborted) {
        probe({ event: 'review-aborted', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
        cancelState(state, 'review-aborted')
        return
      }
      probe({ event: 'review-failed', sessionId: state.sessionId, goalId: state.goalId, error: errorText(error).slice(0, 240) })
      // Bounded retries exhausted: pause like Claude Code pauses after repeated
      // evaluation failures instead of looping or completing without review.
      try {
        const latest = goalFor(state.agent)
        if (latest !== undefined && latest.phase === 'active' && latest.id === state.goalId) {
          state.phase = 'applying'
          goalsService().pause(state.agent, { id: latest.id, revision: latest.revision })
          probe({ event: 'paused-after-review-error', sessionId: state.sessionId, goalId: state.goalId })
        }
      } catch (pauseError) {
        probe({ event: 'pause-failed', sessionId: state.sessionId, error: errorText(pauseError).slice(0, 240) })
      }
      cancelState(state, 'review-failed')
      return
    }
    if (disposed || states.get(state.sessionId) !== state || state.token !== token) return
    state.abort = undefined
    const current = goalFor(state.agent)
    if (current === undefined || current.phase !== 'active' || current.id !== state.goalId) {
      cancelState(state, 'goal-not-active')
      return
    }
    if (current.revision !== reviewBase.revision || current.objective !== reviewBase.objective) {
      probe({ event: 'review-stale', sessionId: state.sessionId, goalId: state.goalId })
      cancelState(state, 'goal-changed-during-review')
      return
    }
    await applyVerdict(state, current, verdict)
  }

  async function applyVerdict(state, goal, verdict) {
    const agent = state.agent
    const goals = goalsService()
    if (verdict.verdict === 'met') {
      state.phase = 'applying'
      try {
        goals.complete(agent, { id: goal.id, revision: goal.revision })
        probe({ event: 'goal-completed', sessionId: state.sessionId, goalId: goal.id, reason: verdict.reason })
      } catch (error) {
        probe({ event: 'complete-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      }
      cancelState(state, 'goal-completed', { silent: true })
      return
    }
    if (verdict.verdict === 'impossible') {
      state.phase = 'applying'
      try {
        goals.block(agent, { id: goal.id, revision: goal.revision }, {
          code: 'goal-impossible',
          message: verdict.reason,
        })
        probe({ event: 'goal-blocked', sessionId: state.sessionId, goalId: goal.id, reason: verdict.reason })
      } catch (error) {
        probe({ event: 'block-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      }
      cancelState(state, 'goal-impossible', { silent: true })
      return
    }

    // Not met: bounded continuation matching the stop-hook block cap, reset by
    // any tool call in the turn (or by a new human prompt).
    const hadTool = state.lastTurnHadTool === true
    state.consecutiveBlocks = hadTool ? 1 : (state.consecutiveBlocks ?? 0) + 1
    if (state.consecutiveBlocks >= cfg.continuationBlockCap) {
      state.phase = 'stalled'
      state.backgroundSince = undefined
      clearDeadline(state)
      state.abort = undefined
      state.token = (state.token ?? 0) + 1
      probe({
        event: 'continuation-cap-reached',
        sessionId: state.sessionId,
        goalId: goal.id,
        consecutiveBlocks: state.consecutiveBlocks,
        instruction: verdict.instruction,
      })
      return
    }

    const nativeRounds = Number.isSafeInteger(goal.roundsStarted) ? goal.roundsStarted : 0
    const startedRounds = nativeRounds + countManagedRounds(state.session, goal.id)
    if (startedRounds >= goal.maxGoalRounds) {
      state.phase = 'applying'
      try {
        goals.block(agent, { id: goal.id, revision: goal.revision }, {
          code: 'round-limit',
          message: 'Goal reached its configured limit of ' + String(goal.maxGoalRounds) + ' rounds.',
        })
        probe({ event: 'round-limit-blocked', sessionId: state.sessionId, goalId: goal.id })
      } catch (error) {
        probe({ event: 'round-limit-block-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      }
      cancelState(state, 'round-limit', { silent: true })
      return
    }

    const round = startedRounds + 1
    const prompt = renderNextStepPrompt({
      goal,
      round,
      reason: verdict.reason,
      instruction: verdict.instruction,
    })
    const message = makeUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'goal-review', goalId: goal.id, round },
    })
    const agents = agentsService()
    if (agents === undefined || agents.get(agent.id) !== agent || agent.status !== 'idle' || agent.inbox?.hasPending === true || (Array.isArray(agent.inbox?.nextStep) && agent.inbox.nextStep.length > 0) || (Array.isArray(agent.inbox?.nextTurn) && agent.inbox.nextTurn.length > 0)) {
      probe({ event: 'next-step-deferred-busy', sessionId: state.sessionId, goalId: goal.id })
      state.phase = 'pending'
      state.backgroundSince = undefined
      state.abort = undefined
      state.token = (state.token ?? 0) + 1
      recheckNow(state, 'after-review-busy')
      return
    }
    state.phase = 'continuation-running'
    state.backgroundSince = undefined
    state.abort = undefined
    state.token = (state.token ?? 0) + 1
    state.lastTurnHadTool = false
    probe({
      event: 'next-step-queued',
      sessionId: state.sessionId,
      goalId: goal.id,
      round,
      instructionChars: verdict.instruction.length,
      reasonChars: verdict.reason.length,
    })
    try {
      agent.followup(message)
    } catch (error) {
      probe({ event: 'next-step-enqueue-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
      cancelState(state, 'next-step-queue-failed', { silent: true })
      return
    }
    try {
      const current = goalFor(agent)
      if (current !== undefined && current.phase === 'active' && current.id === state.goalId && current.activation === 'disarmed') {
        goals.resume(agent, { id: current.id, revision: current.revision })
        probe({ event: 'goal-rearmed', sessionId: state.sessionId, goalId: state.goalId, operation: 'next-step' })
      }
    } catch (error) {
      probe({ event: 'rearm-failed', sessionId: state.sessionId, error: errorText(error).slice(0, 240) })
    }
  }

  function onTurnEnd(agent, session, event) {
    const sessionId = String(session.id)
    const existing = states.get(sessionId)
    const hadTool = lastTurnHadToolUse(session)
    const reasonKind = event?.data?.reason?.kind
    if (existing !== undefined) existing.lastTurnHadTool = hadTool

    if (reasonKind !== 'completed') {
      if (existing !== undefined) cancelState(existing, 'turn-end-' + String(reasonKind ?? 'unknown'))
      return
    }

    const goal = goalFor(agent)
    if (goal === undefined || goal.phase !== 'active') {
      if (existing !== undefined) cancelState(existing, 'goal-not-active')
      return
    }

    if (existing !== undefined && existing.goalId !== goal.id) {
      cancelState(existing, 'goal-changed')
    }
    const currentState = states.get(sessionId)

    if (goal.activation === 'armed') {
      try {
        goalsService().disarm(agent)
        probe({ event: 'disarmed-at-turn-end', sessionId, goalId: goal.id, hadTool })
      } catch (error) {
        probe({ event: 'disarm-failed', sessionId, error: errorText(error).slice(0, 240) })
      }
    } else if (currentState === undefined) {
      // An active but disarmed goal belongs to session resume semantics until a
      // human-authorized resume or our own managed turn re-arms it.
      probe({ event: 'turn-end-skipped-disarmed', sessionId, goalId: goal.id })
      return
    }

    const state = currentState ?? createState(agent, goal, hadTool)
    state.lastTurnHadTool = hadTool
    clearDeadline(state)
    abortInFlightReview(state, 'turn-end')
    state.recheckSeq = (state.recheckSeq ?? 0) + 1
    state.phase = 'pending'
    state.pendingSince = Date.now()
    state.backgroundSince = undefined
    probe({
      event: 'turn-end-pending',
      sessionId,
      goalId: state.goalId,
      hadTool,
      goalIdReused: currentState !== undefined,
    })
    recheckNow(state, 'turn-end')
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    const agent = agentForSession(session)
    if (agent === undefined) return
    const sessionId = String(session.id)
    const state = states.get(sessionId)
    const type = event?.type

    if (type === 'turn/end') {
      onTurnEnd(agent, session, event)
      return
    }

    if (type === 'turn/start') {
      if (state !== undefined && (state.phase === 'pending' || state.phase === 'reviewing' || state.phase === 'stalled')) {
        clearDeadline(state)
        abortInFlightReview(state, 'turn-start')
        state.recheckSeq = (state.recheckSeq ?? 0) + 1
        state.phase = 'user-turn'
        state.backgroundSince = undefined
        probe({ event: 'turn-start-canceled-wait', sessionId, goalId: state.goalId })
      }
      return
    }

    if (type === 'user/message') {
      const source = event?.data?.source
      if (source?.kind === 'user' && state !== undefined) {
        // A human prompt resets check-in and consecutive-block budgets.
        state.checkinCount = 0
        state.consecutiveBlocks = 0
        probe({ event: 'human-prompt-reset-budgets', sessionId, goalId: state.goalId })
      }
      if (state !== undefined && state.phase === 'pending') recheckNow(state, 'user-message')
      return
    }

    if (state !== undefined && state.phase === 'pending') {
      if (type === 'job/registered' || type === 'job/settled' || type === 'approval/asked'
        || type === 'approval/decided' || type === 'agent/inbox/spliced'
        || (typeof type === 'string' && type.startsWith('subagent/'))) {
        recheckNow(state, String(type))
      }
    }
  }

  function onAgentStatus(agent, status) {
    if (disposed || agent?.session?.id === undefined) return
    const sessionId = String(agent.session.id)
    const state = states.get(sessionId)
    if (state !== undefined && state.agent === agent) {
      if (status === 'running') {
        if (state.phase === 'pending' || state.phase === 'reviewing' || state.phase === 'stalled') {
          clearDeadline(state)
          abortInFlightReview(state, 'agent-running')
          state.recheckSeq = (state.recheckSeq ?? 0) + 1
          state.phase = 'user-turn'
          state.backgroundSince = undefined
          probe({ event: 'agent-running-canceled-wait', sessionId, goalId: state.goalId })
        }
      } else if (status === 'idle') {
        if (state.phase === 'pending') recheckNow(state, 'agent-idle')
      }
    }
    for (const ancestorId of sessionAncestors(ctx, agent)) {
      const ancestorState = states.get(ancestorId)
      if (ancestorState !== undefined && ancestorState.phase === 'pending') {
        recheckNow(ancestorState, 'subagent-status-' + String(status))
      }
    }
  }

  function onAgentDisposed(agent) {
    if (disposed || agent?.session?.id === undefined) return
    const sessionId = String(agent.session.id)
    const state = states.get(sessionId)
    if (state !== undefined && state.agent === agent) cancelState(state, 'agent-disposed')
    for (const ancestorId of sessionAncestors(ctx, agent)) {
      const ancestorState = states.get(ancestorId)
      if (ancestorState !== undefined && ancestorState.phase === 'pending') {
        recheckNow(ancestorState, 'subagent-disposed')
      }
    }
  }

  function onSessionDisposed(session) {
    if (disposed || session?.id === undefined) return
    const state = states.get(String(session.id))
    if (state !== undefined) cancelState(state, 'session-disposed')
  }

  function onGoalChanged(payload) {
    if (disposed || payload?.agent?.session?.id === undefined) return
    const state = states.get(String(payload.agent.session.id))
    if (state === undefined) return
    const operation = payload.change?.operation
    const goal = payload.change?.goal
    if (goal === undefined || goal.id !== state.goalId || goal.phase !== 'active') {
      cancelState(state, 'goal-change-' + String(operation ?? 'none'), { silent: state.phase === 'applying' })
      return
    }
    if (state.phase === 'applying') return
    if (operation === 'resume') {
      if (state.phase === 'continuation-running' || state.phase === 'checkin-running') return
      if (REARM_OPERATIONS.has(operation)) {
        // Rearmed outside this plugin: let native continuation take over.
        cancelState(state, 'goal-external-resume')
        return
      }
    }
    if (operation === 'edit') {
      if (state.phase === 'pending' || state.phase === 'reviewing') {
        abortInFlightReview(state, 'goal-edit')
        state.phase = 'pending'
        state.backgroundSince = undefined
        state.recheckSeq = (state.recheckSeq ?? 0) + 1
        recheckNow(state, 'goal-edit')
      }
      return
    }
    if (operation === 'pause' || operation === 'clear' || operation === 'complete' || operation === 'block') {
      cancelState(state, 'goal-' + operation)
    }
  }

  function onJobEvent(event) {
    if (disposed || event === undefined) return
    if (event.type === 'output') return
    const owner = event.job?.owner ?? event.owner
    if (owner === undefined || owner === null) return
    const state = states.get(String(owner))
    if (state !== undefined && state.phase === 'pending') recheckNow(state, 'job-' + String(event.type))
  }

  function onAsyncChanged(payload) {
    if (disposed || payload === undefined || payload === null) return
    if (payload.service !== 'monitors') return
    if (payload.phase !== 'settled' && payload.phase !== 'closed' && payload.phase !== 'cancelled' && payload.phase !== 'deadline') return
    for (const state of [...states.values()]) {
      if (state.phase === 'pending') recheckNow(state, 'monitor-' + String(payload.phase))
    }
  }

  async function onToolPreExecute(exec, next) {
    if (lifecycle.signal.aborted) return { kind: 'cancel' }
    if (exec?.name !== 'update_goal') return next()
    let args = exec.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        return next()
      }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return next()
    if (args.action !== 'complete' && args.action !== 'blocked') return next()
    if (typeof args.goal_id !== 'string' || args.goal_id.length === 0) return next()
    if (args.action === 'blocked' && !(typeof args.blocked_reason === 'string' && args.blocked_reason.trim().length > 0)) {
      return next()
    }
    const agent = exec.agent
    if (agent === undefined) return next()
    const goal = goalFor(agent)
    if (goal === undefined || goal.phase !== 'active' || goal.id !== args.goal_id) return next()
    probe({ event: 'gate-denied', sessionId: String(agent.session?.id ?? ''), goalId: goal.id, action: args.action })
    return {
      kind: 'deny',
      reason: args.action === 'complete' ? denyCompleteInstruction() : denyBlockedInstruction(),
    }
  }

  ctx.effect(function* () {
    if (cfg.enabled) {
      yield ctx.on('session/event', onSessionEvent, { prepend: true })
      yield ctx.on('agent/status', ({ agent, status }) => onAgentStatus(agent, status))
      yield ctx.on('agent/disposed', ({ agent }) => onAgentDisposed(agent))
      yield ctx.on('session/disposed', onSessionDisposed)
      yield ctx.on('goal/changed', onGoalChanged)
      yield ctx.on('async/changed', onAsyncChanged)
      yield ctx.on('tools/pre-execute', onToolPreExecute, { prepend: true })
      const jobs = ctx.get('jobs')
      if (jobs !== undefined && jobs !== null && typeof jobs.events?.subscribe === 'function') {
        try {
          const off = jobs.events.subscribe({ owners: 'all' }, onJobEvent)
          if (typeof off === 'function') yield off
        } catch (error) {
          probe({ event: 'jobs-subscribe-failed', error: errorText(error).slice(0, 240) })
        }
      }
    }
    yield () => {
      if (disposed) return
      disposed = true
      lifecycle.abort(new Error('dsh-plugin-goal-review disposed'))
      const remaining = states.size
      for (const state of [...states.values()]) {
        clearDeadline(state)
        abortInFlightReview(state, 'plugin-disposed')
        state.recheckSeq = (state.recheckSeq ?? 0) + 1
      }
      states.clear()
      probe({ event: 'dispose', statesBeforeClear: remaining, remainingStates: states.size })
    }
  }, 'dsh-plugin-goal-review reversible effects')
}
