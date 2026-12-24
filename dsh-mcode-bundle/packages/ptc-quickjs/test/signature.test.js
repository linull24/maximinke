import test from 'node:test'
import assert from 'node:assert/strict'
import { compileToolSignatures, jsonSchemaToTs } from '../src/signature.js'

const READ_TOOL = {
  name: 'read',
  description: 'Read a UTF-8 text file.\nReturns line-numbered content.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['file_path'],
    properties: {
      file_path: { type: 'string', description: 'Path to read' },
      offset: { type: 'number', description: '1-based first line' },
      limit: { type: 'number', description: 'Maximum lines' },
    },
  },
  output: {
    type: 'object',
    additionalProperties: false,
    required: ['path', 'lines', 'totalLines'],
    properties: {
      path: { type: 'string' },
      lines: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['number', 'text'],
          properties: { number: { type: 'integer' }, text: { type: 'string' } },
        },
      },
      totalLines: { type: 'integer' },
    },
  },
}

const WRITE_TOOL = {
  name: 'write',
  description: 'Create or replace a file.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['file_path', 'content'],
    properties: {
      file_path: { type: 'string', description: 'Path to write' },
      content: { type: 'string' },
      sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
    },
  },
}

test('compiles top-level argument object into multiline strict signature with full nested output type', () => {
  const text = compileToolSignatures([READ_TOOL])
  assert.match(text, /^type JsonValue = null \| boolean \| number \| string/m)
  assert.match(text, /^type SchemaDiagnostic<Reason extends string, Raw extends string>/m)
  assert.match(text, /^declare const tools: \{$/m)
  assert.match(text, /  \/\/ Read a UTF-8 text file\./)
  assert.match(text, /  \/\/ Returns line-numbered content\./)
  assert.match(text, /  "read": \(args: \{/)
  assert.match(text, /    file_path: string; \/\/ Path to read/)
  assert.match(text, /    offset\?: number; \/\/ 1-based first line/)
  assert.match(text, /  \}\) => Promise<\{ path: string; lines: \{ number: number; text: string; \}\[\]; totalLines: number; \}>;/)
  assert.doesNotMatch(text, /"properties"|"additionalProperties"/)
  assert.doesNotMatch(text, /unknown/)
})

test('renders enum, const, union, array, open objects and boolean schemas', () => {
  const schema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      mode: { enum: ['a', 'b', 3] },
      fixed: { const: 'only' },
      either: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      many: { type: ['string', 'integer'] },
      list: { type: 'array' },
      closed: { type: 'object', additionalProperties: false, properties: {} },
      never: false,
      any: true,
    },
  }
  const ts = jsonSchemaToTs(schema)
  assert.match(ts, /mode\?: "a" \| "b" \| 3;/)
  assert.match(ts, /fixed\?: "only";/)
  assert.match(ts, /either\?: \(string\) \| \(null\);/)
  assert.match(ts, /many\?: string \| number;/)
  assert.match(ts, /list\?: JsonValue\[\];/)
  assert.match(ts, /closed\?: Record<string, never>;/)
  assert.match(ts, /never\?: never;/)
  assert.match(ts, /any\?: JsonValue;/)
  assert.match(ts, /\[key: string\]: JsonValue;/)
})

test('renders constraints, nested descriptions and local refs as explicit types and diagnostics', () => {
  const tool = {
    name: 'tree',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: { $ref: '#/$defs/node' },
        plain: { $ref: '#/$defs/missing' },
        count: { type: 'integer', minimum: 1, maximum: 10 },
        label: { type: 'string', minLength: 2, pattern: '^[a-z]+$', description: 'Lowercase label' },
        closedTuple: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }] },
      },
      $defs: {
        node: {
          type: 'object',
          additionalProperties: false,
          properties: {
            value: { type: 'number', description: 'Node value' },
            next: { $ref: '#/$defs/node' },
          },
        },
      },
    },
  }
  const text = compileToolSignatures([tool])
  assert.match(text, /^type T_tree_node = \{ \/\* Node value \*\/ value\?: number; next\?: T_tree_node; \};/m)
  assert.match(text, /root\?: T_tree_node;/)
  assert.ok(text.includes('plain?: SchemaDiagnostic<'))
  assert.ok(text.includes('unresolved local $ref'))
  assert.ok(text.includes('#/$defs/missing'))
  assert.match(text, /count\?: number; \/\/ minimum 1; maximum 10/)
  assert.match(text, /label\?: string; \/\/ Lowercase label; minLength 2; pattern "\^\[a-z\]\+\$"/)
  assert.match(text, /closedTuple\?: \[string, number\];/)
  assert.doesNotMatch(text, /\bunknown\b/)
})

test('malformed nodes produce explicit SchemaDiagnostic with the raw schema instead of unknown', () => {
  const badType = jsonSchemaToTs({ type: 'not-a-type' })
  assert.ok(badType.startsWith('SchemaDiagnostic<'))
  assert.ok(badType.includes('unsupported JSON Schema type'))
  assert.ok(badType.includes('not-a-type'))
  const nullSchema = jsonSchemaToTs(null)
  assert.ok(nullSchema.startsWith('SchemaDiagnostic<'))
  assert.ok(nullSchema.includes('schema node is not an object'))
  assert.ok(nullSchema.includes('null'))
  const stringSchema = jsonSchemaToTs('string')
  assert.ok(stringSchema.startsWith('SchemaDiagnostic<'))
  assert.ok(stringSchema.includes('schema node is not an object'))
  assert.ok(stringSchema.includes('string'))
  const deep = jsonSchemaToTs({ type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } } } } }, { maxDepth: 0 })
  assert.ok(deep.includes('SchemaDiagnostic<'))
  assert.ok(deep.includes('schema depth exceeds maxDepth 0'))
  assert.doesNotMatch(deep, /\bunknown\b/)
})

test('sorts tools lexicographically and produces byte-identical deterministic output', () => {
  const z = { name: 'z_tool', description: 'Z.', parameters: { type: 'object', additionalProperties: false, properties: {} } }
  const a = { name: 'a_tool', description: 'A.', parameters: { type: 'object', additionalProperties: false, properties: { x: { type: 'string' } } } }
  const first = compileToolSignatures([z, a])
  const second = compileToolSignatures([a, z])
  assert.equal(first, second)
  assert.ok(first.indexOf('"a_tool"') < first.indexOf('"z_tool"'))
  assert.match(compileToolSignatures([]), /declare const tools: \{\n\};$/)
})

test('compact signature is smaller than raw JSON Schema for realistic tools', () => {
  const raw = JSON.stringify([READ_TOOL, WRITE_TOOL])
  const text = compileToolSignatures([READ_TOOL, WRITE_TOOL])
  assert.ok(text.length < raw.length, 'compiled signature should be more compact than raw JSON schemas')
  assert.match(text, /"write": \(args: \{/)
  assert.match(text, /sandbox_permissions\?: "workspace-write" \| "danger-full-access";/)
})

test('over-budget output types become named result aliases with the complete type', () => {
  const huge = { name: 'huge', parameters: { type: 'object', additionalProperties: false, properties: {} }, output: { type: 'object', additionalProperties: false, properties: { value: { type: 'string' } } } }
  const capped = compileToolSignatures([huge], { maxReturnTypeChars: 10 })
  assert.match(capped, /^type R_huge_Result = \{ value\?: string; \};$/m)
  assert.match(capped, /\) => Promise<R_huge_Result>;/)
  assert.doesNotMatch(capped, /Promise<JsonValue>/)
})
