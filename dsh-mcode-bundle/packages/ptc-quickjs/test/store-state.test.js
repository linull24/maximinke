import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MCODE_PTC_STORE_EVENT,
  MCODE_PTC_STORE_RECORD,
  buildStoreRecordPayload,
  reconstructStoreState,
  storeStateFromEvent,
  validateStoreKey,
  validateStoreWrite,
} from '../src/store-state.js'

test('reconstructs complete entries and sequential writes from logical and plugin records', () => {
  const events = [
    { type: MCODE_PTC_STORE_EVENT, seq: 1, data: { callId: 'c1', entries: { a: '1' } } },
    { type: MCODE_PTC_STORE_RECORD, seq: 2, data: { callId: 'c2', entries: { a: '1', b: '{"x":2}' } } },
    { type: 'user/message', seq: 3, data: {} },
    { type: MCODE_PTC_STORE_RECORD, seq: 4, data: { callId: 'c3', writes: [{ key: 'c', valueJson: '"v"' }] } },
  ]
  const state = reconstructStoreState(events)
  assert.deepEqual([...state.entries()], [['a', '1'], ['b', '{"x":2}'], ['c', '"v"']])
})

test('ignores unrelated and malformed store events', () => {
  assert.equal(storeStateFromEvent({ type: 'turn/start', data: {} }), undefined)
  assert.equal(storeStateFromEvent({ type: MCODE_PTC_STORE_RECORD, data: { entries: { bad: 'not-json' } } }).entries.bad, undefined)
  const state = reconstructStoreState([
    { type: MCODE_PTC_STORE_RECORD, data: { entries: { a: '1', bad: 'nope' } } },
  ])
  assert.deepEqual([...state.keys()], ['a'])
})

test('buildStoreRecordPayload carries complete state and deduplicated write metadata', () => {
  const entries = new Map([['a', '1'], ['b', '{"v":true}']])
  const payload = buildStoreRecordPayload({
    callId: 'call-1',
    entries,
    writes: [
      { key: 'a', desc: 'first' },
      { key: 'a' },
      { key: 'b' },
    ],
  })
  assert.equal(payload.version, 1)
  assert.equal(payload.callId, 'call-1')
  assert.deepEqual(payload.entries, { a: '1', b: '{"v":true}' })
  assert.deepEqual(payload.writes, [{ key: 'a', desc: 'first' }, { key: 'b' }])
})

test('validates store key and JSON text limits', () => {
  assert.equal(validateStoreWrite({ key: 'k', valueJson: '{"a":1}' }), undefined)
  assert.match(validateStoreWrite({ key: '', valueJson: '1' }), /non-empty/)
  assert.match(validateStoreWrite({ key: 'k', valueJson: 'not-json' }), /lossless JSON/)
  assert.match(validateStoreWrite({ key: 'k', valueJson: '1', desc: 5 }), /description/)
  assert.match(validateStoreWrite({ key: 'k', valueJson: '"12345"', maxBytes: 3 }), /exceeds/)
  assert.match(validateStoreKey('', 12), /non-empty/)
  assert.match(validateStoreKey('too-long', 4), /at most 4/)
})
