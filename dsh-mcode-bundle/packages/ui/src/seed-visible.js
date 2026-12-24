/**
 * Report or make a project Bunny session visible without mutating session v4
 * turn history. A synthesized placeholder turn/start would occupy turn 1 and
 * collide with the core's first real user turn, corrupting history loading.
 */
export async function seedVisibleResult(sessionId, sessions) {
  if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') {
    return { seeded: false, live: false, reason: 'sessions service unavailable' }
  }
  const session = sessions.get(sessionId)
  if (session === undefined || session === null) return { seeded: false, live: false, deferred: true }
  let events = null
  // dsh 0.4 prefers the non-deprecated async readEvents(); the legacy synchronous snapshot stays as a fallback for older hosts and test doubles.
  if (typeof session.readEvents === 'function') {
    try {
      events = await session.readEvents()
    } catch {
      events = null
    }
  }
  if (events === null && typeof session.snapshotEvents === 'function') {
    try {
      events = session.snapshotEvents()
    } catch {
      events = null
    }
  }
  if (events !== null) {
    return { seeded: false, live: true, blank: !(events ?? []).some((event) => event?.type === 'turn/start') }
  }
  return { seeded: false, live: true, blank: true }
}
