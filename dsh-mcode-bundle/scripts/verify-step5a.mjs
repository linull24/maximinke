#!/usr/bin/env node
/**
 * Isolated real-dsh verification for maximinke Step 5A (dsh-plugin-async).
 *
 * Creates a temporary DSH_HOME with a headless profile, links bundle packages
 * and fixtures into that profile, runs the real dsh CLI with the deterministic
 * fixture model, asserts configurable observations, and removes the temporary
 * home afterwards. The user's $HOME/.dsh is never read or changed.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createAsyncProjectionDefinition } from '../packages/async/src/projection.js'

const bundleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(bundleRoot, '..')

function resolveDshBin() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN
  const conventional = join(process.env.HOME ?? '', '.dsh', 'bin', 'dsh')
  if (existsSync(conventional)) return conventional
  const probe = spawnSync('dsh', ['--version'], { encoding: 'utf8' })
  if (probe.status === 0) return 'dsh'
  throw new Error('dsh executable not found; set DSH_BIN=/path/to/dsh')
}

const DSH_BIN = resolveDshBin()

function linkPackage(profileDir, packageName, sourceDir) {
  if (!existsSync(sourceDir)) return
  const target = join(profileDir, 'node_modules', ...packageName.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  if (!existsSync(target)) symlinkSync(sourceDir, target, 'dir')
}

function setupProfile(homeDir) {
  const profileDir = join(homeDir, 'profiles', 'headless')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-headless',
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
        patchReload: 'startup',
      },
    },
  }, null, 2) + '\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  linkPackage(profileDir, 'dsh-plugin-shell', join(bundleRoot, 'packages', 'shell'))
  linkPackage(profileDir, 'dsh-plugin-compactor', join(bundleRoot, 'packages', 'compactor'))
  linkPackage(profileDir, 'dsh-plugin-prefix-freeze', join(bundleRoot, 'packages', 'prefix-freeze'))
  linkPackage(profileDir, 'dsh-plugin-ptc-quickjs', join(bundleRoot, 'packages', 'ptc-quickjs'))
  linkPackage(profileDir, 'dsh-plugin-tool-search', join(bundleRoot, 'packages', 'tool-search'))
  linkPackage(profileDir, 'dsh-plugin-async', join(bundleRoot, 'packages', 'async'))
  linkPackage(profileDir, '@dsh-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))
  linkPackage(profileDir, '@dsh-fixture/verify-probe', join(bundleRoot, 'tests', 'fixtures', 'verify-probe'))
  linkPackage(profileDir, '@dsh-fixture/verify-ptc-toggle', join(bundleRoot, 'tests', 'fixtures', 'verify-ptc-toggle'))
  linkPackage(profileDir, '@dsh-fixture/verify-async', join(bundleRoot, 'tests', 'fixtures', 'verify-async'))
  return profileDir
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  throw new TypeError('unsupported test patch scalar: ' + typeof value)
}

function patchYaml({ model = 'fixture-model', rows = [], disableBasicCompaction = false } = {}) {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: dsh-fixture',
    '    model: ' + yamlScalar(model),
  ]
  if (disableBasicCompaction) {
    lines.push('- id: compaction-basic', '  config:', '    auto: false')
  }
  lines.push('- insert:')
  for (const row of rows) {
    lines.push('    - id: ' + row.id)
    lines.push('      name: ' + yamlScalar(row.name))
    if (row.config !== undefined) {
      lines.push('      config:')
      for (const [key, value] of Object.entries(row.config)) {
        lines.push('        ' + key + ': ' + yamlScalar(value))
      }
    }
  }
  return lines.join('\n') + '\n'
}

function llmRow(logFile, scenario, extra = {}) {
  return {
    id: 'verify-llm',
    name: '@dsh-fixture/verify-llm',
    config: {
      logFile,
      scenario,
      contextWindow: 128000,
      defaultMaxTokens: 4096,
      ...extra,
    },
  }
}

function asyncRow(probeFile, extra = {}) {
  return {
    id: 'async',
    name: 'dsh-plugin-async',
    config: {
      enabled: true,
      probeFile,
      wakeMaxConsecutiveWakes: 5,
      wakeDedupeWindowMs: 30000,
      ...extra,
    },
  }
}

function fixtureAsyncRow(probeFile, extra = {}) {
  return {
    id: 'verify-async',
    name: '@dsh-fixture/verify-async',
    config: {
      probeFile,
      ...extra,
    },
  }
}

function freezeRow(probeFile) {
  return {
    id: 'prefix-freeze',
    name: 'dsh-plugin-prefix-freeze',
    config: { enabled: true, probeFile },
  }
}

function ptcRow(probeFile, extra = {}) {
  return {
    id: 'ptc-quickjs',
    name: 'dsh-plugin-ptc-quickjs',
    config: {
      enabled: true,
      probeFile,
      timeoutMs: 3000,
      memoryLimitBytes: 16 * 1024 * 1024,
      ...extra,
    },
  }
}

function toolSearchRow(probeFile, extra = {}) {
  return {
    id: 'tool-search',
    name: 'dsh-plugin-tool-search',
    config: {
      enabled: true,
      probeFile,
      minTools: 64,
      schemaWindowRatio: 0.15,
      contextWindowFallback: 128000,
      topKDefault: 5,
      topKMax: 20,
      ...extra,
    },
  }
}

function runHeadless(homeDir, overlayName, patchText, args, options = {}) {
  const overlayPath = join(homeDir, overlayName)
  writeFileSync(overlayPath, patchText)
  const started = Date.now()
  const result = spawnSync(DSH_BIN, ['--profile', 'headless', '--patch', overlayPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: homeDir },
    timeout: 180_000,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  if (result.error) throw result.error
  return { ...result, elapsedMs: Date.now() - started }
}

function parseJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

function mainCalls(logFile) {
  return parseJsonLines(logFile).filter((entry) => entry.purpose === null)
}

function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function toolMessages(call) {
  return (call?.messages ?? []).filter((message) => message?.role === 'tool')
}

function toolMessageText(messages) {
  return (messages ?? [])
    .filter((message) => message?.role === 'tool')
    .map((message) => messageText(message))
    .join('\n')
}

function userMessages(call) {
  return (call?.messages ?? []).filter((message) => message?.role === 'user')
}

function allWakeMessages(calls) {
  const out = []
  for (const call of calls) {
    for (const message of userMessages(call)) {
      if (message?.source?.kind === 'wake') {
        out.push({ text: messageText(message), source: message.source })
      }
    }
  }
  return out
}

function allMessagesWithSource(calls, sourceKind) {
  const out = []
  for (const call of calls) {
    for (const message of call?.messages ?? []) {
      if (message?.source?.kind === sourceKind) out.push(message)
    }
  }
  return out
}

function stripInherited(state) {
  if (state === undefined || state === null) return null
  const { inheritedEventCount: _ignored, ...rest } = state
  return rest
}

function foldPluginRecords(probeRows) {
  const def = createAsyncProjectionDefinition()
  let state = def.init({ id: 'fixture' }, 0)
  const records = probeRows
    .filter((row) => row.kind === 'plugin-record')
    .sort((left, right) => left.seq - right.seq)
  for (const record of records) {
    state = def.apply(state, {
      type: record.type,
      seq: record.seq,
      data: record.data,
    })
  }
  return state
}

const results = []

function recordPass(name, detail) {
  results.push({ name, detail })
  console.log('PASS ' + name + (detail ? ': ' + detail : ''))
}

function assertRunOk(run, expectedText) {
  assert.equal(run.status, 0, run.stderr + '\n' + run.stdout)
  if (expectedText !== undefined && expectedText !== '') {
    assert.match(run.stdout, new RegExp(expectedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
}

async function main() {
  assert.ok(existsSync(join(repoRoot, 'docs', 'design.md')), 'script must run inside maximinke repository')
  const keep = process.env.MINKE_KEEP_TMP === '1'
  const homeDir = mkdtempSync(join(tmpdir(), 'maximinke-step5a-'))
  setupProfile(homeDir)
  console.log('isolated DSH_HOME: ' + homeDir)

  try {
    // ---- Default bundle patch does not enable Step 5A ----
    {
      const patch = readFileSync(join(bundleRoot, 'cordis.patch.yml'), 'utf8')
      const activeLines = patch.split('\n').filter((line) => {
        const trimmed = line.trim()
        return trimmed !== '' && !trimmed.startsWith('#')
      })
      assert.equal(activeLines.some((line) => line.includes('dsh-plugin-async')), false,
        'default cordis.patch.yml must only mention the optional async plugin in comments/examples')
      assert.equal(activeLines.some((line) => line.includes('async')), false)
      assert.equal(activeLines.some((line) => line.includes('dsh-plugin-tool-search')), true,
        'default cordis.patch.yml keeps Step 4 tool-search active')
      assert.equal(activeLines.some((line) => line.includes('dsh-plugin-ptc-quickjs')), true,
        'default cordis.patch.yml keeps Step 3 ptc-quickjs active')
      assert.equal(activeLines.some((line) => line.includes('ui-spike')), false,
        'default cordis.patch.yml keeps Step 7 U0 spike commented')
      recordPass('Step 5A default patch disabled', 'default cordis.patch.yml keeps Step 4 tool-search + Step 3 ptc active, Step 7 U0 spike commented, and no active async row')
    }

    // ---- Default Step 0-4 core chain starts without Step 5A ----
    {
      const logFile = join(homeDir, 'step5a-core-llm.jsonl')
      const ptcProbe = join(homeDir, 'step5a-core-ptc.jsonl')
      const searchProbe = join(homeDir, 'step5a-core-search.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ping'),
          { id: 'shell', name: 'dsh-plugin-shell', config: { probeFile: join(homeDir, 'core-shell.jsonl') } },
          { id: 'compactor', name: 'dsh-plugin-compactor', config: { enabled: true, probeFile: '' } },
          freezeRow(join(homeDir, 'step5a-core-freeze.jsonl')),
          ptcRow(ptcProbe),
          toolSearchRow(searchProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-core-absent.yml', patch, ['ping without async'])
      assertRunOk(run, 'pong')
      assert.equal(run.stdout.trim(), 'pong')
      assert.equal(existsSync(join(homeDir, 'step5a-absent-async.jsonl')), false)
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 1)
      assert.deepEqual(calls[0].tools.map((tool) => tool.name), ['run_code'],
        'Step 3 + Step 4 folded view exposes only run_code at the top level')
      assert.equal(calls[0].tools.some((tool) => tool.name === 'wait'), false, 'async tools absent when not mounted')
      const ptcRows = parseJsonLines(ptcProbe)
      assert.ok(ptcRows.some((row) => row.event === 'view-snapshot'))
      assert.equal(ptcRows.find((row) => row.event === 'dispose').poolAfter.disposed, true)
      const searchRows = parseJsonLines(searchProbe)
      assert.equal(searchRows.filter((row) => row.event === 'view-transform').length, 0,
        'below threshold tool-search passes the catalog through unchanged (no transform probe)')
      assert.ok(searchRows.some((row) => row.event === 'apply'))
      assert.equal(searchRows.find((row) => row.event === 'dispose').remainingProviders, 0)
      recordPass('Step 0-4 default core start without Step 5A', 'headless returned pong with shell/compactor/prefix-freeze/tool-search/ptc-quickjs; folded top-level tools=[run_code]; no async tools; both plugins disposed cleanly')
    }

    // ---- Patch-loaded async lifecycle: apply/dispose at process exit, tool names, services ----
    {
      const logFile = join(homeDir, 'step5a-lifecycle-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-lifecycle-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-lifecycle-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-lifecycle'),
          fixtureAsyncRow(fixtureProbe, { mode: 'lifecycle' }),
          asyncRow(asyncProbe, { wakeMaxConsecutiveWakes: 2 }),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-lifecycle.yml', patch, ['async lifecycle task'])
      assertRunOk(run, 'async-lifecycle-finished')
      const probe = parseJsonLines(asyncProbe)
      const events = probe.map((entry) => entry.event)
      assert.equal(events.filter((event) => event === 'apply').length, 1)
      assert.equal(events.filter((event) => event === 'dispose').length, 1)
      const disposeEntry = probe.find((entry) => entry.event === 'dispose')
      assert.equal(disposeEntry.after.wait.activeWaits, 0)
      assert.equal(disposeEntry.after.wait.edges, 0)
      assert.equal(disposeEntry.after.wait.activeTimers, 0)
      assert.equal(disposeEntry.after.monitors.monitors, 0)
      assert.equal(disposeEntry.after.monitors.childProcesses, 0)
      assert.equal(disposeEntry.after.monitors.timers, 0)
      assert.equal(disposeEntry.after.wake.dedupeEntries, 0)
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 1)
      const toolNames = calls[0].tools.map((tool) => tool.name)
      for (const expectedTool of ['wait', 'monitor', 'monitor_cancel']) {
        assert.equal(toolNames.filter((name) => name === expectedTool).length, 1, 'exactly one ' + expectedTool + ' registration')
      }
      for (const nativeName of ['wait_agent', 'job_output', 'send_message']) {
        assert.ok(toolNames.filter((name) => name === nativeName).length <= 1,
          nativeName + ' must not be duplicated by the async plugin')
      }
      recordPass('Step 5A headless load/unload', 'patch-loaded plugin applied and disposed once with zero wait/monitor/wake residue; native named tools distinct from upstream built-ins')
    }

    // ---- wait inbox: pre-arrived pending not consumed and delivered in the next step ----
    {
      const logFile = join(homeDir, 'step5a-wait-inbox-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-wait-inbox-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-wait-inbox-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-wait-inbox'),
          fixtureAsyncRow(fixtureProbe, { mode: 'wait-inbox' }),
          asyncRow(asyncProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-wait-inbox.yml', patch, ['wait inbox task'])
      assertRunOk(run, 'async-wait-inbox-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 2)
      const toolResult = toolMessages(calls[1])[0]
      assert.ok(toolResult)
      assert.match(messageText(toolResult), /"status":"inbox"/)
      assert.match(messageText(toolResult), /"message_source":"fixture-test"/)
      assert.match(messageText(toolResult), /pending inbox fixture/)
      const delivered = userMessages(calls[1]).find((message) => messageText(message).includes('pending-inbox-msg'))
      assert.ok(delivered, 'pending inbox message must be delivered to the model in the next step')
      assert.equal(delivered.source.kind, 'fixture-test')
      const fixtureRows = parseJsonLines(fixtureProbe)
      const afterWait = fixtureRows.find((row) => row.kind === 'inbox-after-wait')
      assert.ok(afterWait)
      assert.ok(afterWait.pendingNextStep.length >= 1, 'wait must not consume inbox')
      assert.ok(afterWait.pendingSources.includes('fixture-test'))
      const waitProbe = parseJsonLines(asyncProbe)
      const waitEnd = waitProbe.find((row) => row.event === 'wait-end' && row.kind === 'inbox')
      assert.ok(waitEnd)
      assert.equal(waitEnd.status, 'inbox')
      assert.equal(waitEnd.edges, 0)
      assert.equal(waitEnd.activeWaits, 0)
      assert.equal(waitEnd.activeTimers, 0)
      recordPass('Step 5A wait inbox (pending pre-arrived)', 'pending input returned immediately without consumption; next model step received the message; zero edges/timers')
    }

    // ---- wait job ends early on user steer; monitor cancel inline ----
    {
      const logFile = join(homeDir, 'step5a-wait-steer-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-wait-steer-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-wait-steer-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-wait-steer'),
          fixtureAsyncRow(fixtureProbe, { mode: 'wait-steer' }),
          asyncRow(asyncProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-wait-steer.yml', patch, ['wait steer task'])
      assertRunOk(run, 'async-wait-steer-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 4)
      const waitToolResult = toolMessages(calls[2]).find((message) => messageText(message).includes('"status":"interrupted"'))
      assert.ok(waitToolResult, 'wait job result must report an early user-steer interruption')
      const waitResultText = messageText(waitToolResult)
      assert.match(waitResultText, /"reason":"user-steered"/)
      assert.match(waitResultText, /"job_status":"running"/)
      const steerDelivered = userMessages(calls[2]).find((message) => messageText(message).includes('user-steer-now'))
      assert.ok(steerDelivered)
      assert.equal(steerDelivered.source.kind, 'user')
      const cancelResult = toolMessages(calls[3]).find((message) => messageText(message).includes('"cancelled":true'))
      assert.ok(cancelResult, 'monitor_cancel must cancel the long monitor')
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.some((row) => row.kind === 'fixture-steer-injected'))
      const asyncRows = parseJsonLines(asyncProbe)
      const waitStart = asyncRows.find((row) => row.event === 'wait-start' && row.kind === 'job')
      const waitEnd = asyncRows.find((row) => row.event === 'wait-end' && row.kind === 'job')
      assert.ok(waitStart && waitEnd)
      assert.equal(waitEnd.status, 'interrupted')
      assert.ok(waitEnd.elapsedMs < 5000, 'steer must interrupt long wait quickly, not run the 60s timeout')
      assert.equal(waitEnd.edges, 0)
      const cancelProbe = asyncRows.find((row) => row.event === 'monitor-cancel')
      assert.ok(cancelProbe && cancelProbe.cancelled === true)
      const disposeEntry = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(disposeEntry.after.monitors.monitors, 0)
      assert.equal(disposeEntry.after.monitors.childProcesses, 0)
      recordPass('Step 5A wait job + user steer + monitor cancel', 'user steer ended a 60s job wait in <5s as interrupted; job stayed running; cancel stopped the monitor with no residue')
    }

    // ---- wait approval: pending asked then decided event ----
    {
      const logFile = join(homeDir, 'step5a-wait-approval-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-wait-approval-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-wait-approval-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-wait-approval'),
          fixtureAsyncRow(fixtureProbe, { mode: 'wait-approval' }),
          asyncRow(asyncProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-wait-approval.yml', patch, ['wait approval task'])
      assertRunOk(run, 'async-wait-approval-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 2)
      const resultText = messageText(toolMessages(calls[1])[0])
      assert.match(resultText, /"status":"approval"/)
      assert.match(resultText, /"approval_outcome":"rejected"/)
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.some((row) => row.kind === 'fixture-approval-asked'))
      assert.ok(fixtureRows.some((row) => row.kind === 'fixture-approval-decided'))
      const approvalEvents = fixtureRows.filter((row) => row.kind === 'approval-event')
      assert.equal(approvalEvents.filter((row) => row.type === 'approval/asked').length, 1)
      assert.equal(approvalEvents.filter((row) => row.type === 'approval/decided').length, 1)
      const waitEnd = parseJsonLines(asyncProbe).find((row) => row.event === 'wait-end' && row.kind === 'approval')
      assert.equal(waitEnd.status, 'approval')
      assert.equal(waitEnd.activeWaits, 0)
      recordPass('Step 5A wait approval', 'pending approval asked event observed; decided outcome returned as a normal result without consuming resources')
    }

    // ---- unload while a wait is pending: immediate cancellation, repeated dispose idempotent ----
    {
      const logFile = join(homeDir, 'step5a-unload-wait-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-unload-wait-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-unload-wait-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-unload-wait'),
          fixtureAsyncRow(fixtureProbe, {
            mode: 'unload-wait', mountAsync: true, asyncProbeFile: asyncProbe, unloadDelayMs: 80,
          }),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-unload-wait.yml', patch, ['unload pending wait'])
      assertRunOk(run, 'async-unload-wait-finished')
      assert.ok(run.elapsedMs < 15000, 'pending wait unload must not hang the process; elapsed=' + run.elapsedMs)
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 2)
      const toolResultText = messageText(toolMessages(calls[1])[0])
      assert.match(toolResultText, /plugin was unloaded/)
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.some((row) => row.kind === 'async-plugin-mounted' && row.servicePresent === true))
      const unloadDone = fixtureRows.find((row) => row.kind === 'async-unload-done')
      assert.ok(unloadDone)
      assert.equal(unloadDone.serviceAfter, true)
      assert.equal(unloadDone.waitAfter, true)
      assert.equal(unloadDone.monitorsAfter, true)
      assert.equal(unloadDone.wakeAfter, true)
      assert.ok(fixtureRows.some((row) => row.kind === 'async-repeat-dispose-ok'))
      const toolRow = fixtureRows.find((row) => row.kind === 'tool-result' && row.toolName === 'wait')
      assert.ok(toolRow)
      assert.equal(toolRow.isError, true)
      assert.equal(toolRow.errorCode, 'WAIT_CANCELLED')
      const asyncRows = parseJsonLines(asyncProbe)
      assert.equal(asyncRows.filter((row) => row.event === 'apply').length, 1)
      assert.equal(asyncRows.filter((row) => row.event === 'dispose').length, 1, 'repeated dispose must stay idempotent')
      const waitError = asyncRows.find((row) => row.event === 'wait-error' && row.kind === 'inbox')
      assert.ok(waitError)
      assert.equal(waitError.code, 'WAIT_CANCELLED')
      assert.ok(waitError.elapsedMs < 5000, 'unloaded wait must cancel immediately')
      const disposeEntry = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(disposeEntry.after.wait.activeWaits, 0)
      assert.equal(disposeEntry.after.wait.edges, 0)
      assert.equal(disposeEntry.after.wait.activeTimers, 0)
      recordPass('Step 5A unload during pending wait', 'wait cancelled with WAIT_CANCELLED in <5s; services removed; repeated dispose no-op; one dispose probe; zero leftover edges/timers')
    }

    // ---- unload while a monitor is running: no orphan process/job ----
    {
      const logFile = join(homeDir, 'step5a-unload-monitor-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-unload-monitor-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-unload-monitor-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-unload-monitor'),
          fixtureAsyncRow(fixtureProbe, {
            mode: 'unload-monitor', mountAsync: true, asyncProbeFile: asyncProbe, unloadDelayMs: 80,
          }),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-unload-monitor.yml', patch, ['unload running monitor'])
      assertRunOk(run, 'async-unload-monitor-finished')
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.some((row) => row.kind === 'async-plugin-mounted' && row.servicePresent === true))
      const observation = fixtureRows.find((row) => row.kind === 'monitor-unload-observation')
      assert.ok(observation)
      assert.equal(observation.serviceAfter, true)
      assert.equal(observation.monitorJobsAfter, 0)
      const asyncRows = parseJsonLines(asyncProbe)
      const startEntry = asyncRows.find((row) => row.event === 'monitor-start')
      assert.ok(startEntry)
      const monitorsDispose = asyncRows.find((row) => row.event === 'monitors-dispose')
      assert.ok(monitorsDispose)
      assert.ok(monitorsDispose.before.childProcesses >= 1)
      assert.equal(monitorsDispose.after.monitors, 0)
      assert.equal(monitorsDispose.after.childProcesses, 0)
      assert.equal(monitorsDispose.after.timers, 0)
      assert.equal(monitorsDispose.after.waiters, 0)
      const disposeEntry = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(disposeEntry.after.monitors.monitors, 0)
      assert.equal(disposeEntry.after.monitors.childProcesses, 0)
      recordPass('Step 5A unload during running monitor', 'monitor process/job/timer cleared; monitor job count 0 after unload; zero orphans')
    }

    // ---- monitor lines: SessionEvent-before-delivery, projection consistency, fork and replay ----
    {
      const logFile = join(homeDir, 'step5a-monitor-lines-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-monitor-lines-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-monitor-lines-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-monitor-lines'),
          fixtureAsyncRow(fixtureProbe, {
            mode: 'monitor-lines', forkCheckTurn: 1, logProjectionAtStop: true,
          }),
          asyncRow(asyncProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-monitor-lines.yml', patch, ['watch monitor lines'])
      assertRunOk(run, 'async-monitor-lines-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 3)
      const sessionId = calls[0].sessionId
      assert.ok(sessionId)
      const wakeMessages = allWakeMessages(calls)
      assert.ok(wakeMessages.some((entry) => entry.text.includes('mon-alpha')))
      assert.ok(wakeMessages.some((entry) => entry.text.includes('mon-beta')))
      assert.ok(wakeMessages.every((entry) => entry.source.kind === 'wake'))
      assert.equal(allMessagesWithSource(calls, 'tool-jobs').length, 0, 'monitor internal waiter suppresses duplicate tool-jobs notices')
      const fixtureRows = parseJsonLines(fixtureProbe)
      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      const monitorLineRecords = pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event' && row.data.eventKind === 'line')
      assert.deepEqual(monitorLineRecords.map((row) => row.data.text), ['mon-alpha', 'mon-beta'])
      assert.deepEqual(monitorLineRecords.map((row) => row.data.lineIndex), [1, 2])
      assert.ok(pluginRecords.every((row) => row.ignorable === true))
      const projectionStateRow = fixtureRows.find((row) => row.kind === 'projection-state' && row.turn === 1)
      assert.ok(projectionStateRow)
      const expectedState = foldPluginRecords(fixtureRows)
      const loggedState = projectionStateRow.state
      assert.equal(loggedState.monitorEvents.length, expectedState.monitorEvents.length)
      assert.deepEqual(loggedState.monitorEvents.map((entry) => entry.text), expectedState.monitorEvents.map((entry) => entry.text))
      assert.equal(loggedState.wakeCount, expectedState.wakeCount)
      assert.deepEqual(loggedState.monitors, expectedState.monitors)
      const forkRow = fixtureRows.find((row) => row.kind === 'async-fork')
      assert.ok(forkRow)
      assert.equal(forkRow.messagesEqual, true)
      assert.equal(forkRow.headerEqual, true)
      assert.equal(forkRow.toolHistoryEqual, true)
      assert.equal(forkRow.projectionEqual, true)
      assert.equal(forkRow.parentWakeCount, forkRow.childWakeCount)
      assert.equal(forkRow.parentMonitorEvents, forkRow.childMonitorEvents)
      assert.ok(forkRow.inheritedEventCount > 0)
      assert.equal(forkRow.childInheritedEventCountInState, forkRow.inheritedEventCount)

      // Cold replay of the same session: projection equals the folded log state and history is model-visible.
      const replayLog = join(homeDir, 'step5a-monitor-replay-llm.jsonl')
      const replayProbe = join(homeDir, 'step5a-monitor-replay-fixture.jsonl')
      const replayPatch = patchYaml({
        rows: [
          llmRow(replayLog, 'async-replay'),
          fixtureAsyncRow(replayProbe, { mode: 'replay', logProjectionReplay: true }),
          asyncRow(join(homeDir, 'step5a-monitor-replay-async.jsonl')),
        ],
      })
      const replayRun = runHeadless(homeDir, 'step5a-monitor-replay.yml', replayPatch, ['--session-id', sessionId, 'replay session'])
      assertRunOk(replayRun, 'async-replay-finished')
      const replayRows = parseJsonLines(replayProbe)
      const replayStateRow = replayRows.find((row) => row.kind === 'projection-replay')
      assert.ok(replayStateRow)
      assert.equal(JSON.stringify(stripInherited(replayStateRow.state)), JSON.stringify(stripInherited(expectedState)))
      const replayCalls = mainCalls(replayLog)
      assert.ok(replayCalls.length >= 1)
      assert.ok(allWakeMessages(replayCalls).some((entry) => entry.text.includes('mon-alpha')),
        'replayed session keeps wake messages in model-visible history')
      recordPass('Step 5A monitor lines + projection/fork/replay', '2 line events logged before delivery; projection fold matched log; fork and cold replay projection equal; model-visible wake history preserved')
    }

    // ---- monitor deadline: one notice, stopped without reopening ----
    {
      const logFile = join(homeDir, 'step5a-monitor-deadline-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-monitor-deadline-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-monitor-deadline-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-monitor-deadline'),
          fixtureAsyncRow(fixtureProbe, { mode: 'monitor-deadline', logProjectionAtStop: true }),
          asyncRow(asyncProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-monitor-deadline.yml', patch, ['watch monitor deadline'])
      assertRunOk(run, 'async-monitor-deadline-finished')
      const calls = mainCalls(logFile)
      assert.ok(calls.length >= 3)
      const deadlineWakeMessages = allWakeMessages(calls).filter((entry) => /deadline reached after 120 ms/.test(entry.text))
      assert.ok(deadlineWakeMessages.length >= 1)
      assert.ok(allMessagesWithSource(calls, 'tool-jobs').length === 0)
      const fixtureRows = parseJsonLines(fixtureProbe)
      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      const deadlineRecords = pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event' && row.data.eventKind === 'deadline')
      assert.equal(deadlineRecords.length, 1, 'exactly one deadline SessionEvent')
      assert.equal(pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event' && row.data.eventKind === 'closed').length, 0)
      assert.equal(pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event' && row.data.eventKind === 'cancelled').length, 0)
      const deadlineWakeRecords = pluginRecords.filter((row) => row.type === 'plugin:async/wake' && /:deadline$/.test(String(row.data.dedupeKey)))
      assert.equal(deadlineWakeRecords.length, 1, 'exactly one deadline wake record')
      assert.equal(deadlineWakeRecords[0].data.reason, 'monitor')
      const expectedState = foldPluginRecords(fixtureRows)
      const loggedState = fixtureRows.find((row) => row.kind === 'projection-state').state
      const deadlineMonitorId = deadlineRecords[0].data.monitorId
      assert.equal(loggedState.monitors[deadlineMonitorId].deadlineCount, 1)
      assert.deepEqual(loggedState.monitors, expectedState.monitors)
      const asyncRows = parseJsonLines(asyncProbe)
      const disposeEntry = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(disposeEntry.after.monitors.monitors, 0)
      assert.equal(disposeEntry.after.monitors.timers, 0)
      recordPass('Step 5A monitor deadline', 'exactly one deadline event/wake and one notice; no closed/cancelled reopen; projection matches log; no duplicate job notice')
    }

    // ---- monitor permission: policy deny, approval rejected, approval allowed-once ----
    {
      const logFile = join(homeDir, 'step5a-monitor-permission-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-monitor-permission-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-monitor-permission-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-monitor-permission'),
          fixtureAsyncRow(fixtureProbe, { mode: 'monitor-permission' }),
          asyncRow(asyncProbe),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-monitor-permission.yml', patch, ['monitor permission task'])
      assertRunOk(run, 'async-monitor-permission-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 5)
      const deniedResult = toolMessages(calls[1]).find((message) => messageText(message).includes('denied by fixture policy'))
      assert.ok(deniedResult, 'pre-execute deny blocks monitor before execution')
      const rejectedResult = toolMessages(calls[2]).find((message) => messageText(message).includes('rejected'))
      assert.ok(rejectedResult)
      const approvedResult = toolMessages(calls[3]).find((message) => messageText(message).includes('"monitor_id"'))
      assert.ok(approvedResult, 'approval allowed-once starts the monitor')
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.equal(fixtureRows.filter((row) => row.kind === 'fixture-policy-deny').length, 1)
      assert.equal(fixtureRows.filter((row) => row.kind === 'fixture-policy-ask').length, 2)
      assert.equal(fixtureRows.filter((row) => row.kind === 'fixture-approval-request').length, 2)
      const approvalEvents = fixtureRows.filter((row) => row.kind === 'approval-event')
      const asked = approvalEvents.filter((row) => row.type === 'approval/asked')
      const decided = approvalEvents.filter((row) => row.type === 'approval/decided')
      assert.equal(asked.length, 2, 'denied policy never reaches approval seam')
      assert.equal(decided.length, 2)
      assert.deepEqual(decided.map((row) => row.outcome), ['rejected', 'allowed-once'])
      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      const lineRecords = pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event' && row.data.eventKind === 'line')
      assert.equal(lineRecords.length, 1)
      assert.match(lineRecords[0].data.text, /^approved/)
      const asyncRows = parseJsonLines(asyncProbe)
      assert.equal(asyncRows.filter((row) => row.event === 'monitor-start').length, 1, 'only approved monitor starts')
      const disposeEntry = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(disposeEntry.after.monitors.monitors, 0)
      recordPass('Step 5A monitor permissions/approval', 'pre-execute deny blocked; approval rejected failed closed; approval allowed-once started the only monitor and emitted approved line')
    }

    // ---- wake: busy inject, idle followup, budget degrade, user input budget restore, forged source, fork ----
    {
      const logFile = join(homeDir, 'step5a-wake-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-wake-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-wake-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-wake'),
          fixtureAsyncRow(fixtureProbe, {
            mode: 'wake',
            busyWakeOnTool: true,
            forgedWake: true,
            idleWakeAfterTurn: 1,
            secondIdleWake: true,
            wakeMaxConsecutiveWakes: 1,
            forkCheckTurn: 2,
            logProjectionAtStop: true,
          }),
          asyncRow(asyncProbe, { wakeMaxConsecutiveWakes: 1, wakeDedupeWindowMs: 30000 }),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-wake.yml', patch, ['wake policy task'])
      assertRunOk(run, 'async-wake-idle-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 3, 'turn 1 two steps + turn 2 one step; degraded wake opens no turn')
      const busyWakeMessage = allWakeMessages([calls[1]]).find((entry) => entry.text.includes('busy-wake-inject'))
      assert.ok(busyWakeMessage, 'busy wake inject enters the next step without a new Turn')
      assert.equal(busyWakeMessage.source.wakeReason, 'monitor')
      assert.notEqual(busyWakeMessage.source.kind, 'user')
      const idleWakeMessage = allWakeMessages([calls[2]]).find((entry) => entry.text.includes('idle-wake-followup'))
      assert.ok(idleWakeMessage, 'idle wake followup opens the next Turn')
      assert.equal(idleWakeMessage.source.wakeReason, 'background_task')
      assert.equal(allWakeMessages(calls).some((entry) => entry.text.includes('forged-user')), false)
      assert.equal(allWakeMessages(calls).some((entry) => entry.text.includes('forged-unknown')), false)
      const fixtureRows = parseJsonLines(fixtureProbe)
      const busyWake = fixtureRows.find((row) => row.kind === 'busy-wake')
      assert.ok(busyWake)
      assert.equal(busyWake.outcome, 'inject')
      assert.equal(busyWake.delivery, 'inject')
      assert.equal(busyWake.statusDuring, 'running')
      assert.equal(busyWake.turnCountBefore, 1)
      assert.equal(busyWake.turnCountAfter, 1, 'busy inject did not open a new Turn')
      const idleWake = fixtureRows.find((row) => row.kind === 'idle-wake')
      assert.ok(idleWake)
      assert.equal(idleWake.outcome, 'followup')
      assert.equal(idleWake.delivery, 'followup')
      assert.equal(idleWake.statusAfter, 'running')
      const degradedWake = fixtureRows.find((row) => row.kind === 'idle-wake-degraded')
      assert.ok(degradedWake)
      assert.equal(degradedWake.outcome, 'degraded')
      assert.equal(degradedWake.delivery, 'inject')
      assert.equal(degradedWake.budgetExhausted, true)
      assert.equal(degradedWake.turnCountBefore, 2)
      assert.equal(degradedWake.turnCountAfter, 2, 'budget-exhausted wake must not open a Turn')
      assert.equal(degradedWake.statusAfter, 'idle')
      const forgedRejected = fixtureRows.filter((row) => row.kind === 'forged-wake-rejected')
      assert.equal(forgedRejected.length, 2)
      assert.ok(forgedRejected.every((row) => row.code === 'WAKE_FORGED_SOURCE'))
      assert.equal(fixtureRows.some((row) => row.kind === 'forged-wake-not-rejected'), false)
      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      const wakeRecords = pluginRecords.filter((row) => row.type === 'plugin:async/wake')
      assert.deepEqual(wakeRecords.map((row) => row.data.outcome), ['inject', 'followup', 'degraded'])
      const turnStarts = fixtureRows.filter((row) => row.kind === 'turn-event' && row.type === 'turn/start')
      const turnEnds = fixtureRows.filter((row) => row.kind === 'turn-event' && row.type === 'turn/end')
      assert.equal(turnStarts.length, 2)
      assert.equal(turnEnds.length, 2)
      const wakeMessageRows = fixtureRows.filter((row) => row.kind === 'wake-message')
      assert.ok(wakeMessageRows.some((row) => row.text.includes('busy-wake-inject') && row.wakeReason === 'monitor'))
      assert.ok(wakeMessageRows.some((row) => row.text.includes('idle-wake-followup') && row.wakeReason === 'background_task'))
      assert.equal(wakeMessageRows.some((row) => row.text.includes('idle-wake-degraded')), false,
        'degraded inject stays pending without a Turn and is not claimed')
      const expectedState = foldPluginRecords(fixtureRows)
      const projectionRows = fixtureRows.filter((row) => row.kind === 'projection-state')
      const stopState = projectionRows.find((row) => row.turn === 2)?.state
      assert.ok(stopState)
      assert.equal(stopState.wakeOutcomes.followup, 1)
      assert.equal(stopState.wakeOutcomes.inject, 1)
      assert.equal(stopState.wakeOutcomes.degraded, 0, 'degraded wake occurs after turn 2 stops')
      assert.equal(expectedState.wakeOutcomes.degraded, 1)
      assert.equal(expectedState.wakeCount, 3)
      const forkRow = fixtureRows.find((row) => row.kind === 'async-fork')
      assert.ok(forkRow)
      assert.equal(forkRow.messagesEqual, true)
      assert.equal(forkRow.headerEqual, true)
      assert.equal(forkRow.toolHistoryEqual, true)
      assert.equal(forkRow.projectionEqual, true)
      assert.equal(forkRow.parentWakeCount, forkRow.childWakeCount)
      const asyncRows = parseJsonLines(asyncProbe)
      assert.equal(asyncRows.filter((row) => row.event === 'wake-rejected').length, 2)
      const wakeEnds = asyncRows.filter((row) => row.event === 'wake-deliver')
      assert.deepEqual(wakeEnds.map((row) => row.outcome), ['inject', 'followup', 'degraded'])
      const disposeEntry = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(disposeEntry.after.wake.dedupeEntries, 0)
      recordPass('Step 5A wake policy', 'busy inject no new Turn; idle followup new Turn; budget exhausted degraded inject; forged sources rejected; projection/fork consistent')
    }

    // ---- wake silent Turn metadata (system-only, empty visible text) ----
    {
      const logFile = join(homeDir, 'step5a-wake-silent-llm.jsonl')
      const asyncProbe = join(homeDir, 'step5a-wake-silent-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-wake-silent-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'async-wake-silent'),
          fixtureAsyncRow(fixtureProbe, {
            mode: 'wake-silent', idleWakeAfterTurn: 1, logProjectionAtStop: true, forkCheckTurn: 2,
          }),
          asyncRow(asyncProbe, { wakeMaxConsecutiveWakes: 5 }),
        ],
      })
      const run = runHeadless(homeDir, 'step5a-wake-silent.yml', patch, ['silent turn task'])
      assertRunOk(run, '')
      const calls = mainCalls(logFile)
      assert.ok(calls.length >= 3)
      const silentWakeMessage = allWakeMessages(calls).find((entry) => entry.text.includes('silent-idle-wake'))
      assert.ok(silentWakeMessage)
      assert.equal(silentWakeMessage.source.wakeReason, 'background_task')
      const fixtureRows = parseJsonLines(fixtureProbe)
      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      const turnMetaRecords = pluginRecords.filter((row) => row.type === 'plugin:async/turn-meta')
      assert.ok(turnMetaRecords.length >= 1)
      const silentMeta = turnMetaRecords.find((row) => row.data.turn === 2)
      assert.ok(silentMeta, 'second (system-woken) turn records metadata')
      assert.equal(silentMeta.data.silent, true)
      assert.deepEqual(silentMeta.data.wakeReasons, ['background_task'])
      assert.equal(silentMeta.data.consumedUserInput, false)
      assert.equal(silentMeta.data.visibleText, false)
      const asyncRows = parseJsonLines(asyncProbe)
      const turnMetaProbe = asyncRows.find((row) => row.event === 'turn-meta' && row.turn === 2)
      assert.ok(turnMetaProbe)
      assert.equal(turnMetaProbe.silent, true)
      const expectedState = foldPluginRecords(fixtureRows)
      const silentState = expectedState.silentTurns.find((entry) => entry.turn === 2)
      assert.ok(silentState && silentState.silent === true)
      const forkRow = fixtureRows.find((row) => row.kind === 'async-fork')
      assert.ok(forkRow)
      assert.equal(forkRow.projectionEqual, true)
      assert.equal(forkRow.parentSilentTurns, forkRow.childSilentTurns)
      recordPass('Step 5A silent Turn metadata', 'system-only idle wake with empty model text recorded silent=true; user/visible turns excluded; fork projection matches')
    }

    // ---- Step 4 tool-search + Step 3 PTC coexist while 5A is enabled ----
    {
      const logFile = join(homeDir, 'step5a-step4-coexist-llm.jsonl')
      const ptcProbe = join(homeDir, 'step5a-step4-coexist-ptc.jsonl')
      const freezeProbe = join(homeDir, 'step5a-step4-coexist-freeze.jsonl')
      const searchProbe = join(homeDir, 'step5a-step4-coexist-search.jsonl')
      const asyncProbe = join(homeDir, 'step5a-step4-coexist-async.jsonl')
      const eventProbe = join(homeDir, 'step5a-step4-coexist-events.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'tool-search-80'),
          freezeRow(freezeProbe),
          ptcRow(ptcProbe),
          toolSearchRow(searchProbe),
          asyncRow(asyncProbe),
          {
            id: 'verify-probe',
            name: '@dsh-fixture/verify-probe',
            config: {
              logFile: eventProbe,
              mockToolCount: 80,
              followupAfterTurn: 1,
              followupText: 'search next turn marker',
            },
          },
        ],
      })
      const run = runHeadless(homeDir, 'step5a-step4-coexist.yml', patch, ['step4 coexist with async'], { cwd: homeDir })
      assertRunOk(run, 'tool-search-next-turn-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 5, 'turn 1 three steps plus turn 2 two steps')
      const turn1 = calls.slice(0, 3)
      const turn2 = calls.slice(3, 5)
      for (const entry of calls) {
        assert.equal(entry.tools.length, 1, 'folded view exposes only run_code')
        assert.equal(entry.tools[0].name, 'run_code')
      }
      assert.equal(JSON.stringify(turn1[1].tools), JSON.stringify(turn1[0].tools))
      assert.equal(JSON.stringify(turn1[2].tools), JSON.stringify(turn1[0].tools))
      assert.match(turn1[0].tools[0].description, /search_tools/)
      assert.doesNotMatch(turn1[0].tools[0].description, /fixture_tool_42/)
      assert.match(turn2[0].tools[0].description, /fixture_tool_42/)
      assert.match(toolMessageText(turn1[2].messages), /"availableInCurrentTurn":false/)
      assert.match(toolMessageText(turn2[1].messages), /"activated":true/)

      const searchRows = parseJsonLines(searchProbe)
      const transforms = searchRows.filter((row) => row.event === 'view-transform')
      assert.ok(transforms.length >= 2)
      assert.equal(transforms[0].selectedCount, 1)
      assert.deepEqual(transforms[0].selectedTools, ['search_tools'])
      assert.equal(transforms[0].triggeredBy, 'tool-count')
      assert.equal(searchRows.filter((row) => row.event === 'activation-persisted').length, 1)
      assert.equal(searchRows.find((row) => row.event === 'dispose').remainingProviders, 0)

      const ptcRows = parseJsonLines(ptcProbe)
      const snaps = ptcRows.filter((row) => row.event === 'view-snapshot' && row.sessionId !== null)
      assert.ok(snaps.length >= 2)
      assert.ok(snaps[0].seamProviderIds.includes('tool-search'))
      assert.equal(ptcRows.find((row) => row.event === 'dispose').poolAfter.disposed, true)

      const asyncRows = parseJsonLines(asyncProbe)
      assert.equal(asyncRows.filter((row) => row.event === 'apply').length, 1)
      assert.equal(asyncRows.filter((row) => row.event === 'dispose').length, 1)
      const asyncDispose = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(asyncDispose.after.wait.activeWaits, 0)
      assert.equal(asyncDispose.after.monitors.monitors, 0)
      recordPass('Step 5A enabled coexists with Step 4 tool-search + Step 3 PTC',
        'default core rows with async enabled: 80-tool search fold stays constant-size, turn 1 frozen, turn 2 activation/call works, top-level tools=[run_code], all plugins dispose cleanly')
    }

    // ---- 5A in-process unload does not affect Step 4 tool-search + PTC coexistence ----
    {
      const logFile = join(homeDir, 'step5a-step4-unload-llm.jsonl')
      const ptcProbe = join(homeDir, 'step5a-step4-unload-ptc.jsonl')
      const freezeProbe = join(homeDir, 'step5a-step4-unload-freeze.jsonl')
      const searchProbe = join(homeDir, 'step5a-step4-unload-search.jsonl')
      const asyncProbe = join(homeDir, 'step5a-step4-unload-async.jsonl')
      const fixtureProbe = join(homeDir, 'step5a-step4-unload-fixture.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'tool-search-80'),
          freezeRow(freezeProbe),
          ptcRow(ptcProbe),
          toolSearchRow(searchProbe),
          fixtureAsyncRow(fixtureProbe, {
            mode: 'core-unload', mountAsync: true, asyncProbeFile: asyncProbe, unloadDelayMs: 0,
          }),
          {
            id: 'verify-probe',
            name: '@dsh-fixture/verify-probe',
            config: {
              logFile: join(homeDir, 'step5a-step4-unload-events.jsonl'),
              mockToolCount: 80,
              followupAfterTurn: 1,
              followupText: 'search next turn marker',
            },
          },
        ],
      })
      const run = runHeadless(homeDir, 'step5a-step4-unload.yml', patch, ['step4 coexist during async unload'], { cwd: homeDir })
      assertRunOk(run, 'tool-search-next-turn-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 5, 'async unload during turn 1 search must not break the 5-step Step 4 flow')
      for (const entry of calls) {
        assert.equal(entry.tools.length, 1, 'PTC remains sole top-level provider')
        assert.equal(entry.tools[0].name, 'run_code')
      }
      assert.match(calls[0].tools[0].description, /search_tools/)
      assert.match(calls[3].tools[0].description, /fixture_tool_42/)
      assert.doesNotMatch(calls[3].tools[0].description, /wait|monitor/)
      assert.match(toolMessageText(calls[2].messages), /"availableInCurrentTurn":false/)
      assert.match(toolMessageText(calls[4].messages), /"activated":true/)

      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.some((row) => row.kind === 'async-plugin-mounted' && row.servicePresent === true))
      const observation = fixtureRows.find((row) => row.kind === 'core-unload-observation')
      assert.ok(observation)
      assert.equal(observation.serviceAfter, true)
      assert.equal(observation.waitAfter, true)
      assert.equal(observation.monitorsAfter, true)
      assert.equal(observation.wakeAfter, true)
      const unloadDone = fixtureRows.find((row) => row.kind === 'async-unload-done')
      assert.ok(unloadDone && unloadDone.serviceAfter === true)

      const asyncRows = parseJsonLines(asyncProbe)
      assert.equal(asyncRows.filter((row) => row.event === 'apply').length, 1)
      assert.equal(asyncRows.filter((row) => row.event === 'dispose').length, 1, 'repeated dispose stays idempotent')
      const asyncDispose = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(asyncDispose.after.wait.activeWaits, 0)
      assert.equal(asyncDispose.after.wait.edges, 0)
      assert.equal(asyncDispose.after.wait.activeTimers, 0)
      assert.equal(asyncDispose.after.monitors.monitors, 0)
      assert.equal(asyncDispose.after.wake.dedupeEntries, 0)

      const searchRows = parseJsonLines(searchProbe)
      assert.equal(searchRows.filter((row) => row.event === 'activation-persisted').length, 1,
        'tool-search activation persisted even though 5A unloaded in the same turn')
      assert.equal(searchRows.find((row) => row.event === 'dispose').remainingProviders, 0)
      const ptcRows = parseJsonLines(ptcProbe)
      assert.equal(ptcRows.find((row) => row.event === 'dispose').poolAfter.disposed, true)
      const freezeDispose = parseJsonLines(freezeProbe).find((row) => row.event === 'dispose')
      assert.equal(freezeDispose.remainingSnapshots, 0)
      recordPass('Step 5A unload leaves Step 4 tool-search + PTC intact',
        'async child disposed during turn 1 search: services removed and async residue zero; Step 4 turn 1 freeze + turn 2 activation/call still complete with top-level tools=[run_code]')
    }

  } finally {
    if (!keep) rmSync(homeDir, { recursive: true, force: true })
    else console.log('kept DSH_HOME: ' + homeDir)
  }
}

main().catch((error) => {
  console.error('VERIFY STEP 5A FAILED: ' + (error?.stack ?? error))
  process.exitCode = 1
})
