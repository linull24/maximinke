import test from 'node:test'
import assert from 'node:assert/strict'
import {
  UI_CONSENT_DECISIONS,
  applyConsentAnswers,
  getConsent,
  listConsents,
  normalizeConsentRequestInput,
  registerConsent,
  removeConsent,
  renderConsentAnswers,
} from '../src/consent.js'

test('consent input requires action, target and consequences and ignores waiver flags', () => {
  assert.deepEqual(UI_CONSENT_DECISIONS, ['confirm', 'deny', 'close'])
  const normalized = normalizeConsentRequestInput({ action: 'push', target: 'repo', consequences: 'publishes code', always_allow: true, high_autonomy: true })
  assert.equal(normalized.action, 'push')
  assert.equal(normalized.alwaysAllowRequested, true)
  assert.throws(() => normalizeConsentRequestInput({ action: 'push', target: '', consequences: 'x' }), /target/)
})

test('current confirm is single use; deny/close/unanswered never authorize', async () => {
  const first = registerConsent({ action: 'push', target: 'repo-a', consequences: 'pushes branch' }, 'session-a')
  const second = registerConsent({ action: 'merge', target: 'repo-b', consequences: 'merges main' }, 'session-b')
  assert.equal(listConsents().length >= 2, true)
  const deliveries = []
  const result = await applyConsentAnswers([{ id: first.id, decision: 'confirm' }, { id: second.id, decision: 'close' }], async (sessionId, text) => {
    deliveries.push({ sessionId, text })
    return true
  })
  assert.equal(result.answered, 2)
  assert.equal(result.delivered, 2)
  assert.equal(getConsent(first.id), undefined)
  assert.equal(getConsent(second.id), undefined)
  assert.match(deliveries[0].text, /已确认本次操作（仅对这一次有效）/)
  assert.match(deliveries[1].text, /已关闭（不授权）/)
  const again = await applyConsentAnswers([{ id: first.id, decision: 'confirm' }], async () => true)
  assert.equal(again.skipped, 1)
  assert.match(renderConsentAnswers([{ request: { action: 'a', target: 'b', consequences: 'c' }, decision: 'deny' }]), /已拒绝（不授权）/)
})

test('removal without answer never authorizes and leaves no result', () => {
  const pending = registerConsent({ action: 'delete', target: 'file', consequences: 'removes data' }, 'session-c')
  assert.equal(removeConsent(pending.id), true)
  assert.equal(getConsent(pending.id), undefined)
})