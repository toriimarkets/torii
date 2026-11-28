import { decodeRecord, encodeRecord, type Scheduler } from '@desk/runtime'
import { credentialFor, type WireError } from './server.ts'

/**
 * A call got no answer. `delivered` says what is known of the request: `false` when it never
 * reached the other service, because nothing listens there or the name does not resolve.
 * `'unknown'` when it may have: the answer did not come in time, or the connection broke.
 */
export class UnreachableError extends Error {
  readonly delivered: false | 'unknown'

  constructor(call: string, delivered: false | 'unknown', why: string) {
    super(`${call} got no answer: ${why}`)
    this.name = 'UnreachableError'
    this.delivered = delivered
  }
}

/** The other service answered, and what it answered is not an answer to a call. */
export class RefusedError extends Error {
  readonly status: number

  constructor(call: string, status: number, message: string) {
    super(`${call} was refused (${status}): ${message}`)
    this.name = 'RefusedError'
    this.status = status
  }
}

export interface RpcClientOptions {
  /** Where the other service listens, such as `http://kernel.internal:8080`. */
  readonly baseUrl: string
  /** This service's own token. It is not sent: what is sent is made from it and from `callee`. */
  readonly token: string
  /**
   * The name of the service that is called, as that service was told it. What the caller presents is
   * good for this one service: the service hears it, and can speak for the caller nowhere else.
   */
  readonly callee: string
  readonly scheduler: Scheduler
  /** How long a call may take. Default: ten seconds. */
  readonly timeoutMs?: number
  /** Makes an error of what the other service threw. Default: a plain error with its name and message. */
  readonly revive?: (error: WireError) => Error
}

export interface RpcClient {
  /** Calls `name` with `args`, and hands back what it returned or throws what it threw. */
  readonly call: <T>(name: string, args: readonly unknown[], timeoutMs?: number) => Promise<T>
}

/** The codes of a connection that was never made: the request cannot have arrived. */
const NEVER_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
])

function codeOf(error: unknown): string | undefined {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 5; depth += 1) {
    const code = (at as { code?: unknown }).code
    if (typeof code === 'string') return code
    at = at.cause
  }
  return undefined
}

const plain = (error: WireError): Error => {
  const revived = new Error(error.message)
  revived.name = error.name
  return revived
}

export function rpcClient(options: RpcClientOptions): RpcClient {
  const { scheduler } = options
  const revive = options.revive ?? plain
  const base = options.baseUrl.replace(/\/+$/, '')
  const credential = credentialFor(options.token, options.callee)
  const call = async <T>(
    name: string,
    args: readonly unknown[],
    timeoutMs?: number,
  ): Promise<T> => {
    let response: Response
    let text: string
    try {
      response = await fetch(`${base}/rpc/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/json',
        },
        body: encodeRecord(args),
        signal: AbortSignal.timeout(timeoutMs ?? options.timeoutMs ?? 10_000),
      })
      text = await response.text()
    } catch (error) {
      const code = codeOf(error)
      throw new UnreachableError(
        name,
        code !== undefined && NEVER_SENT.has(code) ? false : 'unknown',
        code ?? (error instanceof Error ? error.name : 'no answer'),
      )
    }
    let answer: { ok?: unknown; value?: unknown; error?: WireError } | undefined
    try {
      answer = decodeRecord(text) as typeof answer
    } catch {
      answer = undefined
    }
    if (answer?.ok === true) return answer.value as T
    if (response.status === 200 && answer?.ok === false && answer.error) throw revive(answer.error)
    // Not let in, or not there: the call was not carried out.
    throw new RefusedError(name, response.status, answer?.error?.message ?? text.slice(0, 200))
  }
  return { call: (name, args, timeoutMs) => scheduler.track(call(name, args, timeoutMs)) }
}

/**
 * Another service's object, as this service holds it: each listed method is a call. Every
 * method of the object must return a promise.
 */
export function remote<T extends object>(
  client: RpcClient,
  prefix: string,
  methods: readonly (keyof T & string)[],
): T {
  const target: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const method of methods) {
    target[method] = (...args) => client.call(`${prefix}.${method}`, args)
  }
  return target as T
}
