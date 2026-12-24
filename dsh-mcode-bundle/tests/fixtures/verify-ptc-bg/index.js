/**
 * Test-only verification fixture for Step 5D (PTC auto-background).
 *
 * Registers a slow nested tool that honors exec.signal abort, optionally mounts
 * dsh-plugin-ptc-quickjs as a child for in-process unload, logs session
 * events/job records/tool results/projection states to a JSONL probe file, and
 * performs fork consistency checks (messages, header, tool history, async
 * projection, ptc store). Not a production plugin; no polling beyond one-shot
 * fixture timers.
 */

import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import * as ptcPlugin from '../../../packages/ptc-quickjs/index.js'
import { reconstructStoreState } from '../../../packages/ptc-quickjs/src/store-state.js'

export const name = '@dsh-fixture/verify-ptc-bg'
export const inject = ['tools', 'sessions']

export const Config = z.object({
  probeFile: z.string().default(''),
  mountPtc: z.boolean().default(false),
  unloadPtcAfterBackground: z.boolean().default(false),
  ptcProbeFile: z.string().default(''),
  autoBackgroundAfterMs: z.natural().default(300000),
  autoBackgroundMonitorTtlMs: z.natural().default(0),
  timeoutMs: z.natural().default(5000),
  memoryLimitBytes: z.natural().default(16 * 1024 * 1024),
  forkCheckTurn: z.natural().default(0),
  logProjectionReplay: z.boolean().default(false),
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

function resultText(result) {
  if (result === null || result === undefined) return ''
  if (typeof result.value === 'string') return result.value
  if (result.value !== null && typeof result.value === 'object' && typeof result.value.text === 'string') {
    return result.value.text
  }
  if (Array.isArray(result.content)) {
    return result.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  return ''
}

function stripInherited(state) {
  if (state === undefined || state === null) return null
  const { inheritedEventCount: _ignored, ...rest } = state
  return rest
}

function slowTool(log) {
  return defineTool({
    name: 'bg_fixture_slow',
    description: 'Test-only slow tool for PTC auto-background verification. Waits one-shot ms and aborts cooperatively on exec.signal.',
    parameters: {
      ms: {
        type: 'integer',
        required: true,
        description: 'Delay in milliseconds before returning.',
      },
      token: {
        type: 'string',
        description: 'Token echoed in the result.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          token: { type: 'string', required: true },
          waitedMs: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const ms = Number.isSafeInteger(args?.ms) && args.ms >= 0 ? args.ms : 100
      const token = typeof args?.token === 'string' && args.token.length > 0 ? args.token : 'slow-ok'
      const started = Date.now()
      const callId = String(exec?.callId ?? '')
      log({ kind: 'slow-start', ms, token, callId })
      return await new Promise((resolve, reject) => {
        let settled = false
        const finish = (fn) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          exec?.signal?.removeEventListener('abort', onAbort)
          fn()
        }
        const timer = setTimeout(() => {
          finish(() => {
            log({ kind: 'slow-done', ms, token, callId, waitedMs: Date.now() - started })
            resolve({ status: 'completed', token, waitedMs: Date.now() - started })
          })
        }, ms)
        const onAbort = () => {
          finish(() => {
            const reason = exec?.signal?.reason
            log({
              kind: 'slow-aborted',
              ms,
              token,
              callId,
              waitedMs: Date.now() - started,
              reason: reason instanceof Error ? reason.message : String(reason ?? 'aborted'),
            })
            reject(new Error('bg_fixture_slow aborted'))
          })
        }
        if (exec?.signal?.aborted) onAbort()
        else exec?.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  })
}

async function runForkCheck(ctx, agent, turn, probeFile, log) {
  const session = agent.session
  const last = Number(session.seq) - 1
  if (last < 0) return
  try {
    const childId = 'session-fixture-ptc-bg-fork-' + randomUUID()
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
    const parentStore = JSON.stringify([...reconstructStoreState(session.snapshotEvents())])
    const childStore = JSON.stringify([...reconstructStoreState(child.snapshotEvents())])
    log({
      kind: 'ptc-bg-fork',
      turn,
      at: last,
      inheritedEventCount: Number(child.inheritedEventCount),
      messagesEqual: parentMessages === childMessages,
      headerEqual: parentHeader === childHeader,
      toolHistoryEqual,
      projectionEqual: JSON.stringify(stripInherited(parentState)) === JSON.stringify(stripInherited(childState)),
      parentMonitorEvents: Array.isArray(parentState?.monitorEvents) ? parentState.monitorEvents.length : null,
      childMonitorEvents: Array.isArray(childState?.monitorEvents) ? childState.monitorEvents.length : null,
      parentWakeCount: parentState?.wakeCount ?? null,
      childWakeCount: childState?.wakeCount ?? null,
      storeEqual: parentStore === childStore,
      parentStore: parentStore,
      childStore: childStore,
    })
    await childData.close()
  } catch (error) {
    log({ kind: 'ptc-bg-fork-error', turn, reason: error instanceof Error ? error.message : String(error) })
  }
}

export async function apply(ctx, config = {}) {
  const probeFile = typeof config?.probeFile === 'string' ? config.probeFile : ''
  const ptcProbeFile = typeof config?.ptcProbeFile === 'string' ? config.ptcProbeFile : ''
  const log = (entry) => record(probeFile, entry)
  const forkCheckTurn = Number.isSafeInteger(config?.forkCheckTurn) ? config.forkCheckTurn : 0
  const logProjectionReplay = config?.logProjectionReplay === true
  const unloadPtcAfterBackground = config?.unloadPtcAfterBackground === true
  let fiber
  if (config?.mountPtc === true) {
    const ptcConfig = {
      enabled: true,
      probeFile: ptcProbeFile,
      timeoutMs: Number.isSafeInteger(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 5000,
      memoryLimitBytes: Number.isSafeInteger(config?.memoryLimitBytes) && config.memoryLimitBytes > 0
        ? config.memoryLimitBytes
        : 16 * 1024 * 1024,
      autoBackgroundAfterMs: Number.isSafeInteger(config?.autoBackgroundAfterMs) ? config.autoBackgroundAfterMs : 300000,
      autoBackgroundMonitorTtlMs: Number.isSafeInteger(config?.autoBackgroundMonitorTtlMs) ? config.autoBackgroundMonitorTtlMs : 0,
    }
    fiber = ctx.plugin(ptcPlugin, ptcConfig)
    if (typeof fiber?.await === 'function') await fiber.await()
    log({
      kind: 'ptc-mounted',
      fiberUid: fiber?.uid ?? null,
      autoBackgroundAfterMs: ptcConfig.autoBackgroundAfterMs,
      monitorServicePresent: ctx.get('monitorRuntime') !== undefined,
    })
  }
  log({
    kind: 'apply',
    monitorServicePresent: ctx.get('monitorRuntime') !== undefined,
    jobsPresent: ctx.get('jobs') !== undefined,
    mountPtc: config?.mountPtc === true,
  })
  let replayLogged = false
  let ptcUnloaded = false

  ctx.effect(function* () {
    yield ctx.tools.register(slowTool(log))
    if (fiber !== undefined) {
      yield () => {
        if (fiber !== undefined && fiber.uid !== null) return fiber.dispose()
        return undefined
      }
    }
    yield ctx.on('session/event', (session, event) => {
      const type = event?.type ?? ''
      const sessionId = String(session?.id ?? '')
      if (type.startsWith('plugin:async/') || type.startsWith('plugin:ptc-quickjs/')) {
        log({
          kind: 'plugin-record',
          sessionId,
          type,
          seq: event.seq,
          ignorable: event.ignorable === true,
          data: event.data,
        })
      }
      if (type === 'job/registered' || type === 'job/settled') {
        log({ kind: 'job-event', sessionId, type, seq: event.seq, data: event.data })
      }
      if (type === 'user/message') {
        const sourceKind = event.data?.source?.kind ?? null
        if (sourceKind === 'wake' || sourceKind === 'tool-jobs') {
          log({
            kind: 'wake-message',
            sessionId,
            seq: event.seq,
            sourceKind,
            wakeReason: event.data?.source?.wakeReason ?? null,
            text: messageText(event.data).slice(0, 600),
          })
        }
      }
    })
    yield ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      const toolName = exec?.name ?? ''
      if (['run_code', 'wait', 'monitor_cancel', 'job_kill', 'job_output', 'job_list'].includes(toolName)) {
        const sessionId = exec?.agent?.session?.id === undefined ? null : String(exec.agent.session.id)
        log({
          kind: 'tool-result',
          sessionId,
          toolName,
          callId: String(exec?.callId ?? ''),
          isError: result?.isError === true || decision?.kind === 'block',
          text: resultText(result).slice(0, 800),
        })
      }
      if (unloadPtcAfterBackground && !ptcUnloaded && toolName === 'run_code' && fiber !== undefined) {
        const text = resultText(result)
        if (text.includes('moved to background monitor')) {
          ptcUnloaded = true
          const sessionId = exec?.agent?.session?.id === undefined ? null : String(exec.agent.session.id)
          const agentId = exec?.agent?.id === undefined ? null : String(exec.agent.id)
          const monitorsBefore = ctx.get('monitorRuntime')?.stats?.() ?? null
          await fiber.dispose()
          const monitorsAfter = ctx.get('monitorRuntime')?.stats?.() ?? null
          let trackedJobs = null
          try {
            const jobs = ctx.get('jobs')
            trackedJobs = agentId === null || jobs === undefined || typeof jobs.list !== 'function'
              ? null
              : jobs.list(agentId).filter((job) => job.kind === 'monitor' || job.kind === 'ptc-background').length
          } catch {
            trackedJobs = null
          }
          log({
            kind: 'ptc-unloaded-after-background',
            sessionId,
            callId: String(exec?.callId ?? ''),
            fiberUid: fiber?.uid ?? null,
            monitorsBefore,
            monitorsAfter,
            trackedJobs,
            toolName,
          })
        }
      }
      return decision
    })
    yield ctx.on('agent/pre-step', async (payload, next) => {
      if (logProjectionReplay && !replayLogged) {
        replayLogged = true
        const asyncService = ctx.get('asyncRuntime')
        const session = payload?.agent?.session
        log({
          kind: 'projection-replay',
          sessionId: session?.id === undefined ? null : String(session.id),
          turn: payload?.turn ?? null,
          step: payload?.step ?? null,
          state: asyncService?.projectionState?.(session) ?? null,
        })
      }
      return next()
    })
    yield ctx.on('agent/turn-stopping', async (payload) => {
      const session = payload?.agent?.session
      const asyncService = ctx.get('asyncRuntime')
      const sessionId = session?.id === undefined ? null : String(session.id)
      log({
        kind: 'turn-stopping',
        sessionId,
        turn: payload?.turn ?? null,
        projection: asyncService?.projectionState?.(session) ?? null,
      })
      if (forkCheckTurn > 0 && payload?.turn === forkCheckTurn) {
        await runForkCheck(ctx, payload.agent, payload.turn, probeFile, log)
      }
    })
  }, '@dsh-fixture/verify-ptc-bg effects')

  // Non-browser Web Host probe: expose the cold-session async wire
  // projection (via dsh sessionQuery observation) so verify-step5d-web.mjs
  // --no-browser can assert Web Host projection visibility without a browser.
  ctx.inject(['webServer'], (scope) => {
    const server = scope.get?.('webServer') ?? scope.webServer
    if (server === undefined || server === null || typeof server.register !== 'function') return
    ctx.effect(() => server.register({
      kind: 'exact',
      path: '/plugins/verify-ptc-bg/state',
      handler: async (request, response) => {
        const send = (status, payload) => {
          response.statusCode = status
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify(payload))
        }
        let observation
        try {
          const url = new URL(request.url, 'http://localhost')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const query = ctx.get('sessionQuery')
          if (query === undefined || query === null || typeof query.observeSession !== 'function') {
            send(503, { ok: false, error: 'sessionQuery.observeSession unavailable' })
            return
          }
          observation = await query.observeSession(sessionId, { projectionMode: 'all' })
          const values = observation?.projections?.values ?? {}
          send(200, {
            ok: true,
            sessionId,
            projectionKeys: Object.keys(values),
            projection: values['async'] ?? null,
            monitorServicePresent: ctx.get('monitorRuntime') !== undefined,
            asyncServicePresent: ctx.get('asyncRuntime') !== undefined,
            monitors: ctx.get('monitorRuntime')?.stats?.() ?? null,
          })
          log({ kind: 'web-host-state', sessionId, projectionKeys: Object.keys(values), hasProjection: values['async'] !== undefined })
        } catch (error) {
          send(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        } finally {
          try {
            if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
          } catch {
            // Lease disposal is best-effort after a settled read.
          }
        }
      },
    }), '@dsh-fixture/verify-ptc-bg state route')
  })
}
