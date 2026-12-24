import test from 'node:test'
import assert from 'node:assert/strict'
import {
  initUiState,
  applyUiEvent,
  reconstructUiState,
  normalizeUiState,
  waitRecordsOf,
  waitCountsOf,
  hasUiContent,
  hasWaitContent,
} from '../src/projection.js'
import {
  parseWaitCallArgs,
  waitOutcomeBucket,
  waitOutcomeLabel,
  describeActiveWait,
  describeSettledWait,
  taskWaitType,
  taskWaitMeta,
  isWaitingTask,
  groupWaitsByKind,
  summarizeWaitReadModel,
  waitBadgeInfo,
  waitKindLabel,
} from '../src/waits.js'

const waitCallEvent = (args, over = {}) => ({
  type: 'tool/call', seq: 1, time: 1000,
  data: { turn: 1, step: 1, callId: 'call-1', name: 'wait', arguments: JSON.stringify(args), ...over },
})
const waitResultEvent = (callId, result, over = {}) => ({
  type: 'tool/result', seq: 2, time: 2500,
  data: { turn: 1, step: 1, message: { toolCallId: callId, content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] }, ...over },
})

test('ui folds wait tool/call + tool/result into deterministic wait state', () => {
  let state = initUiState({}, 0)
  state = applyUiEvent(state, waitCallEvent({ kind: 'job', target: 'job-1', timeout_ms: 1500, reason: '等待后台任务结束' }))
  assert.equal(state.revision, 1)
  const active = waitRecordsOf(state)[0]
  assert.equal(active.kind, 'job')
  assert.equal(hasUiContent(state), false)
  assert.equal(hasWaitContent(state), true)
  assert.deepEqual(waitCountsOf(state), { active: 1, settled: 0, total: 1 })
  const activeText = describeActiveWait(active, (ts) => 'T' + String(ts))
  assert.match(activeText, /等待中：后台任务结束/)
  assert.match(activeText, /原因：等待后台任务结束/)
  state = applyUiEvent(state, waitResultEvent('call-1', { status: 'timeout', target: 'job-1', detail: 'timeout' }))
  const settled = waitRecordsOf(state)[0]
  assert.equal(waitOutcomeBucket(settled), 'timeout')
  assert.equal(waitOutcomeLabel(settled), '已超时')
  assert.match(describeSettledWait(settled), /已超时/)
  assert.match(describeSettledWait(settled), /对象：job-1/)
  const events = [
    waitCallEvent({ kind: 'inbox', target: 'msg', timeout_ms: 2000, reason: '等待任务消息' }, { callId: 'call-2' }),
    waitResultEvent('call-2', { status: 'inbox', message_source: 'fixture-test', message_summary: 'hello', detail: 'arrival' }, { time: 3100 }),
  ]
  const replayed = reconstructUiState(events, 2)
  assert.equal(waitRecordsOf(replayed)[0].status, 'inbox')
  assert.deepEqual(normalizeUiState(JSON.parse(JSON.stringify(replayed))), normalizeUiState(replayed))
})

test('settled wait outcomes cover timeout, interruption, Stop abort, unload cancel and rejection', () => {
  const cases = [
    ['interrupted', { status: 'interrupted', reason: 'user-steered' }, 'interrupted', '已中断（你已介入）'],
    ['error-abort', { error: { code: 'WAIT_ABORTED', name: 'HarnessError', reason: 'caller aborted' }, message: { toolCallId: 'call-1', content: [{ type: 'text', text: '' }] } }, 'rejected', '已中止'],
    ['error-cancel', { error: { code: 'WAIT_CANCELLED', message: { toolCallId: 'call-1', content: [] } } }, 'cancelled', '已取消'],
    ['error-self', { error: { code: 'WAIT_SELF', message: { toolCallId: 'call-1', content: [] } } }, 'rejected', '已拒绝：不能等待自己'],
    ['error-cycle', { error: { code: 'WAIT_CYCLE', message: { toolCallId: 'call-1', content: [] } } }, 'rejected', '已拒绝：等待关系成环会造成死锁'],
  ]
  for (const [name, result, expectedBucket, expectedLabel] of cases) {
    let state = initUiState({}, 0)
    state = applyUiEvent(state, waitCallEvent({ kind: 'agent-idle', target: 'target-1', timeout_ms: 5000, reason: 'R' }))
    const resultEvent = result.error !== undefined
      ? { type: 'tool/result', seq: 2, time: 2000, data: { turn: 1, step: 1, message: { toolCallId: 'call-1', isError: true, content: [] }, error: result.error } }
      : waitResultEvent('call-1', result)
    state = applyUiEvent(state, resultEvent)
    const entry = waitRecordsOf(state)[0]
    assert.equal(waitOutcomeBucket(entry), expectedBucket, name)
    assert.equal(waitOutcomeLabel(entry), expectedLabel, name)
  }
})

test('wait call argument normalization defaults and bounds request metadata', () => {
  assert.deepEqual(parseWaitCallArgs('{"kind":"agent-idle","target":"child","timeout_ms":60000,"reason":"等待任务会话空闲"}'), {
    kind: 'agent-idle', target: 'child', source: '', reason: '等待任务会话空闲', timeoutMs: 60000,
  })
  assert.equal(parseWaitCallArgs('not-json').timeoutMs, 300000)
})

test('task wait type groups by inbox/job/agent-idle/queue and never includes needs-you statuses', () => {
  const base = { assignmentId: 't1', title: 'T1', status: 'running', sessionId: 'child', jobId: 'job-1', pendingInput: null }
  assert.equal(taskWaitType({ ...base, pendingInput: 'queued input' }), 'inbox')
  assert.equal(taskWaitType({ ...base, pendingInput: null }), 'job')
  assert.equal(taskWaitType({ ...base, jobId: null, pendingInput: null }), 'agent-idle')
  assert.equal(taskWaitType({ ...base, jobId: null, sessionId: null, status: 'queued' }), 'queue')
  assert.equal(taskWaitType({ ...base, status: 'waiting_answer' }), null)
  assert.equal(isWaitingTask({ ...base, status: 'waiting_answer' }), false)
  const meta = taskWaitMeta({ ...base, status: 'running', jobId: 'job-9' })
  assert.equal(meta.type, 'job')
  assert.equal(meta.target, 'job-9')
})

test('summarizeWaitReadModel groups active waits and keeps monitors separate', () => {
  let state = initUiState({}, 0)
  state = applyUiEvent(state, waitCallEvent({ kind: 'agent-idle', target: 'child-1', timeout_ms: 60000, reason: '等待任务会话空闲' }, { callId: 'c-ai' }))
  state = applyUiEvent(state, waitCallEvent({ kind: 'job', target: 'job-2', timeout_ms: 1200, reason: '等待后台任务结束' }, { callId: 'c-job', time: 1100 }))
  const active = waitRecordsOf(state).map((entry) => ({ ...entry, sourceSessionId: 'root', sourceTitle: 'Root' }))
  const monitors = [{ monitorId: 'job-m', jobId: 'job-m', ownerSessionId: 'root', label: '后台任务', sourceType: 'command', status: 'running', ttlMs: 60000, startedAt: 1000, expiresAt: 61000 }]
  const model = summarizeWaitReadModel(active, monitors)
  assert.equal(model.counts.activeWaitCalls, 2)
  assert.equal(model.counts.monitors, 1)
  assert.deepEqual(model.groups.map((group) => group.kind), ['agent-idle', 'job', 'monitor-job'])
  assert.equal(waitKindLabel('agent-idle'), '任务会话空闲')
  const groups = groupWaitsByKind([{ kind: 'job' }, { kind: 'inbox' }, { kind: 'job' }])
  assert.deepEqual(groups.map((group) => group.kind), ['job', 'inbox'])
})

test('wait badge count includes active wait calls and waiting tasks, never needs-you items', () => {
  let state = initUiState({}, 0)
  state = applyUiEvent(state, waitCallEvent({ kind: 'inbox', target: 'U4', timeout_ms: 1000, reason: 'R' }))
  const info = waitBadgeInfo(state, 1)
  assert.equal(info.activeWaitCalls, 1)
  assert.equal(info.pendingNotifications, 0)
  assert.equal(info.totalWait, 2)
  assert.equal(waitBadgeInfo(initUiState({}, 0), 0).totalWait, 0)
})