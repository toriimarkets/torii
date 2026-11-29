import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { memoryLogger, VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import {
  countriesOf,
  loadCountries,
  NOT_KNOWN_COUNTED_OVER_MS,
  NotKnownCountries,
} from '../src/api/where.ts'

const DATA = new URL('../data/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('us-addresses.json', DATA), 'utf8')) as {
  source: { release: string; licence: string; attribution: string; sha256: string }
  table: { file: string; bytes: number; sha256: string }
}

describe('where a network address is', () => {
  const countries = loadCountries()

  it('is read from the table its manifest names, of a release of the country file under CC BY 4.0', () => {
    const table = readFileSync(new URL(manifest.table.file, DATA))
    expect(table.byteLength).toBe(manifest.table.bytes)
    expect(createHash('sha256').update(table).digest('hex')).toBe(manifest.table.sha256)
    expect(countries.release).toBe(manifest.source.release)
    expect(manifest.source.licence).toBe('CC BY 4.0')
    expect(manifest.source.attribution).toBe('IP Geolocation by DB-IP')
  })

  it('places addresses as the release has them, IPv4 by address and IPv6 by /64', () => {
    // As the pinned release lists them.
    expect(countries.of('12.0.0.1')).toBe('US')
    expect(countries.of('2601::1')).toBe('US')
    expect(countries.of('2601::ffff:ffff:ffff:ffff')).toBe('US')
    expect(countries.of('133.1.0.1')).toBe('elsewhere')
    expect(countries.of('2400:4000::1')).toBe('elsewhere')
  })

  it('reads an IPv4 address written as IPv6 as the IPv4 address, and leaves a zone out', () => {
    expect(countries.of('::ffff:12.0.0.1')).toBe('US')
    expect(countries.of('::ffff:133.1.0.1')).toBe('elsewhere')
    expect(countries.of('2601::1%eth0')).toBe('US')
  })

  it('knows no country of a private, reserved or local address, nor of a text that is no address', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.0.1',
      '192.0.2.10',
      '198.51.100.20',
      '203.0.113.5',
      '0.0.0.0',
      '255.255.255.255',
      '::1',
      '::ffff:10.0.0.1',
      'fe80::1%eth0',
      'fc00::1',
      'unknown',
      '',
      '12.0.0.1, 133.1.0.1',
    ]) {
      expect(countries.of(address), address).toBe('unknown')
    }
  })

  it('refuses a table that is not one, or that is cut short', () => {
    const table = readFileSync(new URL(manifest.table.file, DATA))
    expect(() => countriesOf(table.subarray(0, table.byteLength - 8), 'x')).toThrow(/cut short/)
    const other = Buffer.from(table)
    other.write('XXXX', 0, 'ascii')
    expect(() => countriesOf(other, 'x')).toThrow(/not one this code reads/)
  })
})

describe('the orders that may open from addresses of no known country', () => {
  it('are counted, and the count of each hour that had any goes to the log once', async () => {
    const scheduler = new VirtualScheduler(1_000_000)
    const { logger, lines } = memoryLogger()
    const counted = new NotKnownCountries(scheduler, logger)
    const said = () =>
      lines.filter(
        (line) =>
          line.event === 'orders that may open came from network addresses of no known country',
      )
    counted.note('10.0.0.1')
    counted.note('10.0.0.1')
    counted.note('fd00::/64')
    await scheduler.advanceBy(NOT_KNOWN_COUNTED_OVER_MS - 1)
    expect(said()).toHaveLength(0)
    await scheduler.advanceBy(1)
    expect(said().map((line) => line.fields)).toEqual([
      { overMs: NOT_KNOWN_COUNTED_OVER_MS, orders: 3, addresses: 2, sinceTheStart: 3 },
    ])
    // An hour without any writes nothing.
    await scheduler.advanceBy(3 * NOT_KNOWN_COUNTED_OVER_MS)
    expect(said()).toHaveLength(1)
    counted.note('10.0.0.2')
    await scheduler.advanceBy(NOT_KNOWN_COUNTED_OVER_MS)
    expect(said().at(-1)?.fields).toEqual({
      overMs: NOT_KNOWN_COUNTED_OVER_MS,
      orders: 1,
      addresses: 1,
      sinceTheStart: 4,
    })
    expect(counted.inAll).toBe(4)
  })
})
