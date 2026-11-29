import { describe, expect, it } from 'vitest'
import { numberOf, runsOf, tableOf } from './us-addresses.mjs'

/** A release that lists every address: the rows given, with what is left before and after them elsewhere. */
function release(rows4: readonly string[], rows6: readonly string[] = []): string[] {
  return [
    ...rows4,
    ...(rows6.length > 0 ? rows6 : ['::,ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,DE']),
  ]
}

const runs = async (rows: readonly string[]) => (await runsOf(rows)).runs

describe('the table of the addresses of the United States', () => {
  it('reads an address as its number', () => {
    expect(numberOf('1.2.3.4', 4)).toBe(0x01020304n)
    expect(numberOf('2001:db8::1', 6)).toBe(0x20010db8000000000000000000000001n)
    expect(numberOf('::', 6)).toBe(0n)
    expect(() => numberOf('2001:db8::1.2.3.4', 6)).toThrow(/IPv6/)
  })

  it('joins rows of one kind that follow on from each other, and keeps the rest apart', async () => {
    const found = await runs(
      release([
        '0.0.0.0,0.255.255.255,ZZ',
        '1.0.0.0,1.0.0.255,US',
        '1.0.1.0,1.0.1.255,US',
        '1.0.2.0,1.0.2.255,JP',
        '1.0.3.0,1.0.3.255,US',
        '1.0.4.0,255.255.255.255,FR',
      ]),
    )
    expect(found[4].us).toEqual([
      { first: 0x01000000n, last: 0x010001ffn },
      { first: 0x01000300n, last: 0x010003ffn },
    ])
    expect(found[4].notListed).toEqual([{ first: 0n, last: 0x00ffffffn }])
  })

  it('keeps IPv6 by /64: one that holds an address of the United States is one, and only a wholly unlisted one is unlisted', async () => {
    const found = await runs(
      release(
        ['0.0.0.0,255.255.255.255,ZZ'],
        [
          '::,1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,ZZ',
          '2000::,2001:db8:0:1::ff,DE',
          // Part of one /64, which then counts as one of the United States.
          '2001:db8:0:1::100,2001:db8:0:1::1ff,US',
          '2001:db8:0:1::200,2001:db8:0:4:ffff:ffff:ffff:ffff,DE',
          '2001:db8:0:5::,2001:db8:0:6:ffff:ffff:ffff:ffff,US',
          // A range not listed that starts inside a /64: that /64 is not wholly unlisted.
          '2001:db8:0:7::,2001:db8:0:7::ff,DE',
          '2001:db8:0:7::100,2001:db8:0:8:ffff:ffff:ffff:ffff,ZZ',
          '2001:db8:0:9::,ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,DE',
        ],
      ),
    )
    expect(found[6].us).toEqual([
      { first: 0x20010db800000001n, last: 0x20010db800000001n },
      { first: 0x20010db800000005n, last: 0x20010db800000006n },
    ])
    expect(found[6].notListed).toEqual([
      { first: 0n, last: 0x1fffffffffffffffn },
      { first: 0x20010db800000008n, last: 0x20010db800000008n },
    ])
  })

  it('refuses a release that leaves an address out, lists one twice, or is not of three fields', async () => {
    await expect(runsOf(['0.0.0.0,1.0.0.255,US', '1.0.2.0,255.255.255.255,JP'])).rejects.toThrow(
      /row 2 does not follow on/,
    )
    await expect(runsOf(['0.0.0.0,1.0.0.255,US', '1.0.0.0,255.255.255.255,JP'])).rejects.toThrow(
      /row 2 does not follow on/,
    )
    await expect(runsOf(release(['0.0.0.0,1.0.0.255,US']))).rejects.toThrow(
      /IPv4 stop before its last address/,
    )
    await expect(runsOf(['0.0.0.0,255.255.255.255'])).rejects.toThrow(/row 1 is not/)
    await expect(runsOf(['0.0.0.0,::1,US'])).rejects.toThrow(/row 1 is not/)
    await expect(runsOf(['0.0.0.0,255.255.255.255,us'])).rejects.toThrow(/two letters/)
  })

  it('lays the runs out as the open API reads them: "USIP", the version, four counts, then each run', async () => {
    const table = tableOf(
      await runs(
        release(
          ['0.0.0.0,0.255.255.255,ZZ', '1.0.0.0,1.0.0.255,US', '1.0.1.0,255.255.255.255,JP'],
          [
            '::,2600:ffff:ffff:ffff:ffff:ffff:ffff:ffff,DE',
            '2601::,ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,US',
          ],
        ),
      ),
    )
    expect(table.subarray(0, 4).toString('ascii')).toBe('USIP')
    expect([4, 8, 12, 16, 20].map((at) => table.readUInt32LE(at))).toEqual([1, 1, 1, 1, 0])
    expect(table.length).toBe(24 + 8 + 8 + 16)
    expect([table.readUInt32LE(24), table.readUInt32LE(28)]).toEqual([0x01000000, 0x010000ff])
    expect([table.readUInt32LE(32), table.readUInt32LE(36)]).toEqual([0, 0x00ffffff])
    expect([table.readBigUInt64LE(40), table.readBigUInt64LE(48)]).toEqual([
      0x2601000000000000n,
      0xffffffffffffffffn,
    ])
  })
})
