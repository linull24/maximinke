import test from 'node:test'
import assert from 'node:assert/strict'
import { checkpointMaxOutputTokens, resolveTokenBudget, shouldCompact } from '../src/budget.js'
import { buildCheckpointControl, COMPACTION_PROTOCOL, frameSummary } from '../src/prompt.js'
import {
  createCompactionProjectionDefinition,
  MCODE_COMPACTION_EVENT,
  MCODE_COMPACTION_RECORD,
  normalizeCompactionState,
} from '../src/projection.js'

const payload = {
  summary: '## Goal\n- test summary',
  cutSeq: 12,
  inheritedEventCount: 3,
  compactionId: 'mcode-test',
  summarySeq: 14,
  shadowedRange: { start: 4, end: 12 },
  shadowedSeqs: [4, 5, 6],
  tokensBefore: 900,
  tokensAfter: 120,
  provider: 'p',
  model: 'm',
}

test('budget resolves C - O - R - S trigger and provider hard limit', () => {
  const budget = resolveTokenBudget({
    contextWindow: 1000,
    maxOutputTokens: 200,
    reserveTokens: 50,
    safetyMargin: 25,
  })
  assert.equal(budget.outputReserve, 200)
  assert.equal(budget.triggerAt, 725)
  assert.equal(budget.providerInputLimit, 775)
  assert.equal(shouldCompact(726, budget), true)
  assert.equal(shouldCompact(725, budget), false)
})

test('budget caps output reserve at a quarter of the window', () => {
  const budget = resolveTokenBudget({
    contextWindow: 400,
    maxOutputTokens: 300,
    reserveTokens: 10,
    safetyMargin: 2,
  })
  assert.equal(budget.outputReserve, 100)
  assert.equal(budget.triggerAt, 288)
  assert.equal(budget.providerInputLimit, 298)
})

test('checkpoint output budget matches reserve cap / window share formula', () => {
  assert.equal(checkpointMaxOutputTokens(1000, 5000, 1000), 800)
  assert.equal(checkpointMaxOutputTokens(100, 50, 8000), 50)
  assert.equal(checkpointMaxOutputTokens(0, 4096, 0), 0)
})

test('prompt keeps effective commands and dead ends', () => {
  assert.match(COMPACTION_PROTOCOL, /eight Markdown sections/)
  assert.match(COMPACTION_PROTOCOL, /actually succeeded/)
  assert.match(COMPACTION_PROTOCOL, /tried and failed \(dead ends\)/)
  assert.match(buildCheckpointControl(), /Respond with TEXT ONLY/)
  const framed = frameSummary('summary body')
  assert.equal(framed.length, 1)
  assert.match(framed[0].text, /<mcode-compaction-summary>/)
})

test('projection attaches hook, returns same reference for unrelated events, and respects inheritedEventCount', () => {
  const def = createCompactionProjectionDefinition()
  assert.equal(def.key, 'mcode.compaction')
  assert.equal(def.stateVersion, 1)
  const initial = def.init({ id: 's' }, 7)
  assert.equal(initial.summary, null)
  assert.equal(initial.cutSeq, 0)
  assert.equal(initial.inheritedEventCount, 7)
  assert.equal(def.apply(initial, { type: 'user/message', seq: 1, data: {} }), initial)
  const next = def.apply(initial, { type: MCODE_COMPACTION_EVENT, seq: 20, data: payload })
  assert.notEqual(next, initial)
  assert.equal(next.summary, payload.summary)
  assert.equal(next.cutSeq, 12)
  assert.equal(next.inheritedEventCount, 7)
  assert.deepEqual(next.shadowedSeqs, [4, 5, 6])
  const recordNext = def.apply(initial, { type: MCODE_COMPACTION_RECORD, seq: 21, data: payload })
  assert.equal(recordNext.summary, payload.summary)
  assert.equal(recordNext.inheritedEventCount, 7)
  assert.deepEqual(normalizeCompactionState(next), next)
})
