/**
 * Compact TypeScript function signature compiler from JSON Schema.
 *
 * Pure, framework-free projection used to fold the model-visible tool view:
 * every visible tool's parameter schema becomes a compact TypeScript call
 * signature, and its canonical output schema becomes the promise result type.
 *
 * Strictness policy: schemas are rendered with full information. Object members
 * keep their requiredness, nested structure, descriptions, and constraints;
 * enums/consts render literal unions; local refs render named aliases. A schema
 * node that cannot be resolved (unresolved $ref, unsupported type, non-object
 * schema, excessive depth) renders an explicit SchemaDiagnostic carrying the
 * reason and the raw schema JSON text — it never collapses to `unknown`.
 * Output types are also never degraded to `JsonValue`: when an output type is
 * longer than maxReturnTypeChars it is emitted as a named result alias with the
 * complete type, keeping signatures compact without losing information.
 *
 * Adapted from the upstream PTC TypeScript signature renderer (MIT); see the
 * repository's NOTICE.md for attribution.
 * @module dsh-plugin-ptc-quickjs/src/signature
 */

export const DEFAULT_MAX_DEPTH = 24
export const DEFAULT_MAX_RETURN_TYPE_CHARS = 240

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** True when a JSON Schema node is a plain object (not array/null). */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Safe raw schema text for a diagnostic: complete JSON when serializable. */
function rawSchemaText(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text === undefined ? 'undefined' : text
}

/** Render an explicit diagnostic type carrying reason and raw schema JSON. */
function schemaDiagnostic(reason, raw) {
  return 'SchemaDiagnostic<' + JSON.stringify(reason) + ', ' + JSON.stringify(rawSchemaText(raw)) + '>'
}

/** Render an object key: bare when valid TypeScript identifier, else quoted. */
function renderKey(name) {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name)
}

/** Render a scalar/structural JSON literal type; never blanket 'unknown'. */
function literalType(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((entry) => literalType(entry)).join(', ') + ']'
  }
  if (isRecord(value)) {
    const fields = Object.entries(value)
    if (fields.length === 0) return 'Record<string, never>'
    return '{ ' + fields.map(([key, entry]) => renderKey(key) + ': ' + literalType(entry) + ';').join(' ') + ' }'
  }
  return schemaDiagnostic('literal value is not lossless JSON', value)
}

/** Collapse a schema description into one safe single-line comment body. */
function schemaDescription(schema) {
  if (!isRecord(schema) || typeof schema.description !== 'string') return undefined
  const text = schema.description.trim().replace(/\r\n?|[\n\u2028\u2029]/gu, ' ')
  return text.length > 0 ? text : undefined
}

/** Render validation constraints that TypeScript type syntax cannot express. */
function constraintNotes(schema) {
  if (!isRecord(schema)) return undefined
  const notes = []
  const push = (label, value) => {
    if (value !== undefined) notes.push(label + ' ' + rawSchemaText(value))
  }
  for (const key of ['minLength', 'maxLength', 'pattern', 'format', 'contentEncoding', 'contentMediaType']) {
    push(key, schema[key])
  }
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']) {
    push(key, schema[key])
  }
  for (const key of ['minItems', 'maxItems', 'uniqueItems']) push(key, schema[key])
  for (const key of ['minProperties', 'maxProperties']) push(key, schema[key])
  if (schema.nullable === true) notes.push('nullable true')
  return notes.length > 0 ? notes.join('; ') : undefined
}

/** Combine a property/schema description with its constraints. */
function schemaDocParts(schema) {
  const parts = []
  const description = schemaDescription(schema)
  if (description !== undefined) parts.push(description)
  const notes = constraintNotes(schema)
  if (notes !== undefined) parts.push(notes)
  return parts
}

/** Resolve a schema pointer ref (`#/$defs/...`, `#/definitions/...`) within the root schema. */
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

/** Render a local ref as a named alias, with explicit diagnostics on failure. */
function refType(ref, scope) {
  if (typeof ref !== 'string') {
    return schemaDiagnostic('$ref is not a string', { $ref: ref })
  }
  const target = resolveLocalRef(ref, scope.refs.root)
  if (target === undefined) {
    return schemaDiagnostic('unresolved local $ref "' + ref + '"', { $ref: ref })
  }
  const known = scope.refs.byRef.get(ref)
  if (known !== undefined) return known.name
  if (reachesAny(ref, scope.unguarded, scope.refs)) {
    return schemaDiagnostic('cyclic $ref "' + ref + '" is not alias-safe', { $ref: ref })
  }
  if (scope.owner !== undefined) {
    let uses = scope.refs.unguardedUses.get(scope.owner)
    if (uses === undefined) {
      uses = new Set()
      scope.refs.unguardedUses.set(scope.owner, uses)
    }
    uses.add(ref)
  }
  const alias = { name: aliasName(ref, scope.refs), type: 'never' }
  scope.refs.byRef.set(ref, alias)
  const targetDoc = schemaDocParts(target)
  alias.doc = targetDoc.length > 0 ? targetDoc.join('; ') : undefined
  alias.type = schemaType(target, 0, {
    refs: scope.refs,
    unguarded: new Set([...scope.unguarded, ref]),
    owner: ref,
    maxDepth: scope.maxDepth,
  })
  return alias.name
}

function compositeSchemaType(value, depth, scope) {
  if (Object.hasOwn(value, 'const')) return literalType(value.const)
  if (Array.isArray(value.enum)) {
    return value.enum.map(literalType).join(' | ') || 'never'
  }
  const union = value.anyOf ?? value.oneOf
  if (Array.isArray(union)) {
    return union.map((entry) => `(${schemaType(entry, depth + 1, scope)})`).join(' | ') || 'never'
  }
  if (Array.isArray(value.allOf)) {
    return value.allOf.map((entry) => `(${schemaType(entry, depth + 1, scope)})`).join(' & ') || 'never'
  }
  if (Array.isArray(value.type)) {
    return value.type.map((type) => schemaType({ ...value, type }, depth + 1, scope)).join(' | ')
  }
  return undefined
}

function objectMembers(value, depth, scope) {
  const properties = isRecord(value.properties) ? value.properties : {}
  const required = new Set(Array.isArray(value.required) ? value.required : [])
  const memberScope = { refs: scope.refs, unguarded: NO_REFS, maxDepth: scope.maxDepth }
  const members = Object.entries(properties).map(([key, schema]) => ({
    text: `${renderKey(key)}${required.has(key) ? '' : '?'}: ${schemaType(schema, depth + 1, memberScope)};`,
    description: schemaDocParts(schema).join('; ') || undefined,
  }))
  if (members.length > 0 && value.additionalProperties !== false) {
    if (isRecord(value.additionalProperties)) {
      members.push({ text: `[key: string]: ${schemaType(value.additionalProperties, depth + 1, memberScope)};` })
    } else {
      members.push({ text: '[key: string]: JsonValue;' })
    }
  }
  return members
}

function objectSchemaType(value, depth, scope) {
  const members = objectMembers(value, depth, scope)
  if (members.length === 0) {
    return value.additionalProperties === false
      ? 'Record<string, never>'
      : isRecord(value.additionalProperties)
        ? `Record<string, ${schemaType(value.additionalProperties, depth + 1, { refs: scope.refs, unguarded: NO_REFS, maxDepth: scope.maxDepth })}>`
        : 'Record<string, JsonValue>'
  }
  return `{ ${members.map(({ text, description }) => (description === undefined ? '' : '/* ' + description.replaceAll('*/', '*\\/') + ' */ ') + text).join(' ')} }`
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
    case 'array': {
      const itemScope = { refs: scope.refs, unguarded: NO_REFS, maxDepth: scope.maxDepth }
      if (value.items === undefined) return 'JsonValue[]'
      if (Array.isArray(value.items)) {
        return '[' + value.items.map((item) => schemaType(item, depth + 1, itemScope)).join(', ') + ']'
      }
      const items = schemaType(value.items, depth + 1, itemScope)
      return items.includes(' | ') || items.includes(' & ') ? `(${items})[]` : `${items}[]`
    }
    case 'object':
      return objectSchemaType(value, depth, scope)
    case 'json':
      return 'JsonValue'
    default:
      return schemaDiagnostic('unsupported JSON Schema type "' + String(value.type) + '"', value)
  }
}

function schemaType(value, depth, scope) {
  if (value === false) return 'never'
  if (value === true) return 'JsonValue'
  if (!isRecord(value)) {
    return schemaDiagnostic('schema node is not an object', value)
  }
  if (depth > scope.maxDepth) {
    return schemaDiagnostic('schema depth exceeds maxDepth ' + String(scope.maxDepth), value)
  }
  if ('$ref' in value) return refType(value.$ref, scope)
  if ('const' in value) return literalType(value.const)
  const composite = compositeSchemaType(value, depth, scope)
  if (composite !== undefined) return composite
  if (value.type === undefined) {
    if (isRecord(value.properties) || Array.isArray(value.required)) {
      return objectSchemaType(value, depth, scope)
    }
    if (value.items !== undefined) {
      return typedSchemaType({ ...value, type: 'array' }, depth, scope)
    }
    return 'JsonValue'
  }
  return typedSchemaType(value, depth, scope)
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

/** Build the single tool signature and its local-ref/diagnostic alias declarations. */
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
  const topLevelDocs = schemaDocParts(tool.parameters ?? {})
  const topLevelNotes = constraintNotes(tool.parameters)
  const paramsText = members
    ? [
        ...(topLevelDocs.length === 0
          ? []
          : [`  // ${topLevelDocs.join('; ').replaceAll('*/', '*\\/')}`]),
        ...(topLevelNotes === undefined
          ? []
          : [`  // arguments constraints: ${topLevelNotes.replaceAll('*/', '*\\/')}`]),
        `  ${JSON.stringify(name)}: (args: {`,
        ...members.map(({ text, description }) => `    ${text}${description ? ` // ${description.replaceAll('*/', '*\\/')}` : ''}`),
        '  }) => RESULT;',
      ]
    : [`  ${JSON.stringify(name)}: (args: ${schemaType(tool.parameters ?? {}, 0, paramsScope)}) => RESULT;`]

  let returnType = 'JsonValue'
  let outputAliases = []
  let resultAliasLine = null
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
    outputAliases = [...outputRefs.byRef.values()]
    if (rendered.length > maxReturnTypeChars) {
      const resultName = `R_${name.replace(/[^\w$]/gu, '_')}_Result`
      resultAliasLine = `type ${resultName} = ${rendered};`
      returnType = resultName
    } else {
      returnType = rendered
    }
  }
  const lines = paramsText.map((line) => line.replace('RESULT', `Promise<${returnType}>`))
  const aliases = [
    ...[...paramsRefs.byRef.values()].map((alias) => (`${alias.doc ? '// ' + alias.doc.replaceAll('*/', '*\\/') + '\\n' : ''}type ${alias.name} = ${alias.type};`)),
    ...outputAliases.map((alias) => (`${alias.doc ? '// ' + alias.doc.replaceAll('*/', '*\\/') + '\\n' : ''}type ${alias.name} = ${alias.type};`)),
    ...(resultAliasLine === null ? [] : [resultAliasLine]),
  ]
  return { aliases, lines }
}

/** Tool description rendered as indented line comments. */
function descriptionLines(description, indent = '  ') {
  if (typeof description !== 'string' || description.length === 0) return []
  return description.split(/\r\n?|\n|\u2028|\u2029/gu).map((line) => `${indent}// ${line.trim().replaceAll('*/', '*\\/')}`)
}

/**
 * Compile visible tool schemas into one compact TypeScript SDK declaration.
 * Tools are emitted in lexicographic name order so an unchanged tool set
 * yields byte-identical text.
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
    'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };',
    'type SchemaDiagnostic<Reason extends string, Raw extends string> = { readonly __schemaDiagnostic: Reason; readonly __rawSchema: Raw };',
    '',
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
