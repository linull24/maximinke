/**
 * Deterministic lexical search index over deferred tool definitions.
 *
 * Pure, JSON-only, and rebuilt from the current Turn's registry view. The
 * scoring is a compact BM25-style lexical rank with an exact-name boost, so a
 * tool named in the query is selected even in a large catalog.
 */

const BM25_K1 = 1.5
const BM25_B = 0.75
const NAME_TOKEN_BOOST = 4
const DEFAULT_TOP_K = 5
const DEFAULT_TOP_K_MAX = 20
export const DEFAULT_MAX_SCHEMA_TEXT_LEN = 4096

export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  return text.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]/gu) ?? []
}

function flattenSchema(schema, maxLength) {
  const parts = []
  const visit = (node) => {
    if (parts.join(' ').length >= maxLength || node === null || typeof node !== 'object') return
    if (typeof node.description === 'string') parts.push(node.description)
    if (Array.isArray(node.enum)) parts.push(node.enum.map(String).join(' '))
    if (Array.isArray(node.required)) parts.push(node.required.join(' '))
    if (node.properties !== null && typeof node.properties === 'object') {
      for (const [key, value] of Object.entries(node.properties)) {
        parts.push(key)
        visit(value)
      }
    }
    if (node.items !== undefined) visit(node.items)
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[key])) for (const item of node[key]) visit(item)
    }
  }
  visit(schema)
  return parts.join(' ').slice(0, maxLength)
}

/**
 * Build one search index over tool definitions.
 * @param {readonly object[]} definitions
 * @param {{ maxSchemaTextLen?: number }} [options]
 */
export function buildSearchIndex(definitions, options = {}) {
  const maxSchemaTextLen = Number.isSafeInteger(options.maxSchemaTextLen) && options.maxSchemaTextLen > 0
    ? options.maxSchemaTextLen
    : DEFAULT_MAX_SCHEMA_TEXT_LEN
  const active = (definitions ?? []).filter((definition) => definition !== null
    && typeof definition === 'object' && typeof definition.name === 'string')
  const docs = active.map((definition) => {
    const description = typeof definition.description === 'string' ? definition.description : ''
    const schemaText = flattenSchema(definition.parameters ?? {}, maxSchemaTextLen)
    const rawText = (definition.name + ' ' + description + ' ' + schemaText).toLowerCase()
    const tokens = tokenize(definition.name + ' ' + description + ' ' + schemaText)
    const termFrequency = new Map()
    for (const token of tokens) termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1)
    const nameTokens = new Set(tokenize(definition.name))
    return {
      definition,
      nameLower: definition.name.toLowerCase(),
      rawText,
      termFrequency,
      nameTokens,
      length: tokens.length,
    }
  })
  const documentCount = docs.length
  const documentFrequency = new Map()
  for (const doc of docs) {
    for (const token of doc.termFrequency.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1)
    }
  }
  const averageLength = documentCount === 0
    ? 0
    : docs.reduce((sum, doc) => sum + doc.length, 0) / documentCount
  const maxIdf = Math.log(1 + (documentCount + 0.5) / 0.5)

  const idf = (token) => {
    const frequency = documentFrequency.get(token) ?? 0
    return Math.log(1 + (documentCount - frequency + 0.5) / (frequency + 0.5))
  }

  const scoreDocument = (doc, queryTokens, normalizedQuery) => {
    let score = 0
    for (const token of new Set(queryTokens)) {
      const frequency = doc.termFrequency.get(token) ?? 0
      if (frequency === 0) continue
      const denominator = frequency + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / (averageLength || 1))
      score += idf(token) * ((frequency * (BM25_K1 + 1)) / denominator)
    }
    if (score > 0) {
      if (doc.nameLower === normalizedQuery) score += 100
      for (const token of new Set(queryTokens)) {
        if (doc.nameTokens.has(token)) {
          score += (NAME_TOKEN_BOOST * idf(token)) / (maxIdf || 1)
        }
      }
    }
    return score
  }

  return {
    size: docs.length,
    names() {
      return docs.map((doc) => doc.definition.name)
    },
    /**
     * @param {{ query?: string, regex?: string, topK?: number }} input
     * @returns {{ item: { name: string, description: string, parameters: object }, score: number }[]}
     */
    search(input = {}) {
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      const regexText = typeof input.regex === 'string' ? input.regex.trim() : ''
      let pool = docs
      if (regexText !== '') {
        const pattern = new RegExp(regexText, 'i')
        pool = pool.filter((doc) => pattern.test(doc.rawText))
      }
      let scored
      if (query !== '') {
        const queryTokens = tokenize(query)
        const normalizedQuery = query.toLowerCase()
        scored = pool
          .map((doc) => ({ doc, score: scoreDocument(doc, queryTokens, normalizedQuery) }))
          .filter((entry) => entry.score > 0)
        if (scored.length === 0) {
          if (regexText === '') return []
          scored = pool.map((doc) => ({ doc, score: 1 }))
        }
      } else {
        scored = pool.map((doc) => ({ doc, score: 1 }))
      }
      scored.sort((left, right) => right.score - left.score
        || left.doc.definition.name.localeCompare(right.doc.definition.name))
      const topK = resolveTopK(input.topK)
      return scored.slice(0, topK).map(({ doc, score }) => ({
        item: {
          name: doc.definition.name,
          description: doc.definition.description ?? '',
          parameters: doc.definition.parameters ?? {},
        },
        score,
      }))
    },
  }
}

/** Clamp a requested result count into the default bounds. */
export function resolveTopK(value, options = {}) {
  const max = Number.isSafeInteger(options.max) && options.max > 0 ? options.max : DEFAULT_TOP_K_MAX
  const fallback = Number.isSafeInteger(options.default) && options.default > 0
    ? Math.min(options.default, max)
    : Math.min(DEFAULT_TOP_K, max)
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(max, Math.trunc(value)))
}
