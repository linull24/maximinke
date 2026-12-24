import test from 'node:test'
import assert from 'node:assert/strict'
import { seedVisibleResult } from '../src/seed-visible.js'

test('seedVisibleResult never synthesizes placeholder turn events into a blank session', async () => {
  let appended = 0
  const sessions = {
    get(id) {
      if (id !== 'session-blank') return undefined
      return {
        snapshotEvents() { return [] },
        append() { appended += 1; throw new Error('placeholder turn must not be written') },
      }
    },
  }
  const result = await seedVisibleResult('session-blank', sessions)
  assert.equal(appended, 0)
  assert.equal(result.seeded, false)
  assert.equal(result.live, true)
  assert.equal(result.blank, true)
})

test('seedVisibleResult prefers dsh 0.4 readEvents and detects turn/start without calling the deprecated snapshot', async () => {
  let snapshots = 0
  const sessions = {
    get(id) {
      if (id !== 'session-live') return undefined
      return {
        async readEvents() { return [{ type: 'turn/start', seq: 0, data: { turn: 1 } }] },
        snapshotEvents() { snapshots += 1; return [] },
      }
    },
  }
  const result = await seedVisibleResult('session-live', sessions)
  assert.equal(result.live, true)
  assert.equal(result.blank, false)
  assert.equal(snapshots, 0)
})

test('seedVisibleResult reports deferred for cold sessions without resolving them', async () => {
  const result = await seedVisibleResult('session-cold', { get() { return undefined } })
  assert.equal(result.seeded, false)
  assert.equal(result.live, false)
  assert.equal(result.deferred, true)
})
