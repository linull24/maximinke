import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRunCodeDescription } from '../src/description.js'
import { buildPtcSystemGuidance } from '../src/guidance.js'
import { partitionToolView } from '../src/view-policy.js'

const here = dirname(fileURLToPath(import.meta.url))
const bundleRoot = resolve(here, '../../..')
const uiPatch = readFileSync(resolve(bundleRoot, 'packages/ui/cordis.patch.yml'), 'utf8')
const corePatch = readFileSync(resolve(bundleRoot, 'cordis.patch.yml'), 'utf8')
const BT = String.fromCharCode(96)

const cfg = {
  timeoutMs: 5000,
  memoryLimitBytes: 33554432,
  maxToolCalls: 100,
  maxOutputBytes: 65536,
  maxReturnTypeChars: 64,
  autoBackgroundAfterMs: 300000,
}
const bash = {
  name: 'bash',
  description: 'Execute a bash command.',
  parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } } },
}
const read = { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } } } }

test('description and guidance expose bash as inline tool with official pipeline, readable results, timeout promotion and monitor follow-up', () => {
  const description = buildRunCodeDescription(cfg, [read, bash], { controlToolNames: ['search_tools'] })
  assert.ok(description.includes('Tools callable inside ' + BT + 'run_code' + BT + ' in this turn: bash, read.'))
  assert.ok(description.includes(BT + 'tools.bash' + BT + ' only for builds'))
  assert.ok(description.includes('official bash tool'))
  assert.ok(description.includes('[exit code: N]'))
  assert.ok(description.includes('[sandbox: file access denied under <mode> mode]'))
  assert.ok(description.includes('sandbox {mode, denied}'))
  assert.ok(description.includes('plain object (never a string)'))
  assert.ok(description.includes('`stdout` and `stderr` are each `{ text: string, truncated: boolean }` objects'))
  assert.ok(description.includes('r.stdout.text'))
  assert.ok(description.includes('do not call `.slice`'))
  assert.ok(description.includes('setTimeout(callback, ms)'))
  assert.ok(description.includes('sandbox.denied: true'))
  assert.ok(description.includes('300000ms'))
  assert.ok(description.includes('1800000ms'))
  assert.ok(description.includes('cua_run_code'))
  assert.ok(description.includes('node:child_process'))
  assert.ok(description.includes('Permission, approval, or sandbox denials'))
  assert.ok(description.includes('are authoritative: obey them'))

  const guidance = buildPtcSystemGuidance({
    childToolNames: ['read', 'bash', 'monitor'],
    controlToolNames: ['search_tools'],
  })
  assert.ok(guidance.includes('Tools callable inside ' + BT + 'run_code' + BT + ' in this turn: bash, monitor, read.'))
  assert.ok(guidance.includes('call it inside ' + BT + 'run_code' + BT + ' as ' + BT + 'await tools.<name>(args)' + BT))
  assert.ok(guidance.includes('default tool pipeline keeps its own timeout and background/monitor handling'))
  assert.ok(guidance.includes('Do not attempt ' + BT + 'node:fs' + BT + ', ' + BT + 'import' + BT + ', ' + BT + 'fetch' + BT + ', or internal sandbox globals'))
  assert.ok(guidance.includes('cua_run_code'))
  assert.ok(guidance.includes('shell/file substitute'))
  assert.ok(guidance.includes('sandbox.denied: true'))
  assert.ok(guidance.includes('Every permission, approval, and sandbox denial must be obeyed'))
  assert.ok(guidance.includes('monitor') && guidance.includes('1800000ms'))
})

test('description warns that bare cua is not a run_code global and points at tools.cua_run_code', () => {
  const cua = { name: 'cua_run_code', description: 'Run computer-use code.', parameters: { type: 'object', properties: { code: { type: 'string' } } } }
  const description = buildRunCodeDescription(cfg, [read, bash, cua], { controlToolNames: ['search_tools'] })
  assert.ok(description.includes('`tools.cua_run_code({ code, description })`'))
  assert.ok(description.includes('instead of referencing a bare `cua` global'))
})

test('bunny preset mounts official native tools and bash timeout, without a competing official PTC root', () => {
  assert.ok(uiPatch.includes('id: preset-bunny'))
  for (const plugin of [
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-ask-user',
  ]) {
    assert.ok(uiPatch.includes(plugin), 'ui patch missing ' + plugin)
  }
  assert.equal(uiPatch.includes("name: '@deepseek-ai/dsh-tool-registry-ptc'"), false)
  assert.ok(uiPatch.includes('id: bash-sandbox' + String.fromCharCode(10) + '  config:' + String.fromCharCode(10) + '    timeoutMs: 300000'))
  assert.ok(corePatch.includes('id: bash-sandbox' + String.fromCharCode(10) + '  config:' + String.fromCharCode(10) + '    timeoutMs: 300000'))
  const compactionOff = 'id: compaction-basic' + String.fromCharCode(10) + '  config:' + String.fromCharCode(10) + '    auto: false'
  assert.ok(uiPatch.includes(compactionOff), 'ui patch must disable compilation-basic auto')
  assert.ok(corePatch.includes(compactionOff), 'core patch must disable compaction-basic auto')
})

test('bash remains an inline PTC child tool, not a top-level control tool', () => {
  const partition = partitionToolView([read, bash], [read, bash])
  assert.deepEqual(partition.controlDefinitions.map((definition) => definition.name), [])
  assert.deepEqual(partition.childDefinitions.map((definition) => definition.name).sort(), ['bash', 'read'])
})
