import test from 'node:test'
import assert from 'node:assert/strict'
import {
  flattenLibraryEntries,
  filterLibraryEntries,
  paginateLibraryEntries,
  resolveLibraryPageOptions,
  LibraryIndexCache,
  LibraryIndexError,
  composeLibraryPage,
} from '../src/library.js'
import { normalizeUiConfig } from '../src/config.js'
import { initUiState, applyUiEvent } from '../src/projection.js'

const itemEvt = (over = {}) => ({ type: 'plugin:bunny/item', data: { version: 1, itemId: 'item-1', title: 'Item One', status: 'open', spaceId: 'space-1', workspaceId: 'ws-1', workspacePath: '/ws', note: '', labels: [], revision: 1, updatedAt: 10, ...over } })
const assignmentEvt = (over = {}) => ({ type: 'plugin:bunny/assignment', data: { version: 1, assignmentId: 'task-1', itemId: 'item-1', title: 'Task One', content: '', userWords: 'u', doneWhen: 'd', assignedBy: 'bunny', workspaceId: 'ws-1', workspacePath: '/ws', sessionId: 'child-1', reportBack: { mode: 'coordinator', sessionId: null }, helper: null, status: 'running', labels: [], queuedAt: null, startedAt: 1, finishedAt: null, updatedAt: 10, revision: 1, lastReportId: null, jobId: null, pendingInput: null, taskName: 'task-name', ...over } })
const delivEvt = (id, title, role, createdAt, over = {}) => ({ type: 'plugin:bunny/deliverable', data: { version: 1, deliverableId: id, itemId: 'item-1', taskId: 'task-1', title, role, path: title + '.txt', summary: title, createdAt, revision: 1, ...over } })

function sampleState(deliverables) {
  let state = initUiState({}, 0)
  state = applyUiEvent(state, itemEvt())
  state = applyUiEvent(state, assignmentEvt())
  for (const [id, title, role, createdAt] of deliverables) state = applyUiEvent(state, delivEvt(id, title, role, createdAt))
  return state
}

test('deliverable entries sort before evidence entries, newest first within role', () => {
  const state = sampleState([
    ['e-old', 'Evidence Old', 'evidence', 50],
    ['d-old', 'Deliverable Old', 'deliverable', 10],
    ['d-new', 'Deliverable New', 'deliverable', 20],
    ['e-new', 'Evidence New', 'evidence', 60],
  ])
  const entries = flattenLibraryEntries([{ sessionId: 'root-1', cwd: '/ws', state }])
  assert.deepEqual(entries.map((entry) => entry.title), ['Deliverable New', 'Deliverable Old', 'Evidence New', 'Evidence Old'])
  assert.equal(entries[0].sourceSessionId, 'root-1')
  assert.equal(entries[0].sourceTaskSessionId, 'child-1')
  assert.equal(entries[0].itemTitle, 'Item One')
  assert.equal(entries[0].taskTitle, 'Task One')
  assert.equal(entries[0].workspacePath, '/ws')
})

test('pagination enforces single-page limit, cursor, and hard 200 cap', () => {
  const entries = Array.from({ length: 205 }, (_, index) => ({ deliverableId: 'd-' + index, role: 'deliverable', createdAt: 1000 - index, title: 'T' + index }))
  const defaults = resolveLibraryPageOptions({})
  assert.equal(defaults.limit, 50)
  assert.equal(defaults.maxLimit, 200)
  const first = paginateLibraryEntries(entries, { limit: 2 })
  assert.equal(first.returned, 2)
  assert.equal(first.total, 205)
  assert.equal(first.hasMore, true)
  assert.equal(first.nextCursor, 2)
  assert.equal(first.page.index, 1)
  assert.equal(first.page.count, 103)
  const second = paginateLibraryEntries(entries, { limit: 2, cursor: first.nextCursor })
  assert.deepEqual(second.entries.map((entry) => entry.deliverableId), ['d-2', 'd-3'])
  const capped = paginateLibraryEntries(entries, { limit: 9999 })
  assert.equal(capped.limit, 200)
  assert.equal(capped.returned, 200)
  assert.equal(capped.hasMore, true)
  assert.equal(capped.nextCursor, 200)
  assert.equal(paginateLibraryEntries([], {}).hasMore, false)
  assert.throws(() => resolveLibraryPageOptions({ limit: 0 }), /positive safe integer/)
  assert.throws(() => resolveLibraryPageOptions({ cursor: -1 }), /non-negative safe integer/)
})

test('role filter keeps proof evidence in a separate slice while deliverable priority is preserved', () => {
  const state = sampleState([
    ['d-1', 'D1', 'deliverable', 10],
    ['e-1', 'E1', 'evidence', 20],
    ['e-2', 'E2', 'evidence', 30],
  ])
  const entries = flattenLibraryEntries([{ sessionId: 'root-1', state }])
  assert.deepEqual(filterLibraryEntries(entries, 'deliverable').map((entry) => entry.title), ['D1'])
  assert.deepEqual(filterLibraryEntries(entries, 'evidence').map((entry) => entry.title), ['E2', 'E1'])
  const page = composeLibraryPage(entries, { cache: { hit: false, sourceCount: 1 } }, { limit: 2 })
  assert.equal(page.ok, true)
  assert.equal(page.counts.deliverable, 1)
  assert.equal(page.counts.evidence, 2)
  assert.equal(page.entries[0].role, 'deliverable')
  assert.equal(page.returned, 2)
  assert.equal(page.limit, 2)
  assert.equal(page.hasMore, true)
})

test('library index cache compares cached vs live and rebuilds on refresh or data change', () => {
  let tick = 1000
  const cache = new LibraryIndexCache({ clock: () => tick++ })
  const stateA = sampleState([
    ['d-1', 'D1', 'deliverable', 10],
    ['e-1', 'E1', 'evidence', 20],
  ])
  const sourcesA = [{ sessionId: 'root-1', cwd: '/ws', state: stateA }]
  const first = cache.build(sourcesA)
  assert.equal(first.entries.length, 2)
  assert.equal(first.cache.hit, false)
  assert.equal(first.cache.compared, false)
  assert.equal(first.cache.rebuiltCount, 1)
  assert.equal(first.cache.cachedCount, 0)
  assert.equal(first.cache.liveCount, 2)

  const second = cache.build(sourcesA)
  assert.equal(second.cache.hit, true)
  assert.equal(second.cache.compared, true)
  assert.equal(second.cache.match, true)
  assert.equal(second.cache.mismatchCount, 0)
  assert.equal(second.cache.cachedCount, 2)
  assert.equal(second.cache.liveCount, 2)
  assert.equal(second.cache.refreshed, false)

  tick += 10
  const refreshed = cache.build(sourcesA, { refresh: true })
  assert.equal(refreshed.cache.refreshed, true)
  assert.equal(refreshed.cache.hit, false)
  assert.equal(refreshed.cache.compared, true)
  assert.equal(refreshed.cache.match, true)
  assert.equal(refreshed.cache.rebuiltCount, 1)

  // Live projection change: cached entries disagree, cache marks mismatch and rebuilds.
  const stateB = sampleState([
    ['d-1', 'D1', 'deliverable', 10],
    ['e-1', 'E1', 'evidence', 20],
    ['d-2', 'D2 New', 'deliverable', 30],
  ])
  const changed = cache.build([{ sessionId: 'root-1', cwd: '/ws', state: stateB }])
  assert.equal(changed.cache.hit, false)
  assert.equal(changed.cache.compared, true)
  assert.equal(changed.cache.match, false)
  assert.equal(changed.cache.mismatchCount, 1)
  assert.equal(changed.cache.cachedCount, 2)
  assert.equal(changed.cache.liveCount, 3)
  assert.deepEqual(changed.entries.map((entry) => entry.title), ['D2 New', 'D1', 'E1'])
  const afterRebuild = cache.build([{ sessionId: 'root-1', cwd: '/ws', state: stateB }])
  assert.equal(afterRebuild.cache.hit, true)
  assert.equal(afterRebuild.cache.match, true)
})

test('malformed source states and missing entries raise LibraryIndexError', () => {
  assert.throws(
    () => flattenLibraryEntries([{ sessionId: 'root-1', state: { version: 1, revision: 1 } }]),
    (error) => error instanceof LibraryIndexError && error.code === 'UI_LIBRARY_INDEX_FAILED',
  )
  const state = sampleState([['d-1', 'D1', 'deliverable', 10]])
  const broken = { ...state, libraryOrder: ['missing-id'] }
  assert.throws(
    () => flattenLibraryEntries([{ sessionId: 'root-1', state: broken }]),
    (error) => error instanceof LibraryIndexError && /missing entry/.test(error.message),
  )
  const cache = new LibraryIndexCache()
  assert.throws(() => cache.build([{ sessionId: 'root-1', state: { bad: true } }]), LibraryIndexError)
})

test('UI config clamps library limits to the hard single-page cap', () => {
  assert.deepEqual(normalizeUiConfig({}), { enabled: true, probeFile: '', projectStateFile: '', questionCriticMode: 'enforce', libraryDefaultLimit: 50, libraryMaxLimit: 200 })
  assert.deepEqual(normalizeUiConfig({ enabled: false, libraryDefaultLimit: 2, libraryMaxLimit: 9999 }), { enabled: false, probeFile: '', projectStateFile: '', questionCriticMode: 'enforce', libraryDefaultLimit: 2, libraryMaxLimit: 200 })
  assert.deepEqual(normalizeUiConfig({ libraryDefaultLimit: 1000, libraryMaxLimit: 300 }), { enabled: true, probeFile: '', projectStateFile: '', questionCriticMode: 'enforce', libraryDefaultLimit: 200, libraryMaxLimit: 200 })
  assert.deepEqual(normalizeUiConfig({ libraryDefaultLimit: 60, libraryMaxLimit: 10 }), { enabled: true, probeFile: '', projectStateFile: '', questionCriticMode: 'enforce', libraryDefaultLimit: 10, libraryMaxLimit: 10 })
  assert.deepEqual(normalizeUiConfig({ libraryDefaultLimit: -5, libraryMaxLimit: 0 }).libraryDefaultLimit, 50)
  assert.equal(normalizeUiConfig({ projectStateFile: '/tmp/u3-projects.json' }).projectStateFile, '/tmp/u3-projects.json')
})
