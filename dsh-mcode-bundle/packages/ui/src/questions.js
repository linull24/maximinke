/**
 * Centralized pending-question mailbox for the maximinke「代办」panel.
 *
 * Generic ask_user_question / bunny_ask_user calls are registered here
 * and return immediately: the tool result is a pending notice and the agent
 * keeps working on anything that does not depend on the answer. When the user
 * answers or closes the question in the panel, the host asynchronously delivers
 * the structured answer batch back into the original session/agent. Pending
 * entries live in process memory (shared through globalThis across plugin
 * reloads); a process restart drops unanswered questions and never authorizes.
 *
 * A legacy waterfall claim is kept for generic callers that still use the
 * dsh user-questions waterfall directly: those wait for the panel answer.
 */

import { normalizeQuestion } from './critic.js'

const MAILBOX_KEY = Symbol.for('maximinke.questions.mailbox')
const WAITERS_KEY = Symbol.for('maximinke.questions.waiters')
const LISTENER_KEY = Symbol.for('maximinke.questions.listeners')

const mailbox = globalThis[MAILBOX_KEY] ?? new Map()
globalThis[MAILBOX_KEY] = mailbox
const waiters = globalThis[WAITERS_KEY] ?? new Map()
globalThis[WAITERS_KEY] = waiters
const listeners = globalThis[LISTENER_KEY] ?? new Set()
globalThis[LISTENER_KEY] = listeners

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // One closed stream must not stop the other subscribers from hearing the change.
    }
  }
}

function normalizeQuestions(input) {
  return Array.isArray(input)
    ? input.map((question) => normalizeQuestion(question)).filter((question) => question !== null)
    : []
}

/**
 * Whether one user-questions request belongs to the centralized panel.
 * Only generic questions are claimed; approval and plan-review intents keep
 * their native dsh answer path and authorization boundary.
 */
export function isPanelQuestionRequest(request) {
  if (!isObject(request)) return false
  const questions = request.questions
  if (!Array.isArray(questions) || questions.length === 0) return false
  return questions.every((question) => isObject(question)
    && typeof question.id === 'string' && question.id !== ''
    && typeof question.question === 'string' && question.question !== ''
    && (question.intent === undefined || question.intent === null))
}

function abortReason(signal) {
  if (signal !== undefined && signal.reason !== undefined) return signal.reason
  const error = new Error('ask_user_question was aborted before the user answered')
  error.name = 'UserQuestionError'
  error.code = 'ASK_ABORTED'
  return error
}

function skippedAnswers(entry) {
  return entry.questions.map((question) => ({ id: question.id, selected: [] }))
}

function normalizeAnswerBatch(entry, rawAnswers) {
  const questions = new Map(entry.questions.map((question) => [question.id, question]))
  const supplied = new Map()
  for (const raw of Array.isArray(rawAnswers) ? rawAnswers : []) {
    if (!isObject(raw)) continue
    const id = String(raw.id ?? '')
    const question = questions.get(id)
    if (question === undefined || supplied.has(id)) continue
    const known = new Set(question.options.map((option) => option.label))
    const selectedValues = Array.isArray(raw.selected)
      ? raw.selected.filter((value) => typeof value === 'string').map((value) => value.trim()).filter((value) => value !== '')
      : []
    let selected = question.options.length === 0
      ? []
      : selectedValues.filter((label, index) => known.has(label) && selectedValues.indexOf(label) === index)
    if (question.multiSelect !== true && selected.length > 1) selected = selected.slice(0, 1)
    const custom = typeof raw.custom === 'string' && raw.custom.trim() !== '' ? raw.custom.trim() : undefined
    supplied.set(id, { selected, ...(custom === undefined ? {} : { custom }) })
  }
  const answers = entry.questions.map((question) => {
    const input = supplied.get(question.id)
    if (input === undefined) return { id: question.id, selected: [] }
    return {
      id: question.id,
      selected: input.selected,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
    }
  })
  const hasAnswer = answers.some((answer) => answer.selected.length > 0 || answer.custom !== undefined)
  return { answers, hasAnswer }
}

export function listQuestions() {
  return [...mailbox.values()]
    .filter((entry) => entry.kind === 'question')
    .sort((left, right) => left.createdAt - right.createdAt || String(left.id).localeCompare(String(right.id)))
}

export function getQuestion(id) {
  const entry = mailbox.get(String(id ?? ''))
  return entry !== undefined && entry.kind === 'question' ? entry : undefined
}

/**
 * Register one non-blocking panel question. The caller (the model-facing tool)
 * returns a pending result immediately; answers are delivered later.
 * @param input - questions, sessionId, workspace, callId, tool, delivery.
 * @returns the mailbox entry.
 */
export function registerPanelQuestion(input) {
  if (!isObject(input)) throw new Error('panel question input must be an object')
  const sid = String(input.sessionId ?? '')
  if (sid === '') throw new Error('question request requires a session')
  const questions = normalizeQuestions(input.questions)
  if (questions.length === 0) throw new Error('question request requires at least one question')
  const entry = {
    id: 'ask_' + crypto.randomUUID(),
    kind: 'question',
    sessionId: sid,
    workspace: typeof input.workspace === 'string' ? input.workspace : '',
    createdAt: Date.now(),
    callId: typeof input.callId === 'string' ? input.callId : '',
    tool: typeof input.tool === 'string' && input.tool !== '' ? input.tool : 'ask_user_question',
    delivery: input.delivery === 'direct' ? 'direct' : 'native',
    questions,
  }
  mailbox.set(entry.id, entry)
  notify()
  return entry
}

/**
 * Claim one generic question request from the legacy user-questions waterfall
 * and wait for the panel answer (compatibility path only).
 * @param request - user-questions request carrying questions and an abort signal.
 * @param sessionId - owning session/agent id.
 * @param workspace - optional workspace display label.
 * @returns the pending entry id and the promise the waterfall must await.
 */
export function claimPanelQuestion(request, sessionId, workspace = '') {
  if (!isPanelQuestionRequest(request)) throw new Error('request is not a generic panel question')
  const sid = String(sessionId ?? '')
  if (sid === '') throw new Error('question request requires a session')
  const entry = {
    id: 'ask_' + crypto.randomUUID(),
    kind: 'question',
    sessionId: sid,
    workspace: typeof workspace === 'string' ? workspace : '',
    createdAt: Date.now(),
    callId: '',
    tool: 'ask_user_question',
    delivery: 'legacy',
    questions: normalizeQuestions(request.questions),
  }
  const completion = new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const signal = request.signal
    const cleanup = () => {
      if (signal !== undefined && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      if (settled) return false
      settled = true
      cleanup()
      waiters.delete(entry.id)
      mailbox.delete(entry.id)
      notify()
      return true
    }
    const onAbort = () => {
      if (!finish()) return
      rejectPromise(abortReason(signal))
    }
    waiters.set(entry.id, {
      resolve(answer) {
        if (!finish()) return false
        resolvePromise(answer)
        return true
      },
    })
    mailbox.set(entry.id, entry)
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
    }
    notify()
  })
  return { id: entry.id, promise: completion }
}

export function onQuestionChange(listener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function removeEntry(id) {
  const removed = mailbox.delete(id)
  if (removed) notify()
  return removed
}

/** Drop one pending question when the native dsh projection already settled it. */
export function removeQuestionByCallId(callId) {
  const target = String(callId ?? '')
  if (target === '') return 0
  let removed = 0
  for (const entry of [...mailbox.values()]) {
    if (entry.kind === 'question' && entry.callId === target) {
      mailbox.delete(entry.id)
      removed += 1
    }
  }
  if (removed > 0) notify()
  return removed
}

/**
 * Apply panel submissions for pending questions.
 * Each item may answer with { answers } or close with { close: true }; close
 * delivers skipped answers and never authorizes. deliver(entry, payload) is
 * async and reports whether the answer reached the session/agent. An answered
 * entry stays pending when delivery fails so the user can retry; a closed entry
 * leaves the panel even if its non-authorizing notice could not be delivered.
 */
export async function applyQuestionAnswers(items, deliver) {
  const list = Array.isArray(items) ? items : []
  let answered = 0
  let closed = 0
  let delivered = 0
  let undelivered = 0
  let skipped = 0
  let changed = false
  const results = []
  for (const item of list) {
    if (!isObject(item)) {
      skipped += 1
      continue
    }
    const id = String(item.id ?? '')
    const entry = getQuestion(id)
    if (entry === undefined) {
      skipped += 1
      results.push({ id, kind: 'question', outcome: 'skipped', delivered: false })
      continue
    }
    if (item.close === true || item.action === 'close') {
      const payload = { answers: skippedAnswers(entry), closed: true }
      let ok = true
      if (entry.delivery === 'legacy') {
        const waiter = waiters.get(id)
        ok = waiter === undefined ? false : waiter.resolve({ answers: payload.answers })
      } else if (typeof deliver === 'function') {
        try {
          ok = (await deliver(entry, payload)) === true
        } catch {
          ok = false
        }
      } else {
        ok = false
      }
      removeEntry(id)
      changed = true
      closed += 1
      if (ok) delivered += 1
      else undelivered += 1
      results.push({ id, kind: 'question', outcome: 'closed', delivered: ok })
      continue
    }
    const batch = normalizeAnswerBatch(entry, item.answers)
    if (!batch.hasAnswer) {
      skipped += 1
      results.push({ id, kind: 'question', outcome: 'skipped', delivered: false })
      continue
    }
    if (entry.delivery === 'legacy') {
      const waiter = waiters.get(id)
      const ok = waiter === undefined ? false : waiter.resolve({ answers: batch.answers })
      if (ok) {
        removeEntry(id)
        changed = true
        answered += 1
        delivered += 1
        results.push({ id, kind: 'question', outcome: 'answered', delivered: true })
      } else {
        skipped += 1
        results.push({ id, kind: 'question', outcome: 'skipped', delivered: false })
      }
      continue
    }
    let ok = false
    if (typeof deliver === 'function') {
      try {
        ok = (await deliver(entry, { answers: batch.answers })) === true
      } catch {
        ok = false
      }
    }
    if (ok) {
      removeEntry(id)
      changed = true
      answered += 1
      delivered += 1
      results.push({ id, kind: 'question', outcome: 'answered', delivered: true })
    } else {
      undelivered += 1
      results.push({ id, kind: 'question', outcome: 'undelivered', delivered: false })
    }
  }
  if (changed) notify()
  return { answered, closed, delivered, undelivered, skipped, items: results }
}

/**
 * Settle or drop every still-pending panel question (plugin teardown).
 * Legacy waiters receive skipped answers; async entries are returned so the
 * host can best-effort deliver a non-authorizing skipped answer to the session.
 */
export function abandonPendingQuestions() {
  let abandoned = 0
  const entries = []
  for (const entry of [...mailbox.values()]) {
    if (entry.kind !== 'question') continue
    if (entry.delivery === 'legacy') {
      const waiter = waiters.get(entry.id)
      if (waiter !== undefined && waiter.resolve({ answers: skippedAnswers(entry) })) abandoned += 1
      mailbox.delete(entry.id)
      continue
    }
    entries.push(entry)
    mailbox.delete(entry.id)
    abandoned += 1
  }
  if (abandoned > 0 || entries.length > 0) notify()
  return { abandoned, entries }
}

/** Skipped answer batch for one entry (used for close/teardown notices). */
export function skippedAnswersFor(entry) {
  return skippedAnswers(entry)
}
