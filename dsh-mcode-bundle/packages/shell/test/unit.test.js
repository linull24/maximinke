import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

test('shell effect writes apply/dispose probe and disposes once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcode-shell-test-'))
  const probeFile = join(dir, 'probe.jsonl')
  let effectGenerator
  const ctx = {
    effect(create) {
      effectGenerator = create()
    },
  }
  apply(ctx, { probeFile })
  const first = effectGenerator.next()
  assert.equal(first.done, false)
  assert.equal(typeof first.value, 'function')
  assert.equal(effectGenerator.next().done, true)
  const lines = readFileSync(probeFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.event), ['apply'])
  first.value()
  first.value()
  const all = readFileSync(probeFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(all.map(line => line.event), ['apply', 'dispose'])
  rmSync(dir, { recursive: true, force: true })
})
