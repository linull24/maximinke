#!/usr/bin/env node
/**
 * Isolated real-dsh verification for maximinke Steps 0-2.
 *
 * Creates a temporary DSH_HOME with a headless profile, links the bundle's
 * packages into that profile's node_modules, mounts the deterministic
 * @mcode-fixture/verify-llm adapter, runs the real dsh CLI, asserts observable
 * results, and removes the temporary home afterwards. The user's $HOME/.dsh
 * profile and settings are never read or changed.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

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
  linkPackage(profileDir, 'dsh-plugin-mcode-shell', join(bundleRoot, 'packages', 'shell'))
  linkPackage(profileDir, 'dsh-plugin-mcode-compactor', join(bundleRoot, 'packages', 'compactor'))
  linkPackage(profileDir, 'dsh-plugin-mcode-prefix-freeze', join(bundleRoot, 'packages', 'prefix-freeze'))
  linkPackage(profileDir, '@mcode-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))
  linkPackage(profileDir, '@mcode-fixture/verify-probe', join(bundleRoot, 'tests', 'fixtures', 'verify-probe'))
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
    '    provider: mcode-fixture',
    '    model: ' + yamlScalar(model),
  ]
  if (disableBasicCompaction) {
    lines.push(
      '- id: compaction-basic',
      '  config:',
      '    auto: false',
    )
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

function fixtureRow(logFile, scenario, extra = {}) {
  return {
    id: 'verify-llm',
    name: '@mcode-fixture/verify-llm',
    config: {
      logFile,
      scenario,
      contextWindow: 128000,
      defaultMaxTokens: 4096,
      ...extra,
    },
  }
}

function runHeadless(homeDir, overlayName, patchText, args) {
  const overlayPath = join(homeDir, overlayName)
  writeFileSync(overlayPath, patchText)
  const result = spawnSync(DSH_BIN, ['--profile', 'headless', '--patch', overlayPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: homeDir },
    timeout: 180_000,
  })
  if (result.error) throw result.error
  return result
}

function parseJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line))
}

const results = []

function record(name, detail) {
  results.push({ name, detail })
  console.log('PASS ' + name + (detail ? ': ' + detail : ''))
}

async function main() {
  assert.ok(existsSync(join(repoRoot, 'docs', 'design.md')), 'script must run inside maximinke repository')
  const keep = process.env.MINKE_KEEP_TMP === '1'
  const homeDir = mkdtempSync(join(tmpdir(), 'maximinke-dsh-'))
  setupProfile(homeDir)
  console.log('isolated DSH_HOME: ' + homeDir)

  try {
    // ---- Step 0: shell apply/dispose and patch off ----
    {
      const probeFile = join(homeDir, 'shell-probe.jsonl')
      const logFile = join(homeDir, 'step0-llm.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(logFile, 'ping'),
        { id: 'mcode-shell', name: 'dsh-plugin-mcode-shell', config: { probeFile } },
      ] })
      const run = runHeadless(homeDir, 'step0-on.yml', patch, ['ping'])
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout.trim(), 'pong')
      const probe = parseJsonLines(probeFile)
      const events = probe.filter(entry => entry.plugin === 'dsh-plugin-mcode-shell').map(entry => entry.event)
      assert.deepEqual(events, ['apply', 'dispose'])
      record('Step 0 shell mount', 'real dsh --profile headless returned pong; probe=apply,dispose')
    }
    {
      const probeFile = join(homeDir, 'shell-probe-off.jsonl')
      const logFile = join(homeDir, 'step0-off-llm.jsonl')
      const patch = patchYaml({ rows: [fixtureRow(logFile, 'ping')] })
      const run = runHeadless(homeDir, 'step0-off.yml', patch, ['ping'])
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout.trim(), 'pong')
      assert.equal(existsSync(probeFile), false, 'probe file must not exist when shell row is absent')
      record('Step 0 shell disabled', 'headless started and returned pong with the shell entry absent')
    }

    if (process.env.MINKE_STEP0_ONLY === '1') return

    // ---- Step 1: compactor trigger, projection record, fork/replay, uninstall replay ----
    {
      const seedLog = join(homeDir, 'step1-seed-llm.jsonl')
      const continueLog = join(homeDir, 'step1-continue-llm.jsonl')
      const eventLog = join(homeDir, 'step1-probe.jsonl')
      const compactorProbe = join(homeDir, 'step1-compactor-probe.jsonl')
      const compactorConfig = {
        reserveTokens: 1,
        safetyMargin: 1,
        maxSummaryTokens: 0,
        contextWindowFallback: 128000,
        enabled: true,
        probeFile: compactorProbe,
      }
      const modelConfig = { contextWindow: 160, defaultMaxTokens: 20, reportedInputTokens: 400 }

      const seedPatch = patchYaml({
        disableBasicCompaction: true,
        rows: [
          fixtureRow(seedLog, 'compaction-seed', modelConfig),
          { id: 'verify-probe', name: '@mcode-fixture/verify-probe', config: { logFile: eventLog, forkCheckTurn: 2 } },
          { id: 'mcode-compactor', name: 'dsh-plugin-mcode-compactor', config: compactorConfig },
        ],
      })
      const seedRun = runHeadless(homeDir, 'step1-seed.yml', seedPatch, ['seed task'])
      assert.equal(seedRun.status, 0, seedRun.stderr)
      assert.match(seedRun.stdout, /seed answer/)
      const seedMain = parseJsonLines(seedLog).find(entry => entry.purpose === null)
      assert.ok(seedMain?.sessionId, 'seed request must identify its session')
      const sessionId = seedMain.sessionId

      const continuePatch = patchYaml({
        disableBasicCompaction: true,
        rows: [
          fixtureRow(continueLog, 'compaction-continue', modelConfig),
          { id: 'verify-probe', name: '@mcode-fixture/verify-probe', config: { logFile: eventLog, forkCheckTurn: 2 } },
          { id: 'mcode-compactor', name: 'dsh-plugin-mcode-compactor', config: compactorConfig },
        ],
      })
      const continueRun = runHeadless(homeDir, 'step1-continue.yml', continuePatch, ['--session-id', sessionId, 'continue task'])
      assert.equal(continueRun.status, 0, continueRun.stderr)
      assert.match(continueRun.stdout, /continued after compaction/)

      const compacted = parseJsonLines(compactorProbe).filter(entry => entry.event === 'compacted')
      assert.equal(compacted.length, 1, 'small reserveTokens must trigger exactly one compaction')
      assert.equal(compacted[0].recordType, 'plugin:mcode/compaction-committed')
      assert.equal(compacted[0].logicalEvent, 'mcode/compaction-committed')
      assert.equal(compacted[0].projectionSummaryPresent, true)
      assert.equal(compacted[0].projectionCutSeq, compacted[0].shadowedRange.end)
      assert.ok(compacted[0].tokensBefore > 0)
      const continueCalls = parseJsonLines(continueLog)
      const compactionCall = continueCalls.find(entry => entry.purpose === 'compaction')
      assert.ok(compactionCall, 'compactor must call ctx.llm.stream with purpose compaction')
      const compactionControl = JSON.stringify(compactionCall.messages)
      assert.match(compactionControl, /actually succeeded/)
      assert.match(compactionControl, /tried and failed \(dead ends\)/)

      const continueMain = continueCalls.find(entry => entry.purpose === null)
      assert.ok(continueMain, 'continue run must issue a main model request')
      assert.ok(continueMain.messages.some(message => message.source?.kind === 'mcode-compaction'),
        'replacement checkpoint user message must enter the model request')
      const continueRequestBytes = JSON.stringify(continueMain.messages)
      assert.match(continueRequestBytes, /<mcode-compaction-summary>/)
      assert.match(continueRequestBytes, /dead end/)
      assert.doesNotMatch(continueRequestBytes, /deterministic history payload/,
        'shadowed seed history must not enter the compacted model request')

      const eventRows = parseJsonLines(eventLog)
      const recordEvent = eventRows.find(entry => entry.kind === 'session-event' && entry.type === 'plugin:mcode/compaction-committed')
      assert.ok(recordEvent, 'ignorable compaction record must be published on the session event feed')
      assert.equal(recordEvent.ignorable, true)
      const forkRow = eventRows.find(entry => entry.kind === 'fork' && entry.turn === 2)
      assert.ok(forkRow, 'turn-stopping fork check must run')
      assert.equal(forkRow.messagesEqual, true)
      assert.equal(forkRow.headerEqual, true)
      assert.equal(forkRow.toolHistoryEqual, true)
      const run2Stop = eventRows.filter(entry => entry.kind === 'turn-stopping' && entry.turn === 2).at(-1)
      assert.ok(run2Stop)
      assert.ok(run2Stop.eventTypes.includes('compaction/summary'))
      assert.ok(run2Stop.eventTypes.includes('plugin:mcode/compaction-committed'))
      assert.ok(run2Stop.userTexts.includes('seed task'))
      assert.ok(run2Stop.assistantTextLengths.some(length => length > 500))
      record('Step 1 compactor', 'reserveTokens=1 triggered 1 compaction; record ignored=true; fork/replay equal')

      const replayLog = join(homeDir, 'step1-replay-llm.jsonl')
      const replayProbe = join(homeDir, 'step1-replay-probe.jsonl')
      const offPatch = patchYaml({
        disableBasicCompaction: true,
        rows: [
          fixtureRow(replayLog, 'compaction-continue', modelConfig),
          { id: 'verify-probe', name: '@mcode-fixture/verify-probe', config: { logFile: replayProbe } },
        ],
      })
      const replayRun = runHeadless(homeDir, 'step1-off.yml', offPatch, ['--session-id', sessionId, 'third task'])
      assert.equal(replayRun.status, 0, replayRun.stderr)
      assert.match(replayRun.stdout, /continued after compaction/)
      const replayMain = parseJsonLines(replayLog).find(entry => entry.purpose === null)
      assert.ok(replayMain, 'replay run must issue a main request')
      assert.equal(
        JSON.stringify(replayMain.messages.slice(0, continueMain.messages.length)),
        JSON.stringify(continueMain.messages),
        'cold replay without the plugin must rebuild the exact compacted request prefix',
      )
      assert.ok(replayMain.messages.some(message => message.source?.kind === 'mcode-compaction'))
      const replayRows = parseJsonLines(replayProbe)
      const replayStop = replayRows.filter(entry => entry.kind === 'turn-stopping' && entry.turn === 3).at(-1)
      assert.ok(replayStop)
      assert.ok(replayStop.eventTypes.includes('plugin:mcode/compaction-committed'))
      assert.ok(replayStop.userTexts.includes('seed task'), 'raw original user history must remain in the log')
      assert.ok(replayStop.assistantTextLengths.some(length => length > 500), 'raw original assistant history must remain in the log')
      record('Step 1 uninstall/replay', 'without compactor entry the persisted session loads and rebuilds the same compacted request; raw history intact')
    }

    if (process.env.MINKE_STEP1_ONLY === '1') return
  } finally {
    if (!keep) rmSync(homeDir, { recursive: true, force: true })
    else console.log('kept DSH_HOME: ' + homeDir)
  }
}

main().catch((error) => {
  console.error('VERIFY FAILED: ' + (error?.stack ?? error))
  process.exitCode = 1
})
