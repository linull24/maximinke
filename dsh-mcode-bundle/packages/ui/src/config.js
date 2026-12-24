/**
 * Configuration normalization for dsh-plugin-ui.
 * No config enables model-visible behavior: the UI plugin is a pure consumer.
 */

import { UI_LIBRARY_DEFAULT_LIMIT, UI_LIBRARY_MAX_LIMIT } from './library.js'

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export function normalizeUiConfig(config = {}) {
  const enabled = config?.enabled !== false
  const probeFile = typeof config?.probeFile === 'string' ? config.probeFile : ''
  const projectStateFile = typeof config?.projectStateFile === 'string' ? config.projectStateFile : ''
  const questionCriticMode = config?.questionCriticMode === 'advisory' ? 'advisory' : 'enforce'
  const maxLimit = Math.max(1, Math.min(UI_LIBRARY_MAX_LIMIT, positiveInt(config?.libraryMaxLimit, UI_LIBRARY_MAX_LIMIT)))
  const defaultLimit = Math.max(1, Math.min(maxLimit, positiveInt(config?.libraryDefaultLimit, UI_LIBRARY_DEFAULT_LIMIT)))
  return { enabled, probeFile, projectStateFile, questionCriticMode, libraryDefaultLimit: defaultLimit, libraryMaxLimit: maxLimit }
}

export const Config = {
  toJSON() {
    return { type: 'object', properties: { enabled: 'boolean', probeFile: 'string', projectStateFile: 'string', questionCriticMode: 'string', libraryDefaultLimit: 'integer', libraryMaxLimit: 'integer' } }
  },
}
