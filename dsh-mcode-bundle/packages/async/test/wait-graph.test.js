import test from 'node:test'
import assert from 'node:assert/strict'
import { WaitGraph } from '../src/wait-graph.js'

test('wait graph refuses self waits with a stable code', () => {
  const graph = new WaitGraph()
  assert.throws(() => graph.assertNotSelfWait('A', 'A', 'agent-idle'), (error) => {
    assert.equal(error.code, 'WAIT_SELF')
    assert.match(error.message, /cannot wait on the calling Agent/)
    return true
  })
  assert.throws(() => graph.assertAcyclic('A', 'A'), (error) => error.code === 'WAIT_SELF')
  assert.equal(graph.edgeCount, 0)
})

test('wait graph refuses A->B->A and longer cycles', () => {
  const graph = new WaitGraph()
  const first = graph.register('A', { kind: 'agent-idle', target: 'B', targetAgentId: 'B' })
  assert.throws(() => graph.assertAcyclic('B', 'A'), (error) => {
    assert.equal(error.code, 'WAIT_CYCLE')
    assert.match(error.message, /deadlock cycle/)
    return true
  })
  const second = graph.register('B', { kind: 'agent-idle', target: 'C', targetAgentId: 'C' })
  assert.throws(() => graph.assertAcyclic('C', 'A'), (error) => error.code === 'WAIT_CYCLE')
  // Non-targetAgentId edges never participate in cross-Agent cycles.
  const nonAgent = graph.register('C', { kind: 'job', target: 'job-1' })
  assert.doesNotThrow(() => graph.assertAcyclic('C', 'D'))
  first.release()
  second.release()
  assert.equal(graph.edgeCount, 1)
  nonAgent.release()
  assert.equal(graph.edgeCount, 0)
})

test('wait graph supports concurrent edges per waiter and releases exactly one edge', () => {
  const graph = new WaitGraph()
  const one = graph.register('A', { kind: 'job', target: 'job-1' })
  const two = graph.register('A', { kind: 'inbox', target: 'inbox' })
  const three = graph.register('B', { kind: 'agent-idle', target: 'C', targetAgentId: 'C' })
  assert.equal(graph.edgeCount, 3)
  assert.equal(graph.waiterCount, 2)
  assert.equal(one.release(), true)
  assert.equal(one.release(), false)
  assert.equal(graph.edgeCount, 2)
  assert.equal(graph.snapshot().some((edge) => edge.id === one.edge.id), false)
  assert.equal(graph.snapshot().some((edge) => edge.id === two.edge.id), true)
  assert.equal(two.release(), true)
  assert.equal(graph.waiterCount, 1)
  const removed = graph.clear()
  assert.equal(removed, 1)
  assert.equal(graph.edgeCount, 0)
  three.release()
})
