import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jsonLogger, LOG_BYTES_A_DAY, LOG_DAYS_KEPT, logFilesIn } from '../src/index.ts'

const DAY_MS = 86_400_000
const START = Date.parse('2026-11-29T10:00:00Z')

describe("a service's log files", () => {
  const made: string[] = []
  const directory = (): string => {
    const one = mkdtempSync(path.join(tmpdir(), 'desk-logs-'))
    made.push(one)
    return path.join(one, 'logs', 'kernel')
  }
  const lines = (file: string): Record<string, unknown>[] =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  afterEach(() => {
    vi.restoreAllMocks()
    for (const one of made.splice(0)) rmSync(one, { recursive: true, force: true })
  })

  it('hold the lines of standard output, a file for each day of their time in UTC', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const where = directory()
    let now = START
    const logger = jsonLogger(() => now, logFilesIn(where)).with({ service: 'kernel' })
    logger.info('one', { amount: 5n })
    now = Date.parse('2026-11-29T23:59:59Z')
    logger.warn('two')
    now = Date.parse('2026-11-30T00:00:00Z')
    logger.error('three')
    expect(readdirSync(where).sort()).toEqual(['2026-11-29.jsonl', '2026-11-30.jsonl'])
    expect(lines(path.join(where, '2026-11-29.jsonl'))).toEqual([
      {
        time: '2026-11-29T10:00:00.000Z',
        level: 'info',
        event: 'one',
        service: 'kernel',
        amount: '5',
      },
      { time: '2026-11-29T23:59:59.000Z', level: 'warn', event: 'two', service: 'kernel' },
    ])
    expect(lines(path.join(where, '2026-11-30.jsonl'))).toEqual([
      { time: '2026-11-30T00:00:00.000Z', level: 'error', event: 'three', service: 'kernel' },
    ])
    // The same text as standard output, line for line.
    const printed = vi.mocked(console.log).mock.calls.map(([text]) => String(text))
    expect(printed).toEqual(
      readFileSync(path.join(where, '2026-11-29.jsonl'), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .concat(readFileSync(path.join(where, '2026-11-30.jsonl'), 'utf8').trim()),
    )
  })

  it('hold a day to its most: one line says the rest of the day is dropped, and the next day writes again', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const where = directory()
    let now = START
    const most = 1_000
    const logger = jsonLogger(() => now, logFilesIn(where, most))
    for (let n = 0; n < 50; n += 1) logger.info('a line of some length', { n })
    const file = path.join(where, '2026-11-29.jsonl')
    const day = lines(file)
    expect(day.at(-1)).toMatchObject({
      level: 'warn',
      event:
        'the log of this day is full: its lines go to standard output alone until the next day',
      mostBytes: most,
    })
    expect(day.filter((line) => line.event === 'a line of some length').length).toBeLessThan(50)
    // What it held before the line that says so is within the most.
    const text = readFileSync(file, 'utf8')
    expect(Buffer.byteLength(text.slice(0, text.lastIndexOf('{"time"')))).toBeLessThanOrEqual(most)
    expect(day.filter((line) => line.level === 'warn')).toHaveLength(1)
    now += DAY_MS
    logger.info('the next day')
    expect(lines(path.join(where, '2026-11-30.jsonl'))).toMatchObject([{ event: 'the next day' }])
    // All of it went to standard output.
    expect(vi.mocked(console.log).mock.calls).toHaveLength(51)
  })

  it('are 32 MiB a day at the most, and a week of them is kept besides the day', () => {
    expect(LOG_BYTES_A_DAY).toBe(33_554_432)
    expect(LOG_DAYS_KEPT).toBe(7)
  })

  it('remove the files of days more than seven before the day, and nothing else, when a day begins', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const where = directory()
    const files = logFilesIn(where)
    files.write('{"first":true}', START)
    for (const day of ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-28']) {
      writeFileSync(path.join(where, `${day}.jsonl`), '{}\n')
    }
    writeFileSync(path.join(where, 'notes.txt'), 'not a log\n')
    writeFileSync(path.join(where, '2026-11-01.jsonl.old'), 'not a day of the log\n')
    // The 30th begins: the 23rd is seven days before it, and the 22nd eight.
    files.write('{"next":true}', START + DAY_MS)
    expect(readdirSync(where).sort()).toEqual([
      '2026-11-01.jsonl.old',
      '2026-11-23.jsonl',
      '2026-11-28.jsonl',
      '2026-11-29.jsonl',
      '2026-11-30.jsonl',
      'notes.txt',
    ])
  })

  it('go on with the day a service before left, its bytes counted, and one that it filled stays full', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const where = directory()
    const file = path.join(where, '2026-11-29.jsonl')
    logFilesIn(where, 100).write(`{"line":"${'x'.repeat(80)}"}`, START)
    // A process that starts again opens the same files anew.
    const again = logFilesIn(path.join(where, '..', 'kernel', '.'), 120)
    again.write(`{"line":"${'y'.repeat(80)}"}`, START + 1)
    again.write('{"more":true}', START + 2)
    expect(lines(file).map((line) => Object.keys(line)[0])).toEqual(['line', 'time'])
    const after = logFilesIn(where, 10)
    after.write('{"after":true}', START + 3)
    expect(lines(file)).toHaveLength(2)
  })

  it('are shared by every logger of a process that writes in the directory', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const where = directory()
    jsonLogger(() => START, logFilesIn(where)).info('of the process')
    jsonLogger(() => START + 1, logFilesIn(path.join(where, '.'))).info('of the service')
    expect(lines(path.join(where, '2026-11-29.jsonl')).map((line) => line.event)).toEqual([
      'of the process',
      'of the service',
    ])
  })

  it('stop, without failing the service, when a line cannot be written: standard output goes on', () => {
    if (process.getuid?.() === 0) return
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((text: unknown) => {
      printed.push(String(text))
    })
    const where = directory()
    // The directory the service's data directory is in, which no log directory could be made in.
    const parent = path.dirname(path.dirname(where))
    chmodSync(parent, 0o500)
    try {
      const logger = jsonLogger(() => START, logFilesIn(where))
      expect(() => {
        logger.info('one')
        logger.info('two')
      }).not.toThrow()
      expect(existsSync(where)).toBe(false)
      expect(printed.map((text) => (JSON.parse(text) as { event: string }).event)).toEqual([
        'one',
        'the log files stopped: lines go to standard output alone',
        'two',
      ])
    } finally {
      chmodSync(parent, 0o700)
    }
  })
})
