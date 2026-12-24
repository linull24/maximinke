/**
 * 客户端可见的纯 Session 投影（ui）。
 *
 * The UI plugin is a pure consumer: it never writes session events. This
 * projection folds the Step 5B Bunny ledger records already present in the
 * session log into a compact UI read model with a wire view, so the browser
 * can rebuild the full HQ / tabs / badges from history + projection on every
 * refresh or reconnect. Non-bunny events return the exact previous state
 * reference. State is plain JSON and apply is deterministic (no clocks).
 */

import {
  UI_WAIT_KINDS,
  UI_WAIT_DEFAULT_TIMEOUT_MS,
  UI_WAIT_MAX_RECORDS,
  parseWaitCallArgs,
  parseWaitResult,
} from './waits.js'

export const UI_PROJECTION_KEY = 'ui'
export const UI_PROJECTION_VERSION = 1

export const UI_BUNNY_EVENTS = Object.freeze({
  item: ['plugin:bunny/item', 'bunny/item', 'plugin:mcode/bunny-item', 'mcode/bunny-item'],
  space: ['plugin:bunny/space', 'bunny/space', 'plugin:mcode/bunny-space', 'mcode/bunny-space'],
  assignment: ['plugin:bunny/assignment', 'bunny/assignment', 'plugin:mcode/bunny-assignment', 'mcode/bunny-assignment'],
  context: ['plugin:bunny/context', 'bunny/context', 'plugin:mcode/bunny-context', 'mcode/bunny-context'],
  constraints: ['plugin:bunny/constraints', 'bunny/constraints', 'plugin:mcode/bunny-constraints', 'mcode/bunny-constraints'],
  memory: ['plugin:bunny/memory', 'bunny/memory', 'plugin:mcode/bunny-memory', 'mcode/bunny-memory'],
  deliverable: ['plugin:bunny/deliverable', 'bunny/deliverable', 'plugin:mcode/bunny-deliverable', 'mcode/bunny-deliverable'],
  report: ['plugin:bunny/report', 'bunny/report', 'plugin:mcode/bunny-report', 'mcode/bunny-report'],
  reportBatch: ['plugin:bunny/report-batch', 'bunny/report-batch', 'plugin:mcode/bunny-report-batch', 'mcode/bunny-report-batch'],
  notice: ['plugin:bunny/notice', 'bunny/notice', 'plugin:mcode/bunny-notice', 'mcode/bunny-notice'],
  taskAsk: ['plugin:bunny/task-ask', 'bunny/task-ask', 'plugin:mcode/bunny-task-ask', 'mcode/bunny-task-ask'],
  selfCheck: ['plugin:bunny/self-check', 'bunny/self-check', 'plugin:mcode/bunny-self-check', 'mcode/bunny-self-check'],
})

/** Map an event type to its UI domain key, or null for unrelated/ignored events. */
export function uiDomainOfEventType(type) {
  if (typeof type !== 'string') return null
  for (const [domain, names] of Object.entries(UI_BUNNY_EVENTS)) {
    if (names.includes(type)) return domain
  }
  return null
}

export const UI_ASSIGNMENT_STATUSES = Object.freeze([
  'queued', 'running', 'waiting_approval', 'waiting_answer', 'done', 'failed', 'cancelled', 'stopped', 'review', 'blocked',
])
export const UI_NEEDS_YOU_STATUSES = Object.freeze(['waiting_approval', 'waiting_answer', 'blocked'])
export const UI_WAITING_STATUSES = Object.freeze(['queued', 'running', 'review'])
export const UI_TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'cancelled', 'stopped'])
export const UI_DELIVERABLE_ROLES = Object.freeze(['deliverable', 'evidence'])

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObject(value, subject) {
  if (!isObject(value)) throw new TypeError(subject + ' must be an object')
  return value
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function nonNegInt(value, subject, fallback = 0) {
  if (value === undefined || value === null) return fallback
  if (!isNonNegInt(value)) throw new TypeError(subject + ' must be a non-negative safe integer')
  return value
}

function positiveInt(value, subject, fallback = 1) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(subject + ' must be a positive safe integer')
  }
  return value
}

function requireString(value, subject, allowEmpty = false) {
  if (typeof value !== 'string') throw new TypeError(subject + ' must be a string')
  if (!allowEmpty && value.trim() === '') throw new TypeError(subject + ' must be a non-empty string')
  return value
}

function optionalString(value, subject, fallback = '') {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new TypeError(subject + ' must be a string')
  return value
}

function nullableString(value, subject) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new TypeError(subject + ' must be null or a string')
  return value
}

function stringArray(value, subject) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw new TypeError(subject + ' must be a string array')
  }
  return [...value]
}

function boundedExcerpt(value, max = 2000) {
  if (typeof value !== 'string') return ''
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max).join('') + '…[truncated]'
}

function normalizeSpace(value) {
  const p = requireObject(value, 'ui space')
  return {
    version: 1,
    spaceId: requireString(p.spaceId, 'ui space.spaceId'),
    name: optionalString(p.name, 'ui space.name', '') || requireString(p.spaceId, 'ui space.spaceId'),
    workspaceId: optionalString(p.workspaceId, 'ui space.workspaceId', ''),
    workspacePath: optionalString(p.workspacePath, 'ui space.workspacePath', ''),
    revision: positiveInt(p.revision, 'ui space.revision'),
    updatedAt: nonNegInt(p.updatedAt, 'ui space.updatedAt'),
  }
}

function normalizeItem(value) {
  const p = requireObject(value, 'ui item')
  return {
    version: 1,
    itemId: requireString(p.itemId, 'ui item.itemId'),
    title: requireString(p.title, 'ui item.title'),
    status: optionalString(p.status, 'ui item.status', 'open') || 'open',
    spaceId: optionalString(p.spaceId, 'ui item.spaceId', '') || 'default',
    workspaceId: optionalString(p.workspaceId, 'ui item.workspaceId', ''),
    workspacePath: optionalString(p.workspacePath, 'ui item.workspacePath', ''),
    note: optionalString(p.note, 'ui item.note', ''),
    labels: stringArray(p.labels, 'ui item.labels'),
    revision: positiveInt(p.revision, 'ui item.revision'),
    updatedAt: nonNegInt(p.updatedAt, 'ui item.updatedAt'),
  }
}

function normalizeReportBack(value, subject) {
  if (value === undefined || value === null) return { mode: 'coordinator', sessionId: null }
  if (typeof value === 'string') return { mode: value, sessionId: null }
  const src = requireObject(value, subject)
  return {
    mode: optionalString(src.mode, subject + '.mode', 'coordinator') || 'coordinator',
    sessionId: nullableString(src.sessionId, subject + '.sessionId'),
  }
}

function normalizeHelper(value, subject) {
  if (value === undefined || value === null) return null
  const src = requireObject(value, subject)
  if (src.kind !== 'explore' && src.kind !== 'verifier') throw new TypeError(subject + '.kind must be explore or verifier')
  return {
    kind: src.kind,
    readOnly: src.readOnly === true || src.kind === 'explore',
    verificationOnly: src.verificationOnly === true || src.kind === 'verifier',
  }
}

function normalizeAssignment(value) {
  const p = requireObject(value, 'ui assignment')
  const status = requireString(p.status, 'ui assignment.status')
  if (!UI_ASSIGNMENT_STATUSES.includes(status)) {
    throw new TypeError('ui assignment.status must be a known status')
  }
  return {
    version: 1,
    assignmentId: requireString(p.assignmentId, 'ui assignment.assignmentId'),
    itemId: requireString(p.itemId, 'ui assignment.itemId'),
    title: requireString(p.title, 'ui assignment.title'),
    content: optionalString(p.content, 'ui assignment.content', ''),
    userWords: optionalString(p.userWords, 'ui assignment.userWords', ''),
    doneWhen: optionalString(p.doneWhen, 'ui assignment.doneWhen', ''),
    assignedBy: optionalString(p.assignedBy, 'ui assignment.assignedBy', 'bunny') || 'bunny',
    workspaceId: optionalString(p.workspaceId, 'ui assignment.workspaceId', ''),
    workspacePath: optionalString(p.workspacePath, 'ui assignment.workspacePath', ''),
    sessionId: nullableString(p.sessionId, 'ui assignment.sessionId'),
    reportBack: normalizeReportBack(p.reportBack, 'ui assignment.reportBack'),
    helper: normalizeHelper(p.helper, 'ui assignment.helper'),
    status,
    labels: stringArray(p.labels, 'ui assignment.labels'),
    queuedAt: p.queuedAt === undefined || p.queuedAt === null ? null : nonNegInt(p.queuedAt, 'ui assignment.queuedAt'),
    startedAt: p.startedAt === undefined || p.startedAt === null ? null : nonNegInt(p.startedAt, 'ui assignment.startedAt'),
    finishedAt: p.finishedAt === undefined || p.finishedAt === null ? null : nonNegInt(p.finishedAt, 'ui assignment.finishedAt'),
    updatedAt: nonNegInt(p.updatedAt, 'ui assignment.updatedAt'),
    revision: positiveInt(p.revision, 'ui assignment.revision'),
    lastReportId: nullableString(p.lastReportId, 'ui assignment.lastReportId'),
    jobId: nullableString(p.jobId, 'ui assignment.jobId'),
    pendingInput: nullableString(p.pendingInput, 'ui assignment.pendingInput'),
    taskName: nullableString(p.taskName, 'ui assignment.taskName'),
  }
}

function normalizeContext(value) {
  const p = requireObject(value, 'ui context')
  return {
    version: 1,
    itemId: requireString(p.itemId, 'ui context.itemId'),
    markdown: optionalString(p.markdown, 'ui context.markdown', ''),
    revision: positiveInt(p.revision, 'ui context.revision'),
    updatedAt: nonNegInt(p.updatedAt, 'ui context.updatedAt'),
  }
}

function normalizeConstraints(value) {
  const p = requireObject(value, 'ui constraints')
  const entries = stringArray(p.entries, 'ui constraints.entries')
  return {
    version: 1,
    revision: nonNegInt(p.revision, 'ui constraints.revision'),
    entries,
    tokenEstimate: nonNegInt(p.tokenEstimate, 'ui constraints.tokenEstimate'),
    tokenLimit: positiveInt(p.tokenLimit, 'ui constraints.tokenLimit', 500),
    truncated: p.truncated === true,
    updatedAt: nonNegInt(p.updatedAt, 'ui constraints.updatedAt'),
  }
}

function normalizeMemory(value) {
  const p = requireObject(value, 'ui memory')
  return {
    version: 1,
    memoryId: requireString(p.memoryId, 'ui memory.memoryId'),
    text: requireString(p.text, 'ui memory.text'),
    scope: p.scope === 'item' ? 'item' : 'global',
    itemId: nullableString(p.itemId, 'ui memory.itemId'),
    revision: positiveInt(p.revision, 'ui memory.revision'),
    updatedAt: nonNegInt(p.updatedAt, 'ui memory.updatedAt'),
  }
}

function normalizeDeliverable(value) {
  const p = requireObject(value, 'ui deliverable')
  const role = requireString(p.role, 'ui deliverable.role')
  if (!UI_DELIVERABLE_ROLES.includes(role)) {
    throw new TypeError('ui deliverable.role must be deliverable or evidence')
  }
  return {
    version: 1,
    deliverableId: requireString(p.deliverableId, 'ui deliverable.deliverableId'),
    itemId: nullableString(p.itemId, 'ui deliverable.itemId'),
    taskId: nullableString(p.taskId, 'ui deliverable.taskId'),
    title: requireString(p.title, 'ui deliverable.title'),
    role,
    path: nullableString(p.path, 'ui deliverable.path'),
    summary: optionalString(p.summary, 'ui deliverable.summary', ''),
    createdAt: nonNegInt(p.createdAt, 'ui deliverable.createdAt'),
    revision: positiveInt(p.revision, 'ui deliverable.revision'),
  }
}

function normalizeReport(value) {
  const p = requireObject(value, 'ui report')
  return {
    version: 1,
    reportId: requireString(p.reportId, 'ui report.reportId'),
    assignmentId: requireString(p.assignmentId, 'ui report.assignmentId'),
    taskSessionId: requireString(p.taskSessionId, 'ui report.taskSessionId'),
    rootSessionId: requireString(p.rootSessionId, 'ui report.rootSessionId'),
    summary: optionalString(p.summary, 'ui report.summary', ''),
    outputExcerpt: boundedExcerpt(optionalString(p.output, 'ui report.output', '')),
    reportBack: normalizeReportBack(p.reportBack, 'ui report.reportBack'),
    stopReason: optionalString(p.stopReason, 'ui report.stopReason', 'completed') || 'completed',
    at: nonNegInt(p.at, 'ui report.at'),
    delivered: p.delivered === true,
  }
}

function normalizeReportBatch(value) {
  const p = requireObject(value, 'ui reportBatch')
  const reportIds = stringArray(p.reportIds, 'ui reportBatch.reportIds')
  return {
    version: 1,
    batchId: requireString(p.batchId, 'ui reportBatch.batchId'),
    rootSessionId: requireString(p.rootSessionId, 'ui reportBatch.rootSessionId'),
    reportIds,
    reportCount: positiveInt(p.reportCount, 'ui reportBatch.reportCount', Math.max(1, reportIds.length)),
    delivery: requireString(p.delivery, 'ui reportBatch.delivery'),
    at: nonNegInt(p.at, 'ui reportBatch.at'),
  }
}

function normalizeNotice(value) {
  const p = requireObject(value, 'ui notice')
  return {
    version: 1,
    noticeId: requireString(p.noticeId, 'ui notice.noticeId'),
    sessionId: requireString(p.sessionId, 'ui notice.sessionId'),
    text: requireString(p.text, 'ui notice.text'),
    itemId: nullableString(p.itemId, 'ui notice.itemId'),
    taskId: nullableString(p.taskId, 'ui notice.taskId'),
    at: nonNegInt(p.at, 'ui notice.at'),
  }
}

function normalizeTaskAsk(value) {
  const p = requireObject(value, 'ui taskAsk')
  return {
    version: 1,
    askId: requireString(p.askId, 'ui taskAsk.askId'),
    assignmentId: requireString(p.assignmentId, 'ui taskAsk.assignmentId'),
    taskSessionId: requireString(p.taskSessionId, 'ui taskAsk.taskSessionId'),
    rootSessionId: requireString(p.rootSessionId, 'ui taskAsk.rootSessionId'),
    question: requireString(p.question, 'ui taskAsk.question'),
    options: stringArray(p.options, 'ui taskAsk.options'),
    status: optionalString(p.status, 'ui taskAsk.status', 'pending') || 'pending',
    at: nonNegInt(p.at, 'ui taskAsk.at'),
  }
}

function normalizeWaitCall(value) {
  const p = requireObject(value, 'ui waitCall')
  return {
    version: 1,
    callId: requireString(p.callId, 'ui waitCall.callId'),
    kind: optionalString(p.kind, 'ui waitCall.kind', 'unknown') || 'unknown',
    target: optionalString(p.target, 'ui waitCall.target', ''),
    source: optionalString(p.source, 'ui waitCall.source', ''),
    reason: optionalString(p.reason, 'ui waitCall.reason', ''),
    timeoutMs: positiveInt(p.timeoutMs, 'ui waitCall.timeoutMs', UI_WAIT_DEFAULT_TIMEOUT_MS),
    startedAt: nonNegInt(p.startedAt, 'ui waitCall.startedAt'),
    deadlineAt: nonNegInt(p.deadlineAt, 'ui waitCall.deadlineAt'),
    state: p.state === 'settled' ? 'settled' : 'waiting',
    status: nullableString(p.status, 'ui waitCall.status'),
    outcome: nullableString(p.outcome, 'ui waitCall.outcome'),
    detail: boundedExcerpt(optionalString(p.detail, 'ui waitCall.detail', ''), 500),
    errorCode: nullableString(p.errorCode, 'ui waitCall.errorCode'),
    errorName: nullableString(p.errorName, 'ui waitCall.errorName'),
    jobStatus: nullableString(p.jobStatus, 'ui waitCall.jobStatus'),
    messageSource: nullableString(p.messageSource, 'ui waitCall.messageSource'),
    messageSummary: nullableString(p.messageSummary, 'ui waitCall.messageSummary'),
    approvalOutcome: nullableString(p.approvalOutcome, 'ui waitCall.approvalOutcome'),
    questionOutcome: nullableString(p.questionOutcome, 'ui waitCall.questionOutcome'),
    monitorEvent: nullableString(p.monitorEvent, 'ui waitCall.monitorEvent'),
    monitorText: nullableString(p.monitorText, 'ui waitCall.monitorText'),
    endedAt: p.endedAt === undefined || p.endedAt === null ? null : nonNegInt(p.endedAt, 'ui waitCall.endedAt'),
    seq: p.seq === undefined || p.seq === null ? null : nonNegInt(p.seq, 'ui waitCall.seq'),
  }
}

function normalizeSelfCheck(value) {
  const p = requireObject(value, 'ui selfCheck')
  return {
    version: 1,
    selfCheckId: requireString(p.selfCheckId, 'ui selfCheck.selfCheckId'),
    assignmentId: requireString(p.assignmentId, 'ui selfCheck.assignmentId'),
    taskSessionId: requireString(p.taskSessionId, 'ui selfCheck.taskSessionId'),
    rootSessionId: requireString(p.rootSessionId, 'ui selfCheck.rootSessionId'),
    turn: nonNegInt(p.turn, 'ui selfCheck.turn'),
    passed: p.passed === true,
    issues: stringArray(p.issues, 'ui selfCheck.issues'),
    doneWhenPresent: p.doneWhenPresent === true,
    userWordsPresent: p.userWordsPresent === true,
    reportChannel: optionalString(p.reportChannel, 'ui selfCheck.reportChannel', 'coordinator') || 'coordinator',
    reportSubmitted: p.reportSubmitted === true,
    at: nonNegInt(p.at, 'ui selfCheck.at'),
  }
}

export function initUiState(_header, inheritedEventCount = 0) {
  return {
    version: UI_PROJECTION_VERSION,
    revision: 0,
    inheritedEventCount: isNonNegInt(Number(inheritedEventCount)) ? Number(inheritedEventCount) : 0,
    spaces: {},
    spaceOrder: [],
    items: {},
    itemOrder: [],
    assignments: {},
    assignmentOrder: [],
    contexts: {},
    constraints: {
      version: 1,
      revision: 0,
      entries: [],
      tokenEstimate: 0,
      tokenLimit: 500,
      truncated: false,
      updatedAt: 0,
    },
    memories: {},
    memoryOrder: [],
    library: {},
    libraryOrder: [],
    reports: {},
    reportOrder: [],
    reportBatches: {},
    reportBatchOrder: [],
    notices: {},
    noticeOrder: [],
    taskAsks: {},
    taskAskOrder: [],
    selfChecks: {},
    selfCheckOrder: [],
    waitCalls: {},
    waitCallOrder: [],
    invalidRecords: 0,
    lastError: null,
  }
}

function nextOrder(order, id) {
  return order.includes(id) ? order : [...order, id]
}

function mapOfKeys(value, subject) {
  const source = requireObject(value, subject)
  return source
}

function orderOf(value, subject) {
  if (!Array.isArray(value)) throw new TypeError(subject + ' must be an array')
  if (!value.every((entry) => typeof entry === 'string')) throw new TypeError(subject + ' must be a string array')
  return [...value]
}

function normalizeEntityMap(source, label, normalizer, idKey) {
  const raw = mapOfKeys(source, 'ui ' + label)
  const out = {}
  for (const key of Object.keys(raw)) {
    const normalized = normalizer(raw[key])
    if (normalized[idKey] !== key) throw new TypeError('ui ' + label + ' key/id mismatch')
    out[key] = normalized
  }
  return out
}

/** Validate and detach one UI projection state as plain JSON. */
export function normalizeUiState(value) {
  const state = requireObject(value, 'ui state')
  if (state.version !== UI_PROJECTION_VERSION) throw new TypeError('ui state.version must be 1')
  const invalidRecords = nonNegInt(state.invalidRecords, 'ui state.invalidRecords')
  let lastError = null
  if (state.lastError !== undefined && state.lastError !== null) {
    const error = requireObject(state.lastError, 'ui state.lastError')
    lastError = {
      eventType: optionalString(error.eventType, 'ui state.lastError.eventType', ''),
      message: optionalString(error.message, 'ui state.lastError.message', ''),
    }
  }
  const out = {
    version: UI_PROJECTION_VERSION,
    revision: nonNegInt(state.revision, 'ui state.revision'),
    inheritedEventCount: nonNegInt(state.inheritedEventCount, 'ui state.inheritedEventCount'),
    spaces: normalizeEntityMap(state.spaces, 'spaces', normalizeSpace, 'spaceId'),
    items: normalizeEntityMap(state.items, 'items', normalizeItem, 'itemId'),
    assignments: normalizeEntityMap(state.assignments, 'assignments', normalizeAssignment, 'assignmentId'),
    contexts: normalizeEntityMap(state.contexts, 'contexts', normalizeContext, 'itemId'),
    constraints: normalizeConstraints(state.constraints),
    memories: normalizeEntityMap(state.memories, 'memories', normalizeMemory, 'memoryId'),
    library: normalizeEntityMap(state.library, 'library', normalizeDeliverable, 'deliverableId'),
    reports: normalizeEntityMap(state.reports, 'reports', normalizeReport, 'reportId'),
    reportBatches: normalizeEntityMap(state.reportBatches, 'reportBatches', normalizeReportBatch, 'batchId'),
    notices: normalizeEntityMap(state.notices, 'notices', normalizeNotice, 'noticeId'),
    taskAsks: normalizeEntityMap(state.taskAsks, 'taskAsks', normalizeTaskAsk, 'askId'),
    selfChecks: normalizeEntityMap(state.selfChecks, 'selfChecks', normalizeSelfCheck, 'selfCheckId'),
    waitCalls: normalizeEntityMap(state.waitCalls ?? {}, 'waitCalls', normalizeWaitCall, 'callId'),
    invalidRecords,
    lastError,
  }
  out.spaceOrder = orderOf(state.spaceOrder, 'ui state.spaceOrder')
  out.itemOrder = orderOf(state.itemOrder, 'ui state.itemOrder')
  out.assignmentOrder = orderOf(state.assignmentOrder, 'ui state.assignmentOrder')
  out.memoryOrder = orderOf(state.memoryOrder, 'ui state.memoryOrder')
  out.libraryOrder = orderOf(state.libraryOrder, 'ui state.libraryOrder')
  out.reportOrder = orderOf(state.reportOrder, 'ui state.reportOrder')
  out.reportBatchOrder = orderOf(state.reportBatchOrder, 'ui state.reportBatchOrder')
  out.noticeOrder = orderOf(state.noticeOrder, 'ui state.noticeOrder')
  out.taskAskOrder = orderOf(state.taskAskOrder, 'ui state.taskAskOrder')
  out.selfCheckOrder = orderOf(state.selfCheckOrder, 'ui state.selfCheckOrder')
  out.waitCallOrder = orderOf(state.waitCallOrder ?? [], 'ui state.waitCallOrder')
  return out
}

export const uiStateSchema = {
  parse(value) {
    return normalizeUiState(value)
  },
}

function invalidState(state, event, error) {
  return {
    ...state,
    revision: state.revision + 1,
    invalidRecords: state.invalidRecords + 1,
    lastError: {
      eventType: typeof event?.type === 'string' ? event.type : 'unknown',
      message: error instanceof Error ? error.message : String(error),
    },
  }
}

/** Fold one existing wait tool/call event into an active wait record. */
function applyWaitCallEvent(state, event) {
  const data = event?.data
  if (!isObject(data) || data.name !== 'wait') return state
  const callId = typeof data.callId === 'string' ? data.callId : ''
  if (callId === '') return state
  let args
  try {
    args = parseWaitCallArgs(data.arguments)
  } catch {
    return invalidState(state, event, new Error('ui wait call arguments are invalid'))
  }
  const kind = UI_WAIT_KINDS.includes(args.kind) ? args.kind : args.kind
  const startedAt = isNonNegInt(event?.time) ? event.time : 0
  const entry = {
    version: 1,
    callId,
    kind,
    target: args.target,
    source: args.source,
    reason: args.reason,
    timeoutMs: args.timeoutMs,
    startedAt,
    deadlineAt: startedAt + args.timeoutMs,
    state: 'waiting',
    status: null,
    outcome: null,
    detail: '',
    errorCode: null,
    errorName: null,
    jobStatus: null,
    messageSource: null,
    messageSummary: null,
    approvalOutcome: null,
    questionOutcome: null,
    monitorEvent: null,
    monitorText: null,
    endedAt: null,
    seq: isNonNegInt(event?.seq) ? event.seq : null,
  }
  let waitCalls = { ...state.waitCalls, [callId]: entry }
  let waitCallOrder = nextOrder(state.waitCallOrder ?? [], callId)
  if (waitCallOrder.length > UI_WAIT_MAX_RECORDS) {
    const dropped = waitCallOrder.slice(0, waitCallOrder.length - UI_WAIT_MAX_RECORDS)
    waitCallOrder = waitCallOrder.slice(waitCallOrder.length - UI_WAIT_MAX_RECORDS)
    for (const id of dropped) delete waitCalls[id]
  }
  return {
    ...state,
    revision: state.revision + 1,
    waitCalls,
    waitCallOrder,
  }
}

/** Fold one existing wait tool/result event into an explicit settled state. */
function applyWaitResultEvent(state, event) {
  const data = event?.data
  if (!isObject(data) || !isObject(data.message)) return state
  const callId = typeof data.message.toolCallId === 'string' ? data.message.toolCallId : ''
  if (callId === '') return state
  const existing = isObject(state.waitCalls) ? state.waitCalls[callId] : undefined
  if (!isObject(existing)) return state
  const parsed = parseWaitResult(data)
  const settled = {
    ...existing,
    state: 'settled',
    status: parsed.status,
    outcome: parsed.outcome,
    detail: boundedExcerpt(parsed.detail, 500),
    errorCode: parsed.errorCode,
    errorName: parsed.errorName,
    jobStatus: parsed.jobStatus,
    messageSource: parsed.messageSource,
    messageSummary: parsed.messageSummary,
    approvalOutcome: parsed.approvalOutcome,
    questionOutcome: parsed.questionOutcome,
    monitorEvent: parsed.monitorEvent,
    monitorText: parsed.monitorText,
    endedAt: isNonNegInt(event?.time) ? event.time : existing.startedAt,
    seq: isNonNegInt(event?.seq) ? event.seq : existing.seq,
  }
  return {
    ...state,
    revision: state.revision + 1,
    waitCalls: { ...state.waitCalls, [callId]: settled },
  }
}

/** Fold one Session event into the UI read model. Unrelated events return the same reference. */
export function applyUiEvent(state, event) {
  if (event?.type === 'tool/call') return applyWaitCallEvent(state, event)
  if (event?.type === 'tool/result') return applyWaitResultEvent(state, event)
  const domain = uiDomainOfEventType(event?.type)
  if (domain === null) return state
  const data = event?.data
  try {
    switch (domain) {
      case 'item': {
        const p = normalizeItem(data)
        return {
          ...state,
          revision: state.revision + 1,
          items: { ...state.items, [p.itemId]: p },
          itemOrder: nextOrder(state.itemOrder, p.itemId),
        }
      }
      case 'space': {
        const p = normalizeSpace(data)
        return {
          ...state,
          revision: state.revision + 1,
          spaces: { ...state.spaces, [p.spaceId]: p },
          spaceOrder: nextOrder(state.spaceOrder, p.spaceId),
        }
      }
      case 'assignment': {
        const p = normalizeAssignment(data)
        return {
          ...state,
          revision: state.revision + 1,
          assignments: { ...state.assignments, [p.assignmentId]: p },
          assignmentOrder: nextOrder(state.assignmentOrder, p.assignmentId),
        }
      }
      case 'context': {
        const p = normalizeContext(data)
        return {
          ...state,
          revision: state.revision + 1,
          contexts: { ...state.contexts, [p.itemId]: p },
        }
      }
      case 'constraints': {
        const p = normalizeConstraints(data)
        return { ...state, revision: state.revision + 1, constraints: p }
      }
      case 'memory': {
        const p = normalizeMemory(data)
        return {
          ...state,
          revision: state.revision + 1,
          memories: { ...state.memories, [p.memoryId]: p },
          memoryOrder: nextOrder(state.memoryOrder, p.memoryId),
        }
      }
      case 'deliverable': {
        const p = normalizeDeliverable(data)
        return {
          ...state,
          revision: state.revision + 1,
          library: { ...state.library, [p.deliverableId]: p },
          libraryOrder: nextOrder(state.libraryOrder, p.deliverableId),
        }
      }
      case 'report': {
        const p = normalizeReport(data)
        return {
          ...state,
          revision: state.revision + 1,
          reports: { ...state.reports, [p.reportId]: p },
          reportOrder: nextOrder(state.reportOrder, p.reportId),
        }
      }
      case 'reportBatch': {
        const p = normalizeReportBatch(data)
        const reports = { ...state.reports }
        for (const reportId of p.reportIds) {
          if (reports[reportId] !== undefined) reports[reportId] = { ...reports[reportId], delivered: true }
        }
        return {
          ...state,
          revision: state.revision + 1,
          reports,
          reportBatches: { ...state.reportBatches, [p.batchId]: p },
          reportBatchOrder: nextOrder(state.reportBatchOrder, p.batchId),
        }
      }
      case 'notice': {
        const p = normalizeNotice(data)
        return {
          ...state,
          revision: state.revision + 1,
          notices: { ...state.notices, [p.noticeId]: p },
          noticeOrder: nextOrder(state.noticeOrder, p.noticeId),
        }
      }
      case 'taskAsk': {
        const p = normalizeTaskAsk(data)
        return {
          ...state,
          revision: state.revision + 1,
          taskAsks: { ...state.taskAsks, [p.askId]: p },
          taskAskOrder: nextOrder(state.taskAskOrder, p.askId),
        }
      }
      case 'selfCheck': {
        const p = normalizeSelfCheck(data)
        return {
          ...state,
          revision: state.revision + 1,
          selfChecks: { ...state.selfChecks, [p.selfCheckId]: p },
          selfCheckOrder: nextOrder(state.selfCheckOrder, p.selfCheckId),
        }
      }
      default:
        return state
    }
  } catch (error) {
    return invalidState(state, event, error)
  }
}

export function reconstructUiState(events, inheritedEventCount = 0) {
  let state = initUiState({}, inheritedEventCount)
  for (const event of events ?? []) state = applyUiEvent(state, event)
  return state
}

export const createUiProjectionDefinition = () => ({
  key: UI_PROJECTION_KEY,
  stateVersion: UI_PROJECTION_VERSION,
  stateSchema: uiStateSchema,
  init(header, inheritedEventCount) {
    return initUiState(header, inheritedEventCount)
  },
  apply(state, event) {
    return applyUiEvent(state, event)
  },
  wire: {
    viewSchema: uiStateSchema,
    view(state) {
      return state
    },
    summary: true,
  },
})

/** True when a Session has any visible Bunny ledger content (pure wait-only sessions excluded). */
export function hasUiContent(state) {
  if (!isObject(state) || state.version !== UI_PROJECTION_VERSION) return false
  if (state.invalidRecords > 0) return true
  return Array.isArray(state.itemOrder) && state.itemOrder.length > 0
    || Array.isArray(state.spaceOrder) && state.spaceOrder.length > 0
    || Array.isArray(state.assignmentOrder) && state.assignmentOrder.length > 0
    || Array.isArray(state.libraryOrder) && state.libraryOrder.length > 0
    || Array.isArray(state.noticeOrder) && state.noticeOrder.length > 0
    || Array.isArray(state.taskAskOrder) && state.taskAskOrder.length > 0
    || Array.isArray(state.reportOrder) && state.reportOrder.length > 0
    || Array.isArray(state.memoryOrder) && state.memoryOrder.length > 0
    || isObject(state.constraints) && Array.isArray(state.constraints.entries) && state.constraints.entries.length > 0
}

/** True when a Session projection carries any wait record (active or settled). */
export function hasWaitContent(state) {
  if (!isObject(state) || state.version !== UI_PROJECTION_VERSION) return false
  return Array.isArray(state.waitCallOrder) && state.waitCallOrder.length > 0
}

/** Ordered wait records for one ui state (bounded by projection cap). */
export function waitRecordsOf(state) {
  if (!isObject(state)) return []
  const order = Array.isArray(state.waitCallOrder) ? state.waitCallOrder : []
  const map = isObject(state.waitCalls) ? state.waitCalls : {}
  const rows = []
  for (const id of order) {
    const entry = map[id]
    if (isObject(entry)) rows.push(entry)
  }
  return rows
}

/** Bounded wait counts used by the row/header wait badges (needs-you stays separate). */
export function waitCountsOf(state) {
  const rows = waitRecordsOf(state)
  let active = 0
  let settled = 0
  for (const row of rows) {
    if (row.state === 'waiting') active += 1
    else settled += 1
  }
  return { active, settled, total: rows.length }
}

function idsOf(order) {
  return Array.isArray(order) ? order : []
}

/** Queue classification: waiting (Bunny waiting on work) and needs-you are strictly separate. */
export function collectQueues(state) {
  const waiting = []
  const needsYou = []
  const other = []
  for (const id of idsOf(state?.assignmentOrder)) {
    const assignment = state.assignments?.[id]
    if (!assignment) continue
    if (UI_NEEDS_YOU_STATUSES.includes(assignment.status)) needsYou.push(assignment)
    else if (UI_WAITING_STATUSES.includes(assignment.status)) waiting.push(assignment)
    else other.push(assignment)
  }
  const pendingAsks = []
  for (const id of idsOf(state?.taskAskOrder)) {
    const ask = state.taskAsks?.[id]
    if (ask && ask.status === 'pending') pendingAsks.push(ask)
  }
  const needsYouIds = new Set(needsYou.map((assignment) => recommendationKey(assignment)))
  for (const ask of pendingAsks) {
    const assignment = state.assignments?.[ask.assignmentId]
    if (!assignment || !UI_NEEDS_YOU_STATUSES.includes(assignment.status)) {
      needsYouIds.add('ask:' + ask.askId)
    }
  }
  return { waiting, needsYou, other, pendingAsks, needsYouCount: needsYouIds.size }
}

function recommendationKey(assignment) {
  return assignment.assignmentId
}

export function libraryRoleCounts(state) {
  let deliverable = 0
  let evidence = 0
  for (const id of idsOf(state?.libraryOrder)) {
    const entry = state.library?.[id]
    if (!entry) continue
    if (entry.role === 'deliverable') deliverable += 1
    else if (entry.role === 'evidence') evidence += 1
  }
  return { deliverable, evidence, total: deliverable + evidence }
}

/** Aggregate lightweight counts used by the row badge, hover card, and HQ header. */
export function uiCounts(state) {
  if (!isObject(state)) {
    return { spaces: 0, items: 0, tasks: 0, waiting: 0, needsYou: 0, library: 0, deliverables: 0, evidence: 0, invalidRecords: 0 }
  }
  const queues = collectQueues(state)
  const library = libraryRoleCounts(state)
  return {
    spaces: idsOf(state.spaceOrder).length,
    items: idsOf(state.itemOrder).length,
    tasks: idsOf(state.assignmentOrder).length,
    waiting: queues.waiting.length,
    needsYou: queues.needsYouCount,
    library: library.total,
    deliverables: library.deliverable,
    evidence: library.evidence,
    invalidRecords: state.invalidRecords ?? 0,
  }
}

/** Reserved decision-summary adapter: consumes existing ledger fields, extensible for 5C. */
export function decisionSummaryOf(state) {
  if (!isObject(state)) return { constraints: [], notices: [], reports: [], taskAsks: [], selfChecks: [] }
  const constraints = Array.isArray(state.constraints?.entries) ? [...state.constraints.entries] : []
  const notices = idsOf(state.noticeOrder).map((id) => state.notices?.[id]).filter(Boolean)
  const reports = idsOf(state.reportOrder).map((id) => state.reports?.[id]).filter(Boolean)
  const taskAsks = idsOf(state.taskAskOrder).map((id) => state.taskAsks?.[id]).filter((ask) => ask && ask.status === 'pending')
  const selfChecks = idsOf(state.selfCheckOrder).map((id) => state.selfChecks?.[id]).filter(Boolean)
  return { constraints, notices, reports, taskAsks, selfChecks }
}
