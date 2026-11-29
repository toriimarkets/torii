import type { LogFiles } from './log-files.ts'

/** What a log line may carry besides its text. Bigints are written as decimal text. */
export type LogFields = Readonly<Record<string, unknown>>

/**
 * Where a service writes what it did. One line per event, with fields a machine can read.
 * Nothing secret ever goes into a field: no key, no signature of a client, no token.
 */
export interface Logger {
  readonly info: (event: string, fields?: LogFields) => void
  readonly warn: (event: string, fields?: LogFields) => void
  readonly error: (event: string, fields?: LogFields) => void
  /** A logger whose lines all carry these fields. */
  readonly with: (fields: LogFields) => Logger
}

export interface LogLine {
  readonly level: 'info' | 'warn' | 'error'
  readonly event: string
  readonly fields: LogFields
}

const printable = (value: unknown): unknown =>
  typeof value === 'bigint' ? value.toString() : value

/**
 * A text made fit for a log, or for another process: every address of a web resource in it
 * is cut down to its scheme and its host.
 *
 * The address of a node carries its provider's key in its path. The client library puts the
 * address of a request that failed into the error's message, and a service logs the message
 * of what it could not do. So no caller is trusted to have thought of it: every line of
 * every logger goes through here, and so does every error that crosses from one service to
 * another.
 */
export function fitForLog(text: string): string {
  return text.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi, (address) => {
    try {
      const { protocol, host } = new URL(address)
      return `${protocol}//${host}/...`
    } catch {
      return '[an address]'
    }
  })
}

/** A field of a log line with every text in it made fit, to a few levels down. */
function fit(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return fitForLog(value)
  if (depth >= 4 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((one) => fit(one, depth + 1))
  if (Object.getPrototypeOf(value) !== Object.prototype) return value
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fit(one, depth + 1)]))
}

/** A logger that hands each line to `sink`. No line carries the path of a web address: see `fitForLog`. */
export function createLogger(sink: (line: LogLine) => void, base: LogFields = {}): Logger {
  const at =
    (level: LogLine['level']) =>
    (event: string, fields: LogFields = {}): void => {
      sink({ level, event, fields: fit({ ...base, ...fields }) as LogFields })
    }
  return {
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    with: (fields) => createLogger(sink, { ...base, ...fields }),
  }
}

/**
 * Writes each line as JSON to standard output, with the time it was written, and the same line to the service's
 * log files if it is given them.
 */
export function jsonLogger(now: () => number, files?: LogFiles): Logger {
  return createLogger((line) => {
    const fields = Object.fromEntries(
      Object.entries(line.fields).map(([key, value]) => [key, printable(value)]),
    )
    const timeMs = now()
    const text = JSON.stringify({
      time: new Date(timeMs).toISOString(),
      level: line.level,
      event: line.event,
      ...fields,
    })
    console.log(text)
    files?.write(text, timeMs)
  })
}

/** Keeps every line in memory. For tests. */
export function memoryLogger(): { readonly logger: Logger; readonly lines: LogLine[] } {
  const lines: LogLine[] = []
  return { logger: createLogger((line) => lines.push(line)), lines }
}

/** Writes nothing. */
export const silentLogger: Logger = createLogger(() => undefined)
