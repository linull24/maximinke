/**
 * Minimal current-consent mailbox for maximinke's centralized
 * 「需要你决定」 panel.
 *
 * A request names the exact action, target, and consequences. It is registered
 * without blocking; the user answers it in the panel and the decision returns
 * to the original session as a user message. Only an explicit `confirm` for the
 * current request authorizes that single action. Deny, close, and unanswered
 * requests never authorize; Always Allow / high autonomy flags are ignored.
 * Pending entries live in process memory (preserved across plugin reloads via
 * globalThis) so a restart drops unanswered requests rather than authorizing.
 */

const MAILBOX_KEY = Symbol.for('maximinke.consent.mailbox')
const LISTENER_KEY = Symbol.for('maximinke.consent.listeners')

const mailbox = globalThis[MAILBOX_KEY] ?? new Map()
globalThis[MAILBOX_KEY] = mailbox
const listeners = globalThis[LISTENER_KEY] ?? new Set()
globalThis[LISTENER_KEY] = listeners

export const UI_CONSENT_DECISIONS = Object.freeze(['confirm', 'deny', 'close'])

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value, subject, max = 2000) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(subject + ' is required')
  const normalized = value.replace(/\s+/g, ' ').trim()
  const chars = Array.from(normalized)
  return chars.length <= max ? normalized : chars.slice(0, max).join('') + '…'
}

function optionalText(value, max = 1000) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  const normalized = value.replace(/\s+/g, ' ').trim()
  const chars = Array.from(normalized)
  return chars.length <= max ? normalized : chars.slice(0, max).join('') + '…'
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

export function normalizeConsentRequestInput(input) {
  if (!isObject(input)) throw new Error('consent request must be an object')
  return {
    action: requiredText(input.action, 'action', 200),
    target: requiredText(input.target, 'target', 500),
    consequences: requiredText(input.consequences, 'consequences', 2000),
    reason: optionalText(input.reason, 1000),
    // Accepted for compatibility but never surfaced or honored as authorization.
    alwaysAllowRequested: input.always_allow === true,
    highAutonomy: input.high_autonomy === true,
  }
}

export function registerConsent(input, sessionId, workspace = '') {
  const normalized = normalizeConsentRequestInput(input)
  const sid = String(sessionId ?? '')
  if (sid === '') throw new Error('consent request requires a session')
  const request = {
    id: 'consent_' + crypto.randomUUID(),
    sessionId: sid,
    workspace: typeof workspace === 'string' ? workspace : '',
    action: normalized.action,
    target: normalized.target,
    consequences: normalized.consequences,
    reason: normalized.reason,
    createdAt: Date.now(),
  }
  mailbox.set(request.id, request)
  notify()
  return request
}

export function listConsents() {
  return [...mailbox.values()].sort((left, right) => left.createdAt - right.createdAt)
}

export function getConsent(id) {
  return mailbox.get(String(id ?? ''))
}

export function removeConsent(id) {
  const removed = mailbox.delete(String(id ?? ''))
  if (removed) notify()
  return removed
}

export function onConsentChange(listener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function renderPendingConsentNotice(request) {
  return [
    '等待你确认。',
    '',
    '操作：' + request.action,
    '对象：' + request.target,
    '后果：' + request.consequences,
    request.reason ? '原因：' + request.reason : '',
    '',
    '确认只对当前这一次操作有效；关闭或未回答不会授权。',
  ].filter((line) => line !== '').join('\n')
}

function decisionLine(decision) {
  if (decision === 'confirm') return '已确认本次操作（仅对这一次有效）'
  if (decision === 'deny') return '已拒绝（不授权）'
  return '已关闭（不授权）'
}

export function renderConsentAnswers(entries) {
  const lines = ['用户已处理待确认事项（' + String(entries.length) + ' 项）：']
  for (const entry of entries) {
    const request = entry.request
    lines.push('')
    lines.push('操作：' + request.action)
    lines.push('对象：' + request.target)
    lines.push('后果：' + request.consequences)
    if (request.reason) lines.push('原因：' + request.reason)
    lines.push('决定：' + decisionLine(entry.decision))
  }
  lines.push('')
  lines.push('只有明确确认的那一次操作可以执行。')
  return lines.join('\n')
}

export async function applyConsentAnswers(items, deliver) {
  const list = Array.isArray(items) ? items : []
  const grouped = new Map()
  let skipped = 0
  const results = []
  for (const item of list) {
    if (!isObject(item)) {
      skipped += 1
      continue
    }
    const id = String(item.id ?? '')
    const request = mailbox.get(id)
    if (request === undefined) {
      skipped += 1
      continue
    }
    const decision = String(item.decision ?? '')
    if (!UI_CONSENT_DECISIONS.includes(decision)) {
      skipped += 1
      continue
    }
    mailbox.delete(id)
    const entries = grouped.get(request.sessionId) ?? []
    entries.push({ request, decision })
    grouped.set(request.sessionId, entries)
    results.push({ id, decision, sessionId: request.sessionId, delivered: false })
  }
  let answered = 0
  let delivered = 0
  for (const [sessionId, entries] of grouped) {
    answered += entries.length
    let ok = false
    try {
      ok = (await deliver(sessionId, renderConsentAnswers(entries))) === true
    } catch {
      ok = false
    }
    if (ok) delivered += 1
    for (const result of results) {
      if (result.sessionId === sessionId) result.delivered = ok
    }
  }
  if (answered > 0) notify()
  return { answered, delivered, skipped, items: results }
}
