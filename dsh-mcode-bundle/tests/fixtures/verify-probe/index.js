/**
 * Test-only verification probe for maximinke Steps 1-2.
 *
 * It is mounted only in the isolated verification profile. It logs durable
 * session events, optionally checks fork/replay equality through the real
 * session-data/session-store APIs, registers a deterministic fixture tool,
 * and can hot-load a second Cordis tool plugin during a multi-step Turn.
 */

import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import * as toolSearchPlugin from '../../../packages/tool-search/index.js'

export const name = '@dsh-fixture/verify-probe'
export const inject = ['tools', 'sessions']

export const Config = z.object({
  logFile: z.string().default(''),
  forkCheckTurn: z.natural().default(0),
  hotLoadTurn: z.natural().default(0),
  hotLoadAtStep: z.natural().default(0),
  hotToolName: z.string().default('hot_tool'),
  followupAfterTurn: z.natural().default(0),
  followupText: z.string().default(''),
  mockToolCount: z.natural().default(0),
  mockToolPrefix: z.string().default('fixture_tool'),
  toolSearchProbe: z.string().default(''),
  unloadToolSearchAfterTurn: z.natural().default(0),
})

function appendLog(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ time: Date.now(), ...record }) + '\n')
  } catch {
    // Diagnostics are best-effort.
  }
}

function messageText(data) {
  if (!data) return ''
  const blocks = data.content ?? data.message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function fixtureTool(name, description) {
  return defineTool({
    name,
    description,
    parameters: {
      text: { type: 'string', description: 'Echo text.' },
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
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const text = typeof args?.text === 'string' ? args.text : 'fixture-ok'
      return { ok: true, text }
    },
  })
}

function hotLoadPlugin(toolName) {
  return {
    name: 'dsh-fixture-hot-tool',
    apply(ctx) {
      ctx.effect(function* () {
        yield ctx.tools.register(fixtureTool(toolName, 'Test tool hot-loaded in the middle of a Turn.'))
      }, 'dsh-fixture-hot-tool registration')
    },
  }
}

async function runForkCheck(ctx, agent, turn, log) {
  const session = agent.session
  const last = Number(session.seq) - 1
  if (last < 0) return
  try {
    const childId = 'session-fixture-fork-' + randomUUID()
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
    appendLog(log, {
      kind: 'fork',
      turn,
      at: last,
      inheritedEventCount: Number(child.inheritedEventCount),
      messagesEqual: parentMessages === childMessages,
      headerEqual: parentHeader === childHeader,
      toolHistoryEqual,
      messageCount: JSON.parse(parentMessages).length,
    })
    await childData.close()
  } catch (error) {
    appendLog(log, {
      kind: 'fork-error',
      turn,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Mount the verification probe.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} config - probe config.
 */
export function apply(ctx, config = {}) {
  const logFile = typeof config?.logFile === 'string' ? config.logFile : ''
  const forkCheckTurn = Number.isSafeInteger(config?.forkCheckTurn) ? config.forkCheckTurn : 0
  const hotLoadTurn = Number.isSafeInteger(config?.hotLoadTurn) ? config.hotLoadTurn : 0
  const hotLoadAtStep = Number.isSafeInteger(config?.hotLoadAtStep) ? config.hotLoadAtStep : 0
  const hotToolName = typeof config?.hotToolName === 'string' && config.hotToolName !== ''
    ? config.hotToolName
    : 'hot_tool'
  const followupAfterTurn = Number.isSafeInteger(config?.followupAfterTurn) ? config.followupAfterTurn : 0
  const followupText = typeof config?.followupText === 'string' ? config.followupText : ''
  const mockToolCount = Number.isSafeInteger(config?.mockToolCount) && config.mockToolCount > 0 ? config.mockToolCount : 0
  const mockToolPrefix = typeof config?.mockToolPrefix === 'string' && config.mockToolPrefix !== ''
    ? config.mockToolPrefix
    : 'fixture_tool'
  const toolSearchProbe = typeof config?.toolSearchProbe === 'string' ? config.toolSearchProbe : ''
  const unloadToolSearchAfterTurn = Number.isSafeInteger(config?.unloadToolSearchAfterTurn) ? config.unloadToolSearchAfterTurn : 0
  let hotLoaded = false
  let followupSent = false
  let toolSearchFiber
  let toolSearchUnloaded = false

  ctx.effect(function* () {
    if (toolSearchProbe !== '') {
      toolSearchFiber = ctx.plugin(toolSearchPlugin, { enabled: true, probeFile: toolSearchProbe })
      appendLog(logFile, { kind: 'tool-search-mounted', fiberUid: toolSearchFiber?.uid ?? null })
      yield () => {
        if (toolSearchFiber !== undefined) void toolSearchFiber.dispose()
      }
    }
    yield ctx.tools.register(fixtureTool(
      'fixture_echo',
      'Fixture echo tool used by the deterministic verification adapter.',
    ))
    for (let toolNumber = 1; toolNumber <= mockToolCount; toolNumber += 1) {
      const suffix = String(toolNumber).padStart(2, '0')
      yield ctx.tools.register(fixtureTool(
        mockToolPrefix + '_' + suffix,
        'Mock fixture tool number ' + String(toolNumber) + ' used by the deterministic tool-search verification adapter.',
      ))
    }
    yield ctx.on('session/event', (session, event) => {
      appendLog(logFile, {
        kind: 'session-event',
        sessionId: String(session.id),
        type: event.type,
        seq: event.seq,
        ignorable: event.ignorable === true,
        surfaceOp: typeof event.surfaceOp === 'string'
          ? event.surfaceOp
          : event.surfaceOp === undefined ? null : event.surfaceOp,
        sourceKind: event.data?.source?.kind ?? event.data?.message?.source?.kind ?? null,
        approvalToolName: event.type === 'approval/asked' || event.type === 'approval/decided'
          ? event.data?.toolName ?? null
          : null,
        approvalOutcome: event.type === 'approval/decided' ? event.data?.outcome ?? null : null,
        text: event.type === 'user/message' || event.type === 'assistant/message'
          ? messageText(event.data).slice(0, 240)
          : null,
      })
    })
    yield ctx.on('tools/pre-execute', async (exec, next) => {
      appendLog(logFile, {
        kind: 'tools-pre-execute',
        sessionId: exec?.agent?.session?.id === undefined ? null : String(exec.agent.session.id),
        callId: String(exec?.callId ?? ''),
        toolName: exec?.name ?? null,
        hasToolStep: exec?.toolStep !== undefined,
      })
      return next()
    })
    yield ctx.on('tools/post-execute', async (exec, result, next) => {
      appendLog(logFile, {
        kind: 'tools-post-execute',
        sessionId: exec?.agent?.session?.id === undefined ? null : String(exec.agent.session.id),
        callId: String(exec?.callId ?? ''),
        toolName: exec?.name ?? null,
        isError: result?.isError === true,
      })
      return next()
    })
    yield ctx.on('tools/result', (exec, result) => {
      appendLog(logFile, {
        kind: 'tools-result',
        sessionId: exec?.agent?.session?.id === undefined ? null : String(exec.agent.session.id),
        callId: String(exec?.callId ?? ''),
        toolName: exec?.name ?? null,
        isError: result?.isError === true,
      })
    })
    yield ctx.on('agent/pre-step', async (payload, next) => {
      const service = ctx.get('prefixFreeze')
      appendLog(logFile, {
        kind: 'pre-step',
        sessionId: String(payload.agent.session.id),
        turn: payload.turn,
        step: payload.step,
        snapshotTurn: service?.getSnapshot?.(String(payload.agent.session.id))?.turn ?? null,
        snapshotToolCount: service?.getSnapshot?.(String(payload.agent.session.id))?.tools?.length ?? null,
        hotLoaded,
      })
      if (!hotLoaded && payload.turn === hotLoadTurn && payload.step === hotLoadAtStep) {
        hotLoaded = true
        appendLog(logFile, { kind: 'hot-load', sessionId: String(payload.agent.session.id), turn: payload.turn, step: payload.step, tool: hotToolName })
        ctx.plugin(hotLoadPlugin(hotToolName))
      }
      return next()
    })
    yield ctx.on('agent/turn-stopping', async (payload) => {
      if (forkCheckTurn > 0 && payload.turn === forkCheckTurn) {
        await runForkCheck(ctx, payload.agent, payload.turn, logFile)
      }
      if (!toolSearchUnloaded && unloadToolSearchAfterTurn > 0 && payload.turn === unloadToolSearchAfterTurn && toolSearchFiber !== undefined) {
        toolSearchUnloaded = true
        await toolSearchFiber.dispose()
        appendLog(logFile, {
          kind: 'tool-search-unloaded',
          sessionId: String(payload.agent.session.id),
          turn: payload.turn,
          fiberUid: toolSearchFiber?.uid ?? null,
        })
      }
      if (!followupSent && followupAfterTurn > 0 && payload.turn === followupAfterTurn && followupText !== '') {
        followupSent = true
        appendLog(logFile, { kind: 'followup', sessionId: String(payload.agent.session.id), turn: payload.turn, text: followupText })
        payload.agent.followup(createUserMessage({ content: [{ type: 'text', text: followupText }], source: { kind: 'user' } }))
      }
      const session = payload.agent.session
      const events = session.snapshotEvents()
      const types = events.map(event => event.type)
      const userTexts = events
        .filter(event => event.type === 'user/message')
        .map(event => messageText(event.data).slice(0, 240))
      const assistantTextLengths = events
        .filter(event => event.type === 'assistant/message')
        .map(event => messageText(event.data).length)
      appendLog(logFile, {
        kind: 'turn-stopping',
        sessionId: String(session.id),
        turn: payload.turn,
        eventTypes: types,
        userTexts,
        assistantTextLengths,
        messageCount: session.deriveMessages().length,
      })
    })
  }, 'dsh-fixture-probe effects')
}

export { fixtureTool }
