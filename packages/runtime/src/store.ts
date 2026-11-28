import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'

/**
 * What a service keeps so that a restart loses nothing.
 *
 * A service's working state is in memory. What must outlive the process goes here first:
 * a record is on the disk before the service acts on it, and after a restart the service
 * reads its records and is where it was. Two shapes are enough.
 *
 * A journal only grows. Each record is one fact, such as "this hedge order was sent" or
 * "this entry was posted to the books", and no record is ever changed. A slot holds one
 * small value that is replaced as a whole, such as how far the chain's events were read.
 *
 * Writing is synchronous: when `append` or `write` returns, the record is on the disk. A
 * service writes a handful of records for an order, and the simplicity of "it returned, so
 * it is there" is worth more here than the milliseconds. A record that the volume does not
 * take whole is not written: `append` and `write` throw, and nothing of it stays.
 */
export interface Journal<T> {
  /** Adds a record. When this returns, the record survives a crash of the process. */
  readonly append: (record: T) => void
  /** Every record, oldest first: what this process and the ones before it wrote. */
  readonly read: () => T[]
}

export interface Slot<T> {
  /** Replaces the value. A crash leaves the old value or the new one, never half of each. */
  readonly write: (value: T) => void
  /** The value, or undefined if none was ever written. */
  readonly read: () => T | undefined
}

/**
 * A journal in parts. Records are added to the newest part, and `roll` begins a new one.
 *
 * A journal that only grows makes a start as long as everything that ever happened, and a
 * volume as full. A service that writes its state down whole now and then needs only the
 * parts since: it begins a new part when it does, and lets the old ones go. A part is read a
 * record at a time, so reading one needs the memory of a record and not of the part.
 */
export interface Segments<T> {
  /** The number of the part that records are added to. 0 before the first `roll`. */
  readonly current: () => number
  /** Adds a record to the current part. When this returns, the record survives a crash of the process. */
  readonly append: (record: T) => void
  /**
   * Begins a new part and returns its number: the next one, or `to` if that is higher.
   * @throws {RangeError} if `to` is not above the current part.
   */
  readonly roll: (to?: number) => number
  /** Hands every record of a part to `visit`, oldest first. A part that is not there has none. */
  readonly each: (part: number, visit: (record: T) => void) => void
  /** The numbers of the parts there are, lowest first. */
  readonly list: () => number[]
  /** Removes every part with a lower number than this. */
  readonly dropBelow: (part: number) => void
}

export interface Store {
  /** The journal of that name. Asking twice gives the same journal. */
  readonly journal: <T>(name: string) => Journal<T>
  /** The slot of that name. */
  readonly slot: <T>(name: string) => Slot<T>
  /** The journal in parts of that name. Asking twice gives the same one. */
  readonly segments: <T>(name: string) => Segments<T>
}

/**
 * Records as text: JSON, with a whole number too large for a JSON number written as
 * `{"$n":"123"}`. Amounts and prices are such numbers.
 */
export function encodeRecord(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? { $n: item.toString() } : item,
  )
}

export function decodeRecord(text: string): unknown {
  return JSON.parse(text, (_key, item: unknown) => {
    if (item !== null && typeof item === 'object') {
      const keys = Object.keys(item)
      const tagged = (item as { $n?: unknown }).$n
      if (keys.length === 1 && typeof tagged === 'string' && /^-?\d+$/.test(tagged)) {
        return BigInt(tagged)
      }
    }
    return item
  })
}

/**
 * A store that lives as long as the object does. For tests: a service that is "killed" and
 * started again is handed the same store, and finds what the first one wrote. Records go
 * through the same text form as on a disk, so what cannot be written down fails here too.
 */
export function memoryStore(): Store {
  const journals = new Map<string, string[]>()
  const slots = new Map<string, string>()
  const parted = new Map<string, { current: number; parts: Map<number, string[]> }>()
  const partsOf = (name: string): { current: number; parts: Map<number, string[]> } => {
    let known = parted.get(name)
    if (!known) {
      known = { current: 0, parts: new Map() }
      parted.set(name, known)
    }
    return known
  }
  return {
    segments: <T>(name: string): Segments<T> => {
      const known = partsOf(checked(name))
      const linesOf = (part: number): string[] => {
        let lines = known.parts.get(part)
        if (!lines) {
          lines = []
          known.parts.set(part, lines)
        }
        return lines
      }
      return {
        current: () => known.current,
        append: (record) => {
          linesOf(known.current).push(encodeRecord(record))
        },
        roll: (to) => {
          const next = to ?? known.current + 1
          if (next <= known.current) throw new RangeError('a new part has a higher number')
          known.current = next
          linesOf(next)
          return next
        },
        each: (part, visit) => {
          // A copy: whoever visits may append.
          for (const line of [...(known.parts.get(part) ?? [])]) visit(decodeRecord(line) as T)
        },
        list: () => [...known.parts.keys()].sort((a, b) => a - b),
        dropBelow: (part) => {
          for (const one of known.parts.keys()) {
            if (one < part && one !== known.current) known.parts.delete(one)
          }
        },
      }
    },
    journal: <T>(name: string): Journal<T> => {
      checked(name)
      return {
        append: (record) => {
          const lines = journals.get(name) ?? []
          journals.set(name, lines)
          lines.push(encodeRecord(record))
        },
        read: () => (journals.get(name) ?? []).map((line) => decodeRecord(line) as T),
      }
    },
    slot: <T>(name: string): Slot<T> => {
      checked(name)
      return {
        write: (value) => {
          slots.set(name, encodeRecord(value))
        },
        read: () => {
          const text = slots.get(name)
          return text === undefined ? undefined : (decodeRecord(text) as T)
        },
      }
    },
  }
}

/** A journal ended in the middle of a record, and not at its end: the file is damaged. */
export class DamagedJournalError extends Error {
  constructor(file: string, line: number) {
    super(`the journal ${file} cannot be read at line ${line}`)
    this.name = 'DamagedJournalError'
  }
}

/** A record was not written whole: the volume is full, or the file may not grow. Nothing of it is in the journal. */
export class NotWrittenError extends Error {
  constructor(file: string, cause: unknown) {
    super(
      `a record could not be written to ${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = 'NotWrittenError'
  }
}

/** Another process that is alive keeps its records in this directory. Two would write over each other. */
export class StoreInUseError extends Error {
  constructor(directory: string, pid: number) {
    super(
      `the directory ${path.basename(directory)} is in use by the process ${pid}. If no such service runs, remove its file named lock.`,
    )
    this.name = 'StoreInUseError'
  }
}

const NAME = /^[a-z][a-z0-9-]*$/

/**
 * A name for a journal, a part of one or a slot: what a file of the store may be called. A store in memory
 * holds names to the same rule, so that a name a file would refuse fails in a test and not first on a host.
 */
function checked(name: string): string {
  if (!NAME.test(name)) throw new RangeError(`"${name}" is not a name for a journal or a slot`)
  return name
}

/**
 * Writes all of a text at the end of a file. A file system may take part of what it is handed, on a
 * full volume or at a size limit, and say so only by a number: what it did not take is handed over
 * again, until it takes all of it or refuses.
 * @throws If the file system takes no more.
 */
function writeWhole(handle: number, text: string): number {
  const bytes = Buffer.from(text, 'utf8')
  let written = 0
  while (written < bytes.length) {
    const took = writeSync(handle, bytes, written, bytes.length - written)
    if (took <= 0) throw new Error('the file system took no more of it')
    written += took
  }
  return bytes.length
}

/** The directories this process holds, by the file that says so. Given back when the process ends. */
const HELD = new Set<string>()
let releasesAtExit = false

/** Whether a process of that number is alive, as far as this one may know. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // It is there and belongs to somebody else.
    return (error as { code?: string }).code === 'EPERM'
  }
}

/**
 * The time a process started, from what Linux says of it in `/proc/<pid>/stat`: the 22nd field, in clock
 * ticks since the machine booted. The second field is the program's name in brackets, which may hold
 * spaces and brackets of its own, so the fields are counted from the last closing bracket.
 * @returns Undefined if the text is not of that form.
 */
export function startOfStat(stat: string): string | undefined {
  const close = stat.lastIndexOf(')')
  if (close < 0) return undefined
  // From the third field on: the state, the parent, and so on. The 22nd is the 20th of these.
  const start = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19]
  return start !== undefined && /^\d+$/.test(start) ? start : undefined
}

/**
 * What tells a process from a later one that is given the same number: on Linux the boot of the machine
 * and the moment of that boot at which the process started, from `/proc`; elsewhere the time it started as
 * `ps` reports it. A machine that starts again gives its numbers out again from the start.
 *
 * A host's machine runs Linux, and its image may have no `ps`: there `/proc` alone is read.
 * @returns Undefined if this machine does not say: then the number alone is what a lock names.
 */
function startedOf(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      const start = startOfStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
      return boot === '' || start === undefined ? undefined : `boot ${boot}, tick ${start}`
    } catch {
      return undefined
    }
  }
  try {
    // A fixed form of the date, and nothing of this process's settings handed to the child.
    const said = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', ...(process.env.PATH ? { PATH: process.env.PATH } : {}) },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim()
    return said === '' ? undefined : `started ${said}`
  } catch {
    return undefined
  }
}

/** When this process started, worked out once: it does not change. */
let ownStart: { readonly started: string | undefined } | undefined
const startedOfThisProcess = (): string | undefined =>
  (ownStart ??= { started: startedOf(process.pid) }).started

/** The process a lock file names. */
interface Holder {
  readonly pid: number
  /** What tells it from a later process with the same number. Left out by a lock that names a number only. */
  readonly started?: string
}

/**
 * Reads a lock file: `{"pid":…,"started":"…"}`, or a number alone, as a store wrote it before it named
 * more than the number.
 * @returns Undefined if the file names no process: it was cut short, and nobody holds the directory by it.
 */
function holderOf(text: string): Holder | undefined {
  const trimmed = text.trim()
  if (/^\d+$/.test(trimmed)) return { pid: Number(trimmed) }
  try {
    const parsed = JSON.parse(trimmed) as { readonly pid?: unknown; readonly started?: unknown }
    const { pid, started } = parsed
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return undefined
    return typeof started === 'string' ? { pid, started } : { pid }
  } catch {
    return undefined
  }
}

/**
 * Whether the process a lock file names still holds the directory: it is alive, and it is the process
 * that wrote the file. A machine that starts again gives the number to another process, which then
 * holds nothing: the file says when the holder started, and that one started at another time.
 *
 * A lock that names a number only, and a process whose start this machine does not say, are judged by
 * the number, as a store did before: alive is holding.
 */
function stillHolds(holder: Holder): boolean {
  // Whatever wrote this process's own number into the file has ended.
  if (holder.pid === process.pid) return false
  if (!alive(holder.pid)) return false
  if (holder.started === undefined) return true
  const now = startedOf(holder.pid)
  return now === undefined || now === holder.started
}

/**
 * Takes a directory for this process: a file in it names the process that writes there, by its number
 * and by when it started.
 *
 * Two processes on one directory would each append to the same journals and replace the same slots,
 * and each would believe what it wrote last. A process that finds the file of one that is no longer
 * alive takes the directory over: that is a service that was started again. So does one that finds the
 * number of a process that is alive and started at another time than the one that wrote the file: after
 * a machine starts again, the number of a service that ended is another process's.
 * @throws {StoreInUseError} if the process that wrote the file is alive and holds it.
 */
function hold(directory: string): void {
  const file = path.join(directory, 'lock')
  if (HELD.has(file)) return
  const started = startedOfThisProcess()
  const mine = JSON.stringify(
    started === undefined ? { pid: process.pid } : { pid: process.pid, started },
  )
  try {
    writeFileSync(file, mine, { flag: 'wx' })
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error
    const holder = holderOf(readFileSync(file, 'utf8'))
    if (holder && stillHolds(holder)) throw new StoreInUseError(directory, holder.pid)
    writeFileSync(file, mine)
  }
  // Two that start in the same instant both find no holder. Only one of them reads its own lock back.
  const back = readFileSync(file, 'utf8')
  if (back.trim() !== mine) {
    throw new StoreInUseError(directory, holderOf(back)?.pid ?? 0)
  }
  HELD.add(file)
  if (releasesAtExit) return
  releasesAtExit = true
  process.once('exit', () => {
    for (const held of HELD) rmSync(held, { force: true })
  })
}

/**
 * A store in a directory: a journal is a file of one record a line, a slot is a file that
 * is replaced by renaming a finished one over it. Every write is flushed to the disk before
 * it returns.
 *
 * A crash in the middle of an append can leave half a line at the end of a journal. That
 * record was never acknowledged, so it is cut off when the journal is opened again.
 */
export function fileStore(directory: string): Store {
  mkdirSync(directory, { recursive: true })
  hold(directory)
  const fileOf = (name: string, extension: string): string =>
    path.join(directory, `${checked(name)}.${extension}`)
  const flushDirectory = (): void => {
    const handle = openSync(directory, 'r')
    try {
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
  }
  const journals = new Map<string, Journal<unknown>>()

  const openJournal = (name: string): Journal<unknown> & { readonly close: () => void } => {
    const file = fileOf(name, 'jsonl')
    const isNew = !existsSync(file)
    if (!isNew) {
      // Half a record at the end was never acknowledged: it is cut off, so that the next record starts a line.
      const bytes = readFileSync(file)
      const end = bytes.lastIndexOf(0x0a) + 1
      if (end < bytes.length) truncateSync(file, end)
    }
    const handle = openSync(file, 'a')
    if (isNew) flushDirectory()
    let size = fstatSync(handle).size
    return {
      append: (record) => {
        try {
          const added = writeWhole(handle, `${encodeRecord(record)}\n`)
          fsyncSync(handle)
          size += added
        } catch (error) {
          // What was taken of it is cut off again, so that the journal ends on a whole record. Whoever
          // appended is told: a record that is not on the disk was not written down.
          try {
            ftruncateSync(handle, size)
          } catch {
            // Half a record at the end is cut off when the journal is next opened.
          }
          throw new NotWrittenError(file, error)
        }
      },
      read: () => {
        const lines = readFileSync(file, 'utf8').split('\n')
        const complete = lines.pop() === ''
        const records: unknown[] = []
        for (const [index, line] of lines.entries()) {
          if (line === '') continue
          try {
            records.push(decodeRecord(line))
          } catch {
            // Half a record is only ever the last thing in the file.
            if (index === lines.length - 1 && !complete) break
            throw new DamagedJournalError(file, index + 1)
          }
        }
        return records
      },
      close: () => {
        closeSync(handle)
      },
    }
  }

  /** Hands every whole record of a journal's file to `visit`, a record at a time. */
  const eachRecord = (file: string, visit: (record: unknown) => void): void => {
    if (!existsSync(file)) return
    const handle = openSync(file, 'r')
    try {
      const chunk = Buffer.allocUnsafe(1 << 16)
      let rest: Buffer[] = []
      let line = 0
      for (;;) {
        const read = readSync(handle, chunk, 0, chunk.length, null)
        if (read === 0) break
        let from = 0
        for (;;) {
          const end = chunk.indexOf(0x0a, from)
          if (end < 0 || end >= read) break
          const text = Buffer.concat([...rest, chunk.subarray(from, end)]).toString('utf8')
          rest = []
          from = end + 1
          line += 1
          if (text === '') continue
          let record: unknown
          try {
            record = decodeRecord(text)
          } catch {
            throw new DamagedJournalError(file, line)
          }
          visit(record)
        }
        // Copied: the next read writes over the chunk.
        if (from < read) rest.push(Buffer.from(chunk.subarray(from, read)))
      }
      // What is left without a line's end is half a record, which was never acknowledged.
    } finally {
      closeSync(handle)
    }
  }

  const segmentSets = new Map<string, Segments<unknown>>()
  const openSegments = (name: string): Segments<unknown> => {
    if (!NAME.test(name)) throw new RangeError(`"${name}" is not a name for a journal`)
    const partFile = new RegExp(`^${name}-(\\d{6,})\\.jsonl$`)
    const nameOf = (part: number): string => `${name}-${String(part).padStart(6, '0')}`
    const list = (): number[] =>
      readdirSync(directory)
        .map((file) => partFile.exec(file)?.[1])
        .filter((digits): digits is string => digits !== undefined)
        .map(Number)
        .sort((a, b) => a - b)
    let current = list().at(-1) ?? 0
    let open: (Journal<unknown> & { readonly close: () => void }) | undefined
    const journal = (): Journal<unknown> => (open ??= openJournal(nameOf(current)))
    return {
      current: () => current,
      append: (record) => {
        journal().append(record)
      },
      roll: (to) => {
        const next = to ?? current + 1
        if (next <= current) throw new RangeError('a new part has a higher number')
        open?.close()
        open = undefined
        current = next
        // The file is made now, so that the part is there for whoever lists the parts.
        journal()
        return current
      },
      each: (part, visit) => {
        eachRecord(fileOf(nameOf(part), 'jsonl'), visit)
      },
      list,
      dropBelow: (part) => {
        let removed = false
        for (const one of list()) {
          if (one >= part || one === current) continue
          rmSync(fileOf(nameOf(one), 'jsonl'), { force: true })
          removed = true
        }
        if (removed) flushDirectory()
      },
    }
  }

  return {
    segments: <T>(name: string): Segments<T> => {
      let segments = segmentSets.get(name)
      if (!segments) {
        segments = openSegments(name)
        segmentSets.set(name, segments)
      }
      return segments as Segments<T>
    },
    journal: <T>(name: string): Journal<T> => {
      let journal = journals.get(name)
      if (!journal) {
        journal = openJournal(name)
        journals.set(name, journal)
      }
      return journal as Journal<T>
    },
    slot: <T>(name: string): Slot<T> => {
      const file = fileOf(name, 'json')
      return {
        write: (value) => {
          const next = `${file}.next`
          const handle = openSync(next, 'w')
          try {
            // Whole or not at all: a value that the volume took part of does not replace the one before it.
            writeWhole(handle, encodeRecord(value))
            fsyncSync(handle)
          } catch (error) {
            throw new NotWrittenError(file, error)
          } finally {
            closeSync(handle)
          }
          renameSync(next, file)
          flushDirectory()
        },
        read: () =>
          existsSync(file) ? (decodeRecord(readFileSync(file, 'utf8')) as T) : undefined,
      }
    },
  }
}
