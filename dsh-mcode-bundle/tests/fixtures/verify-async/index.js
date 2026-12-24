/**
 * Test-only verification fixture for Step 5A (dsh-plugin-async).
 *
 * Not a production plugin. It logs observable async facts, injects test-only
 * user steers/approval events, supplies a fixture approval answerer and a
 * pre-execute policy, mounts the async plugin as a child for in-process unload
 * scenarios, and performs fork/replay projection checks.
 */

import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import * as asyncPlugin from '../../../packages/async/index.js'

export const name = '@dsh-fixture/verify-async'
export const inject = ['tools', 'sessions']

export const Config = z.object({
  probeFile: z.string().default(''),
  asyncProbeFile: z.string().default(''),
  mode: z.string().default('lifecycle'),
  mountAsync: z.boolean().default(false),
  wakeMaxConsecutiveWakes: z.natural().default(5),
  wakeDedupeWindowMs: z.natural().default(30000),
  forkCheckTurn: z.natural().default(0),
  idleWakeAfterTurn: z.natural().default(0),
  secondIdleWake: z.boolean().default(false),
  busyWakeOnTool: z.boolean().default(false),
  forgedWake: z.boolean().default(false),
  logProjectionAtStop: z.boolean().default(false),
  logProjectionReplay: z.boolean().default(false),
  unloadDelayMs: z.natural().default(80),
})

function record(file, entry) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ time: Date.now(), ...entry }) + '\n')
  } catch {
    // Diagnostics are best-effort and must never break a turn.
  }
}

function messageText(data) {
  if (!data) return ''
  const blocks = data.content ?? data.message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function stripInherited(state) {
  if (state === undefined || state === null) return null
  const { inheritedEventCount: _ignored, ...rest } = state
  return rest
}

function fixtureTool() {
  return defineTool({
    name: 'fixture_tool',
    description: 'Test-only fixture tool used to trigger a busy wake from post-execute.',
    parameters: {
      text: { type: 'string', description: 'Label for diagnostics.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const text = typeof args?.text === 'string' && args.text.length > 0 ? args.text : 'fixture-ok'
      return { ok: true, text }
    },
  })
}

async function runForkCheck(ctx, agent, turn, probeFile) {
  const session = agent.session
  const last = Number(session.seq) - 1
  if (last < 0) return
  try {
    const childId = 'session-fixture-async-fork-' + randomUUID()
    const childData = await session.readonlyView().fork(childId, { at: last })
    const child = ctx.sessions.prepare(childData, { mode: 'create' })
    const parentMessages = JSON.stringify(session.deriveMessages())
    const childMessages = JSON.stringify(child.deriveMessages())
    const parentHeader = JSON.stringify(session.requestHeader() ?? null)
    const childHeader = JSON.stringify(child.requestHeader() ?? null)
    let toolHistoryEqual = true
    try {
      toolHistoryEqual = JSON.stringify(session.toolHistory()) === JSON.stringify(child.toolHistory())
    } catch {
      toolHistoryEqual = false
    }
    const asyncService = ctx.get('asyncRuntime')
    const parentState = asyncService?.projectionState?.(session)
    const childState = asyncService?.projectionState?.(child)
    record(probeFile, {
      kind: 'async-fork',
      turn,
      at: last,
      inheritedEventCount: Number(child.inheritedEventCount),
      messagesEqual: parentMessages === childMessages,
      headerEqual: parentHeader === childHeader,
      toolHistoryEqual,
      projectionEqual: JSON.stringify(stripInherited(parentState)) === JSON.stringify(stripInherited(childState)),
      parentWakeCount: parentState?.wakeCount ?? null,
      childWakeCount: childState?.wakeCount ?? null,
      parentMonitorEvents: Array.isArray(parentState?.monitorEvents) ? parentState.monitorEvents.length : null,
      childMonitorEvents: Array.isArray(childState?.monitorEvents) ? childState.monitorEvents.length : null,
      parentSilentTurns: Array.isArray(parentState?.silentTurns) ? parentState.silentTurns.length : null,
      childSilentTurns: Array.isArray(childState?.silentTurns) ? childState.silentTurns.length : null,
      childInheritedEventCountInState: childState?.inheritedEventCount ?? null,
    })
    await childData.close()
  } catch (error) {
    record(probeFile, { kind: 'async-fork-error', turn, reason: errorMessage(error) })
  }
}

function countTurnStarts(session) {
  let count = 0
  try {
    for (const event of session.snapshotEvents()) {
      if (event?.type === 'turn/start') count += 1
    }
  } catch {
    // Diagnostics only.
  }
  return count
}

/**
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - fixture config.
 */
export async function apply(ctx, config = {}) {
  const probeFile = typeof config?.probeFile === 'string' ? config.probeFile : ''
  const asyncProbeFile = typeof config?.asyncProbeFile === 'string' ? config.asyncProbeFile : ''
  const mode = typeof config?.mode === 'string' ? config.mode : 'lifecycle'
  const wakeMaxConsecutiveWakes = Number.isSafeInteger(config?.wakeMaxConsecutiveWakes)
    ? config.wakeMaxConsecutiveWakes
    : 5
  const wakeDedupeWindowMs = Number.isSafeInteger(config?.wakeDedupeWindowMs)
    ? config.wakeDedupeWindowMs
    : 30000
  const forkCheckTurn = Number.isSafeInteger(config?.forkCheckTurn) ? config.forkCheckTurn : 0
  const idleWakeAfterTurn = Number.isSafeInteger(config?.idleWakeAfterTurn) ? config.idleWakeAfterTurn : 0
  const secondIdleWake = config?.secondIdleWake === true
  const busyWakeOnTool = config?.busyWakeOnTool === true
  const forgedWake = config?.forgedWake === true
  const logProjectionAtStop = config?.logProjectionAtStop === true
  const logProjectionReplay = config?.logProjectionReplay === true
  const unloadDelayMs = Number.isSafeInteger(config?.unloadDelayMs) && config.unloadDelayMs >= 0
    ? config.unloadDelayMs
    : 80
  const log = (entry) => record(probeFile, entry)
  const timers = new Set()
  const schedule = (fn, ms) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      try {
        fn()
      } catch (error) {
        log({ kind: 'fixture-timer-error', reason: errorMessage(error) })
      }
    }, ms)
    timers.add(timer)
    return timer
  }

  let fiber
  if (config?.mountAsync === true) {
    fiber = ctx.plugin(asyncPlugin, {
      enabled: true,
      probeFile: asyncProbeFile,
      wakeMaxConsecutiveWakes,
      wakeDedupeWindowMs,
    })
    if (typeof fiber?.await === 'function') await fiber.await()
    log({
      kind: 'async-plugin-mounted',
      fiberUid: fiber?.uid ?? null,
      servicePresent: ctx.get('asyncRuntime') !== undefined,
      waitServicePresent: ctx.get('waitRuntime') !== undefined,
    })
  }

  let unloadStarted = false
  const unloadAsyncPlugin = async (trigger) => {
    if (unloadStarted || fiber === undefined) return
    unloadStarted = true
    log({ kind: 'async-unload-start', trigger, fiberUid: fiber?.uid ?? null })
    try {
      await fiber.dispose()
      log({
        kind: 'async-unload-done',
        trigger,
        fiberUid: fiber?.uid ?? null,
        serviceAfter: ctx.get('asyncRuntime') === undefined,
        waitAfter: ctx.get('waitRuntime') === undefined,
        monitorsAfter: ctx.get('monitorRuntime') === undefined,
        wakeAfter: ctx.get('wakeRuntime') === undefined,
      })
      try {
        await fiber.dispose()
        log({ kind: 'async-repeat-dispose-ok', trigger, fiberUid: fiber?.uid ?? null })
      } catch (error) {
        log({ kind: 'async-repeat-dispose-error', trigger, reason: errorMessage(error) })
      }
    } catch (error) {
      log({ kind: 'async-unload-error', trigger, reason: errorMessage(error) })
    }
  }

  let injectedInbox = false
  let busyWakeDone = false
  let replayLogged = false
  let idleWakePending = 0
  let secondIdlePending = 0
  let lastEndedTurn = 0
  let monitorUnloaded = false
  let waitUnloadScheduled = false

  ctx.effect(function* () {
    yield ctx.tools.register(fixtureTool())
    if (fiber !== undefined) {
      yield () => {
        if (fiber !== undefined && fiber.uid !== null) return fiber.dispose()
        return undefined
      }
    }
    yield ctx.on('session/event', (session, event) => {
      const type = event?.type ?? ''
      if (type === 'turn/start' || type === 'turn/end') {
        log({
          kind: 'turn-event',
          sessionId: String(session.id),
          type,
          seq: event.seq,
          turn: event.data?.turn ?? null,
        })
        if (type === 'turn/end') {
          lastEndedTurn = event.data?.turn ?? 0
          if (idleWakeAfterTurn > 0 && lastEndedTurn === idleWakeAfterTurn) idleWakePending = 1
          if (secondIdleWake && lastEndedTurn === idleWakeAfterTurn + 1) secondIdlePending = 1
        }
      }
      if (type.startsWith('plugin:async/')) {
        log({
          kind: 'plugin-record',
          sessionId: String(session.id),
          type,
          seq: event.seq,
          ignorable: event.ignorable === true,
          data: event.data,
        })
      }
      if (type === 'user/message' && event.data?.source?.kind === 'wake') {
        log({
          kind: 'wake-message',
          sessionId: String(session.id),
          seq: event.seq,
          wakeReason: event.data.source.wakeReason ?? null,
          text: messageText(event.data).slice(0, 240),
        })
      }
      if (type === 'approval/asked' || type === 'approval/decided') {
        log({
          kind: 'approval-event',
          sessionId: String(session.id),
          type,
          seq: event.seq,
          id: event.data?.id ?? null,
          toolName: event.data?.toolName ?? null,
          outcome: event.data?.outcome ?? null,
        })
      }
    })

    yield ctx.on('agent/status', (payload) => {
      if (payload?.status !== 'idle' || payload?.agent === undefined) return
      const wake = ctx.get('wakeRuntime')
      if (wake === undefined) return
      if (idleWakePending === 1) {
        idleWakePending = 0
        const text = mode === 'wake-silent' ? 'silent-idle-wake' : 'idle-wake-followup'
        Promise.resolve(wake.deliver({
          agent: payload.agent,
          reason: 'background_task',
          sourceKind: 'background_task',
          text,
          dedupeKey: 'idle-' + String(lastEndedTurn),
        })).then((result) => {
          log({
            kind: 'idle-wake',
            turn: lastEndedTurn,
            outcome: result.outcome,
            delivery: result.delivery,
            budgetExhausted: result.budgetExhausted === true,
            recordSeq: result.recordSeq ?? null,
            statusAfter: payload.agent.status,
          })
        }, (error) => {
          log({ kind: 'idle-wake-error', reason: errorMessage(error) })
        })
      } else if (secondIdlePending === 1 && secondIdleWake) {
        secondIdlePending = 0
        const turnsBefore = countTurnStarts(payload.agent.session)
        Promise.resolve(wake.deliver({
          agent: payload.agent,
          reason: 'background_task',
          sourceKind: 'background_task',
          text: 'idle-wake-degraded',
          dedupeKey: 'degraded-' + String(lastEndedTurn),
        })).then((result) => {
          log({
            kind: 'idle-wake-degraded',
            turn: lastEndedTurn,
            outcome: result.outcome,
            delivery: result.delivery,
            budgetExhausted: result.budgetExhausted === true,
            recordSeq: result.recordSeq ?? null,
            turnCountBefore: turnsBefore,
            turnCountAfter: countTurnStarts(payload.agent.session),
            statusAfter: payload.agent.status,
          })
        }, (error) => {
          log({ kind: 'idle-wake-degraded-error', reason: errorMessage(error) })
        })
      }
    })

    yield ctx.on('agent/pre-step', async (payload, next) => {
      if (logProjectionReplay && !replayLogged) {
        replayLogged = true
        const asyncService = ctx.get('asyncRuntime')
        log({
          kind: 'projection-replay',
          sessionId: String(payload.agent.session.id),
          turn: payload.turn,
          step: payload.step,
          state: asyncService?.projectionState?.(payload.agent.session) ?? null,
        })
      }
      return next()
    })

    yield ctx.on('agent/turn-stopping', async (payload) => {
      const asyncService = ctx.get('asyncRuntime')
      if (logProjectionAtStop) {
        log({
          kind: 'projection-state',
          sessionId: String(payload.agent.session.id),
          turn: payload.turn,
          state: asyncService?.projectionState?.(payload.agent.session) ?? null,
        })
      }
      if (forkCheckTurn > 0 && payload.turn === forkCheckTurn) {
        await runForkCheck(ctx, payload.agent, payload.turn, probeFile)
      }
    })

    yield ctx.on('tools/pre-execute', async (exec, next) => {
      const args = exec?.arguments ?? {}
      if (mode === 'monitor-permission' && exec?.name === 'monitor') {
        const command = typeof args.command === 'string' ? args.command : ''
        if (command.includes('--deny')) {
          log({ kind: 'fixture-policy-deny', toolName: exec.name, command })
          return {
            kind: 'deny',
            reason: 'monitor command denied by fixture policy',
            info: { name: 'FixturePolicy', code: 'FIXTURE_POLICY_DENY' },
          }
        }
        if (command.includes('--ask')) {
          log({ kind: 'fixture-policy-ask', toolName: exec.name, command })
          return {
            kind: 'ask',
            reason: 'fixture monitor approval: ' + command,
            displayReason: { en: 'Fixture monitor approval required' },
          }
        }
      }
      if (exec?.name === 'wait') {
        const kind = typeof args.kind === 'string' ? args.kind : ''
        if (mode === 'wait-inbox' && kind === 'inbox' && !injectedInbox && exec.agent !== undefined) {
          injectedInbox = true
          exec.agent.inject(createUserMessage({
            content: [{ type: 'text', text: 'pending-inbox-msg' }],
            source: { kind: 'fixture-test', summary: 'pending inbox fixture' },
          }))
          log({ kind: 'fixture-inject-inbox', callId: String(exec.callId ?? '') })
        }
        if (mode === 'wait-steer' && kind === 'job' && exec.agent !== undefined) {
          schedule(() => {
            exec.agent.steer(createUserMessage({
              content: [{ type: 'text', text: 'user-steer-now' }],
              source: { kind: 'user' },
            }))
            log({ kind: 'fixture-steer-injected', callId: String(exec.callId ?? '') })
          }, 80)
        }
        if (mode === 'wait-approval' && kind === 'approval' && exec.agent !== undefined) {
          try {
            exec.agent.session.append('approval/asked', { id: 'apr-fixture', toolName: 'fixture_tool' })
            log({ kind: 'fixture-approval-asked' })
            schedule(() => {
              try {
                exec.agent.session.append('approval/decided', { id: 'apr-fixture', outcome: 'rejected' })
                log({ kind: 'fixture-approval-decided' })
              } catch (error) {
                log({ kind: 'fixture-approval-error', reason: errorMessage(error) })
              }
            }, 60)
          } catch (error) {
            log({ kind: 'fixture-approval-error', reason: errorMessage(error) })
          }
        }
        if (mode === 'unload-wait' && !waitUnloadScheduled) {
          waitUnloadScheduled = true
          schedule(() => { void unloadAsyncPlugin('wait-pre-execute') }, unloadDelayMs)
        }
      }
      return next()
    })

    yield ctx.on('tools/post-execute', async (exec, result, next) => {
      if (mode === 'core-unload' && exec?.name === 'search_tools' && !monitorUnloaded) {
        monitorUnloaded = true
        await unloadAsyncPlugin('core-unload')
        log({
          kind: 'core-unload-observation',
          serviceAfter: ctx.get('asyncRuntime') === undefined,
          waitAfter: ctx.get('waitRuntime') === undefined,
          monitorsAfter: ctx.get('monitorRuntime') === undefined,
          wakeAfter: ctx.get('wakeRuntime') === undefined,
        })
        return await next()
      }
      if (mode === 'unload-monitor' && exec?.name === 'monitor' && !monitorUnloaded) {
        monitorUnloaded = true
        const agent = exec.agent
        await unloadAsyncPlugin('monitor-post-execute')
        const jobs = ctx.get('jobs')
        let monitorJobs = null
        try {
          monitorJobs = agent === undefined || jobs === undefined
            ? null
            : jobs.list(agent.id).filter((job) => job.kind === 'monitor').length
        } catch {
          monitorJobs = null
        }
        log({
          kind: 'monitor-unload-observation',
          serviceAfter: ctx.get('asyncRuntime') === undefined,
          monitorJobsAfter: monitorJobs,
        })
        return await next()
      }
      if (exec?.name === 'fixture_tool' && busyWakeOnTool && !busyWakeDone) {
        busyWakeDone = true
        const wake = ctx.get('wakeRuntime')
        const agent = exec.agent
        if (wake !== undefined && agent !== undefined) {
          const turnsBefore = countTurnStarts(agent.session)
          try {
            const resultWake = await wake.deliver({
              agent,
              reason: 'monitor',
              sourceKind: 'monitor',
              text: 'busy-wake-inject',
              dedupeKey: 'busy-1',
            })
            log({
              kind: 'busy-wake',
              outcome: resultWake.outcome,
              delivery: resultWake.delivery,
              statusDuring: agent.status,
              turnCountBefore: turnsBefore,
              turnCountAfter: countTurnStarts(agent.session),
              recordSeq: resultWake.recordSeq ?? null,
            })
          } catch (error) {
            log({ kind: 'busy-wake-error', reason: errorMessage(error) })
          }
          if (forgedWake) {
            const variants = [
              { reason: 'user', sourceKind: 'user', text: 'forged-user' },
              { reason: 'evil', sourceKind: 'evil', text: 'forged-unknown' },
            ]
            for (const variant of variants) {
              try {
                await wake.deliver({ agent, ...variant })
                log({ kind: 'forged-wake-not-rejected', variant })
              } catch (error) {
                log({
                  kind: 'forged-wake-rejected',
                  variant: variant.reason + '/' + variant.sourceKind,
                  code: error?.code ?? null,
                  reason: errorMessage(error),
                })
              }
            }
          }
        }
      }
      const decision = await next()
      if (exec?.name?.startsWith('fixture_')) {
        const failure = result
        const textBlocks = Array.isArray(failure?.content)
          ? failure.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
          : ''
        log({
          kind: 'tool-result',
          toolName: exec.name,
          callId: String(exec.callId ?? ''),
          isError: result?.isError === true || decision?.kind === 'block',
          errorCode: result?.error?.info?.code ?? result?.error?.code ?? null,
          errorMessage: result?.error?.message ?? null,
          text: (typeof result?.value === 'string' ? result.value : textBlocks).slice(0, 500),
        })
        if (exec.name === 'wait' && exec.arguments?.kind === 'inbox' && exec.agent !== undefined) {
          log({
            kind: 'inbox-after-wait',
            pendingNextStep: exec.agent.inbox.nextStep.map((message) => message.id),
            pendingNextTurn: exec.agent.inbox.nextTurn.map((message) => message.id),
            pendingSources: exec.agent.inbox.nextStep.map((message) => message.source?.kind ?? null),
          })
        }
      }
      return decision
    })

    yield ctx.on('approval/request', async (request, next) => {
      if (mode === 'monitor-permission' && request?.toolName === 'monitor'
        && typeof request?.reason === 'string' && request.reason.includes('fixture monitor approval')) {
        log({ kind: 'fixture-approval-request', toolName: request.toolName, reason: request.reason })
        if (request.reason.includes('--reject')) return 'rejected'
        return 'allowed-once'
      }
      return next()
    })

    yield () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }
  }, '@dsh-fixture/verify-async effects')
}
