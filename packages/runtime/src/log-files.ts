import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'

/** How many days of log files are kept besides the current day's. */
export const LOG_DAYS_KEPT = 7
/** The most one day's log file of a service holds: 32 MiB. Past it, the day's lines are dropped. */
export const LOG_BYTES_A_DAY = 32 * 1_024 * 1_024

const DAY_MS = 86_400_000
const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

/** The log files of one service, on its own volume. */
export interface LogFiles {
  /** Writes one line, as the logger wrote it to standard output, into the file of the day of its time. Never throws. */
  readonly write: (line: string, timeMs: number) => void
}

const dayOf = (timeMs: number): string => new Date(timeMs).toISOString().slice(0, 10)

/**
 * The log of a service on its volume, beside what it prints: a file a day, named by the date of each line's time
 * in UTC (`2026-11-29.jsonl`), with the same lines as standard output. A day's file holds 32 MiB at the most: the
 * first line past that says so, and the rest of the day goes to standard output alone. When a day begins, and when
 * the service starts, the files of days more than seven before it are removed, and nothing else in the directory.
 * So a service keeps eight files at the most, 256 MiB, and its volume cannot be filled by its log.
 *
 * Each line is written at once, before the logger returns, so that the last lines before a crash are there. A
 * line that cannot be written stops the files for good, and the service goes on with standard output: what a
 * service does never waits for its log, and never fails for it.
 */
class DailyLogFiles implements LogFiles {
  readonly #directory: string
  readonly #most: number
  #day = ''
  #fd: number | undefined
  #written = 0
  #full = false
  #broken = false

  constructor(directory: string, most: number) {
    this.#directory = directory
    this.#most = most
  }

  write(line: string, timeMs: number): void {
    if (this.#broken) return
    try {
      const day = dayOf(timeMs)
      if (day !== this.#day) this.#open(day)
      const fd = this.#fd
      if (fd === undefined || this.#full) return
      const text = `${line}\n`
      const bytes = Buffer.byteLength(text)
      if (this.#written + bytes > this.#most) {
        this.#full = true
        writeSync(
          fd,
          `${JSON.stringify({
            time: new Date(timeMs).toISOString(),
            level: 'warn',
            event:
              'the log of this day is full: its lines go to standard output alone until the next day',
            mostBytes: this.#most,
          })}\n`,
        )
        return
      }
      writeSync(fd, text)
      this.#written += bytes
    } catch (error) {
      this.#broken = true
      console.log(
        JSON.stringify({
          time: new Date(timeMs).toISOString(),
          level: 'error',
          event: 'the log files stopped: lines go to standard output alone',
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  /** Opens the file of a day to write at its end, and removes the files of days more than seven before it. */
  #open(day: string): void {
    if (this.#fd !== undefined) closeSync(this.#fd)
    this.#fd = undefined
    this.#day = day
    mkdirSync(this.#directory, { recursive: true })
    const fd = openSync(path.join(this.#directory, `${day}.jsonl`), 'a')
    this.#fd = fd
    this.#written = fstatSync(fd).size
    // A file that a service before this one filled stays full: it says so once.
    this.#full = this.#written >= this.#most
    const oldest = dayOf(Date.parse(`${day}T00:00:00Z`) - LOG_DAYS_KEPT * DAY_MS)
    for (const name of readdirSync(this.#directory)) {
      const of = FILE.exec(name)?.[1]
      if (of !== undefined && of < oldest) unlinkSync(path.join(this.#directory, name))
    }
  }
}

const opened = new Map<string, LogFiles>()

/**
 * The log files in a directory, one set for each directory in a process: every logger of a service that writes
 * there shares its files and its count of the day's bytes.
 * @param most The most a day's file holds. Default: 32 MiB.
 */
export function logFilesIn(directory: string, most = LOG_BYTES_A_DAY): LogFiles {
  const key = `${path.resolve(directory)}\u0000${String(most)}`
  let files = opened.get(key)
  if (!files) {
    files = new DailyLogFiles(path.resolve(directory), most)
    opened.set(key, files)
  }
  return files
}
