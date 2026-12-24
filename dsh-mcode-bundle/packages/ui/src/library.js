/**
 * 交付物索引的纯辅助模块，供 Host 同源路由使用。
 *
 * Derives ordered, validated deliverable/evidence entries from the ui
 * projection states of sessions (deliverable priority first, evidence in its
 * own section downstream), enforces the single-page limit with a hard 200 cap,
 * and keeps a per-session index cache that is compared against the live
 * projection on every build (cache-vs-live comparison).
 */

import { normalizeUiState, UI_DELIVERABLE_ROLES } from './projection.js'

export const UI_LIBRARY_DEFAULT_LIMIT = 50
export const UI_LIBRARY_MAX_LIMIT = 200

export class LibraryIndexError extends Error {
  constructor(message, code = 'UI_LIBRARY_INDEX_FAILED', details = undefined) {
    super(message)
    this.name = 'LibraryIndexError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampPositiveInt(value, fallback, max) {
  const cap = Math.max(1, Math.min(UI_LIBRARY_MAX_LIMIT, Number.isSafeInteger(max) ? max : UI_LIBRARY_MAX_LIMIT))
  const base = Number.isSafeInteger(fallback) && fallback > 0 ? fallback : UI_LIBRARY_DEFAULT_LIMIT
  if (value === undefined || value === null) return Math.min(cap, Math.max(1, base))
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('library limit must be a positive safe integer')
  }
  return Math.min(cap, value)
}

/**
 * Clamp page options with an explicit default and the hard 200-row page cap.
 * @param {{ limit?: number, cursor?: number, defaultLimit?: number, maxLimit?: number }} options
 */
export function resolveLibraryPageOptions(options = {}) {
  const maxLimit = Math.max(1, Math.min(UI_LIBRARY_MAX_LIMIT, Number.isSafeInteger(options.maxLimit) ? options.maxLimit : UI_LIBRARY_MAX_LIMIT))
  const defaultLimit = Math.max(1, Math.min(maxLimit, Number.isSafeInteger(options.defaultLimit) && options.defaultLimit > 0 ? options.defaultLimit : UI_LIBRARY_DEFAULT_LIMIT))
  const limit = clampPositiveInt(options.limit, defaultLimit, maxLimit)
  const rawCursor = options.cursor === undefined || options.cursor === null ? 0 : options.cursor
  if (typeof rawCursor !== 'number' || !Number.isSafeInteger(rawCursor) || rawCursor < 0) {
    throw new TypeError('library cursor must be a non-negative safe integer')
  }
  return { limit, cursor: rawCursor, defaultLimit, maxLimit }
}

function entriesFromSource(source, state) {
  const entries = []
  for (const id of state.libraryOrder) {
    const raw = state.library[id]
    if (raw === undefined) throw new LibraryIndexError('source ' + source.sessionId + ' library order references missing entry ' + id)
    if (!UI_DELIVERABLE_ROLES.includes(raw.role)) {
      throw new LibraryIndexError('source ' + source.sessionId + ' deliverable ' + id + ' has an invalid role')
    }
    const assignment = raw.taskId !== null ? state.assignments[raw.taskId] : undefined
    const item = raw.itemId !== null ? state.items[raw.itemId] : undefined
    entries.push({
      ...raw,
      sourceSessionId: source.sessionId,
      sourceRevision: state.revision,
      sourceCwd: typeof source.cwd === 'string' ? source.cwd : '',
      sourceLabel: typeof source.label === 'string' && source.label !== '' ? source.label : (typeof source.cwd === 'string' ? source.cwd : source.sessionId),
      sourceTaskSessionId: assignment?.sessionId ?? null,
      sourceTaskName: assignment?.taskName ?? null,
      itemTitle: item?.title ?? null,
      taskTitle: assignment?.title ?? null,
      workspaceId: assignment?.workspaceId || item?.workspaceId || '',
      workspacePath: assignment?.workspacePath || item?.workspacePath || '',
    })
  }
  return entries
}

/** Validate every source state and flatten its Library entries with source metadata. */
export function flattenLibraryEntries(sources) {
  if (!Array.isArray(sources)) throw new LibraryIndexError('sources must be an array')
  const entries = []
  for (const source of sources) {
    if (!isObject(source) || typeof source.sessionId !== 'string' || source.sessionId === '') {
      throw new LibraryIndexError('library source must carry a sessionId')
    }
    let state
    try {
      state = normalizeUiState(source.state)
    } catch (error) {
      throw new LibraryIndexError('failed to index source session ' + source.sessionId + ': ' + (error instanceof Error ? error.message : String(error)))
    }
    if (state.revision === 0 && state.libraryOrder.length === 0) continue
    entries.push(...entriesFromSource(source, state))
  }
  entries.sort((left, right) => {
    const leftRank = left.role === 'deliverable' ? 0 : 1
    const rightRank = right.role === 'deliverable' ? 0 : 1
    if (leftRank !== rightRank) return leftRank - rightRank
    if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt
    if (left.deliverableId !== right.deliverableId) return left.deliverableId.localeCompare(right.deliverableId)
    return left.sourceSessionId.localeCompare(right.sourceSessionId)
  })
  return entries
}

export function filterLibraryEntries(entries, role) {
  if (role === undefined || role === null || role === '' || role === 'all') return [...entries]
  if (role !== 'deliverable' && role !== 'evidence') {
    throw new TypeError('library role filter must be deliverable, evidence, or all')
  }
  return entries.filter((entry) => entry.role === role)
}

export function paginateLibraryEntries(entries, options = {}) {
  const page = resolveLibraryPageOptions(options)
  const total = entries.length
  const slice = entries.slice(page.cursor, page.cursor + page.limit)
  const nextCursor = page.cursor + slice.length < total ? page.cursor + slice.length : null
  return {
    entries: slice,
    total,
    returned: slice.length,
    limit: page.limit,
    cursor: page.cursor,
    nextCursor,
    hasMore: nextCursor !== null,
    page: {
      index: Math.floor(page.cursor / page.limit) + 1,
      count: Math.max(1, Math.ceil(total / page.limit)),
      limit: page.limit,
      cursor: page.cursor,
      nextCursor,
    },
  }
}

function entryIdentity(entry) {
  return [
    entry.sourceSessionId,
    entry.deliverableId,
    entry.role,
    entry.title,
    entry.path ?? '',
    entry.summary ?? '',
    entry.createdAt,
    entry.itemId ?? '',
    entry.taskId ?? '',
    entry.sourceTaskSessionId ?? '',
    entry.workspacePath ?? '',
  ].join('\u0001')
}

function sameEntries(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  const a = left.map(entryIdentity).sort()
  const b = right.map(entryIdentity).sort()
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

/**
 * Per-session Library tab index cache with cache-vs-live comparison.
 *
 * Every build validates live source projections and compares the previously
 * cached per-source entry set with the freshly computed one. A changed projection
 * revision or entry mismatch rebuilds that source; callers get explicit cache
 * fields (hit/compared/match/cachedCount/liveCount/mismatchCount) for the UI.
 */
export class LibraryIndexCache {
  constructor(options = {}) {
    this.bySource = new Map()
    this.defaultLimit = Number.isSafeInteger(options.defaultLimit) && options.defaultLimit > 0
      ? Math.min(UI_LIBRARY_MAX_LIMIT, options.defaultLimit)
      : UI_LIBRARY_DEFAULT_LIMIT
    this.maxLimit = Math.min(UI_LIBRARY_MAX_LIMIT, Number.isSafeInteger(options.maxLimit) && options.maxLimit > 0 ? options.maxLimit : UI_LIBRARY_MAX_LIMIT)
    if (this.maxLimit < this.defaultLimit) this.maxLimit = this.defaultLimit
    this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
  }

  /** Build the live aggregated entry list while comparing/refreshing the per-source cache. */
  build(sources, options = {}) {
    if (!Array.isArray(sources)) throw new LibraryIndexError('sources must be an array')
    const refresh = options.refresh === true
    const now = this.clock()
    const perSource = []
    let cachedCount = 0
    let liveCount = 0
    let comparedAny = false
    let mismatchCount = 0
    let rebuiltCount = 0
    let hitSources = 0
    const sourceStats = []

    for (const source of sources) {
      if (!isObject(source) || typeof source.sessionId !== 'string' || source.sessionId === '') {
        throw new LibraryIndexError('library source must carry a sessionId')
      }
      let normalized
      try {
        normalized = normalizeUiState(source.state)
      } catch (error) {
        throw new LibraryIndexError('failed to index source session ' + source.sessionId + ': ' + (error instanceof Error ? error.message : String(error)))
      }
      if (normalized.revision === 0 && normalized.libraryOrder.length === 0) continue
      const liveEntries = entriesFromSource(source, normalized)
      const previous = this.bySource.get(source.sessionId)
      const sameRevision = previous !== undefined && previous.revision === normalized.revision
      const previousEntries = previous?.entries ?? []
      const hasPrevious = previous !== undefined
      const matched = hasPrevious && sameRevision && sameEntries(previousEntries, liveEntries)
      if (hasPrevious) {
        comparedAny = true
        cachedCount += previousEntries.length
        if (!matched) mismatchCount += 1
      }
      const rebuild = refresh || !matched
      if (rebuild) {
        this.bySource.set(source.sessionId, {
          revision: normalized.revision,
          builtAt: now,
          entries: liveEntries,
        })
        rebuiltCount += 1
      } else {
        hitSources += 1
      }
      liveCount += liveEntries.length
      perSource.push({ source, state: normalized, entries: liveEntries })
      sourceStats.push({
        sessionId: source.sessionId,
        revision: normalized.revision,
        hit: !rebuild,
        compared: hasPrevious,
        match: hasPrevious ? matched : false,
        rebuilt: rebuild,
        cachedCount: hasPrevious ? previousEntries.length : 0,
        liveCount: liveEntries.length,
        builtAt: this.bySource.get(source.sessionId)?.builtAt ?? now,
      })
    }

    const entries = flattenLibraryEntries(sources)
    const compared = comparedAny
    const match = compared && mismatchCount === 0
    const hit = !refresh && perSource.length > 0 && hitSources === perSource.length && match
    return {
      entries,
      cache: {
        hit,
        refreshed: refresh,
        compared,
        match,
        mismatchCount,
        rebuiltCount,
        cachedCount,
        liveCount,
        sourceCount: perSource.length,
        builtAt: now,
        sources: sourceStats,
      },
    }
  }

  stats() {
    return {
      sources: this.bySource.size,
      cachedEntries: [...this.bySource.values()].reduce((sum, item) => sum + item.entries.length, 0),
      defaultLimit: this.defaultLimit,
      maxLimit: this.maxLimit,
    }
  }
}

/**
 * Compose the complete JSON payload for a Library page request from an already
 * built entry list + cached build info.
 */
export function composeLibraryPage(entries, buildInfo, options = {}) {
  const filtered = filterLibraryEntries(entries, options.role)
  const page = paginateLibraryEntries(filtered, options)
  const allCounts = {
    deliverable: entries.filter((entry) => entry.role === 'deliverable').length,
    evidence: entries.filter((entry) => entry.role === 'evidence').length,
  }
  const filteredCounts = {
    deliverable: filtered.filter((entry) => entry.role === 'deliverable').length,
    evidence: filtered.filter((entry) => entry.role === 'evidence').length,
  }
  return {
    ok: true,
    role: options.role === undefined || options.role === null || options.role === '' ? 'all' : options.role,
    entries: page.entries,
    total: page.total,
    returned: page.returned,
    limit: page.limit,
    cursor: page.cursor,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    page: page.page,
    counts: filteredCounts,
    allCounts,
    cache: buildInfo.cache,
    index: {
      status: 'ready',
      errors: [],
      sourceCount: buildInfo.cache.sourceCount,
    },
  }
}
