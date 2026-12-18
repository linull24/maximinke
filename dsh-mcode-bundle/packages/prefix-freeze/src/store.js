/**
 * Pure snapshot storage and presentation cloning helpers for mcode-prefix-freeze.
 */

/**
 * Clone a PromptPresentation without retaining mutable input references.
 * @param {{ sections: any[], contexts: any[], variables: Record<string, string | undefined> }} presentation
 * @returns {{ sections: any[], contexts: any[], variables: Record<string, string | undefined> }}
 */
export function clonePresentation(presentation) {
  return {
    sections: structuredClone(presentation.sections ?? []),
    contexts: structuredClone(presentation.contexts ?? []),
    variables: { ...(presentation.variables ?? {}) },
  }
}

/**
 * A lightweight Map<sessionId, FrozenTurnSnapshot> store. Replacing or
 * releasing a snapshot invokes its release hook exactly once.
 */
export class FrozenTurnSnapshotStore {
  constructor() {
    /** @type {Map<string, any>} */
    this.snapshots = new Map()
  }

  /** @param {string} sessionId */
  get(sessionId) {
    return this.snapshots.get(sessionId)
  }

  /** Current number of frozen sessions. */
  get size() {
    return this.snapshots.size
  }

  /**
   * Install one snapshot, releasing any previous snapshot for the session.
   * @param {string} sessionId
   * @param {object} snapshot
   * @returns {object} installed snapshot
   */
  set(sessionId, snapshot) {
    const previous = this.snapshots.get(sessionId)
    if (previous !== undefined && previous !== snapshot) previous.release?.()
    this.snapshots.set(sessionId, snapshot)
    return snapshot
  }

  /**
   * Release and remove one session snapshot.
   * @param {string} sessionId
   * @returns {object | undefined} removed snapshot
   */
  release(sessionId) {
    const snapshot = this.snapshots.get(sessionId)
    if (snapshot === undefined) return undefined
    snapshot.release?.()
    this.snapshots.delete(sessionId)
    return snapshot
  }

  /** Release and remove every snapshot; used by the plugin disposer. */
  clear() {
    for (const snapshot of this.snapshots.values()) snapshot.release?.()
    this.snapshots.clear()
  }
}
