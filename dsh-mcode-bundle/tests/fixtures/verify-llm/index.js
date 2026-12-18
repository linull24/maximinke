/**
 * Deterministic mock LLM adapter for isolated headless verification only.
 *
 * It registers the provider route `mcode-fixture`, writes each raw request to
 * a JSONL log, and answers by scenario. It is not part of the production
 * plugin bundle and performs no network I/O.
 */

import { appendFileSync } from 'node:fs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

export const name = '@mcode-fixture/verify-llm'
export const inject = ['llm']

export const Config = z.object({
  logFile: z.string().default(''),
  scenario: z.string().default('ping'),
  contextWindow: z.natural().default(128000),
  defaultMaxTokens: z.natural().default(4096),
  reportedInputTokens: z.natural().default(0),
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

function safeRequestRecord(options, scenario) {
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
  }
}

function toolResultCount(messages) {
  let count = 0
  for (const message of messages ?? []) {
    if (message?.role === 'tool') count += 1
  }
  return count
}

function approxTokens(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return Math.max(1, Math.ceil(text.length / 4))
  } catch {
    return 1
  }
}

class FixtureAdapter extends LlmAdapter {
  constructor(config) {
    super()
    this.config = config
    this.callCounter = 0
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

  chooseReply(options) {
    if (options.purpose === 'compaction') return { kind: 'text', text: COMPACTION_SUMMARY }
    const scenario = this.config.scenario
    if (scenario === 'ping') return { kind: 'text', text: 'pong' }
    if (scenario === 'compaction-seed') {
      return { kind: 'text', text: 'seed answer: ' + 'deterministic history payload '.repeat(24) }
    }
    if (scenario === 'compaction-continue') return { kind: 'text', text: 'continued after compaction' }
    if (scenario === 'prefix') {
      const results = toolResultCount(options.messages)
      if (results < 2) {
        return {
          kind: 'tool',
          name: 'mcode_fixture_echo',
          args: { text: 'step-' + String(results + 1) },
        }
      }
      return { kind: 'text', text: 'prefix-turn-finished' }
    }
    if (scenario === 'prefix-next') return { kind: 'text', text: 'prefix-next-turn-finished' }
    return { kind: 'text', text: 'ok' }
  }

  async *stream(options) {
    appendLog(this.config.logFile, safeRequestRecord(options, this.config.scenario))
    const reply = this.chooseReply(options)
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
 * Mount the deterministic fixture adapter under provider route `mcode-fixture`.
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
  }
  const adapter = new FixtureAdapter(resolved)
  ctx.effect(function* () {
    yield ctx.llm.registerAdapter(['mcode-fixture'], adapter)
  }, 'mcode-fixture LLM adapter')
}
