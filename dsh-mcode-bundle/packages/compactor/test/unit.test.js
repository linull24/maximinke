import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import {
  checkpointMaxOutputTokens,
  resolveTokenBudget,
  shouldCompact,
  usesSpecialTriggerLine,
} from '../src/budget.js'
import {
  buildCheckpointControl,
  collectRecentUserQueries,
  COMPACTION_PROTOCOL,
  frameSummary,
  parseRecentUserQueries,
  RECENT_QUERY_PRECEDENCE_NOTE,
} from '../src/prompt.js'
import { selectCompactionRange } from '../src/selection.js'
import {
  createCompactionProjectionDefinition,
  COMPACTION_EVENT,
  COMPACTION_RECORD,
  normalizeCompactionState,
} from '../src/projection.js'

// Peer packages (@deepseek-ai/dsh-llm, dsh-session-store, dsh-compaction,
// schemastery) are provided by the dsh runtime, not installed in this workspace.
// When they are absent, register process-local module stubs so the 0.4 listener
// test can load ../index.js; a real installation always resolves normally.
const peerStubs = new Map([
  ['@deepseek-ai/dsh-llm', `
    export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'
    export class BlockAssembler {
      constructor() { this.entries = [] }
      push(value) { this.entries.push(value) }
      blocks() { return this.entries }
    }
    export function createUserMessage(input) { return { role: 'user', ...input } }
  `],
  ['@deepseek-ai/dsh-session-store', `
    export function appendPluginRecord() { return 0 }
  `],
  ['@deepseek-ai/dsh-compaction', `
    export function compactCheckpointSource(compactionId) { return { kind: 'compact-checkpoint', compactionId } }
  `],
  ['@deepseek-ai/schemastery', `
    const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
    const z = new Proxy(function () {}, { get: () => chain, apply: () => chain })
    export default z
  `],
])
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (peerStubs.has(specifier)) return { url: 'stub:' + specifier, shortCircuit: true }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      return { format: 'module', source: peerStubs.get(url.slice(5)), shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const payload = {
  summary: '## Goal\n- test summary',
  cutSeq: 12,
  inheritedEventCount: 3,
  compactionId: 'fixture-test',
  summarySeq: 14,
  shadowedRange: { start: 4, end: 12 },
  shadowedSeqs: [4, 5, 6],
  tokensBefore: 900,
  tokensAfter: 120,
  provider: 'p',
  model: 'm',
}

test('budget matches upstream provider-budget outputFloor, 95% line and provider limit', () => {
  const big = resolveTokenBudget({
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reserveTokens: 16_384,
    safetyMargin: 2_048,
  })
  assert.equal(big.outputFloor, 16_384)
  assert.equal(big.providerInputLimit, 950_000)
  assert.equal(big.automaticTriggerAt, 828_400)
  assert.equal(big.triggerAt, 828_400)
  assert.equal(shouldCompact(828_401, big), true)
  assert.equal(shouldCompact(828_400, big), false)

  const small = resolveTokenBudget({
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    reserveTokens: 16_384,
    safetyMargin: 2_048,
  })
  assert.equal(small.providerInputLimit, 181_568)
  assert.equal(small.automaticTriggerAt, 142_500)

  const floorCapped = resolveTokenBudget({
    contextWindow: 400_000,
    maxOutputTokens: 300_000,
    reserveTokens: 16_384,
    safetyMargin: 2_048,
  })
  assert.equal(floorCapped.outputFloor, 16_384)
  assert.equal(floorCapped.outputReserve, 100_000)
  assert.equal(floorCapped.providerInputLimit, 380_000)
  assert.equal(floorCapped.automaticTriggerAt, 285_000)

  const unlimitedSmall = resolveTokenBudget({
    contextWindow: 64_000,
    maxOutputTokens: 128_000,
    reserveTokens: 16_384,
    safetyMargin: 2_048,
  })
  assert.equal(unlimitedSmall.providerInputLimit, 45_568)
  assert.equal(unlimitedSmall.automaticTriggerAt, 45_568)
})

test('MiniMax-M3 512K/1M product modes use the 90% special trigger line', () => {
  assert.equal(usesSpecialTriggerLine('MiniMax-M3', 1_000_000), true)
  assert.equal(usesSpecialTriggerLine('minimax/MiniMax-M3', 512_000), true)
  assert.equal(usesSpecialTriggerLine('MiniMax-M3.1-Flash', 1_000_000), false)
  assert.equal(usesSpecialTriggerLine('MiniMax-M3', 128_000), false)
  const oneMillion = resolveTokenBudget({
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    modelId: 'MiniMax-M3',
  })
  assert.equal(oneMillion.specialTriggerAt, 900_000)
  assert.equal(oneMillion.automaticTriggerAt, 900_000)
  const halfMillion = resolveTokenBudget({
    contextWindow: 512_000,
    maxOutputTokens: 128_000,
    modelId: 'MiniMax-M3',
  })
  assert.equal(halfMillion.specialTriggerAt, 460_800)
  assert.equal(halfMillion.automaticTriggerAt, 460_800)
  const other = resolveTokenBudget({ contextWindow: 512_000, maxOutputTokens: 128_000 })
  assert.equal(other.specialTriggerAt, null)
})

test('configured compactionTriggerAt lowers the built-in trigger and recovery always compacts', () => {
  const lowered = resolveTokenBudget({
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    compactionTriggerAt: 0.5,
  })
  assert.equal(lowered.builtInTriggerAt, 159_600)
  assert.equal(lowered.automaticTriggerAt, 100_000)
  const ignored = resolveTokenBudget({
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    compactionTriggerAt: 0.95,
  })
  assert.equal(ignored.automaticTriggerAt, 159_600)
  assert.equal(shouldCompact(1, ignored, { recovery: true }), true)
})

test('checkpoint output budget matches reserve cap / window share formula', () => {
  assert.equal(checkpointMaxOutputTokens(1000, 5000, 1000), 800)
  assert.equal(checkpointMaxOutputTokens(100, 50, 8000), 50)
  assert.equal(checkpointMaxOutputTokens(0, 4096, 0), 0)
})

test('range selection keeps a recent tail and never splits a tool call/result pair', () => {
  const events = [
    { seq: 0, type: 'system/message', time: 1, data: {} },
    { seq: 1, type: 'user/message', time: 2, data: {} },
    { seq: 2, type: 'assistant/message', time: 3, data: { message: { content: [{ type: 'tool-call', id: 'c1' }] } } },
    { seq: 3, type: 'tool/result', time: 4, data: {} },
    { seq: 4, type: 'user/message', time: 5, data: {} },
  ]
  const session = {
    surface: { nodes: [0, 1, 2, 3, 4] },
    snapshotEvents: () => events,
  }
  const measurement = {
    totalTokens: 8600,
    nodes: [
      { seq: 0, tokens: 100, heuristicTokens: 100 },
      { seq: 1, tokens: 1000, heuristicTokens: 1000 },
      { seq: 2, tokens: 2000, heuristicTokens: 2000 },
      { seq: 3, tokens: 3000, heuristicTokens: 3000 },
      { seq: 4, tokens: 2500, heuristicTokens: 2500 },
    ],
  }
  const keepLast = selectCompactionRange(session, measurement, { keepRecentTokens: 2000 })
  assert.deepEqual(keepLast.shadowedSeqs, [1, 2, 3])
  assert.equal(keepLast.keptCount, 1)
  assert.equal(keepLast.startSeq, 1)
  assert.equal(keepLast.endSeq, 3)

  // A 4k tail would cut before tool/result seq 3, which is unbalanced; the cut
  // retreats before the assistant tool call so call+result stay together.
  const safeCut = selectCompactionRange(session, measurement, { keepRecentTokens: 4000 })
  assert.deepEqual(safeCut.shadowedSeqs, [1])
  assert.equal(safeCut.endSeq, 1)
  assert.equal(safeCut.keptCount, 3)

  const recovery = selectCompactionRange(session, measurement, { keepRecentTokens: 0 })
  assert.deepEqual(recovery.shadowedSeqs, [1, 2, 3])

  // Whole surface below retention budget cannot compact safely.
  const noRange = selectCompactionRange(session, { totalTokens: 8600, nodes: measurement.nodes }, { keepRecentTokens: 99999 })
  assert.equal(noRange, null)
})

test('recent user queries appendix follows upstream verification, inheritance and precedence note', () => {
  const withQueries = frameSummary('summary body', {
    recentUserQueries: [{ text: 'latest typed ask', timestampMs: 1234 }],
  })
  assert.equal(withQueries.length, 1)
  assert.match(withQueries[0].text, /<compaction-summary>/)
  assert.ok(withQueries[0].text.includes(RECENT_QUERY_PRECEDENCE_NOTE))
  assert.match(withQueries[0].text, /Recent user queries/)
  assert.match(withQueries[0].text, /latest typed ask/)
  assert.deepEqual(parseRecentUserQueries(withQueries[0].text), [
    { text: 'latest typed ask', timestampMs: 1234 },
  ])

  const entries = [
    { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'older typed ask' }] }, timestampMs: 90 },
    {
      message: {
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'fixture-test' },
        content: withQueries,
      },
      timestampMs: 100,
    },
    { message: { role: 'user', source: { kind: 'plugin-injected' }, content: [{ type: 'text', text: 'automated notice' }] }, timestampMs: 110 },
    { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }] }, timestampMs: 120 },
    { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'newest typed ask' }] }, timestampMs: 130 },
  ]
  const queries = collectRecentUserQueries(entries)
  assert.deepEqual(queries, [
    { text: 'latest typed ask', timestampMs: 1234 },
    { text: 'newest typed ask', timestampMs: 130 },
  ])

  const plain = frameSummary('no queries')
  assert.equal(parseRecentUserQueries(plain[0].text).length, 0)
})

test('prompt keeps effective commands and dead ends', () => {
  assert.match(COMPACTION_PROTOCOL, /eight Markdown sections/)
  assert.match(COMPACTION_PROTOCOL, /actually succeeded/)
  assert.match(COMPACTION_PROTOCOL, /tried and failed \(dead ends\)/)
  assert.match(buildCheckpointControl(), /Respond with TEXT ONLY/)
  const framed = frameSummary('summary body')
  assert.equal(framed.length, 1)
  assert.match(framed[0].text, /<compaction-summary>/)
})

test('projection attaches hook, returns same reference for unrelated events, and respects inheritedEventCount', () => {
  const def = createCompactionProjectionDefinition()
  assert.equal(def.key, 'compaction')
  assert.equal(def.stateVersion, 1)
  const initial = def.init({ id: 's' }, 7)
  assert.equal(initial.summary, null)
  assert.equal(initial.cutSeq, 0)
  assert.equal(initial.inheritedEventCount, 7)
  assert.equal(def.apply(initial, { type: 'user/message', seq: 1, data: {} }), initial)
  const next = def.apply(initial, { type: COMPACTION_EVENT, seq: 20, data: payload })
  assert.notEqual(next, initial)
  assert.equal(next.summary, payload.summary)
  assert.equal(next.cutSeq, 12)
  assert.equal(next.inheritedEventCount, 7)
  assert.deepEqual(next.shadowedSeqs, [4, 5, 6])
  const recordNext = def.apply(initial, { type: COMPACTION_RECORD, seq: 21, data: payload })
  assert.equal(recordNext.summary, payload.summary)
  assert.equal(recordNext.inheritedEventCount, 7)
  assert.deepEqual(normalizeCompactionState(next), next)
})

test('dsh 0.4 request-finish listener replaces request-error and only reacts to overflow or lowered-cap cuts', async () => {
  const listeners = new Map()
  const ctx = {
    sessionProjections: {
      async register(definition) {
        return {
          stateOf: () => definition.init({}, 0),
        }
      },
    },
    get(name) {
      if (name === 'tools') return undefined
      return undefined
    },
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    effect(generatorFunction) {
      const generator = generatorFunction()
      const disposers = []
      let step = generator.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = generator.next()
      }
      return () => { while (disposers.length > 0) disposers.pop()() }
    },
  }
  const { apply } = await import('../index.js')
  await apply(ctx, { enabled: true })
  assert.equal(listeners.has('agent/request-error'), false)
  assert.ok(listeners.has('agent/request-finish'))
  assert.ok(listeners.has('agent/status'))
  const listener = [...listeners.get('agent/request-finish')][0]
  const signal = { aborted: false }
  const session = {
    id: 'session-finish',
    snapshotEvents: () => [],
    surface: { replaceGeneration: 0 },
    requestHeader: () => undefined,
  }
  const agent = { session }
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return { kind: 'allow' } }
  const stop = await listener({ agent, reason: { kind: 'stop' }, signal }, next)
  assert.equal(nextCalls, 1)
  assert.equal(stop.kind, 'allow')
  const otherError = await listener({ agent, reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: 'x' } }, signal }, next)
  assert.equal(otherError.kind, 'allow')
  assert.equal(nextCalls, 2)
  const overflow = await listener({ agent, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' } }, signal }, next)
  assert.equal(overflow.kind, 'allow', 'without a token meter recovery cannot prove progress and delegates')
  assert.equal(nextCalls, 3)
  const cut = await listener({ agent, reason: { kind: 'max-tokens', maxTokens: 100 }, signal }, next)
  assert.equal(cut.kind, 'allow', 'without a token meter no safe compactable range exists, so no retry is armed')
  assert.equal(nextCalls, 4)
})
