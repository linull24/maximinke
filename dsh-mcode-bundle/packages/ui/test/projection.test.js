import test from 'node:test'
import assert from 'node:assert/strict'
import {
  UI_PROJECTION_KEY,
  UI_BUNNY_EVENTS,
  createUiProjectionDefinition,
  initUiState,
  applyUiEvent,
  reconstructUiState,
  normalizeUiState,
  hasUiContent,
  collectQueues,
  uiCounts,
  libraryRoleCounts,
  decisionSummaryOf,
  uiDomainOfEventType,
} from '../src/projection.js'

const itemEvent = (over = {}) => ({
  type: 'plugin:bunny/item',
  data: {
    version: 1, itemId: 'item-1', title: 'Item One', status: 'open', spaceId: 'space-1',
    workspaceId: 'ws-1', workspacePath: '/tmp/ws', note: '', labels: ['a'], revision: 1, updatedAt: 100, ...over,
  },
})
const spaceEvent = (over = {}) => ({
  type: 'plugin:bunny/space',
  data: { version: 1, spaceId: 'space-1', name: 'Space One', workspaceId: 'ws-1', workspacePath: '/tmp/ws', revision: 1, updatedAt: 100, ...over },
})
const assignmentEvent = (over = {}) => ({
  type: 'bunny/assignment',
  data: {
    version: 1, assignmentId: 'task-1', itemId: 'item-1', title: 'Task One', content: '', userWords: 'words', doneWhen: 'done',
    assignedBy: 'bunny', workspaceId: 'ws-1', workspacePath: '/tmp/ws', sessionId: 'child-1', reportBack: { mode: 'coordinator', sessionId: null },
    helper: null, status: 'running', labels: [], queuedAt: null, startedAt: 10, finishedAt: null, updatedAt: 100, revision: 1,
    lastReportId: null, jobId: 'job-1', pendingInput: null, taskName: 'task-name', ...over,
  },
})
const contextEvent = (over = {}) => ({
  type: 'bunny/context',
  data: { version: 1, itemId: 'item-1', markdown: '# Brief\nhello', revision: 1, updatedAt: 100, ...over },
})
const constraintsEvent = (over = {}) => ({
  type: 'plugin:bunny/constraints',
  data: { version: 1, revision: 1, entries: ['keep deterministic'], tokenEstimate: 4, tokenLimit: 500, truncated: false, updatedAt: 100, ...over },
})
const deliverableEvent = (over = {}) => ({
  type: 'plugin:bunny/deliverable',
  data: { version: 1, deliverableId: 'd-1', itemId: 'item-1', taskId: 'task-1', title: 'Report', role: 'deliverable', path: 'report.md', summary: 'report', createdAt: 100, revision: 1, ...over },
})
const reportEvent = (over = {}) => ({
  type: 'bunny/report',
  data: {
    version: 1, reportId: 'r-1', assignmentId: 'task-1', taskSessionId: 'child-1', rootSessionId: 'root-1', summary: 'done', output: 'output',
    reportBack: { mode: 'coordinator', sessionId: null }, stopReason: 'completed', at: 100, delivered: false, ...over,
  },
})
const reportBatchEvent = (over = {}) => ({
  type: 'bunny/report-batch',
  data: { version: 1, batchId: 'b-1', rootSessionId: 'root-1', reportIds: ['r-1'], reportCount: 1, delivery: 'followup', at: 110, ...over },
})
const noticeEvent = (over = {}) => ({
  type: 'bunny/notice',
  data: { version: 1, noticeId: 'n-1', sessionId: 'root-1', text: 'notice text', itemId: 'item-1', taskId: null, at: 100, ...over },
})
const askEvent = (over = {}) => ({
  type: 'bunny/task-ask',
  data: { version: 1, askId: 'ask-1', assignmentId: 'task-1', taskSessionId: 'child-1', rootSessionId: 'root-1', question: 'Q?', options: ['a'], status: 'pending', at: 100, ...over },
})
const selfCheckEvent = (over = {}) => ({
  type: 'plugin:bunny/self-check',
  data: {
    version: 1, selfCheckId: 'sc-1', assignmentId: 'task-1', taskSessionId: 'child-1', rootSessionId: 'root-1', turn: 1,
    passed: true, issues: [], doneWhenPresent: true, userWordsPresent: true, reportChannel: 'coordinator', reportSubmitted: true, at: 100, ...over,
  },
})
const memoryEvent = (over = {}) => ({
  type: 'bunny/memory',
  data: { version: 1, memoryId: 'm-1', text: 'remember this', scope: 'global', itemId: null, revision: 1, updatedAt: 100, ...over },
})

test('projection definition exposes the client-visible ui wire key', () => {
  const def = createUiProjectionDefinition()
  assert.equal(def.key, UI_PROJECTION_KEY)
  assert.equal(def.stateVersion, 1)
  assert.equal(def.wire.summary, true)
  assert.equal(uiDomainOfEventType('plugin:bunny/item'), 'item')
  assert.equal(uiDomainOfEventType('bunny/item'), 'item')
  assert.equal(uiDomainOfEventType('plugin:mcode/bunny-item'), 'item')
  assert.equal(uiDomainOfEventType('mcode/bunny-item'), 'item')
  assert.equal(uiDomainOfEventType('bunny/task-report'), null)
  assert.equal(uiDomainOfEventType('user/message'), null)
})

test('unrelated events return the exact previous state reference and ignored task-report stays identical', () => {
  const state = initUiState({}, 0)
  assert.equal(applyUiEvent(state, { type: 'user/message', data: {} }), state)
  assert.equal(applyUiEvent(state, { type: 'plugin:bunny/state-marker', data: {} }), state)
  const taskReport = { type: 'plugin:bunny/task-report', data: { version: 1, reportId: 'r', assignmentId: 't', rootSessionId: 'root', summary: 'x', at: 1 } }
  assert.equal(applyUiEvent(state, taskReport), state)
})

test('folds all Bunny domains into a plain JSON UI read model', () => {
  const events = [
    spaceEvent(),
    itemEvent(),
    contextEvent(),
    constraintsEvent(),
    assignmentEvent({ status: 'running' }),
    memoryEvent(),
    deliverableEvent(),
    deliverableEvent({ deliverableId: 'd-2', title: 'Evidence', role: 'evidence', path: 'evidence.txt', createdAt: 120 }),
    reportEvent(),
    reportBatchEvent(),
    noticeEvent(),
    askEvent(),
    selfCheckEvent(),
  ]
  const state = reconstructUiState(events, 2)
  assert.equal(state.version, 1)
  assert.equal(state.inheritedEventCount, 2)
  assert.equal(state.revision, events.length)
  assert.equal(state.items['item-1'].title, 'Item One')
  assert.equal(state.contexts['item-1'].markdown, '# Brief\nhello')
  assert.deepEqual(state.constraints.entries, ['keep deterministic'])
  assert.equal(state.assignments['task-1'].sessionId, 'child-1')
  assert.equal(state.library['d-2'].role, 'evidence')
  assert.equal(state.reports['r-1'].delivered, true)
  assert.equal(state.memories['m-1'].text, 'remember this')
  assert.equal(state.taskAsks['ask-1'].status, 'pending')
  assert.equal(state.selfChecks['sc-1'].passed, true)
  assert.equal(state.invalidRecords, 0)
  assert.equal(hasUiContent(state), true)
  assert.equal(hasUiContent(initUiState({}, 0)), false)
  const counts = uiCounts(state)
  assert.deepEqual(counts, { spaces: 1, items: 1, tasks: 1, waiting: 1, needsYou: 1, library: 2, deliverables: 1, evidence: 1, invalidRecords: 0 })
  assert.deepEqual(libraryRoleCounts(state), { deliverable: 1, evidence: 1, total: 2 })
  const decision = decisionSummaryOf(state)
  assert.deepEqual(decision.constraints, ['keep deterministic'])
  assert.equal(decision.notices.length, 1)
  assert.equal(decision.reports.length, 1)
  assert.equal(decision.taskAsks.length, 1)
  assert.equal(decision.selfChecks.length, 1)
  // Plain JSON round-trip and parser detach.
  const parsed = normalizeUiState(JSON.parse(JSON.stringify(state)))
  assert.deepEqual(parsed, normalizeUiState(state))
  assert.notEqual(parsed, state)
})

test('waiting and needs-you queues stay strictly separate', () => {
  let state = initUiState({}, 0)
  state = applyUiEvent(state, spaceEvent())
  state = applyUiEvent(state, itemEvent())
  state = applyUiEvent(state, assignmentEvent({ assignmentId: 'waiting-task', status: 'running' }))
  state = applyUiEvent(state, assignmentEvent({ assignmentId: 'queued-task', status: 'queued', sessionId: null }))
  state = applyUiEvent(state, assignmentEvent({ assignmentId: 'needs-task', status: 'waiting_answer' }))
  state = applyUiEvent(state, assignmentEvent({ assignmentId: 'approval-task', status: 'waiting_approval' }))
  state = applyUiEvent(state, assignmentEvent({ assignmentId: 'done-task', status: 'done' }))
  const queues = collectQueues(state)
  assert.deepEqual(queues.waiting.map((a) => a.assignmentId), ['waiting-task', 'queued-task'])
  assert.deepEqual(queues.needsYou.map((a) => a.assignmentId), ['needs-task', 'approval-task'])
  assert.deepEqual(queues.other.map((a) => a.assignmentId), ['done-task'])
  assert.equal(queues.needsYouCount, 2)
  assert.equal(queues.waiting.some((a) => queues.needsYou.includes(a)), false)
  // A pending ask for a task already waiting_answer does not double-count the queue.
  state = applyUiEvent(state, askEvent({ assignmentId: 'needs-task' }))
  assert.equal(collectQueues(state).needsYouCount, 2)
  // An orphan pending ask becomes its own needs-you entry.
  state = applyUiEvent(state, askEvent({ askId: 'ask-orphan', assignmentId: 'done-task' }))
  assert.equal(collectQueues(state).needsYouCount, 3)
})

test('logical event aliases fold identically to durable plugin records', () => {
  const viaRecord = applyUiEvent(initUiState({}, 0), itemEvent())
  const viaAlias = applyUiEvent(initUiState({}, 0), { type: UI_BUNNY_EVENTS.item[1], data: itemEvent().data })
  assert.deepEqual(viaAlias, viaRecord)
})

test('invalid payloads are recorded deterministically without throwing or writing events', () => {
  let state = initUiState({}, 0)
  state = applyUiEvent(state, { type: 'plugin:bunny/deliverable', data: { version: 1, deliverableId: 'bad', title: 'Bad', role: 'other' } })
  assert.equal(state.revision, 1)
  assert.equal(state.invalidRecords, 1)
  assert.match(state.lastError.message, /role must be deliverable or evidence/)
  assert.equal(normalizeUiState(state).invalidRecords, 1)
  assert.equal(hasUiContent(state), true)
})

test('normalizeUiState rejects malformed persisted states', () => {
  const state = initUiState({}, 0)
  assert.throws(() => normalizeUiState({ ...state, version: 2 }), /version must be 1/)
  assert.throws(() => normalizeUiState({ ...state, items: { x: { version: 1, itemId: 'y', title: 'T' } } }), /key.id mismatch|must be a string/)
})
