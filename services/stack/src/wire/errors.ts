import { fitForLog } from '@desk/runtime'
import { InvalidRequestError, NotSentError, WouldRevertError } from '@desk/sdk'
import type { WireError } from '@desk/wire'

/**
 * The errors that mean something to the service that receives them, as they cross from one
 * process to another.
 *
 * Three of them decide what a caller does next. A request the other side calls malformed is
 * the caller's own mistake. A transaction the contracts would refuse was not sent, and will
 * not happen. One that the relayer says it did not send did not happen either. Anything else
 * says nothing, and the caller treats it as that.
 */
export function describeError(error: unknown): WireError {
  const described = describeAsIs(error)
  // What a client library says of a request that failed names the address it asked, and a node's address
  // carries a key. No other service has any business with it.
  return { ...described, message: fitForLog(described.message) }
}

function describeAsIs(error: unknown): WireError {
  if (error instanceof WouldRevertError) {
    return {
      name: error.name,
      message: error.message,
      label: error.label,
      refusal: error.refusal ?? null,
    }
  }
  if (error instanceof NotSentError) {
    return { name: error.name, message: error.message, label: error.label }
  }
  if (error instanceof Error) return { name: error.name, message: error.message }
  return { name: 'Error', message: String(error) }
}

/** Sets what a constructor would have set, on an error that is made without calling it. */
function made<T extends Error>(shape: T, fields: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(shape, key, { value, enumerable: key !== 'message', writable: true })
  }
  return shape
}

export function reviveError(error: WireError): Error {
  if (error.name === 'InvalidRequestError') return new InvalidRequestError(error.message)
  if (error.name === 'NotSentError') {
    // The message is the one the other side made. The constructor would wrap it a second time.
    return made(Object.create(NotSentError.prototype) as NotSentError, {
      name: error.name,
      message: error.message,
      label: typeof error.label === 'string' ? error.label : '',
    })
  }
  if (error.name === 'WouldRevertError') {
    return made(Object.create(WouldRevertError.prototype) as WouldRevertError, {
      name: error.name,
      message: error.message,
      label: typeof error.label === 'string' ? error.label : '',
      refusal: error.refusal ?? undefined,
    })
  }
  const plain = new Error(error.message)
  plain.name = error.name
  return plain
}
