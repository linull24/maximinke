/**
 * Compact TypeScript function signature compiler from JSON Schema.
 *
 * Pure, framework-free projection used to fold the model-visible tool view:
 * every visible tool's parameter schema becomes a compact TypeScript call
 * signature, and its canonical output schema becomes the promise result type.
 * The compiler supports the unified schema constructs used by dsh tools:
 * object properties with per-property requiredness, arrays, enums, const,
 * oneOf/anyOf/allOf, type arrays, local $refs with cycle-safe aliases, and
 * JSON Schema boolean schemas. It never throws on malformed input: invalid
 * nodes degrade to `unknown`, and unsupported/unbounded values degrade to
 * `JsonValue`.
 *
 * Adapted from the MCode PTC TypeScript signature renderer (MIT); see the
 * repository's NOTICE.md for attribution.
 * @module dsh-plugin-mcode-ptc-quickjs/src/signature
 */

export const DEFAULT_MAX_DEPTH = 12
export const DEFAULT_MAX_RETURN_TYPE_CHARS = 240

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** True when a JSON Schema node is a plain object (not array/null). */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Render an object key: bare when valid TypeScript identifier, else quoted. */
function renderKey(name) {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name)
}

/** Render a scalar literal type. */
function literalType(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
    ? JSON.stringify(value)
    : 'unknown'
}

/** Collapse a schema description into one safe single-line comment body. */
function schemaDescription(schema) {
  if (!isRecord(schema) || typeof schema.description !== 'string') return undefined
  const text = schema.description.trim().replace(/\r\n?|[\n\u2028\u2029]/gu, ' ')
  return text.length > 0 ? text : undefined
}

/** Resolve a local JSON pointer ref (`#/$defs/...` or `#/definitions/...`). */
function resolveLocalRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
  let node = root
  for (const rawPart of ref.slice(2).split('/')) {
    if (!isRecord(node)) return undefined
    const part = rawPart.replace(/~1/gu, '/').replace(/~0/gu, '~')
    node = node[part]
  }
  return isRecord(node) ? node : undefined
}

function aliasName(ref, refs) {
  const segment = ref
    .slice(ref.lastIndexOf('/') + 1)
    .replace(/~1/gu, '/')
    .replace(/~0/gu, '~')
  const base = `${refs.prefix}${segment.replace(/[^\w$]/gu, '_') || 'Ref'}`
  let name = base
  for (let suffix = 2; refs.names.has(name); suffix += 1) name = `${base}_${suffix}`
  refs.names.add(name)
  return name
}

/** Whether `ref` is in `targets` or reaches one through unguarded alias uses. */
function reachesAny(ref, targets, refs) {
  if (targets.size === 0) return false
  const seen = new Set()
  const pending = [ref]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (targets.has(next)) return true
    if (seen.has(next)) continue
    seen.add(next)
    const uses = refs.unguardedUses.get(next)
    if (uses !== undefined) pending.push(...uses)
  }
  return false
}

const NO_REFS = new Set()

/** Render a local ref as an alias, guarding against circular aliases. */
function refType(ref, scope) {
  const target = resolveLocalRef(ref, scope.refs.root)
  if (target === undefined || typeof ref !== 'string' || reachesAny(ref, scope.unguarded, scope.refs)) {
    return 'unknown'
  }
  if (scope.owner !== undefined) {
    let uses = scope.refs.unguardedUses.get(scope.owner)
    if (uses === undefined) {
      uses = new Set()
      scope.refs.unguardedUses.set(scope.owner, uses)
    }
    uses.add(ref)
  }
  const known = scope.refs.byRef.get(ref)
  if (known !== undefined) return known.name
  const alias = { name: aliasName(ref, scope.refs), type: 'unknown' }
  scope.refs.byRef.set(ref, alias)
  alias.type = schemaType(target, 0, {
    refs: scope.refs,
    unguarded: new Set([...scope.unguarded, ref]),
    owner: ref,
  })
  return alias.name
}

function compositeSchemaType(value, depth, scope) {
  if (Array.isArray(value.enum)) {
    return value.enum.map(literalType).join(' | ') || 'never'
  }
  const union = value.anyOf ?? value.oneOf
  if (Array.isArray(union)) {
    return union.map((entry) => `(${schemaType(entry, depth + 1, scope)})`).join(' | ') || 'never'
  }
  if (Array.isArray(value.allOf)) {
    return value.allOf.map((entry) => `(${schemaType(entry, depth + 1, scope)})`).join(' & ') || 'unknown'
  }
  if (Array.isArray(value.type)) {
    return value.type.map((type) => schemaType({ ...value, type }, depth + 1, scope)).join(' | ')
  }
  return undefined
}

function objectMembers(value, depth, scope) {
  const properties = isRecord(value.properties) ? value.properties : {}
  const required = new Set(Array.isArray(value.required) ? value.required : [])
  const memberScope = { refs: scope.refs, unguarded: NO_REFS }
  const members = Object.entries(properties).map(([key, schema]) => ({
    text: `${renderKey(key)}${required.has(key) ? '' : '?'}: ${schemaType(schema, depth + 1, memberScope)};`,
    description: schemaDescription(schema),
  }))
  if (members.length > 0 && value.additionalProperties !== false) {
    members.push({ text: '[key: string]: JsonValue;' })
  }
  return members
}

function objectSchemaType(value, depth, scope) {
  const members = objectMembers(value, depth, scope)
  if (members.length === 0) {
    return value.additionalProperties === false
      ? 'Record<string, never>'
      : 'Record<string, JsonValue>'
  }
  return `{ ${members.map(({ text }) => text).join(' ')} }`
}

function typedSchemaType(value, depth, scope) {
  switch (value.type) {
    case 'null':
      return 'null'
    case 'boolean':
    case 'string':
      return value.type
    case 'number':
    case 'integer':
      return 'number'
    case 'array':
      return value.items === undefined
        ? 'JsonValue[]'
        : `Array<${schemaType(value.items, depth + 1, { refs: scope.refs, unguarded: NO_REFS })}>`
    case 'object':
      return objectSchemaType(value, depth, scope)
    case 'json':
      return 'JsonValue'
    default:
      return 'unknown'
  }
}

function schemaType(value, depth, scope) {
  if (value === false) return 'never'
  if (value === true) return 'JsonValue'
  if (!isRecord(value) || depth > scope.maxDepth) return 'unknown'
  if ('$ref' in value) return refType(value.$ref, scope)
  if ('const' in value) return literalType(value.const)
  return compositeSchemaType(value, depth, scope) ?? typedSchemaType(value, depth, scope)
}

/** Render a top-level argument object as multiline members with inline docs. */
function topLevelMembers(schema, scope) {
  if (!isRecord(schema) || '$ref' in schema || 'const' in schema || schema.type !== 'object') {
    return undefined
  }
  if (compositeSchemaType(schema, 0, scope) !== undefined) return undefined
  const members = objectMembers(schema, 0, scope)
  return members.length > 0 ? members : undefined
}

/** Build the single tool signature and its local-ref alias declarations. */
function toolSignature(tool, sharedNames, maxDepth, maxReturnTypeChars) {
  const name = String(tool.name)
  const prefixBase = `T_${name.replace(/[^\w$]/gu, '_')}_`
  const paramsRefs = {
    root: tool.parameters,
    prefix: prefixBase,
    names: sharedNames,
    byRef: new Map(),
    unguardedUses: new Map(),
  }
  const paramsScope = { refs: paramsRefs, unguarded: NO_REFS, maxDepth }
  const members = topLevelMembers(tool.parameters, paramsScope)
  const paramsText = members
    ? [
        `  ${JSON.stringify(name)}: (args: {`,
        ...members.map(({ text, description }) => `    ${text}${description ? ` // ${description}` : ''}`),
        `  }) => RESULT;`,
      ]
    : [`  ${JSON.stringify(name)}: (args: ${schemaType(tool.parameters ?? {}, 0, paramsScope)}) => RESULT;`]

  let returnType = 'JsonValue'
  let outputAliases = []
  if (tool.output !== undefined) {
    const outputRefs = {
      root: tool.output,
      prefix: `R_${name.replace(/[^\w$]/gu, '_')}_`,
      names: sharedNames,
      byRef: new Map(),
      unguardedUses: new Map(),
    }
    const outputScope = { refs: outputRefs, unguarded: NO_REFS, maxDepth }
    const rendered = schemaType(tool.output, 0, outputScope)
    if (rendered.length > 0 && rendered.length <= maxReturnTypeChars) {
      returnType = rendered
      outputAliases = [...outputRefs.byRef.values()]
    } else if (outputRefs.byRef.size > 0) {
      returnType = 'JsonValue'
    }
  }
  const lines = paramsText.map((line) => line.replace('RESULT', `Promise<${returnType}>`))
  const aliases = [
    ...[...paramsRefs.byRef.values()].map((alias) => `type ${alias.name} = ${alias.type};`),
    ...outputAliases.map((alias) => `type ${alias.name} = ${alias.type};`),
  ]
  return { aliases, lines }
}

/** Tool description rendered as indented line comments. */
function descriptionLines(description, indent = '  ') {
  if (typeof description !== 'string' || description.length === 0) return []
  return description.split(/\r\n?|\n|\u2028|\u2029/gu).map((line) => `${indent}// ${line.trim()}`)
}

/**
 * Compile visible tool schemas into one compact TypeScript SDK declaration.
 * Tools are emitted in lexicographic name order so an unchanged tool set
 * always produces byte-identical text.
 * @param {readonly { name: string, description?: string, parameters?: unknown, output?: unknown }[]} tools
 * @param {{ maxDepth?: number, maxReturnTypeChars?: number }} [options]
 * @returns {string}
 */
export function compileToolSignatures(tools, options = {}) {
  const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth >= 0
    ? options.maxDepth
    : DEFAULT_MAX_DEPTH
  const maxReturnTypeChars = Number.isSafeInteger(options.maxReturnTypeChars) && options.maxReturnTypeChars >= 0
    ? options.maxReturnTypeChars
    : DEFAULT_MAX_RETURN_TYPE_CHARS
  const sorted = [...(tools ?? [])].filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const sharedNames = new Set()
  const aliasLines = []
  const signatureLines = []
  for (const tool of sorted) {
    const signature = toolSignature(tool, sharedNames, maxDepth, maxReturnTypeChars)
    aliasLines.push(...signature.aliases)
    signatureLines.push(...descriptionLines(tool.description))
    signatureLines.push(...signature.lines)
  }
  const lines = [
    ...aliasLines,
    ...(aliasLines.length > 0 ? [''] : []),
    'declare const tools: {',
    ...signatureLines,
    '};',
  ]
  return lines.join('\n')
}

/**
 * Compile one schema node to a TypeScript type literal (diagnostics and tests).
 * @param {unknown} schema
 * @param {{ maxDepth?: number }} [options]
 * @returns {string}
 */
export function jsonSchemaToTs(schema, options = {}) {
  const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth >= 0
    ? options.maxDepth
    : DEFAULT_MAX_DEPTH
  const refs = { root: schema, prefix: 'T_', names: new Set(), byRef: new Map(), unguardedUses: new Map() }
  return schemaType(schema, 0, { refs, unguarded: NO_REFS, maxDepth })
}
