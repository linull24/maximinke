/**
 * Deterministic mock LLM adapter for isolated headless verification only.
 *
 * It registers the provider route `dsh-fixture`, writes each raw request to
 * a JSONL log, and answers by scenario. It is not part of the production
 * plugin bundle and performs no network I/O.
 */

import { appendFileSync } from 'node:fs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

export const name = '@dsh-fixture/verify-llm'
export const inject = ['llm']

export const Config = z.object({
  logFile: z.string().default(''),
  scenario: z.string().default('ping'),
  contextWindow: z.natural().default(128000),
  defaultMaxTokens: z.natural().default(4096),
  reportedInputTokens: z.natural().default(0),
  protectedPath: z.string().default(''),
  workspacePath: z.string().default(''),
  secondaryWorkspacePath: z.string().default(''),
  backgroundReplyDelayMs: z.natural().default(0),
})

const COMPACTION_SUMMARY = [
  '## Goal',
  '- Continue the deterministic maximinke verification task.',
  '## Constraints & Preferences',
  '- Preserve effective commands and dead ends.',
  '## Completed Work',
  '- Ran the seed request successfully with the verified command.',
  '## Current State',
  '- Ready to continue from the compacted checkpoint.',
  '## Blockers',
  '(none)',
  '## Key Decisions',
  '- Keep the summary shorter than the shadowed span.',
  '## Pending User Asks',
  '(none)',
  '## Critical Context & Relevant Files',
  '- Effective command: `seed --verified` succeeded.',
  '- Dead end: retrying the rejected `wrong-command` path is not useful.',
].join('\n')

function appendLog(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify(record) + '\n')
  } catch {
    // The fixture is diagnostic; request logging must not break a run.
  }
}

function safeRequestRecord(options, scenario, reply) {
  return {
    kind: 'request',
    time: Date.now(),
    scenario,
    purpose: options.purpose ?? null,
    provider: options.provider,
    model: options.model,
    sessionId: options.sessionId ?? null,
    system: options.system ?? null,
    messages: options.messages ?? [],
    tools: options.tools ?? [],
    toolHistory: options.toolHistory ?? null,
    maxTokens: options.maxTokens ?? null,
    reply: reply.kind === 'tool'
      ? { kind: 'tool', name: reply.name, argsChars: JSON.stringify(reply.args).length }
      : { kind: 'text', text: reply.text.slice(0, 160), length: reply.text.length },
    approxTokens: approxTokens({ messages: options.messages ?? [], tools: options.tools ?? [] }),
  }
}

function toolResultCount(messages) {
  let count = 0
  for (const message of messages ?? []) {
    if (message?.role === 'tool') count += 1
  }
  return count
}

function messageTextOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function latestMonitorId(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'tool') continue
    const match = /"monitor_id"\s*:\s*"([^"]+)"/.exec(messageTextOf(message))
    if (match) return match[1]
  }
  return ''
}

function latestWake(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role === 'user' && message?.source?.kind === 'wake') {
      return { text: messageTextOf(message), wakeReason: message.source.wakeReason ?? null }
    }
  }
  return null
}

function latestBackgroundWake(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'user') continue
    const kind = message?.source?.kind
    if (kind === 'wake' || kind === 'tool-jobs') {
      return { text: messageTextOf(message), sourceKind: kind, wakeReason: message.source?.wakeReason ?? null }
    }
  }
  return null
}

function latestBackgroundIds(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'tool') continue
    const text = messageTextOf(message)
    const match = /moved to background (?:monitor|jobs fallback)[^\n]*?moved to background monitor ([^\s]+) \(job ([^\s)]+)\)/.exec(text)
      ?? /moved to background monitor ([^\s]+) \(job ([^\s)]+)\)/.exec(text)
    if (match) return { monitorId: match[1], jobId: match[2], text }
  }
  return null
}

function latestJobIdFromTool(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'tool') continue
    const text = messageTextOf(message)
    const match = /(?:moved to background monitor [^\s]+ \(job ([^\s)]+)\)|background monitor [^\s]+ \(job ([^\s)]+)\))/.exec(text)
    if (match) return match[1] ?? match[2]
  }
  return null
}

function approxTokens(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return Math.max(1, Math.ceil(text.length / 4))
  } catch {
    return 1
  }
}

const FIVE_FILE_CODE = [
  'const names = ["file1.txt", "file2.txt", "file3.txt", "file4.txt", "file5.txt"];',
  'const results = await Promise.all(names.map((file_path) => tools.read({ file_path })));',
  'return {',
  '  files: names,',
  '  perFile: results.map((r) => r.totalLines),',
  '  totalLines: results.reduce((sum, r) => sum + r.totalLines, 0),',
  '};',
].join('\n')

function messageContentText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function lastUserText(messages) {
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return messageContentText(messages[index])
  }
  return ''
}

function latestUserMessage(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role === 'user') {
      return { text: messageContentText(message), source: message?.source ?? null }
    }
  }
  return { text: '', source: null }
}

function allUserText(messages) {
  return (messages ?? [])
    .filter((message) => message?.role === 'user')
    .map((message) => messageContentText(message))
    .join('\n')
}

function toolResultsSinceLastHuman(messages) {
  const list = messages ?? []
  let start = -1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'user' && list[index]?.source?.kind === 'user') {
      start = index
      break
    }
  }
  if (start < 0) return toolResultCount(list)
  let count = 0
  for (let index = start + 1; index < list.length; index += 1) {
    if (list[index]?.role === 'tool') count += 1
  }
  return count
}

function toolResultsSinceScenarioPrompt(messages) {
  const list = messages ?? []
  let start = -1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role !== 'user') continue
    const text = messageContentText(list[index])
    if (text.includes('U2_SCENARIO_') || text.includes('U2_UNINSTALL_CONTINUE') || text.includes('U2_AUTO_REQUEST')) { start = index; break }
  }
  if (start < 0) return toolResultCount(messages)
  let count = 0
  for (let index = start + 1; index < list.length; index += 1) {
    if (list[index]?.role === 'tool') count += 1
  }
  return count
}



function countToolResultsAfterIndex(messages, index) {
  const list = messages ?? []
  let count = 0
  for (let cursor = index + 1; cursor < list.length; cursor += 1) {
    if (list[cursor]?.role === 'tool') count += 1
  }
  return count
}

function lastUserContaining(messages, needles) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'user') continue
    const text = messageContentText(message)
    if (needles.some((needle) => text.includes(needle))) return { index, message, text, source: message?.source ?? null }
  }
  return null
}

function lastUserEntry(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role === 'user') {
      return { index, message, text: messageContentText(message), source: message?.source ?? null }
    }
  }
  return null
}

function lastToolIndex(messages) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'tool') return index
  }
  return -1
}

function toolJsonByField(messages, key, expected) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'tool') continue
    const text = messageContentText(message)
    try {
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && parsed[key] === expected) return parsed
    } catch {
      // Non-JSON tool results are skipped for fixture orchestration.
    }
  }
  return null
}

function lastToolTextValue(messages, pattern) {
  const list = messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'tool') continue
    const text = messageContentText(message)
    if (pattern.test(text)) return text
  }
  return ''
}

function containsToolError(messages, needle) {
  return (messages ?? []).some((message) => message?.role === 'tool'
    && messageContentText(message).includes(needle))
}

const TOOL_SEARCH_QUERY_CODE = [
  'const search = await tools.search_tools({ query: "fixture_tool_42", top_k: 1 });',
  'return { hits: search.hits, total: search.total, returned: search.returned };',
].join('\n')

const TOOL_SEARCH_CHECK_CODE = [
  'try {',
  '  await tools.fixture_tool_42({ text: "too-early" });',
  '  return { availableInCurrentTurn: true };',
  '} catch (error) {',
  '  return { availableInCurrentTurn: false, message: String(error && error.message ? error.message : error) };',
  '}',
].join('\n')

const TOOL_SEARCH_CALL_CODE = [
  'const result = await tools.fixture_tool_42({ text: "activated" });',
  'return { activated: true, result };',
].join('\n')

function protectedWriteCode(protectedPath) {
  const target = protectedPath !== '' ? protectedPath : '__missing_protected_path__'
  return [
    'try {',
    '  const r = await tools.write({',
    '    file_path: ' + JSON.stringify(target) + ',',
    '    content: "blocked by approval",',
    '    sandbox_permissions: "danger-full-access",',
    '    justification: "Write outside the workspace for verification."',
    '  });',
    '  return { ok: true, result: r };',
    '} catch (error) {',
    '  return { ok: false, message: String(error && error.message ? error.message : error) };',
    '}',
  ].join('\n')
}

class FixtureAdapter extends LlmAdapter {
  constructor(config) {
    super()
    this.config = config
    this.callCounter = 0
    this.storeReadRequested = false
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.config.contextWindow },
      defaultMaxTokens: this.config.defaultMaxTokens,
    }
  }

  async listModels(provider) {
    return [{ provider, id: 'fixture-model', name: 'Fixture Model' }]
  }

  *chunksForText(text, usage) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  *chunksForToolCall(name, args, usage) {
    const id = 'fixture-call-' + String(++this.callCounter)
    const raw = JSON.stringify(args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: raw }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: raw } }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }

  runCodeReply(code, description) {
    return {
      kind: 'tool',
      name: 'run_code',
      args: { code, description },
    }
  }

  chooseReply(options) {
    if (options.purpose === 'compaction') return { kind: 'text', text: COMPACTION_SUMMARY }
    if (options.purpose === 'auto-review') {
      const reviewText = allUserText(options.messages)
      if (reviewText.includes('U2_AUTO_REVIEW_DENY_TARGET')) {
        return { kind: 'text', text: JSON.stringify({ risk: 'high', decision: 'deny', reason: 'U2_AUTO_REVIEW_REASON_MARKER' }) }
      }
      return { kind: 'text', text: JSON.stringify({ risk: 'low', decision: 'allow' }) }
    }
    if (options.purpose !== undefined && options.purpose !== null) return { kind: 'text', text: 'auxiliary' }
    const scenario = this.config.scenario
    const sessionId = String(options.sessionId ?? '')
    const results = toolResultCount(options.messages)
    if (scenario === 'ping') return { kind: 'text', text: 'pong' }
    if (scenario === 'compaction-seed') {
      return { kind: 'text', text: 'seed answer: ' + 'deterministic history payload '.repeat(24) }
    }
    if (scenario === 'compaction-continue') return { kind: 'text', text: 'continued after compaction' }
    if (scenario === 'prefix') {
      if (results < 2) {
        return {
          kind: 'tool',
          name: 'fixture_echo',
          args: { text: 'step-' + String(results + 1) },
        }
      }
      return { kind: 'text', text: 'prefix-turn-finished' }
    }
    if (scenario === 'prefix-next') return { kind: 'text', text: 'prefix-next-turn-finished' }
    if (scenario === 'ptc-five-files') {
      if (results === 0) return this.runCodeReply(FIVE_FILE_CODE, 'Read five files and count lines')
      return { kind: 'text', text: 'ptc-five-files-finished' }
    }
    if (scenario === 'native-five-files') {
      if (results < 5) {
        return {
          kind: 'tool',
          name: 'read',
          args: { file_path: 'file' + String(results + 1) + '.txt' },
        }
      }
      return { kind: 'text', text: 'native-five-files-finished' }
    }
    if (scenario === 'ptc-protected-write') {
      if (results === 0) {
        return this.runCodeReply(protectedWriteCode(this.config.protectedPath), 'Attempt a protected path write')
      }
      return { kind: 'text', text: 'ptc-protected-write-finished' }
    }
    if (scenario === 'ptc-store-write') {
      if (results === 0) {
        return this.runCodeReply('store("counter", 41, "counter seed"); return load("counter");', 'Store counter')
      }
      return { kind: 'text', text: 'ptc-store-write-finished' }
    }
    if (scenario === 'ptc-store-read') {
      if (!this.storeReadRequested) {
        this.storeReadRequested = true
        return this.runCodeReply('const value = load("counter"); return { loaded: value, next: value + 1 };', 'Read counter')
      }
      return { kind: 'text', text: 'ptc-store-read-finished' }
    }
    if (scenario === 'ptc-toggle') {
      if (results === 0) {
        return this.runCodeReply('return 2;', 'Return two')
      }
      return { kind: 'text', text: 'ptc-toggle-finished' }
    }
    if (scenario === 'ptc-freeze-hot') {
      if (results < 2) {
        return this.runCodeReply('return ' + String(results + 1) + ';', 'Freeze step ' + String(results + 1))
      }
      return { kind: 'text', text: 'ptc-freeze-hot-finished' }
    }
    if (scenario === 'ptc-bg-complete') {
      const wake = latestBackgroundWake(options.messages)
      if (wake !== null) return { kind: 'text', text: 'ptc-bg-wake-finished' }
      if (results === 0) {
        return this.runCodeReply(
          'const r = await tools.bg_fixture_slow({ ms: 1500, token: "bg-token" }); store("bg_key", { token: r.token, waitedMs: r.waitedMs }, "background store"); return { token: r.token, waitedMs: r.waitedMs };',
          'Slow nested tool with background store',
        )
      }
      return { kind: 'text', text: 'ptc-bg-continued' }
    }
    if (scenario === 'ptc-bg-cancel-5a' || scenario === 'ptc-bg-cancel-jobs') {
      const wake = latestBackgroundWake(options.messages)
      if (wake !== null) return { kind: 'text', text: 'ptc-bg-cancel-wake-finished' }
      if (results === 0) {
        return this.runCodeReply(
          'const r = await tools.bg_fixture_slow({ ms: 4000, token: "cancel-token" }); return r;',
          'Slow nested tool for cancel',
        )
      }
      if (results === 1) {
        const ids = latestBackgroundIds(options.messages)
        if (scenario === 'ptc-bg-cancel-5a') {
          return this.runCodeReply(
            'return await tools.monitor_cancel({ monitor_id: ' + JSON.stringify(ids?.monitorId ?? '') + ' });',
            'Cancel background monitor',
          )
        }
        return this.runCodeReply(
          'return await tools.job_kill({ job_id: ' + JSON.stringify(ids?.jobId ?? 'missing') + ', reason: "fixture model cancel" });',
          'Cancel background job',
        )
      }
      return { kind: 'text', text: 'ptc-bg-cancel-finished' }
    }
    if (scenario === 'ptc-bg-disable') {
      if (results === 0) {
        return this.runCodeReply(
          'const r = await tools.bg_fixture_slow({ ms: 450, token: "disable-token" }); return r;',
          'Slow nested tool with auto-background disabled',
        )
      }
      return { kind: 'text', text: 'ptc-bg-inline-finished' }
    }
    if (scenario === 'ptc-bg-unload') {
      const wake = latestBackgroundWake(options.messages)
      if (wake !== null) return { kind: 'text', text: 'ptc-bg-unload-wake-unexpected' }
      if (results === 0) {
        return this.runCodeReply(
          'const r = await tools.bg_fixture_slow({ ms: 3000, token: "unload-token" }); return r;',
          'Slow nested tool for unload cleanup',
        )
      }
      return { kind: 'text', text: 'ptc-bg-unload-continued' }
    }
    if (scenario === 'ptc-bg-replay') return { kind: 'text', text: 'ptc-bg-replay-finished' }
    if (scenario === 'ptc-bg-web') {
      const allText = allUserText(options.messages)
      const cancelMode = allText.includes('WEB_CANCEL')
      const wake = latestBackgroundWake(options.messages)
      if (wake !== null) {
        return { kind: 'text', text: wake.text.includes('cancelled') ? 'ptc-bg-web-cancel-wake-finished' : 'ptc-bg-web-wake-finished' }
      }
      const turnResults = toolResultsSinceLastHuman(options.messages)
      if (turnResults === 0) {
        const ms = cancelMode ? 20000 : 12000
        const token = cancelMode ? 'web-cancel-token' : 'web-bg-token'
        return this.runCodeReply(
          'const r = await tools.bg_fixture_slow({ ms: ' + String(ms) + ', token: ' + JSON.stringify(token) + ' }); store("web_bg_key", { token: r.token }, "web background store"); return r;',
          cancelMode ? 'Web slow nested tool for cancel' : 'Web slow nested tool background complete',
        )
      }
      return { kind: 'text', text: cancelMode ? 'ptc-bg-web-cancel-waiting' : 'ptc-bg-web-continued' }
    }
    if (scenario === 'async-lifecycle') return { kind: 'text', text: 'async-lifecycle-finished' }
    if (scenario === 'async-wait-inbox') {
      if (results === 0) {
        return { kind: 'tool', name: 'wait', args: { kind: 'inbox', timeout_ms: 5000, reason: 'pending inbox already queued' } }
      }
      return { kind: 'text', text: 'async-wait-inbox-finished' }
    }
    if (scenario === 'async-wait-steer') {
      const monitorId = latestMonitorId(options.messages)
      if (results === 0) {
        return {
          kind: 'tool',
          name: 'monitor',
          args: { source: 'command', command: 'sleep 30', ttl_ms: 10000, label: 'fixture-long' },
        }
      }
      if (results === 1) {
        return {
          kind: 'tool',
          name: 'wait',
          args: { kind: 'job', target: monitorId, timeout_ms: 60000, reason: 'steer breaks long job wait' },
        }
      }
      if (results === 2) {
        return { kind: 'tool', name: 'monitor_cancel', args: { monitor_id: monitorId } }
      }
      return { kind: 'text', text: 'async-wait-steer-finished' }
    }
    if (scenario === 'async-wait-approval') {
      if (results === 0) {
        return { kind: 'tool', name: 'wait', args: { kind: 'approval', target: 'apr-fixture', timeout_ms: 5000, reason: 'fixture approval pending' } }
      }
      return { kind: 'text', text: 'async-wait-approval-finished' }
    }
    if (scenario === 'async-monitor-lines') {
      const monitorId = latestMonitorId(options.messages)
      if (results === 0) {
        return {
          kind: 'tool',
          name: 'monitor',
          args: { source: 'command', command: "printf 'mon-alpha\\nmon-beta\\n'", ttl_ms: 2000, label: 'fixture-lines' },
        }
      }
      if (results === 1) {
        return { kind: 'tool', name: 'wait', args: { kind: 'job', target: monitorId, timeout_ms: 5000, reason: 'wait monitor job settle' } }
      }
      return { kind: 'text', text: 'async-monitor-lines-finished' }
    }
    if (scenario === 'async-monitor-deadline') {
      const monitorId = latestMonitorId(options.messages)
      if (results === 0) {
        return {
          kind: 'tool',
          name: 'monitor',
          args: { source: 'command', command: 'sleep 30', ttl_ms: 120, label: 'fixture-deadline' },
        }
      }
      if (results === 1) {
        return { kind: 'tool', name: 'wait', args: { kind: 'job', target: monitorId, timeout_ms: 5000, reason: 'wait monitor deadline' } }
      }
      return { kind: 'text', text: 'async-monitor-deadline-finished' }
    }
    if (scenario === 'async-monitor-permission') {
      const monitorId = latestMonitorId(options.messages)
      if (results === 0) {
        return { kind: 'tool', name: 'monitor', args: { source: 'command', command: 'echo denied --deny', ttl_ms: 1000 } }
      }
      if (results === 1) {
        return { kind: 'tool', name: 'monitor', args: { source: 'command', command: 'echo rejected --reject --ask', ttl_ms: 1000 } }
      }
      if (results === 2) {
        return { kind: 'tool', name: 'monitor', args: { source: 'command', command: 'echo approved --ask', ttl_ms: 1000 } }
      }
      if (results === 3) {
        return { kind: 'tool', name: 'wait', args: { kind: 'job', target: monitorId, timeout_ms: 5000, reason: 'wait approved monitor' } }
      }
      return { kind: 'text', text: 'async-monitor-permission-finished' }
    }
    if (scenario === 'async-unload-wait') {
      if (results === 0) {
        return { kind: 'tool', name: 'wait', args: { kind: 'inbox', timeout_ms: 60000, reason: 'unload cancels pending wait' } }
      }
      return { kind: 'text', text: 'async-unload-wait-finished' }
    }
    if (scenario === 'async-unload-monitor') {
      if (results === 0) {
        return { kind: 'tool', name: 'monitor', args: { source: 'command', command: 'sleep 30', ttl_ms: 10000, label: 'fixture-unload' } }
      }
      return { kind: 'text', text: 'async-unload-monitor-finished' }
    }
    if (scenario === 'async-wake') {
      if (results === 0) {
        return { kind: 'tool', name: 'fixture_tool', args: { text: 'wake fixture' } }
      }
      const wake = latestWake(options.messages)
      if (wake !== null && wake.text.includes('idle-wake-followup')) {
        return { kind: 'text', text: 'async-wake-idle-finished' }
      }
      return { kind: 'text', text: 'async-wake-turn1-finished' }
    }
    if (scenario === 'async-wake-silent') {
      if (results === 0) {
        return { kind: 'tool', name: 'fixture_tool', args: { text: 'silent fixture' } }
      }
      const wake = latestWake(options.messages)
      if (wake !== null && wake.text.includes('silent-idle-wake')) {
        return { kind: 'text', text: '' }
      }
      return { kind: 'text', text: 'silent-turn1-visible' }
    }
    if (scenario === 'async-replay') return { kind: 'text', text: 'async-replay-finished' }
    if (scenario === 'tool-search-80') {
      if (results === 0) return this.runCodeReply(TOOL_SEARCH_QUERY_CODE, 'Search deferred tool 42')
      if (results === 1) return this.runCodeReply(TOOL_SEARCH_CHECK_CODE, 'Check hit unavailable in current Turn')
      if (results === 2) {
        if (lastUserText(options.messages).includes('search next turn marker')) {
          return this.runCodeReply(TOOL_SEARCH_CALL_CODE, 'Call activated tool in next Turn')
        }
        return { kind: 'text', text: 'tool-search-turn-finished' }
      }
      return { kind: 'text', text: 'tool-search-next-turn-finished' }
    }
    if (scenario === 'tool-search-baseline') return { kind: 'text', text: 'tool-search-baseline-finished' }
    if (scenario === 'native-followup') return { kind: 'text', text: 'native-followup-finished' }
    return { kind: 'text', text: 'ok' }
  }

  async *stream(options) {
    const reply = this.chooseReply(options)
    appendLog(this.config.logFile, safeRequestRecord(options, this.config.scenario, reply))
    if (this.config.backgroundReplyDelayMs > 0
      && reply.kind === 'text'
      && reply.text.includes('continued')) {
      await new Promise((resolve) => setTimeout(resolve, this.config.backgroundReplyDelayMs))
    }
    const replyText = reply.kind === 'text' ? reply.text : JSON.stringify(reply.args)
    const inputTokens = this.config.reportedInputTokens > 0
      ? this.config.reportedInputTokens
      : approxTokens({ messages: options.messages ?? [], tools: options.tools ?? [] })
    const usage = {
      inputTokens,
      outputTokens: Math.max(1, Math.ceil(replyText.length / 4)),
    }
    if (reply.kind === 'tool') {
      yield* this.chunksForToolCall(reply.name, reply.args, usage)
      return
    }
    yield* this.chunksForText(reply.text, usage)
  }
}

/**
 * Mount the deterministic fixture adapter under provider route `dsh-fixture`.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} config - fixture config.
 */
export function apply(ctx, config = {}) {
  const resolved = {
    logFile: typeof config?.logFile === 'string' ? config.logFile : '',
    scenario: typeof config?.scenario === 'string' ? config.scenario : 'ping',
    contextWindow: Number.isSafeInteger(config?.contextWindow) && config.contextWindow > 0
      ? config.contextWindow
      : 128000,
    defaultMaxTokens: Number.isSafeInteger(config?.defaultMaxTokens) && config.defaultMaxTokens > 0
      ? config.defaultMaxTokens
      : 4096,
    reportedInputTokens: Number.isSafeInteger(config?.reportedInputTokens) && config.reportedInputTokens >= 0
      ? config.reportedInputTokens
      : 0,
    protectedPath: typeof config?.protectedPath === 'string' ? config.protectedPath : '',
    workspacePath: typeof config?.workspacePath === 'string' ? config.workspacePath : '',
    secondaryWorkspacePath: typeof config?.secondaryWorkspacePath === 'string' ? config.secondaryWorkspacePath : '',
    backgroundReplyDelayMs: Number.isSafeInteger(config?.backgroundReplyDelayMs) && config.backgroundReplyDelayMs >= 0
      ? config.backgroundReplyDelayMs
      : 0,
  }
  const adapter = new FixtureAdapter(resolved)
  ctx.effect(function* () {
    yield ctx.llm.registerAdapter(['dsh-fixture'], adapter)
  }, 'dsh-fixture LLM adapter')
}
