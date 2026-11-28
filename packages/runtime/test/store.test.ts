import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  DamagedJournalError,
  decodeRecord,
  encodeRecord,
  fileStore,
  memoryStore,
  startOfStat,
  StoreInUseError,
  type Store,
} from '../src/index.ts'

interface Fact {
  readonly kind: string
  readonly size: bigint
  readonly note?: string
}

const directories: string[] = []
const fresh = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'desk-store-'))
  directories.push(directory)
  return directory
}
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true })
})

describe('records as text', () => {
  it('keeps a whole number of any size, and tells it from text that looks like one', () => {
    const record = {
      amount: 2n ** 80n,
      debit: -5n,
      text: '123',
      nested: [{ px: 34_180_000n }],
      tagged: { $n: 'not a number' },
    }
    const text = encodeRecord(record)
    expect(text).toContain('{"$n":"1208925819614629174706176"}')
    expect(decodeRecord(text)).toEqual(record)
  })
})

describe.each([
  [
    'in memory',
    (): (() => Store) => {
      const store = memoryStore()
      return () => store
    },
  ],
  [
    'in a directory',
    (): (() => Store) => {
      const directory = fresh()
      // Each call is a new process opening the same directory.
      return () => fileStore(directory)
    },
  ],
])('a store %s', (_name, make) => {
  it('takes for a journal, a part of one or a slot only a name that a file may have, in memory too', () => {
    const open = make()
    for (const name of ['capital named', 'Marks', '1st', 'a/b']) {
      expect(() => open().slot(name), name).toThrow(RangeError)
      expect(() => open().journal(name), name).toThrow(RangeError)
      expect(() => open().segments(name), name).toThrow(RangeError)
    }
    expect(() => open().slot('capital-named')).not.toThrow()
  })

  it('gives back every record of a journal, oldest first, to whoever opens it next', () => {
    const open = make()
    const first = open().journal<Fact>('books')
    expect(first.read()).toEqual([])
    first.append({ kind: 'entry', size: 100n })
    first.append({ kind: 'entry', size: -30n, note: 'second' })
    expect(first.read()).toHaveLength(2)

    const later = open().journal<Fact>('books')
    expect(later.read()).toEqual([
      { kind: 'entry', size: 100n },
      { kind: 'entry', size: -30n, note: 'second' },
    ])
    later.append({ kind: 'entry', size: 1n })
    expect(open().journal<Fact>('books').read()).toHaveLength(3)
  })

  it('keeps journals apart by name', () => {
    const store = make()()
    store.journal<Fact>('one').append({ kind: 'a', size: 1n })
    expect(store.journal<Fact>('two').read()).toEqual([])
    expect(store.journal<Fact>('one').read()).toHaveLength(1)
  })

  it('replaces the value of a slot as a whole', () => {
    const open = make()
    const slot = open().slot<{ next: bigint; seen: string[] }>('watch')
    expect(slot.read()).toBeUndefined()
    slot.write({ next: 10n, seen: ['a'] })
    slot.write({ next: 12n, seen: [] })
    expect(open().slot<{ next: bigint; seen: string[] }>('watch').read()).toEqual({
      next: 12n,
      seen: [],
    })
  })

  /** Every record of a part, as `each` hands them out. */
  const partOf = (store: Store, part: number): Fact[] => {
    const records: Fact[] = []
    store.segments<Fact>('engine').each(part, (record) => records.push(record))
    return records
  }

  it('adds the records of a journal in parts to its newest part, and begins a new part when told', () => {
    const open = make()
    const first = open().segments<Fact>('engine')
    expect(first.current()).toBe(0)
    first.append({ kind: 'a', size: 1n })
    first.append({ kind: 'b', size: 2n })
    expect(first.roll()).toBe(1)
    first.append({ kind: 'c', size: 3n })

    // Whoever opens it next adds to the newest part, and finds the older one as it was.
    const later = open()
    expect(later.segments<Fact>('engine').current()).toBe(1)
    later.segments<Fact>('engine').append({ kind: 'd', size: 4n })
    expect(later.segments<Fact>('engine').list()).toEqual([0, 1])
    expect(partOf(later, 0).map((record) => record.kind)).toEqual(['a', 'b'])
    expect(partOf(later, 1)).toEqual([
      { kind: 'c', size: 3n },
      { kind: 'd', size: 4n },
    ])
    // A part that is not there has no records.
    expect(partOf(later, 7)).toEqual([])
  })

  it('drops the parts below a number, and begins a part with the number it is told', () => {
    const open = make()
    const segments = open().segments<Fact>('engine')
    segments.append({ kind: 'a', size: 1n })
    segments.roll()
    segments.append({ kind: 'b', size: 2n })
    segments.roll()
    segments.append({ kind: 'c', size: 3n })
    segments.dropBelow(1)
    expect(segments.list()).toEqual([1, 2])
    expect(partOf(open(), 0)).toEqual([])
    expect(partOf(open(), 1).map((record) => record.kind)).toEqual(['b'])

    // A service that wrote down "the part after this is number 5" begins that part, whatever is there.
    expect(segments.roll(5)).toBe(5)
    expect(() => segments.roll(5)).toThrow(RangeError)
    expect(() => segments.roll(3)).toThrow(RangeError)
    segments.append({ kind: 'e', size: 5n })
    expect(open().segments<Fact>('engine').current()).toBe(5)
    expect(partOf(open(), 5).map((record) => record.kind)).toEqual(['e'])
    // The part that is written to is never dropped.
    segments.dropBelow(9)
    expect(segments.list()).toEqual([5])
  })
})

describe('a store in a directory', () => {
  it('writes a journal as one record a line', () => {
    const directory = fresh()
    const journal = fileStore(directory).journal<Fact>('hedges')
    journal.append({ kind: 'sent', size: 300n })
    journal.append({ kind: 'done', size: 300n })
    expect(readFileSync(path.join(directory, 'hedges.jsonl'), 'utf8')).toBe(
      '{"kind":"sent","size":{"$n":"300"}}\n{"kind":"done","size":{"$n":"300"}}\n',
    )
  })

  it('leaves out half a record at the end, as a crash during an append leaves it, and carries on after it', () => {
    const directory = fresh()
    fileStore(directory).journal<Fact>('hedges').append({ kind: 'sent', size: 300n })
    appendFileSync(path.join(directory, 'hedges.jsonl'), '{"kind":"done","si')

    const journal = fileStore(directory).journal<Fact>('hedges')
    expect(journal.read()).toEqual([{ kind: 'sent', size: 300n }])
    journal.append({ kind: 'done', size: 300n })
    expect(fileStore(directory).journal<Fact>('hedges').read()).toEqual([
      { kind: 'sent', size: 300n },
      { kind: 'done', size: 300n },
    ])
  })

  // A thousand records, each flushed to the disk before the next: slow on a disk that others use too.
  it('reads a part of a journal a record at a time, however long the part is', () => {
    const directory = fresh()
    const segments = fileStore(directory).segments<Fact>('engine')
    // Some 400 KB: more than is read from the file at once, so records straddle what is read.
    const note = 'n'.repeat(350)
    for (let size = 1n; size <= 1_000n; size += 1n) segments.append({ kind: 'entry', size, note })
    appendFileSync(path.join(directory, 'engine-000000.jsonl'), '{"kind":"half","si')
    let count = 0n
    let sum = 0n
    fileStore(directory)
      .segments<Fact>('engine')
      .each(0, (record) => {
        count += 1n
        sum += record.size
        expect(record.note).toBe(note)
      })
    // Every whole record, in order, and not the half one at the end.
    expect(count).toBe(1_000n)
    expect(sum).toBe(500_500n)
    // The next record starts a line of its own.
    fileStore(directory).segments<Fact>('engine').append({ kind: 'after', size: 1n })
    const kinds: string[] = []
    fileStore(directory)
      .segments<Fact>('engine')
      .each(0, (record) => kinds.push(record.kind))
    expect(kinds).toHaveLength(1_001)
    expect(kinds.at(-1)).toBe('after')
  }, 30_000)

  it('refuses a part that is damaged in the middle', () => {
    const directory = fresh()
    writeFileSync(
      path.join(directory, 'engine-000000.jsonl'),
      '{"kind":"a","size":{"$n":"1"}}\n{"kind":"b","si\n{"kind":"c","size":{"$n":"3"}}\n',
    )
    expect(() => {
      fileStore(directory)
        .segments<Fact>('engine')
        .each(0, () => undefined)
    }).toThrow(DamagedJournalError)
  })

  it('refuses a journal that is damaged in the middle', () => {
    const directory = fresh()
    writeFileSync(
      path.join(directory, 'hedges.jsonl'),
      '{"kind":"sent","size":{"$n":"1"}}\nnot a record\n{"kind":"done","size":{"$n":"1"}}\n',
    )
    expect(() => fileStore(directory).journal<Fact>('hedges').read()).toThrow(DamagedJournalError)
  })

  it('takes only plain names', () => {
    const store = fileStore(fresh())
    expect(() => store.journal('../elsewhere')).toThrow(RangeError)
    expect(() => store.slot('With Spaces')).toThrow(RangeError)
  })
})

/**
 * From a finding of the independent review. A file system may take only part of what it is
 * handed, and the store did not look at how much it took: under a limit on the size of a file
 * seven records were acknowledged and a restart read back six. "A signature before it is given
 * out" is then not on the disk. And nothing kept two processes off one directory.
 */
describe('a store in a directory, on a volume that is full or that another process holds', () => {
  const fixture = fileURLToPath(new URL('fixtures/append-under-a-limit.ts', import.meta.url))

  it('acknowledges no record that the volume did not take whole, and ends the journal on a whole record', () => {
    const directory = fresh()
    // A file may grow to four blocks, of 512 bytes or of 1,024 by the shell: six or twelve records of some
    // 330 bytes fit, and forty do not.
    const child = spawnSync(
      'sh',
      ['-c', 'ulimit -f 4 && exec "$0" "$1" "$2"', process.execPath, fixture, directory],
      { encoding: 'utf8' },
    )
    const said = JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '{}') as {
      acknowledged: number
      threw: string
    }
    expect(said.threw).toBe('NotWrittenError')
    expect(said.acknowledged).toBeGreaterThan(0)
    expect(said.acknowledged).toBeLessThan(40)
    // Nothing of the record that did not fit is in the file, and a new process reads back what was acknowledged.
    const text = readFileSync(path.join(directory, 'signed.jsonl'), 'utf8')
    expect(text.endsWith('\n')).toBe(true)
    expect(text.split('\n')).toHaveLength(said.acknowledged + 1)
    const again = fileStore(directory).journal<{ n: number }>('signed')
    expect(again.read().map((record) => record.n)).toEqual(
      Array.from({ length: said.acknowledged }, (_unused, index) => index + 1),
    )
  })

  it('refuses a directory that a process which is alive holds, and says which', () => {
    const directory = fresh()
    // A lock that names a number only, as a store wrote it before: the process that started this one is
    // alive, and it is not this one. Alive is holding.
    writeFileSync(path.join(directory, 'lock'), String(process.ppid))
    expect(() => fileStore(directory)).toThrow(StoreInUseError)
    expect(() => fileStore(directory)).toThrow(`the process ${process.ppid}`)
  })

  it('takes over the directory of a process that has ended, and opens its own again', () => {
    const directory = fresh()
    const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], {
      encoding: 'utf8',
    })
    writeFileSync(path.join(directory, 'lock'), gone.stdout.trim())
    const store = fileStore(directory)
    store.slot<number>('n').write(1)
    // The lock names this process now, and when it started.
    const lock = JSON.parse(readFileSync(path.join(directory, 'lock'), 'utf8')) as {
      pid: number
      started?: string
    }
    expect(lock.pid).toBe(process.pid)
    expect(lock.started).toMatch(/^(boot .+, tick \d+|started .+)$/)
    // A service that is started again inside one process, as the tests do it, holds the directory already.
    expect(fileStore(directory).slot<number>('n').read()).toBe(1)
  })

  /**
   * From the independent review's check of the lock. A lock file named only the number of the process
   * that held the directory. After a machine starts again it gives its numbers out again, and the number
   * of a service that ended can be another process's: the service was refused its own directory until a
   * person removed the file. The lock names when its process started too now.
   */
  it('takes over a directory whose lock names a process that has ended, though its number is in use again', async () => {
    const directory = fresh()
    const fixture = fileURLToPath(new URL('fixtures/hold-a-directory.ts', import.meta.url))
    const holder = spawn(process.execPath, [fixture, directory], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const ended = new Promise((resolve) => holder.once('exit', resolve))
    const file = path.join(directory, 'lock')
    let lock: { pid: number; started: string }
    try {
      await new Promise((resolve) => holder.stdout.once('data', resolve))
      lock = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; started: string }
      expect(lock.pid).toBe(holder.pid)
      // While it lives, nobody else gets the directory.
      expect(() => fileStore(directory)).toThrow(`the process ${holder.pid}`)
    } finally {
      // It ends as a crash ends it, and leaves its lock behind.
      holder.kill('SIGKILL')
      await ended
    }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(lock)
    // Its number is another living process's now. The machine's first process stands in for that one: it
    // started at the boot, long before the holder. Outside Linux a start is told to the second only.
    writeFileSync(file, JSON.stringify({ pid: 1, started: lock.started }))
    const store = fileStore(directory)
    store.slot<number>('n').write(2)
    expect((JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid).toBe(process.pid)
    expect(store.slot<number>('n').read()).toBe(2)
  })

  it('reads when a process started from what Linux says of it, whatever its name', () => {
    // The 22nd field, counted from the last closing bracket: a name may hold spaces and brackets.
    const stat =
      '4242 (node (worker) 1) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 11 0 98765 1234567 89 18446744073709551615'
    expect(startOfStat(stat)).toBe('98765')
    expect(startOfStat('4242 (node) S 1 2 3')).toBeUndefined()
    expect(startOfStat('not a stat line')).toBeUndefined()
  })
})
