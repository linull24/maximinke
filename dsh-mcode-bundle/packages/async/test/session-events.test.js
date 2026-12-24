import test from 'node:test'
import assert from 'node:assert/strict'
import { canReadSessionEvents, readSessionEvents } from '../src/session-events.js'

test('readSessionEvents prefers the dsh 0.4 async readEvents and never calls the deprecated snapshot', async () => {
  let snapshots = 0
  let reads = 0
  const session = {
    async readEvents() { reads += 1; return [{ type: 'turn/start', seq: 0, data: { turn: 1 } }] },
    snapshotEvents() { snapshots += 1; throw new Error('deprecated snapshot must not be the first choice') },
  }
  assert.equal(canReadSessionEvents(session), true)
  const events = await readSessionEvents(session)
  assert.deepEqual(events.map((event) => event.type), ['turn/start'])
  assert.equal(reads, 1)
  assert.equal(snapshots, 0)
})

test('readSessionEvents falls back to the legacy synchronous snapshot when readEvents is absent', async () => {
  const session = { snapshotEvents() { return [{ type: 'approval/decided', seq: 0, data: { id: 'a', outcome: 'rejected' } }] } }
  assert.equal(canReadSessionEvents(session), true)
  const events = await readSessionEvents(session)
  assert.equal(events[0].type, 'approval/decided')
})

test('canReadSessionEvents rejects sessions without either reader', () => {
  assert.equal(canReadSessionEvents(undefined), false)
  assert.equal(canReadSessionEvents(null), false)
  assert.equal(canReadSessionEvents({ id: 'x' }), false)
})
