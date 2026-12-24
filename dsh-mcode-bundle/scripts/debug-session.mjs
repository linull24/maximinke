#!/usr/bin/env node
/**
 * Browser-free DSH session log debugger.
 *
 * Reads zstd-compressed session.v4.jsonl.zstd logs directly and either prints
 * a compact summary/tail or streams new error events as JSON-ish lines. This
 * replaces Playwright/DOM polling for diagnosing active agent runs.
 *
 * Usage:
 *   node scripts/debug-session.mjs inspect <sessionId|file> [--errors] [--tail N] [--json]
 *   node scripts/debug-session.mjs watch <sessionId|file> [--interval-ms 3000]
 *       [--recent-min 5] [--server-log /tmp/dsh.log]
 *
 * `watch` also follows every session under the same DSH sessions directory whose
 * mtime is recent, so newly spawned child sessions are covered automatically.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function parseArgs(argv) {
  const positional = []
  const options = { errors: false, json: false, tail: 20, intervalMs: 3000, recentMin: 5, serverLog: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--errors') options.errors = true
    else if (arg === '--json') options.json = true
    else if (arg === '--tail') options.tail = Number(argv[++i])
    else if (arg === '--interval-ms') options.intervalMs = Number(argv[++i])
    else if (arg === '--recent-min') options.recentMin = Number(argv[++i])
    else if (arg === '--server-log') options.serverLog = argv[++i]
    else if (arg === '--help' || arg === '-h') options.help = true
    else positional.push(arg)
  }
  return { positional, options }
}

function sessionsRoot() {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')
}

function findSessionFile(target) {
  if (target && existsSync(target) && statSync(target).isFile()) return resolve(target)
  const root = sessionsRoot()
  if (!existsSync(root)) throw new Error('sessions directory not found: ' + root)
  const wanted = target ?? ''
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === wanted || entry.name === 'session-' + wanted) {
          const candidate = join(full, 'session.v4.jsonl.zstd')
          if (existsSync(candidate)) return candidate
        }
        stack.push(full)
      }
    }
  }
  throw new Error('session not found: ' + target)
}

function decompressLines(file) {
  const result = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) return []
  return result.stdout.split('\n').filter((line) => line !== '')
}

function parseLine(line) {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

function toolResultError(event) {
  if (event?.type !== 'tool/result') return null
  const data = event.data ?? {}
  const message = data.message ?? {}
  const text = Array.isArray(message.content)
    ? message.content.map((part) => (part?.type === 'text' ? String(part.text ?? '') : '')).join(' ')
    : ''
  const normalized = text.replace(/\s+/g, '')
  const isError = message.isError === true
    || normalized.includes('guest_error')
    || normalized.includes('maxBuffer')
    || normalized.includes('run_codefailed')
    || normalized.includes('"ok":false')
    || normalized.includes('\\"ok\\":false')
    || /RAW_[A-Z_]*ERROR:/.test(normalized)
    || text.includes('Error:')
  if (!isError) return null
  return {
    session: fileSessionId,
    seq: event.seq,
    turn: data.turn,
    step: data.step,
    isError: message.isError === true,
    text: text.slice(0, 2000),
  }
}

let fileSessionId = ''
let lastPrinted = null

function emit(record, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(record) + '\n')
  } else {
    const text = record.text ? ' ' + record.text.replace(/\n/g, ' | ').slice(0, 1600) : ''
    process.stdout.write(`[${record.kind}] ${record.session} seq=${record.seq ?? ''} turn=${record.turn ?? ''} step=${record.step ?? ''}${text}\n`)
  }
}

function inspectEvent(event, session, asJson) {
  if (!event || typeof event !== 'object') return
  const type = event.type ?? ''
  const data = event.data ?? {}
  if (type === 'turn/end') {
    const reason = data.reason
    const kind = typeof reason === 'object' ? reason?.kind : reason
    if (kind !== 'completed') {
      emit({ kind: 'turn-end', session, seq: event.seq, turn: data.turn, reason }, asJson)
    }
    return
  }
  if (type === 'tool/result') {
    fileSessionId = session
    const error = toolResultError(event)
    if (error) emit({ kind: 'tool-error', ...error }, asJson)
    return
  }
  if (type === 'assistant/attempt' && event.error) {
    emit({ kind: 'assistant-error', session, seq: event.seq, text: JSON.stringify(event.error).slice(0, 1600) }, asJson)
    return
  }
  if (type === 'error') {
    emit({ kind: 'event-error', session, seq: event.seq, text: JSON.stringify(event).slice(0, 1600) }, asJson)
  }
}

function summarizeEvent(event) {
  if (!event || typeof event !== 'object') return null
  const type = event.type ?? ''
  const data = event.data ?? {}
  const base = `${String(event.seq ?? '').padStart(4)} ${type}`
  if (type === 'assistant/message') {
    const content = data.message?.content ?? []
    const text = content.filter((part) => part?.type === 'text' || part?.type === 'reasoning')
      .map((part) => String(part.text ?? '').replace(/\n/g, ' ').slice(0, 260)).join(' | ')
    return `${base}  ${text}`
  }
  if (type === 'tool/call') {
    return `${base}  ${data.name} ${String(data.arguments ?? '').replace(/\n/g, ' ').slice(0, 360)}`
  }
  if (type === 'tool/result') {
    fileSessionId = ''
    const text = (data.message?.content ?? []).filter((part) => part?.type === 'text')
      .map((part) => String(part.text ?? '')).join(' ')
    return `${base}  isError=${Boolean(data.message?.isError)} ${text.replace(/\n/g, ' | ').slice(0, 700)}`
  }
  if (type === 'user/message') {
    const text = (data.content ?? []).filter((part) => part?.type === 'text')
      .map((part) => String(part.text ?? '')).join(' ')
    return `${base}  ${text.replace(/\n/g, ' ').slice(0, 260)}`
  }
  if (type === 'turn/end') return `${base}  ${JSON.stringify(data.reason ?? null).slice(0, 200)}`
  return base
}

function runInspect(positional, options) {
  const file = findSessionFile(positional[0])
  const session = file.split('/').slice(-2, -1)[0] ?? file
  fileSessionId = session
  const lines = decompressLines(file)
  const events = lines.map(parseLine).filter(Boolean)
  if (options.errors) {
    for (const event of events) inspectEvent(event, session, options.json)
    return
  }
  const tail = options.tail > 0 ? events.slice(-options.tail) : events
  if (options.json) {
    process.stdout.write(JSON.stringify(tail) + '\n')
    return
  }
  for (const event of tail) {
    const summary = summarizeEvent(event)
    if (summary) process.stdout.write(summary + '\n')
  }
}

function recentCandidates(rootFile, recentMin, startTime) {
  const dir = rootFile.slice(0, rootFile.lastIndexOf('/'))
  const files = [rootFile]
  try {
    const parent = join(dir, '..')
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(parent, entry.name, 'session.v4.jsonl.zstd')
      if (!existsSync(candidate)) continue
      // Use the log file's mtime: a session directory's mtime does not change
      // when an existing child session keeps appending events.
      if (statSync(candidate).mtimeMs >= startTime - recentMin * 60_000) files.push(candidate)
    }
  } catch {
    // Fall through with root file only.
  }
  return [...new Set(files)]
}

function runWatch(positional, options) {
  const rootFile = findSessionFile(positional[0])
  const session = rootFile.split('/').slice(-2, -1)[0] ?? rootFile
  const startTime = Date.now()
  const seen = new Map()
  const initialized = new Set()
  const readCount = (file) => decompressLines(file).length
  seen.set(rootFile, readCount(rootFile))
  initialized.add(rootFile)
  for (const file of recentCandidates(rootFile, options.recentMin, startTime)) {
    if (file === rootFile) continue
    try {
      seen.set(file, readCount(file))
      initialized.add(file)
    } catch {
      // Ignore unreadable candidates.
    }
  }
  let serverPos = options.serverLog && existsSync(options.serverLog) ? statSync(options.serverLog).size : 0
  emit({ kind: 'watch-armed', session, seq: seen.get(rootFile), text: `files=${seen.size}` }, options.json)
  const timer = setInterval(() => {
    for (const file of recentCandidates(rootFile, options.recentMin, startTime)) {
      let lines
      try {
        lines = decompressLines(file)
      } catch {
        continue
      }
      const id = file.split('/').slice(-2, -1)[0] ?? file
      if (!seen.has(file)) {
        seen.set(file, initialized.has(file) ? lines.length : 0)
      }
      const old = seen.get(file)
      const start = lines.length < old ? 0 : old
      fileSessionId = id
      for (const line of lines.slice(start)) {
        const event = parseLine(line)
        if (event) inspectEvent(event, id, options.json)
      }
      seen.set(file, lines.length)
    }
    if (options.serverLog && existsSync(options.serverLog)) {
      try {
        const size = statSync(options.serverLog).size
        if (size > serverPos) {
          const fd = readFileSync(options.serverLog)
          const chunk = fd.subarray(serverPos).toString('utf8')
          serverPos = size
          for (const line of chunk.split('\n')) {
            if (!line) continue
            if (!/(Error|error|FAILED|Traceback|Exception|failed)/.test(line)) continue
            if (line.includes('deepseek-account') || line.includes('model listing')) continue
            emit({ kind: 'server-error', session: 'server', text: line.slice(0, 800) }, options.json)
          }
        } else if (size < serverPos) {
          serverPos = size
        }
      } catch {
        // Ignore transient log rotation/read errors.
      }
    }
  }, Math.max(500, options.intervalMs))
  process.on('SIGINT', () => {
    clearInterval(timer)
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    clearInterval(timer)
    process.exit(0)
  })
}

const { positional, options } = parseArgs(process.argv.slice(2))
if (options.help || positional.length < 2) {
  process.stdout.write('Usage:\n  node scripts/debug-session.mjs inspect <sessionId|file> [--errors] [--tail N] [--json]\n  node scripts/debug-session.mjs watch <sessionId|file> [--interval-ms 3000] [--recent-min 5] [--server-log FILE] [--json]\n')
  process.exit(options.help ? 0 : 2)
}
const command = positional[0]
if (command === 'inspect') runInspect(positional.slice(1), options)
else if (command === 'watch') runWatch(positional.slice(1), options)
else {
  process.stderr.write('unknown command: ' + command + '\n')
  process.exit(2)
}
