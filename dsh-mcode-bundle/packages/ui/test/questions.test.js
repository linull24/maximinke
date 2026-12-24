import test from 'node:test'
import assert from 'node:assert/strict'
import {
  abandonPendingQuestions,
  applyQuestionAnswers,
  claimPanelQuestion,
  getQuestion,
  isPanelQuestionRequest,
  listQuestions,
  onQuestionChange,
  registerPanelQuestion,
  removeQuestionByCallId,
  skippedAnswersFor,
} from '../src/questions.js'

function clearQuestions() {
  for (const entry of listQuestions()) {
    const result = abandonPendingQuestions()
    void result
  }
}

test('only generic questions are claimed by the legacy waterfall; approval and plan-review stay native', () => {
  assert.equal(isPanelQuestionRequest({ questions: [{ id: 'q1', question: '选一个方案', options: [{ label: 'A' }, { label: 'B' }] }] }), true)
  assert.equal(isPanelQuestionRequest({ questions: [{ id: 'q1', question: '允许执行?', intent: { kind: 'approval' } }] }), false)
  assert.equal(isPanelQuestionRequest({ questions: [{ id: 'q1', question: '批准计划?', intent: { kind: 'plan-review' }, detail: 'plan' }] }), false)
  assert.equal(isPanelQuestionRequest({ questions: [] }), false)
  assert.equal(isPanelQuestionRequest(null), false)
})

test('async panel question registers immediately and delivers multi-question custom answers later', async () => {
  clearQuestions()
  const changes = []
  const off = onQuestionChange(() => { changes.push(listQuestions().length) })
  try {
    const entry = registerPanelQuestion({
      sessionId: 'session-idle',
      workspace: 'project-a',
      callId: 'call-multi',
      tool: 'ask_user_question',
      delivery: 'native',
      questions: [
        { id: 'q1', question: '选择方案', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q2', question: '还有其他要求吗', options: [{ label: '尽快' }, { label: '稳妥' }], multiSelect: true },
      ],
    })
    assert.equal(entry.kind, 'question')
    assert.equal(entry.delivery, 'native')
    assert.equal(entry.callId, 'call-multi')
    assert.equal(listQuestions().length, 1)

    const empty = await applyQuestionAnswers([{ id: entry.id, answers: [{ id: 'q1', selected: [] }] }], async () => true)
    assert.equal(empty.skipped, 1)
    assert.equal(getQuestion(entry.id) !== undefined, true, 'empty submission stays pending')

    const deliveries = []
    const applied = await applyQuestionAnswers([{
      id: entry.id,
      answers: [
        { id: 'q1', selected: ['A', 'B'] },
        { id: 'q2', selected: ['尽快', '稳妥'], custom: '  补充说明  ' },
      ],
    }], async (target, payload) => {
      deliveries.push({ target, payload })
      return true
    })
    assert.equal(applied.answered, 1)
    assert.equal(applied.delivered, 1)
    assert.equal(applied.undelivered, 0)
    assert.equal(applied.items[0].outcome, 'answered')
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].target.sessionId, 'session-idle')
    assert.equal(deliveries[0].target.callId, 'call-multi')
    assert.deepEqual(deliveries[0].payload.answers, [
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: ['尽快', '稳妥'], custom: '补充说明' },
    ])
    assert.equal(listQuestions().length, 0)
    assert.ok(changes.length > 0)
  } finally {
    off()
  }
})

test('failed late delivery keeps the answered question pending for retry', async () => {
  clearQuestions()
  const entry = registerPanelQuestion({
    sessionId: 'session-closed',
    callId: 'call-retry',
    questions: [{ id: 'q1', question: '选择方案', options: [{ label: 'A' }, { label: 'B' }] }],
  })
  const failed = await applyQuestionAnswers([{ id: entry.id, answers: [{ id: 'q1', selected: ['A'] }] }], async () => false)
  assert.equal(failed.answered, 0)
  assert.equal(failed.undelivered, 1)
  assert.equal(failed.items[0].outcome, 'undelivered')
  assert.equal(getQuestion(entry.id) !== undefined, true, 'undelivered answer stays in the panel')
  const retried = await applyQuestionAnswers([{ id: entry.id, answers: [{ id: 'q1', selected: ['A'] }] }], async () => true)
  assert.equal(retried.delivered, 1)
  assert.equal(getQuestion(entry.id), undefined)
})

test('closing a panel question delivers skipped answers without authorization and clears the entry', async () => {
  clearQuestions()
  const entry = registerPanelQuestion({
    sessionId: 'session-running',
    callId: 'call-close',
    questions: [{ id: 'q1', question: '采用哪种方案', options: [{ label: '继续' }, { label: '停止' }] }],
  })
  const deliveries = []
  const closed = await applyQuestionAnswers([{ id: entry.id, close: true }], async (target, payload) => {
    deliveries.push({ target, payload })
    return true
  })
  assert.equal(closed.closed, 1)
  assert.equal(closed.delivered, 1)
  assert.equal(closed.answered, 0)
  assert.equal(closed.items[0].outcome, 'closed')
  assert.deepEqual(deliveries[0].payload.answers, [{ id: 'q1', selected: [] }])
  assert.equal(deliveries[0].payload.closed, true)
  assert.equal(deliveries[0].payload.answers.some((item) => item.selected.length > 0 || item.custom !== undefined), false)
  assert.equal(listQuestions().length, 0)
})

test('legacy waterfall claim still resolves when answered and aborts cleanly', async () => {
  clearQuestions()
  const controller = new AbortController()
  const claim = claimPanelQuestion({ questions: [{ id: 'q1', question: '采样问句' }], signal: controller.signal }, 'session-legacy')
  controller.abort()
  await assert.rejects(claim.promise, /abort|cancel/i)
  assert.equal(listQuestions().length, 0)

  const claim2 = claimPanelQuestion({ questions: [{ id: 'q1', question: '选哪种', options: [{ label: 'A' }, { label: 'B' }] }] }, 'session-legacy-2')
  const applied = await applyQuestionAnswers([{ id: claim2.id, answers: [{ id: 'q1', selected: ['B'] }] }])
  assert.equal(applied.answered, 1)
  assert.deepEqual(await claim2.promise, { answers: [{ id: 'q1', selected: ['B'] }] })
})

test('settled native projection removes a stale panel question by call id; teardown abandons pending entries', () => {
  clearQuestions()
  const entry = registerPanelQuestion({
    sessionId: 'session-sync',
    callId: 'call-native-settled',
    questions: [{ id: 'q1', question: '选择方案', options: [{ label: 'A' }, { label: 'B' }] }],
  })
  assert.equal(removeQuestionByCallId('call-native-settled'), 1)
  assert.equal(getQuestion(entry.id), undefined)

  const pending = registerPanelQuestion({
    sessionId: 'session-teardown',
    callId: 'call-teardown',
    questions: [{ id: 'q1', question: '待处理', options: [{ label: 'A' }, { label: 'B' }] }],
  })
  const abandoned = abandonPendingQuestions()
  assert.equal(abandoned.abandoned, 1)
  assert.equal(abandoned.entries.length, 1)
  assert.equal(abandoned.entries[0].id, pending.id)
  assert.deepEqual(skippedAnswersFor(pending), [{ id: 'q1', selected: [] }])
  assert.equal(listQuestions().length, 0)
})
