import { describe, expect, it } from 'vitest'
import { callerKey, networkKeyOf } from '../src/index.ts'

describe('the key a network address is counted by', () => {
  it('is an IPv4 address as it is: it has one written form', () => {
    expect(networkKeyOf('192.0.2.1')).toBe('192.0.2.1')
    expect(networkKeyOf(' 192.0.2.1 ')).toBe('192.0.2.1')
  })

  it('is the /64 of an IPv6 address, written one way however the address is', () => {
    const key = '2001:db8:1:2::/64'
    for (const written of [
      '2001:db8:1:2::1',
      '2001:db8:1:2::2',
      '2001:DB8:1:2::FFFF',
      '2001:0db8:0001:0002:0000:0000:0000:0001',
      '2001:db8:1:2:ab:cd:ef:1',
      '2001:db8:1:2::192.0.2.1',
      key,
    ]) {
      expect(networkKeyOf(written), written).toBe(key)
    }
    expect(networkKeyOf('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64')
    // A single group of zeros is written as one, and the longest run of them is left out.
    expect(networkKeyOf('2001:db8:0:2::1')).toBe('2001:db8:0:2::/64')
    expect(networkKeyOf('2001:db8::1')).toBe('2001:db8::/64')
  })

  it('takes the loopback and its long form for one, and a zone for no part of it', () => {
    expect(networkKeyOf('::1')).toBe('::/64')
    expect(networkKeyOf('0:0:0:0:0:0:0:1')).toBe('::/64')
    expect(networkKeyOf('fe80::1%eth0')).toBe(networkKeyOf('fe80::2'))
  })

  it('is the IPv4 address of an IPv4 address written as an IPv6 one', () => {
    expect(networkKeyOf('::ffff:192.0.2.1')).toBe('192.0.2.1')
    expect(networkKeyOf('::FFFF:c000:201')).toBe('192.0.2.1')
  })

  it('is none for what is no network address, and a caller named by none is counted by its name', () => {
    for (const text of ['somebody', '01.2.3.4', '[::1]', '2001:db8::/48', '1::2::3', '']) {
      expect(networkKeyOf(text), text).toBeNull()
    }
    expect(callerKey('the desk itself')).toBe('the desk itself')
    expect(callerKey('2001:db8:1:2::9')).toBe('2001:db8:1:2::/64')
  })
})
