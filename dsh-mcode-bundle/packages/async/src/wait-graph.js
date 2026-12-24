/**
 * Per-plugin-instance bounded wait graph.
 *
 * One Map<waiterId, Set<edge>> belongs to a single plugin instance: no
 * module-level state is shared across contexts or plugin reloads. Every active
 * wait owns one edge and releases exactly that edge in its own cleanup, so
 * parallel waits from one session coexist and unloading can clear the graph.
 */

import { ASYNC_ERROR_CODES, createAsyncError } from './errors.js'

/**
 * @typedef {object} WaitEdge
 * @property {string} id - unique edge id within this graph instance.
 * @property {string} waiterId - waiting Session id.
 * @property {string} kind - wait kind (agent-idle, job, monitor, …).
 * @property {string} target - human/model-facing target label.
 * @property {string | undefined} targetAgentId - cross-agent direction when
 *   the target is another live Agent/Session; undefined for non-agent waits.
 */

export class WaitGraph {
  constructor() {
    /** @type {Map<string, Set<WaitEdge>>} */
    this.edgesByWaiter = new Map()
    this.counter = 0
  }

  /** Total active edges. */
  get edgeCount() {
    let total = 0
    for (const edges of this.edgesByWaiter.values()) total += edges.size
    return total
  }

  /** Number of waiters with at least one edge. */
  get waiterCount() {
    return this.edgesByWaiter.size
  }

  /** Refuse a wait whose target is the waiting Session itself. */
  assertNotSelfWait(waiterId, targetAgentId, kind) {
    if (targetAgentId === undefined) return
    if (String(waiterId) === String(targetAgentId)) {
      throw createAsyncError(
        'wait refused (WAIT_SELF): wait kind ' + JSON.stringify(String(kind)) +
          ' cannot wait on the calling Agent/Session itself; choose another target or a bounded job/monitor wait',
        ASYNC_ERROR_CODES.WAIT_SELF,
      )
    }
  }

  /**
   * Refuse an edge that would close a cycle in the cross-agent wait graph.
   * Walks existing targetAgentId edges from the proposed target back toward the
   * waiter; reaching the waiter is a new cycle, and any existing reachable
   * cycle is also refused so a hung graph cannot be extended.
   */
  assertAcyclic(waiterId, targetAgentId) {
    const waiter = String(waiterId)
    const target = targetAgentId === undefined ? undefined : String(targetAgentId)
    if (target === undefined) return
    if (target === waiter) {
      throw createAsyncError(
        'wait refused (WAIT_SELF): an Agent cannot wait on itself',
        ASYNC_ERROR_CODES.WAIT_SELF,
      )
    }
    const path = new Set()
    const visit = (node) => {
      if (node === waiter) {
        throw createAsyncError(
          'wait refused (WAIT_CYCLE): this wait would create a deadlock cycle between Agents; ' +
            'break the chain, wait on a bounded job/monitor, or report the blocking condition to the user',
          ASYNC_ERROR_CODES.WAIT_CYCLE,
        )
      }
      if (path.has(node)) {
        throw createAsyncError(
          'wait refused (WAIT_CYCLE): the Agent wait graph already contains a reachable cycle; ' +
            'break the existing cycle before adding another wait',
          ASYNC_ERROR_CODES.WAIT_CYCLE,
        )
      }
      const edges = this.edgesByWaiter.get(node)
      if (edges === undefined || edges.size === 0) return
      path.add(node)
      for (const edge of edges) {
        if (edge.targetAgentId === undefined) continue
        visit(String(edge.targetAgentId))
      }
      path.delete(node)
    }
    visit(target)
  }

  /**
   * Register one edge and return itself plus an idempotent release function
   * that deletes only this edge.
   * @param {string} waiterId
   * @param {{ kind: string, target: string, targetAgentId?: string | undefined }} descriptor
   * @returns {{ edge: WaitEdge, release: () => boolean }}
   */
  register(waiterId, descriptor) {
    const waiter = String(waiterId)
    const edge = {
      id: 'edge-' + String(++this.counter),
      waiterId: waiter,
      kind: String(descriptor.kind),
      target: String(descriptor.target),
      targetAgentId: descriptor.targetAgentId === undefined || descriptor.targetAgentId === null
        ? undefined
        : String(descriptor.targetAgentId),
    }
    let edges = this.edgesByWaiter.get(waiter)
    if (edges === undefined) {
      edges = new Set()
      this.edgesByWaiter.set(waiter, edges)
    }
    edges.add(edge)
    let released = false
    const release = () => {
      if (released) return false
      released = true
      const current = this.edgesByWaiter.get(waiter)
      if (current === undefined) return false
      const removed = current.delete(edge)
      if (current.size === 0) this.edgesByWaiter.delete(waiter)
      return removed
    }
    return { edge, release }
  }

  /**
   * Inspect edges without exposing mutable sets (diagnostics/tests).
   * @returns {WaitEdge[]}
   */
  snapshot() {
    const rows = []
    for (const edges of this.edgesByWaiter.values()) {
      for (const edge of edges) rows.push({ ...edge })
    }
    return rows
  }

  /** Clear all edges; returns the number removed. */
  clear() {
    const removed = this.edgeCount
    this.edgesByWaiter.clear()
    return removed
  }
}
