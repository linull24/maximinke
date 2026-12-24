/**
 * Pure run_code description builder for the PTC folded view.
 *
 * Mirrors the entry-hint structure of official upstream PTC: states that only
 * run_code and visible control tools are top-level, names the tools callable
 * inside the program, lists use-case hints for common built-in tools, explains
 * deferred discovery and same-turn next-step activation, and keeps compact
 * TypeScript signatures at the end.
 * @module dsh-plugin-ptc-quickjs/src/description
 */

import { compileToolSignatures } from './signature.js'

function validDefinitions(definitions) {
  return Array.isArray(definitions)
    ? definitions.filter((definition) => definition !== null && typeof definition === 'object' && typeof definition.name === 'string')
    : []
}

function toolNames(definitions) {
  return [...new Set(validDefinitions(definitions).map((definition) => definition.name))].sort()
}

function toolHints(nameSet) {
  const hints = []
  if (nameSet.has('grep')) {
    hints.push('`tools.grep` for file-content search' + (nameSet.has('bash') ? ', not `grep` or `rg` in `tools.bash`' : '') + '. `tools.grep` uses ripgrep regex syntax: use literal terms or simple alternation/groups; avoid lookaround, backreferences and unsupported escapes rejected as rg regex parse errors.')
  }
  if (nameSet.has('glob')) {
    hints.push('`tools.glob` for file-name or path search' + (nameSet.has('bash') ? ', not `find` or `ls -R` in `tools.bash`' : '') + '.')
  }
  if (nameSet.has('read')) {
    hints.push('`tools.read` to read files' + (nameSet.has('bash') ? ', not `cat`, `head` or `sed -n` in `tools.bash`' : '') + '.')
  }
  if (nameSet.has('edit')) hints.push('`tools.edit` for targeted changes.')
  if (nameSet.has('write')) hints.push('`tools.write` for new files or rewrites.')
  if (nameSet.has('bash')) {
    hints.push(
      '`tools.bash` only for builds, tests, git and other shell work; its default pipeline keeps timeout and background/monitor handling. '
      + 'It is dsh\'s official bash tool: pass `description` and `command` (required), plus optional `timeoutMs`, `workdir`, `run_in_background`, and `sandbox_permissions`/`justification` only when escalation is offered; every call runs through dsh permission/sandbox/pre-execute. '
      + 'The call resolves to a plain object (never a string), not a text wrapper: `stdout` and `stderr` are each `{ text: string, truncated: boolean }` objects, plus `exitCode`, `signal`, `timedOut`, `timeoutMs`, `stopped`, and `sandbox {mode, denied}`. Read output with `r.stdout.text` and `r.stderr.text` directly: both `.text` values are always strings and may be empty; do not call `.slice`, `.trim`, or other string methods on `r.stdout`, `r.stderr`, `r` itself, or a nonexistent `r.text`. Example: `const r = await tools.bash({ description, command }); r.stdout.text`. Native rendering also adds readable markers `[exit code: N]`, `[timed out after ...ms]`, `[killed by signal: ...]`, `[stopped: ...]`, and `[sandbox: file access denied under <mode> mode]`. Inspect returned values: a nonzero exit is a result to interpret, and `sandbox.denied: true` is a policy denial to obey, not a tool error. '
      + 'A command still running at the foreground timeout (300000ms in this composition) is promoted to a background job and returns its job id (for example { kind: "promoted", jobId: "bash-..." }); follow that exact promoted id by event with `job_output` or `wait({ kind: "job", target: jobId })`, or watch it once with `monitor({ source: "job", job_id })` (monitor TTL default 1800000ms); never poll.')
  }
  if (nameSet.has('monitor')) {
    hints.push('`tools.monitor({ source: "job", job_id })` watches a real dsh background job; "command"/"websocket" observe a real process or socket. Do not simulate heartbeats with shell loops like while true; echo tick.')
  }
  if (nameSet.has('wait')) {
    hints.push('`tools.wait` waits once for one event (job settle, monitor event, agent idle, inbox, approval or question). Use `job_output` to read a job and `monitor_cancel` to stop a monitor. Monitor ids are one-shot; after a monitor closes use its delivered closing result (if it reports a promoted jobId, wait on that jobId with kind "job"), not job_output on the closed monitor id.')
  }
  if (nameSet.has('skill')) {
    hints.push('`tools.skill({ name })` loads the full instructions for a skill from the session skill catalog by its exact name; call it before acting on a task that names or clearly matches a skill.')
  }
  if (nameSet.has('cua_run_code')) {
    hints.push('`tools.cua_run_code({ code, description })` runs its own computer-use guest that provides global `cua`; inside run_code call tools.cua_run_code instead of referencing a bare `cua` global.')
  }
  return hints
}

function controlHints(controlSet, childSet) {
  const hints = []
  if (controlSet.has('ask_user_question')) {
    hints.push('Call top-level `ask_user_question({ questions: [...] })` directly when you need confirmation, a choice, or missing information from the user; do not call it inside `run_code`.')
  }
  if (controlSet.has('skill') && !childSet.has('skill')) {
    hints.push('Call top-level `skill({ name })` directly to load the full instructions for a skill from the session skill catalog; do not call it inside `run_code`.')
  }
  if (controlSet.has('bunny_ask_user') || controlSet.has('bunny_consent') || controlSet.has('bunny_send_to_user')) {
    const names = ['bunny_ask_user', 'bunny_consent', 'bunny_send_to_user'].filter((name) => controlSet.has(name))
    const quoted = names.map((name) => String.fromCharCode(96) + name + String.fromCharCode(96)).join(', ')
    hints.push('Call top-level ' + quoted + ' directly for user interaction and consent; do not call them inside `run_code`.')
  }
  if (controlSet.has('search_tools')) {
    hints.push(
      'Call top-level `search_tools({ query: "tool-name-or-keywords", top_k: 5 })` (optional `regex`) directly, not inside `run_code`. ' +
        'Search by the exact tool name first when it is known, otherwise use keywords or regex. ' +
        'Matched deferred tools are activated for the next model step in this turn and then appear in the next `run_code` view as `tools.<name>(args)`.',
    )
  }
  return hints
}

/**
 * Build the complete model-visible description for one folded run_code view.
 * @param {object} cfg - normalized PTC config.
 * @param {readonly object[]} baseDefinitions - ordinary tools callable inside this view.
 * @param {{ controlToolNames?: readonly string[] }} [options] - top-level control tools visible alongside run_code.
 * @returns {string}
 */
export function buildRunCodeDescription(cfg, baseDefinitions, options = {}) {
  const definitions = validDefinitions(baseDefinitions)
  const names = toolNames(definitions)
  const nameSet = new Set(names)
  const controlNames = [...new Set((options.controlToolNames ?? []).filter((name) => typeof name === 'string' && name.length > 0))].sort()
  const controlSet = new Set(controlNames)
  const sdkSchemas = definitions.map((definition) => ({
    name: definition.name,
    description: definition.description ?? '',
    parameters: definition.parameters ?? { type: 'object', properties: {} },
    output: definition.output?.schema,
  }))
  const sdkText = compileToolSignatures(sdkSchemas, { maxReturnTypeChars: cfg.maxReturnTypeChars })
  const lines = [
    'Execute an async JavaScript program in an isolated QuickJS Wasm sandbox. ' +
      'Arguments: `code` is the body of an async function (top-level `await` and `return` work; ' +
      '`console.log(...)` or `inspect(...)` prints output), and `description` is a short summary.',
    '',
    'Tool access in this turn:',
    '- Only `run_code` and visible top-level control tools are top-level tools in this turn. Tools listed below are called inside the program as ' +
      '`await tools.<name>(args)` (quote exotic names: `tools["my-tool"](args)`). Do not call `run_code` from inside the program.',
    ...(controlNames.length > 0
      ? [`- Top-level control tools visible alongside run_code in this turn: ${controlNames.join(', ')}. Call these directly as top-level tools, not inside run_code.`]
      : []),
    `- Tools callable inside \`run_code\` in this turn: ${names.length > 0 ? names.join(', ') : '(none)'}.`,
    '- Tools not listed above are not exposed in this turn; do not assume a tool named elsewhere in the prompt is available or emulate it.',
    ...toolHints(nameSet).map((hint) => '- ' + hint),
    ...controlHints(controlSet, nameSet).map((hint) => '- ' + hint),
    '- Every call inside run_code is dispatched through dsh\'s complete tool pipeline (pre-execute policy, file guards, approval, execute, ' +
      'post-execute, result). Failed calls reject with an Error; catch them to continue. When logging a caught error, print `String(error)` or `error.message`; `error.stack` alone in QuickJS contains frames without the message. ' +
      'Permission, approval, or sandbox denials (including `[sandbox: file access denied under <mode> mode]`) are authoritative: obey them and report the blocked action; do not bypass them through `cua_run_code`, `node:fs`, `node:child_process`, `fetch`, or internal sandbox bridges.',
    '- Gather context in as few `run_code` calls as possible: put independent file reads, searches and web fetches in ' +
      '`Promise.all`; shell commands, edits, writes and other sequential tools run one at a time in call order, even inside `Promise.all`.',
  ]
  if (nameSet.has('search_tools') || controlSet.has('search_tools')) {
    lines.push(
      '- Deferred candidate tools are enumerated with their exact names, complete descriptions, and full parameter schemas in the deferred-tool catalog. Discover and activate them with ' +
        '`search_tools({ query: "tool-name-or-keywords", top_k: 5 })` (optional `regex`) as a top-level control tool in a direct model step only; never call it inside `run_code`. ' +
        'Search by the exact tool name first when it is known, otherwise use keywords or regex; search results return complete definitions for every returned hit. ' +
        'Matched hits are callable on the next model step in this turn without changing this fixed run_code declaration. ' +
        'Only the tools listed above and activated deferred tools are callable inside run_code; do not assume any other tool is available.',
    )
  }
  lines.push(
    '- Persist values across run_code calls in this session with `store(key, value, desc?)` and read them back with `load(key)`. ' +
      'Values must be lossless JSON; writes commit with the tool result as session state.',
    `- Sandbox limits: timeout ${cfg.timeoutMs}ms compute, heap ${cfg.memoryLimitBytes} bytes, up to ${cfg.maxToolCalls} tool calls. \`setTimeout(callback, ms)\` and \`clearTimeout(id)\` are available for short in-program waits; prefer wait for real job/agent events.`,
    ...(cfg.autoBackgroundAfterMs > 0
      ? [
          `- Auto-background: if this program has not returned after ${cfg.autoBackgroundAfterMs} ms, the call returns immediately with a background handle (monitor_id and job_id); keep doing other work. Its result, failure, timeout or cancellation arrives once as a message. Check once while active with wait kind "monitor" target <monitor_id> or cancel with monitor_cancel; monitor ids are one-shot, so after its closing message do not pass that monitor id to job_output or wait on it again. If the closing result reports a nested promoted jobId (e.g. bash-...), wait on that jobId with wait kind "job" or job_output job_id instead.`,
        ]
      : []),
    '- Only the `tools` bindings listed below and the visible top-level control tools are supported; do not call internal sandbox bridges.',
    '',
    'Available tool bindings (compact TypeScript signatures; argument and output schemas are authoritative at call time):',
    sdkText,
  )
  return lines.join('\n')
}
