/**
 * Pre-submission critic for ask_user_question / bunny_ask_user.
 *
 * Aligns the forced-table dsh-ask-one contract with upstream's ask_user
 * principles: one key decision per call, plain user-facing language, 2-4
 * mutually comparable options with benefits/drawbacks/effort/fit, no
 * acceptance questions, no meta-questions that push the agent's own next-step
 * decision back to the user, and no piles of orthogonal proposals.
 *
 * The critic is deterministic: no network, no model call, no timers.
 */

export const QUESTION_CRITIC_MODES = Object.freeze(['enforce', 'advisory'])

export const QUESTION_CRITIC_ISSUE_CODES = Object.freeze({
  SHAPE: 'QUESTION_SHAPE_INVALID',
  DUPLICATE_ID: 'DUPLICATE_QUESTION_ID',
  META_QUESTION: 'META_QUESTION',
  ACCEPTANCE_QUESTION: 'ACCEPTANCE_QUESTION',
  TOO_MANY_QUESTIONS: 'TOO_MANY_QUESTIONS',
  OPTIONS_REQUIRED: 'OPTIONS_REQUIRED',
  OPTION_COUNT: 'OPTION_COUNT',
  DUPLICATE_LABEL: 'DUPLICATE_OPTION_LABEL',
  BARE_ACCEPT: 'BARE_ACCEPT_OPTIONS',
  TABLE_FIELDS: 'TABLE_FIELDS_MISSING',
  MULTIPLE_RECOMMENDED: 'MULTIPLE_RECOMMENDED',
  RECOMMENDATION_MARKER: 'RECOMMENDATION_MARKER_IN_LABEL',
  OTHER_OPTION: 'OTHER_OPTION_FORBIDDEN',
  PLAIN_TEXT: 'NON_PLAIN_TEXT',
  COMPOUND_QUESTION: 'COMPOUND_QUESTION',
})

/** Old dsh-ask-one acceptance-question refusal. */
const ACCEPTANCE = /^(是否|要不要|能否|可否|可以吗|愿不愿|should\s+i|shall\s+i|do\s+you\s+want|would\s+you\s+like|are\s+you\s+ok|is\s+that\s+ok)/i

/** Old dsh-ask-one bare accept/reject option pair refusal. */
const BARE_ACCEPT = /^(接受|拒绝|同意|不同意|取消|确认|可以|不可以|ok|yes|no|好|不好|行|不行)$/i

/** Questions that delegate the agent's own next-step decision to the user. */
const META_QUESTIONS = [
  // Chinese: generic next-step ask, with leading context allowed and tone tails (呢/好/比较好).
  /(下一步|接下来|然后|现在|之后|后面|后续)\s*(你|我|我们|咱们)?\s*(该|应该|要|想|需要)?\s*(我们|咱们|我|你)?\s*(做什么|干什么|干嘛|怎么办|怎么走|怎么安排|怎么继续|怎么推进|如何继续|先做什么)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  /(下一步|接下来|然后|现在|之后|后面|后续)\s*(你|我|我们|咱们)?\s*(该|应该|要|想|需要)?\s*(做|干)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  /(接下来|下一步|然后|现在|之后|后面|后续)[^？?。]{0,12}(你想|你希望|你想要|需要我|让我|要我)[^？?。]{0,8}(做什么|干什么|干嘛|怎么办|怎么安排|怎么继续|怎么推进)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  /(下一步|接下来|后续|然后|后面)[^？?。]{0,12}(计划|安排|打算|步骤|方向|目标)(是什么|是啥|呢|怎么定|如何定|怎么安排)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  /(接下来|下一步|后续|然后|后面)[^？?。]{0,12}(怎么安排|如何安排|怎么计划|有什么计划|计划是什么|安排是什么|怎么打算|打算怎么做|怎么推进)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  // Only a pure "what do you want me to do" ask is meta; a concrete object/choice after 做 (e.g. 先做缓存还是鉴权) is not.
  /(你|您)(想|希望|要|需要)(让我|要我|我)(?:先|接下来|继续)?(?:做|干)(?:什么|啥|干什么|做什么|怎么办|多少|怎么安排)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  /(你|您)(觉得|认为|怎么想|怎么看|打算)[^？?。]{0,12}(下一步|接下来|后续|然后|后面)[^？?。]{0,10}(做什么|怎么办|怎么走|怎么安排|计划是什么|安排是什么|怎么推进)(?:呢|吗|啊|呀|吧|好|比较好|更好)*[\s？?。.!！]*$/,
  /(?:^|[，,。；;！!\s])(那|那么)?\s*(现在|然后|接下来|下一步|之后|后面)\s*呢[\s？?。.!！]*$/,
  /^(你|您)(怎么想|怎么看|怎么认为|觉得呢|有什么建议|有什么想法|有什么计划|打算怎么做)(?:呢|吗|啊|呀|吧)?[\s？?。.!！]*$/,
  /^(请问)?(我)?(接下来|下一步|然后|后面)(该|应该|要)?(做什么|怎么办|怎么走|如何继续)(?:呢|吗|啊|呀|吧|好)?$/,
  /^(需要|要我|需要我|要我)(?:做|干)(?:什么|啥|什么事|什么好|做什么)?(?:呢|吗|啊|呀|吧|好)?[\s？?。.!！]*$/,
  // English: whole-question generic next-step asks; optional leading interjections, suffix tone words allowed.
  /^(?:so|then|now|ok|okay|well|alright|and|um|uh)?[\s,]*what(?:'s|\s+is)?\s+next(?:\s+now)?[\s?？。.!！]*$/i,
  /^(?:so|then|now|ok|okay|well|alright|and|um|uh)?[\s,]*what(?:'s|\s+is)?\s+the\s+(next\s+)?(plan|suggestion|direction)(?:\s+(now|next))?[\s?？。.!！]*$/i,
  /^(?:so[\s,]*)?(?:any[\s,]+)?next\s+steps?[\s?？。.!！]*$/i,
  /^(?:so|then|now|ok|okay|well|alright|and|um|uh)?[\s,]*what\s+next[\s?？。.!！]*$/i,
  /^(?:then|now|so)[\s,]*what[\s?？。.!！]*$/i,
  /^what\s+now[\s?？。.!！]*$/i,
  /\bwhat\s+do\s+you\s+think\b[^?。!]*\b(should|shall|could)\s+(we|i)\s+(do|proceed|continue|work\s+on|tackle)(\s+(next|now))?[\s?？。.!！]*$/i,
  /\bwhat\s+do\s+you\s+think\b[^?。!]*\b(we|i)\s+(should|shall|could)\s+(do|proceed|continue|work\s+on|tackle)(\s+(next|now))?[\s?？。.!！]*$/i,
  /\b(what|how)\s+(should|shall|do|would|could)\s+(we|i|you)\s+(do|proceed|continue|work\s+on|tackle)(\s+(next|now))?[\s?？。.!！]*$/i,
  /\bwhat\s+(would|do)\s+you\s+(like|want)\s+(me|us)?\s*to\s+do(\s+next)?[\s?？。.!！]*$/i,
  /\bwhat\s+do\s+you\s+want(\s+to\s+do)?(\s+next)?[\s?？。.!！]*$/i,
  /\b(how|what)\s+do\s+you\s+want\s+(me|us)\s+to\s+(proceed|continue|do)(\s+next)?[\s?？。.!！]*$/i,
  /\bwhat\s+(are\s+we|are\s+you)\s+(doing|to\s+do)(\s+(now|next))?[\s?？。.!！]*$/i,
  /\bwhere\s+do\s+(we|you)\s+go\s+from\s+here[\s?？。.!！]*$/i,
  /\bshould\s+(i|we)\s+(continue|proceed|keep\s+going|go\s+on)[\s?？。.!！]*$/i,
  /\btell\s+me\s+(what|how)\s+to\s+(do|proceed)(\s+next)?[\s?？。.!！]*$/i,
  /\bhow\s+(should|do)\s+we\s+(proceed|move|continue)(\s+(next|forward))?[\s?？。.!！]*$/i,
]

/** Whether a question delegates the agent's own next-step decision back to the user. */
export function isMetaQuestion(text) {
  const normalized = normalizedText(text)
  if (normalized === '') return false
  return META_QUESTIONS.some((pattern) => pattern.test(normalized))
}

const RECOMMENDED_MARKER = /[(（]\s*(recommended|推荐)\s*[)）]/i
const OTHER_LABEL = /^(其他|其它|other|others|其他（.*）|其他\(.*\))[？?\s]*$/i
const PLAIN_TEXT_HTML = /<[a-z][^>]*>/i
const PLAIN_TEXT_MARKDOWN = /(^|\n)#{1,6}\s|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)/
const COMPOUND_MULTIPLE_QUESTION_MARKS = /[?？][^?？]*[?？]/

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function rawOptionOf(option, legacyOptions) {
  if (legacyOptions && typeof option === 'string') {
    const label = normalizedText(option)
    return label === '' ? null : { label }
  }
  if (!isObject(option)) return null
  const label = normalizedText(option.label)
  if (label === '') return null
  return {
    label,
    ...(nonEmpty(option.description) ? { description: option.description.trim() } : {}),
    ...(nonEmpty(option.benefits) ? { benefits: option.benefits.trim() } : {}),
    ...(nonEmpty(option.drawbacks) ? { drawbacks: option.drawbacks.trim() } : {}),
    ...(nonEmpty(option.effort) ? { effort: option.effort.trim() } : {}),
    ...(nonEmpty(option.fit) ? { fit: option.fit.trim() } : {}),
    ...(option.recommended === true ? { recommended: true } : {}),
  }
}

/** Normalize one question for the panel mailbox without judging it. */
export function normalizeQuestion(question, { legacyOptions = false } = {}) {
  if (!isObject(question)) return null
  const optionsInput = question.options
  const options = Array.isArray(optionsInput)
    ? optionsInput.map((option) => rawOptionOf(option, legacyOptions)).filter((option) => option !== null)
    : []
  return {
    id: typeof question.id === 'string' ? question.id.trim() : '',
    question: normalizedText(question.question),
    ...(nonEmpty(question.header) ? { header: question.header.trim() } : {}),
    ...(nonEmpty(question.detail) ? { detail: question.detail.trim() } : {}),
    options,
    multiSelect: question.multiSelect === true || question.multi_select === true,
  }
}

/** Normalize a question array for panel display without judging it. */
export function normalizeQuestions(input) {
  if (!Array.isArray(input)) return []
  return input.map((question) => normalizeQuestion(question)).filter((question) => question !== null)
}

/** Normalize one bunny_ask_user argument object into the question vocabulary. */
export function bunnyQuestionOf(args) {
  if (!isObject(args)) return { id: 'q1', question: '', options: [] }
  const options = Array.isArray(args.options)
    ? args.options.map((option) => rawOptionOf(option, true)).filter((option) => option !== null)
    : []
  return {
    id: typeof args.question_id === 'string' && args.question_id.trim() !== '' ? args.question_id.trim() : 'q1',
    question: normalizedText(args.question),
    ...(nonEmpty(args.header) ? { header: args.header.trim() } : {}),
    options,
  }
}

function issue(issues, path, code, message, hard = false) {
  issues.push({ path, code, message, hard })
}

function checkMetaQuestion(questionText, path, issues) {
  if (questionText === '') return
  if (isMetaQuestion(questionText)) {
    issue(
      issues,
      path,
      QUESTION_CRITIC_ISSUE_CODES.META_QUESTION,
      '这是把下一步决策推回给用户的元问题。先自己完成分析并写明你的判断、依据和具体方案，再只就一个用户才能决定的具体关键决策提问；不要问“下一步做什么”“接下来你想让我做什么”。',
      true,
    )
  }
}

function issueSubjectList(issues, hard) {
  return issues.filter((entry) => hard ? entry.hard : true)
}

/**
 * Critique one question batch before it can enter the 代办 panel.
 * @param input - model-supplied questions array (or bunny question already converted).
 * @param options - { mode?: 'enforce'|'advisory', legacyOptions?: boolean }
 * @returns report: ready (may proceed), ok (no issues), hardBlocked, issues, questions, warnings, table.
 */
export function critiqueQuestions(input, options = {}) {
  const mode = QUESTION_CRITIC_MODES.includes(options.mode) ? options.mode : 'enforce'
  const legacyOptions = options.legacyOptions === true
  const issues = []
  const questions = []
  if (!Array.isArray(input) || input.length === 0) {
    issue(issues, 'questions', QUESTION_CRITIC_ISSUE_CODES.SHAPE, 'questions 必须是非空数组，一次只问一个关键决策。', true)
    return finalizeReport(issues, questions, mode)
  }
  if (input.length > 1) {
    issue(
      issues,
      'questions',
      QUESTION_CRITIC_ISSUE_CODES.TOO_MANY_QUESTIONS,
      `一次只问一个关键决策，当前一次提交了 ${input.length} 个问题。请只保留最关键的一个决策；其余由你自行决定，或等用户回答后再单独提问，不要一次抛出多个正交或互不相关的选择。`,
    )
  }
  if (input.length > 4) {
    issue(issues, 'questions', QUESTION_CRITIC_ISSUE_CODES.COMPOUND_QUESTION, '不要一次堆叠大量问题或方案；一次只处理一个关键决策。')
  }
  const seenIds = new Set()
  input.forEach((raw, index) => {
    const path = `questions[${index}]`
    if (!isObject(raw)) {
      issue(issues, path, QUESTION_CRITIC_ISSUE_CODES.SHAPE, '问题必须是对象。', true)
      return
    }
    const questionText = normalizedText(raw.question)
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') issue(issues, path + '.id', QUESTION_CRITIC_ISSUE_CODES.SHAPE, '问题 id 必填且不能为空。', true)
    if (questionText === '') {
      issue(issues, path + '.question', QUESTION_CRITIC_ISSUE_CODES.SHAPE, 'question 必填且不能为空。', true)
    } else {
      if (ACCEPTANCE.test(questionText)) {
        issue(
          issues,
          path + '.question',
          QUESTION_CRITIC_ISSUE_CODES.ACCEPTANCE_QUESTION,
          '不要问接受式问题（是否接受、要不要、should I 等）；请直接问一个具体的决策与可比较的选项。',
          hardIssue(legacyOptions),
        )
      }
      checkMetaQuestion(questionText, path + '.question', issues)
      if (!legacyOptions && (PLAIN_TEXT_HTML.test(questionText) || PLAIN_TEXT_MARKDOWN.test(questionText))) {
        issue(issues, path + '.question', QUESTION_CRITIC_ISSUE_CODES.PLAIN_TEXT, '问题和选项要用用户能直接理解的纯文本，不要使用 Markdown 或 HTML。')
      }
      if (COMPOUND_MULTIPLE_QUESTION_MARKS.test(questionText)) {
        issue(issues, path + '.question', QUESTION_CRITIC_ISSUE_CODES.COMPOUND_QUESTION, '同一个问题里不要并列多个问句或条件；只问一个具体决策。')
      }
    }
    if (id !== '') {
      if (seenIds.has(id)) {
        issue(issues, path + '.id', QUESTION_CRITIC_ISSUE_CODES.DUPLICATE_ID, `问题 id "${id}" 重复；每个问题必须有唯一 id。`, true)
      }
      seenIds.add(id)
    }
    const hasOptionsInput = raw.options !== undefined && raw.options !== null
    if (!Array.isArray(raw.options) && hasOptionsInput) {
      issue(issues, path + '.options', QUESTION_CRITIC_ISSUE_CODES.SHAPE, 'options 必须是数组。', true)
    }
    const rawOptions = Array.isArray(raw.options) ? raw.options : []
    if (!legacyOptions) {
      if (rawOptions.length < 2) {
        issue(
          issues,
          path + '.options',
          QUESTION_CRITIC_ISSUE_CODES.OPTIONS_REQUIRED,
          '带选项的关键决策必须提供 2 个可比较的选项（用户仍可填写其他回答）；开放式补充可并入选项的其他回答框。',
        )
      }
      if (rawOptions.length > 4) {
        issue(
          issues,
          path + '.options',
          QUESTION_CRITIC_ISSUE_CODES.OPTION_COUNT,
          `选项最多 4 个（当前 ${rawOptions.length} 个），不要堆一堆正交方案逼用户挑选；请合并或删减到 2 到 4 个互斥选项。`,
        )
      }
    } else if (rawOptions.length > 4) {
      issue(issues, path + '.options', QUESTION_CRITIC_ISSUE_CODES.OPTION_COUNT, `选项最多 4 个（当前 ${rawOptions.length} 个），请删简到 2 到 4 个。`)
    }
    const labels = new Set()
    let recommendedCount = 0
    rawOptions.forEach((rawOption, optionIndex) => {
      const optionPath = `${path}.options[${optionIndex}]`
      const option = rawOptionOf(rawOption, legacyOptions)
      if (option === null) {
        issue(issues, optionPath, QUESTION_CRITIC_ISSUE_CODES.SHAPE, '每个选项必须包含非空 label。', true)
        return
      }
      if (labels.has(option.label)) {
        issue(issues, optionPath + '.label', QUESTION_CRITIC_ISSUE_CODES.DUPLICATE_LABEL, `选项标签 "${option.label}" 重复；选项必须互斥且可区分。`, true)
      }
      labels.add(option.label)
      if (!legacyOptions) {
        if (RECOMMENDED_MARKER.test(option.label)) {
          issue(
            issues,
            optionPath + '.label',
            QUESTION_CRITIC_ISSUE_CODES.RECOMMENDATION_MARKER,
            '选项标签不要写（推荐）或 (Recommended)；把推荐选项放在前面，用 recommended: true 标记。',
          )
        }
        if (OTHER_LABEL.test(option.label)) {
          issue(
            issues,
            optionPath + '.label',
            QUESTION_CRITIC_ISSUE_CODES.OTHER_OPTION,
            '不要在选项里加入“其他/Other”；用户可以直接在“其他回答”中输入，把真正的候选方向列出来。',
          )
        }
        if (option.benefits === undefined || option.drawbacks === undefined) {
          issue(
            issues,
            optionPath,
            QUESTION_CRITIC_ISSUE_CODES.TABLE_FIELDS,
            `选项 "${option.label}" 缺少 benefits（收益）或 drawbacks（缺点）；每个选项都必须填写收益与缺点，并尽量填写 effort（工作量）与 fit（目标契合程度），面板会按“方案 / 收益 / 缺点 / 工作量 / 目标契合程度”表格对比。`,
          )
        }
        if (PLAIN_TEXT_HTML.test(option.label) || PLAIN_TEXT_MARKDOWN.test(option.label)) {
          issue(issues, optionPath + '.label', QUESTION_CRITIC_ISSUE_CODES.PLAIN_TEXT, '选项标签要用用户能直接理解的纯文本，不要使用 Markdown 或 HTML。')
        }
      }
      if (option.recommended === true) recommendedCount += 1
    })
    if (rawOptions.length <= 2 && rawOptions.length > 0 && labels.size > 0) {
      const allBare = [...labels].every((label) => BARE_ACCEPT.test(label) || BARE_ACCEPT.test(label.replace(/（推荐）|\(Recommended\)/gi, '').trim()))
      if (allBare) {
        issue(
          issues,
          path + '.options',
          QUESTION_CRITIC_ISSUE_CODES.BARE_ACCEPT,
          '选项不能是一对裸的接受/拒绝；请比较具体做法及各自代价。',
          true,
        )
      }
    }
    if (recommendedCount > 1) {
      issue(issues, path + '.options', QUESTION_CRITIC_ISSUE_CODES.MULTIPLE_RECOMMENDED, '每个问题最多推荐一个选项；把最稳妥的选项标为 recommended: true。')
    }
    questions.push(normalizeQuestion(raw, { legacyOptions }))
  })
  return finalizeReport(issues, questions, mode)
}

function hardIssue(legacyOptions) {
  return true
}

function finalizeReport(issues, questions, mode) {
  const hardBlocked = issues.some((entry) => entry.hard)
  const blocking = hardBlocked || (mode === 'enforce' && issues.length > 0)
  const warnings = issues.map((entry) => entry.message)
  return {
    ok: issues.length === 0,
    ready: !blocking,
    hardBlocked,
    mode,
    issues,
    warnings: blocking ? [] : warnings,
    questions,
    table: questions.length === 1 ? comparisonTable(questions[0].options) : '',
  }
}

/** Human/agent-facing rejection message with actionable rewrite instructions. */
export function criticFailureMessage(report) {
  const lines = ['提问未通过 critic，未进入代办队列：']
  for (const entry of report.issues) lines.push('- ' + entry.path + '：' + entry.message)
  lines.push('')
  lines.push('请按上述要求改写后重试：一次只问一个关键决策，使用用户能直接理解的纯文本与 2 到 4 个互斥选项，并为每个选项填写收益与缺点。')
  return lines.join('\n')
}

/** Markdown comparison table matching the forced-table old plugin. */
export function comparisonTable(options) {
  const cell = (value) => (typeof value !== 'string' || value.trim() === '' ? '—' : value.replace(/\s+/g, ' ').replace(/\|/g, '\\|'))
  const rows = (Array.isArray(options) ? options : []).map((option) => {
    const label = option.recommended === true ? `${cell(option.label)}（推荐）` : cell(option.label)
    return `| ${label} | ${cell(option.benefits)} | ${cell(option.drawbacks)} | ${cell(option.effort)} | ${cell(option.fit)} |`
  })
  return ['| 方案 | 收益 | 缺点 | 工作量 | 目标契合程度 |', '| --- | --- | --- | --- | --- |', ...rows].join('\n')
}

/** Pending result text: immediate return + encourage independent parallel work. */
export function renderPendingNotice(entry, warnings = []) {
  const lines = [
    '问题已进入「代办」排队，本调用已立即返回，不阻塞当前工作。',
    '在等待用户回答期间，请继续并行推进不依赖该答案的工作；如果下一步必须依赖这个答案，就先结束当前回合，不要原地停等或反复提问。',
    '用户回答后，答案会作为新消息回到本会话；在回答到达前不要把这个结果当作授权，也不要假定用户已经选择了某个选项；若你按倾向答案继续不依赖方向的工作，请写明这是假设。',
    '答案项中 selected 为空且没有 custom 表示用户跳过该问题：继续处理，不要重复提问，也不视为授权。',
  ]
  if (Array.isArray(warnings) && warnings.length > 0) {
    lines.push('', '评审提示：')
    for (const warning of warnings) lines.push('- ' + warning)
  }
  for (const question of entry.questions) {
    lines.push('')
    lines.push((question.header ? '【' + question.header + '】' : '') + question.question)
    if (question.options.length > 0) lines.push(comparisonTable(question.options))
  }
  lines.push('', '问题标识：' + entry.id)
  return lines.join('\n')
}

/** Structured answer message payload matching dsh timed ask_user_question late replies. */
export function renderAnswerPayload(entry, answers) {
  return JSON.stringify({
    kind: 'answer_to_pending_question',
    tool: entry.tool,
    callId: entry.callId,
    questions: entry.questions.map((question) => ({
      id: question.id,
      question: question.question,
      ...(question.header === undefined ? {} : { header: question.header }),
      ...(question.options.length === 0 ? {} : {
        options: question.options.map((option) => ({
          label: option.label,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
      }),
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
    })),
    answers,
  })
}
