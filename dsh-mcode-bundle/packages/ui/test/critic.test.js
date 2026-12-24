import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bunnyQuestionOf,
  comparisonTable,
  critiqueQuestions,
  criticFailureMessage,
  renderAnswerPayload,
  renderPendingNotice,
} from '../src/critic.js'

const goodQuestion = {
  id: 'storage',
  header: '存储方案',
  question: '这个项目的本地缓存采用哪种存储方案？',
  options: [
    { label: 'SQLite 文件', benefits: '查询方便，跨进程共享', drawbacks: '需要维护文件锁', effort: '半天', fit: '高', recommended: true },
    { label: '内存缓存', benefits: '实现简单，启动快', drawbacks: '重启后丢失', effort: '一小时', fit: '中' },
  ],
}

test('valid single key decision passes critic and renders the fixed table', () => {
  const report = critiqueQuestions([goodQuestion])
  assert.equal(report.ready, true)
  assert.equal(report.ok, true)
  assert.equal(report.questions.length, 1)
  assert.deepEqual(report.questions[0].options.map((option) => option.label), ['SQLite 文件', '内存缓存'])
  const table = comparisonTable(report.questions[0].options)
  assert.match(table, /^\| 方案 \| 收益 \| 缺点 \| 工作量 \| 目标契合程度 \|/)
  assert.match(table, /SQLite 文件（推荐）/)
})

test('meta-questions that push the next-step decision back to the user are rejected with actionable guidance', () => {
  const metaVariants = [
    '下一步做什么？',
    '现在项目到了这一步，下一步做什么？',
    '核心功能都完成了，接下来你想让我做什么？',
    '接下来我们做什么？',
    '我们下一步该做什么？',
    '下一步计划是什么？',
    '然后呢？',
    '接下来怎么安排？',
    '你觉得下一步该怎么安排？',
    '接下来你想让我做什么',
    'What should I do next?',
    'What would you like me to do next?',
    'What do you think we should do next?',
    "What's next?",
    'How should we proceed?',
    '接下来我们应该做什么呢？',
    '下一步该做什么呢？',
    '接下来做什么好？',
    '项目到这里了，后面怎么走？',
    "So what's next?",
  ]
  for (const text of metaVariants) {
    const report = critiqueQuestions([{ ...goodQuestion, id: 'meta', question: text }], { mode: 'enforce' })
    assert.equal(report.ready, false, text)
    assert.ok(report.issues.some((entry) => entry.code === 'META_QUESTION' && entry.hard === true), text)
    assert.match(criticFailureMessage(report), /先自己完成分析/)
  }
  const advisory = critiqueQuestions([{ ...goodQuestion, id: 'meta', question: '核心功能都完成了，接下来你想让我做什么？' }], { mode: 'advisory' })
  assert.equal(advisory.ready, false, 'meta questions stay rejected even in advisory degradation')
})

test('concrete key-decision questions mentioning next/next steps are not misclassified as meta-questions', () => {
  const concrete = [
    '这个项目下一步采用哪种缓存策略？',
    '接下来两周先发布哪个版本？',
    '下一步计划采用哪种方案？',
    '你想让我先做缓存还是鉴权？',
    '需要我做什么配置才能通过？',
  ]
  for (const text of concrete) {
    const report = critiqueQuestions([{ ...goodQuestion, id: 'concrete', question: text }])
    assert.equal(report.ready, true, text)
  }
  const english = critiqueQuestions([{
    ...goodQuestion,
    id: 'en',
    question: 'Which caching option should we implement next?',
  }])
  assert.equal(english.ready, true)
  const englishConcrete = critiqueQuestions([{
    ...goodQuestion,
    id: 'en2',
    question: 'How should we handle the cache invalidation?',
  }])
  assert.equal(englishConcrete.ready, true)
  for (const question of [
    'Which deployment option has fewer next steps?',
    'Should we document the next steps?',
  ]) {
    const report = critiqueQuestions([{ ...goodQuestion, id: 'en-concrete', question }])
    assert.equal(report.ready, true, question)
  }
})

test('meta variants remain hard-blocked for tools/pre-execute and user-questions paths', () => {
  const variants = [
    '接下来我们应该做什么呢？',
    '下一步该做什么呢？',
    '接下来做什么好？',
    '项目到这里了，后面怎么走？',
    "So what's next?",
  ]
  for (const question of variants) {
    for (const options of [{ mode: 'enforce' }, { mode: 'advisory' }, { mode: 'advisory', legacyOptions: true }]) {
      const report = critiqueQuestions([{ ...goodQuestion, id: 'meta-path', question }], options)
      assert.equal(report.ready, false, question + ' ' + JSON.stringify(options))
      assert.equal(report.hardBlocked, true, question + ' ' + JSON.stringify(options))
      assert.ok(report.issues.some((entry) => entry.code === 'META_QUESTION' && entry.hard === true), question)
    }
    const bunny = critiqueQuestions([bunnyQuestionOf({ question })], { legacyOptions: true })
    assert.equal(bunny.ready, false, question)
    assert.equal(bunny.hardBlocked, true, question)
  }
})

test('acceptance questions and bare accept/reject pairs are rejected', () => {
  const acceptance = critiqueQuestions([{ ...goodQuestion, question: '是否接受这个方案？' }])
  assert.equal(acceptance.ready, false)
  assert.ok(acceptance.issues.some((entry) => entry.code === 'ACCEPTANCE_QUESTION'))
  const bare = critiqueQuestions([{
    id: 'bare',
    question: '这个改动要怎么做？',
    options: [
      { label: '接受', benefits: '快', drawbacks: '风险' },
      { label: '拒绝', benefits: '稳', drawbacks: '慢' },
    ],
  }])
  assert.equal(bare.ready, false)
  assert.ok(bare.issues.some((entry) => entry.code === 'BARE_ACCEPT_OPTIONS'))
})

test('critic enforces one key decision per call, 2-4 options and table fields; advisory degrades soft checks only', () => {
  const two = critiqueQuestions([goodQuestion, { ...goodQuestion, id: 'second', question: '另一个正交方案怎么选？' }])
  assert.equal(two.ready, false)
  assert.ok(two.issues.some((entry) => entry.code === 'TOO_MANY_QUESTIONS'))
  const degradedTwo = critiqueQuestions([goodQuestion, { ...goodQuestion, id: 'second', question: '另一个正交方案怎么选？' }], { mode: 'advisory' })
  assert.equal(degradedTwo.ready, true)
  assert.ok(degradedTwo.warnings.length > 0)

  const missingFields = critiqueQuestions([{
    id: 'plain',
    question: '采用哪种部署方式？',
    options: [{ label: '容器' }, { label: '裸机' }],
  }])
  assert.equal(missingFields.ready, false)
  assert.ok(missingFields.issues.some((entry) => entry.code === 'TABLE_FIELDS_MISSING'))
  const degradedFields = critiqueQuestions([{
    id: 'plain',
    question: '采用哪种部署方式？',
    options: [{ label: '容器' }, { label: '裸机' }],
  }], { mode: 'advisory' })
  assert.equal(degradedFields.ready, true)
  assert.match(degradedFields.warnings.join(' '), /benefits/)

  const many = critiqueQuestions([{ ...goodQuestion, options: [1, 2, 3, 4, 5].map((n) => ({ label: '方案' + n, benefits: 'a', drawbacks: 'b' })) }])
  assert.equal(many.ready, false)
  assert.ok(many.issues.some((entry) => entry.code === 'OPTION_COUNT'))

  const marked = critiqueQuestions([{ ...goodQuestion, options: [
    { ...goodQuestion.options[0], label: 'SQLite 文件（推荐）' },
    goodQuestion.options[1],
  ] }])
  assert.equal(marked.ready, false)
  assert.ok(marked.issues.some((entry) => entry.code === 'RECOMMENDATION_MARKER_IN_LABEL'))

  const other = critiqueQuestions([{ ...goodQuestion, options: [
    goodQuestion.options[0],
    { label: '其他', benefits: '未知', drawbacks: '未知' },
  ] }])
  assert.equal(other.ready, false)
  assert.ok(other.issues.some((entry) => entry.code === 'OTHER_OPTION_FORBIDDEN'))

  const compound = critiqueQuestions([{ ...goodQuestion, question: '要选存储方案吗？顺便问下部署怎么做？' }])
  assert.equal(compound.ready, false)
  assert.ok(compound.issues.some((entry) => entry.code === 'COMPOUND_QUESTION'))

  const markdown = critiqueQuestions([{ ...goodQuestion, question: '<b>存储方案</b>' }])
  assert.equal(markdown.ready, false)
  assert.ok(markdown.issues.some((entry) => entry.code === 'NON_PLAIN_TEXT'))
})

test('bunny ask path applies hard gates and degrades missing table fields for legacy label-only options', () => {
  const question = bunnyQuestionOf({ question: '接下来你想让我做什么', options: ['继续', '停止'] })
  const meta = critiqueQuestions([question], { legacyOptions: true })
  assert.equal(meta.ready, false)
  assert.ok(meta.issues.some((entry) => entry.code === 'META_QUESTION'))
  const valid = bunnyQuestionOf({ question: '用哪种配色？', options: ['浅色', '深色'] })
  const report = critiqueQuestions([valid], { legacyOptions: true })
  assert.equal(report.ready, true)
  assert.equal(report.questions[0].options.length, 2)
})

test('pending notice encourages parallel work and answer payload is structured', () => {
  const report = critiqueQuestions([goodQuestion])
  const entry = {
    id: 'ask_test',
    tool: 'ask_user_question',
    callId: 'call-1',
    questions: report.questions,
  }
  const notice = renderPendingNotice(entry)
  assert.match(notice, /立即返回/)
  assert.match(notice, /继续并行推进不依赖该答案的工作/)
  assert.match(notice, /不要原地停等或反复提问/)
  assert.match(notice, /方案 \| 收益 \| 缺点 \| 工作量 \| 目标契合程度/)
  const payload = JSON.parse(renderAnswerPayload(entry, [{ id: 'storage', selected: ['SQLite 文件'] }]))
  assert.equal(payload.kind, 'answer_to_pending_question')
  assert.equal(payload.callId, 'call-1')
  assert.deepEqual(payload.answers, [{ id: 'storage', selected: ['SQLite 文件'] }])
})
