/**
 * Session event reading compatible with dsh 0.4: prefer the non-deprecated
 * async readEvents(); fall back to the legacy snapshotEvents() on older hosts
 * and test doubles. Deprecated synchronous reads are never the first choice.
 */

export function canReadSessionEvents(session) {
  return session !== undefined && session !== null
    && (typeof session.readEvents === 'function' || typeof session.snapshotEvents === 'function')
}

export async function readSessionEvents(session) {
  if (session === undefined || session === null) return []
  if (typeof session.readEvents === 'function') {
    const events = await session.readEvents()
    return Array.isArray(events) ? events : []
  }
  if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents()
    return Array.isArray(events) ? events : []
  }
  return []
}
