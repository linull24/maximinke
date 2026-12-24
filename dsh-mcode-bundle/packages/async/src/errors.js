/**
 * Stable, code-bearing errors for dsh-plugin-async.
 *
 * The production entry configures the base class to dsh's HarnessError so tool
 * pipeline results keep structured { name, code }; unit tests can use the
 * modules directly with the default Error base.
 */

let ErrorBase = Error

/**
 * Choose the error base used by createAsyncError (production passes
 * dsh-llm's HarnessError). Must be called before errors are constructed.
 * @param {Function} Base - Error constructor accepting (message, code?, options?).
 */
export function configureAsyncErrorBase(Base) {
  if (typeof Base === 'function') ErrorBase = Base
}

export const ASYNC_ERROR_CODES = Object.freeze({
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',
  WAIT_INVALID: 'WAIT_INVALID',
  WAIT_SELF: 'WAIT_SELF',
  WAIT_CYCLE: 'WAIT_CYCLE',
  WAIT_CANCELLED: 'WAIT_CANCELLED',
  WAIT_ABORTED: 'WAIT_ABORTED',
  WAIT_TARGET_UNAVAILABLE: 'WAIT_TARGET_UNAVAILABLE',
  WAKE_FORGED_SOURCE: 'WAKE_FORGED_SOURCE',
  WAKE_INVALID: 'WAKE_INVALID',
  MONITOR_INVALID: 'MONITOR_INVALID',
  MONITOR_UNAVAILABLE: 'MONITOR_UNAVAILABLE',
})

/**
 * Build one error carrying a stable async error code.
 * @param {string} message - model-facing explanation.
 * @param {string} code - stable structured code.
 * @param {object} [options] - standard Error options ({ cause }).
 */
export function createAsyncError(message, code, options) {
  const error = options === undefined
    ? new ErrorBase(message, code)
    : new ErrorBase(message, code, options)
  error.name = 'AsyncError'
  if (error.code !== code) error.code = code
  return error
}

/** Whether a value carries a stable async error code. */
export function isAsyncError(value) {
  return typeof value === 'object' && value !== null
    && typeof value.code === 'string' && value.code.startsWith('')
}

/** Normalize an arbitrary thrown value into a short message. */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  try {
    return typeof error === 'string' ? error : JSON.stringify(error)
  } catch {
    return String(error)
  }
}
