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
  return profileDir
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  throw new TypeError('unsupported test patch scalar: ' + typeof value)
}

function patchYaml({ model = 'fixture-model', rows = [] } = {}) {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: mcode-fixture',
    '    model: ' + yamlScalar(model),
    '- insert:',
  ]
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
  } finally {
    if (!keep) rmSync(homeDir, { recursive: true, force: true })
    else console.log('kept DSH_HOME: ' + homeDir)
  }
}

main().catch((error) => {
  console.error('VERIFY FAILED: ' + (error?.stack ?? error))
  process.exitCode = 1
})
