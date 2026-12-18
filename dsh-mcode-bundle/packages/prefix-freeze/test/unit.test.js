import test from 'node:test'
import assert from 'node:assert/strict'
import { clonePresentation, FrozenTurnSnapshotStore } from '../src/store.js'

test('snapshot store releases replaced snapshots once and clears on dispose', () => {
  const store = new FrozenTurnSnapshotStore()
  let releases = 0
  const first = { turn: 1, release() { releases += 1 } }
  const second = { turn: 2, release() { releases += 1 } }
  store.set('s1', first)
  assert.equal(store.size, 1)
  store.set('s1', second)
  assert.equal(releases, 1)
  assert.equal(store.get('s1'), second)
  store.release('s1')
  assert.equal(releases, 2)
  assert.equal(store.size, 0)
  store.set('s1', { turn: 3, release() { releases += 1 } })
  store.set('s2', { turn: 4, release() { releases += 1 } })
  store.clear()
  assert.equal(releases, 4)
  assert.equal(store.size, 0)
})

test('clonePresentation isolates sections, contexts and variables', () => {
  const original = {
    sections: [{ name: 'a', text: 'one' }],
    contexts: [{ name: 'c', text: 'ctx' }],
    variables: { model: 'fixture' },
  }
  const clone = clonePresentation(original)
  assert.deepEqual(clone, original)
  original.sections[0].text = 'changed'
  original.variables.model = 'other'
  assert.equal(clone.sections[0].text, 'one')
  assert.equal(clone.variables.model, 'fixture')
})
