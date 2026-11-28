/**
 * A client's way to the open API of the desk, for a browser or for Node.
 *
 * The API writes every whole number of the chain as a decimal string. `Wire<T>` is what a
 * value of type `T` looks like there, and `DeskHttp` asks and answers in those terms: what
 * a caller sends may hold whole numbers of any size, and what comes back holds strings in
 * their place, to be turned back with `BigInt` where a number is needed.
 */

/** A value as the open API's JSON carries it: whole numbers of any size are decimal strings. */
export type Wire<T> = T extends bigint
  ? string
  : T extends readonly (infer Item)[]
    ? Wire<Item>[]
    : T extends ReadonlyMap<string, infer Value>
      ? Record<string, Wire<Value>>
      : T extends object
        ? { readonly [Key in keyof T]: Wire<T[Key]> }
        : T

/** JSON for a request: whole numbers of any size as decimal strings. */
export function toWire(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item,
  )
}

/** The API answered with an error: a malformed request, too many requests, or a failure on its side. */
export class ApiError extends Error {
  /** The HTTP status: 400, 404, 409, 429, 500 or 503. */
  readonly status: number
  /** `INVALID_REQUEST`, `NOT_FOUND`, `REFUSED`, `RATE_LIMIT`, `NOT_SENT` or `INTERNAL`. */
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export interface DeskHttpOptions {
  /** How to send a request. Default: the `fetch` of the browser or of Node. */
  readonly fetch?: typeof fetch
  /** How long a request may take, in milliseconds. Default: twenty seconds. */
  readonly timeoutMs?: number
}

/** Requests to the open API, and its answers as they are. */
export class DeskHttp {
  readonly baseUrl: string
  readonly #fetch: typeof fetch
  readonly #timeoutMs: number

  /** @param baseUrl Where the API is, such as `https://api.example.org`. */
  constructor(baseUrl: string, options: DeskHttpOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.#timeoutMs = options.timeoutMs ?? 20_000
  }

  /** `GET` a path such as `/v1/symbols`. */
  get<T>(path: string): Promise<Wire<T>> {
    return this.#ask<T>(path, undefined)
  }

  /** `POST` a body to a path. Whole numbers in the body may be of any size. */
  post<T>(path: string, body: unknown): Promise<Wire<T>> {
    return this.#ask<T>(path, body)
  }

  /** Where the stream is: the same host, over a WebSocket. */
  get streamUrl(): string {
    return `${this.baseUrl.replace(/^http/, 'ws')}/v1/stream`
  }

  async #ask<T>(path: string, body: unknown): Promise<Wire<T>> {
    const response = await this.#fetch(`${this.baseUrl}${path}`, {
      ...(body === undefined ? {} : { method: 'POST', body: toWire(body) }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    })
    let answer: unknown
    try {
      answer = await response.json()
    } catch {
      throw new ApiError(response.status, 'INTERNAL', 'the answer is not JSON')
    }
    if (response.ok) return answer as Wire<T>
    const error = (answer as { error?: { code?: unknown; message?: unknown } } | null)?.error
    throw new ApiError(
      response.status,
      typeof error?.code === 'string' ? error.code : 'INTERNAL',
      typeof error?.message === 'string' ? error.message : 'the request failed',
    )
  }
}
