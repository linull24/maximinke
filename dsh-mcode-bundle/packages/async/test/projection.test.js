import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createAsyncProjectionDefinition,
  ASYNC_PROJECTION_KEY,
  ASYNC_STATE_VERSION,
  MONITOR_EVENT_RECORD,
  TURN_META_RECORD,
  WAKE_RECORD,
  normalizeAsyncState,
  normalizeMonitorEventPayload,
  normalizeWakePayload,
} from '../src/projection.js'

function monitorEvent(seq, overrides = {}) {
  return {
    type: MONITOR_EVENT_RECORD,
    seq,
    data: {
      version: 1,
      monitorId: 'monitor-1',
      jobId: 'monitor-1',
      ownerSessionId: 's',
      sourceType: 'command',
      eventKind: 'line',
      lineIndex: 1,
      channel: 'stdout',
      text: 'line one',
      rawBytes: 8,
      spillLocator: null,
      at: 100,
      ...overrides,
    },
  }
}

function wakeRecord(seq, overrides = {}) {
  return {
    type: WAKE_RECORD,
    seq,
    data: {
      version: 1,
      wakeId: 'wake-1',
      reason: 'monitor',
      sourceKind: 'monitor',
      outcome: 'inject',
      delivery: 'inject',
      messageId: 'm-1',
      dedupeKey: 'k',
      sourceEventSeq: seq - 1,
      silentEligible: true,
      at: 100,
      ...overrides,
    },
  }
}

function turnMeta(seq, overrides = {}) {
  return {
    type: TURN_META_RECORD,
    seq,
    data: {
      version: 1,
      turn: 1,
      silent: true,
      wakeReasons: ['background_task'],
      consumedUserInput: false,
      visibleText: false,
      at: 100,
      ...overrides,
    },
  }
}

test('projection init respects inheritedEventCount and returns same reference for unrelated events', () => {
  const def = createAsyncProjectionDefinition()
  assert.equal(def.key, ASYNC_PROJECTION_KEY)
  assert.equal(def.stateVersion, ASYNC_STATE_VERSION)
  const state = def.init({ id: 's' }, 7)
  assert.equal(state.inheritedEventCount, 7)
  assert.equal(state.wakeCount, 0)
  assert.deepEqual(state.wakeOutcomes, {
    followup: 0, inject: 0, steer: 0, degraded: 0, deduped: 0, backoff: 0, 'no-agent': 0,
  })
  const same = def.apply(state, { type: 'user/message', seq: 8, data: {} })
  assert.equal(same, state)
  assert.deepEqual(normalizeAsyncState(state), state)
})

test('projection folds monitor events, wake records, and silent-turn metadata', () => {
  const def = createAsyncProjectionDefinition()
  let state = def.init({ id: 's' }, 0)
  state = def.apply(state, monitorEvent(1, { eventKind: 'line', lineIndex: 1, text: 'one' }))
  state = def.apply(state, monitorEvent(2, { eventKind: 'deadline', lineIndex: null, text: 'deadline', rawBytes: 8 }))
  state = def.apply(state, monitorEvent(3, { eventKind: 'closed', lineIndex: null, text: 'closed', rawBytes: 6 }))
  state = def.apply(state, monitorEvent(4, { eventKind: 'cancelled', lineIndex: null, text: 'cancelled', rawBytes: 9 }))
  assert.equal(state.monitorEvents.length, 4)
  assert.equal(state.monitors['monitor-1'].eventCount, 4)
  assert.equal(state.monitors['monitor-1'].lineCount, 1)
  assert.equal(state.monitors['monitor-1'].deadlineCount, 1)
  assert.equal(state.monitors['monitor-1'].closedCount, 1)
  assert.equal(state.monitors['monitor-1'].cancelledCount, 1)
  assert.equal(state.monitors['monitor-1'].lastEventKind, 'cancelled')
  assert.equal(state.monitors['monitor-1'].lastSeq, 4)
  state = def.apply(state, wakeRecord(5, { outcome: 'followup', delivery: 'followup', reason: 'monitor', sourceKind: 'monitor' }))
  state = def.apply(state, wakeRecord(6, { outcome: 'degraded', delivery: 'inject', reason: 'monitor' }))
  assert.equal(state.wakeCount, 2)
  assert.equal(state.wakeOutcomes.followup, 1)
  assert.equal(state.wakeOutcomes.degraded, 1)
  assert.equal(state.wakeReasons.monitor, 2)
  assert.equal(state.wakeRecords.length, 2)
  state = def.apply(state, turnMeta(7))
  assert.equal(state.silentTurns.length, 1)
  assert.equal(state.silentTurns[0].silent, true)
  assert.deepEqual(normalizeAsyncState(state), state)
})

test('replay and fork folds of the same event prefix agree except inheritedEventCount', () => {
  const def = createAsyncProjectionDefinition()
  const stream = [
    monitorEvent(1),
    wakeRecord(2),
    monitorEvent(3, { eventKind: 'deadline', text: 'deadline' }),
    turnMeta(4),
  ]
  const fold = (inherited) => {
    let state = def.init({ id: 's' }, inherited)
    for (const event of stream) state = def.apply(state, event)
    return state
  }
  const first = fold(0)
  const replay = fold(0)
  const fork = fold(2)
  assert.deepEqual(replay, first)
  const strip = (state) => ({ ...state, inheritedEventCount: 0 })
  assert.deepEqual(strip(fork), strip(first))
  assert.equal(fork.inheritedEventCount, 2)
})

test('projection exposes a client-visible wire view for Web session projections', () => {
  const def = createAsyncProjectionDefinition()
  assert.equal(typeof def.wire?.view, 'function')
  assert.equal(def.wire.summary, false, 'full async state stays out of session list summaries')
  let state = def.init({ id: 's' }, 0)
  state = def.apply(state, monitorEvent(1, { eventKind: 'closed', lineIndex: null, text: 'closed' }))
  state = def.apply(state, wakeRecord(2))
  const wire = def.wire.view(state)
  assert.equal(wire.monitors['monitor-1'].closedCount, 1)
  assert.equal(wire.wakeCount, 1)
  assert.deepEqual(def.wire.viewSchema.parse(wire), state)
})

test('projection rejects malformed payloads with clear errors', () => {
  assert.throws(() => normalizeMonitorEventPayload({ version: 2 }), TypeError)
  assert.throws(() => normalizeMonitorEventPayload({ version: 1, monitorId: '', eventKind: 'line', text: 'x', at: 1 }), TypeError)
  assert.throws(() => normalizeWakePayload({ version: 1, wakeId: 'w', reason: 'monitor', sourceKind: 'monitor', outcome: 'bogus', delivery: 'inject', silentEligible: true, at: 1 }), TypeError)
  assert.throws(() => normalizeAsyncState({ wakeCount: -1 }), TypeError)
})
