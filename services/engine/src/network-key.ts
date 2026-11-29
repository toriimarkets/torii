import { isIP } from 'node:net'

/**
 * The key by which the desk counts a network address, in one written form.
 *
 * An IPv4 address is its own key: it has one written form. An IPv6 address is keyed by its /64. A host
 * that has one IPv6 address usually has the whole /64 it is in, as many addresses as it likes, so a
 * limit for each address would hold back nobody: the faucet's grants for one network address, a
 * turn-away, the minute after five refusals, the share of the node's budget. The /64 is written as
 * RFC 5952 writes an address, in lower case and with the longest run of zeros left out, and `/64`
 * after it: `2001:db8:1:2::/64`. An IPv4 address that is written as an IPv6 one, `::ffff:192.0.2.1`,
 * is the IPv4 address. A zone, `%eth0`, names an interface of the host and is no part of the key. And
 * the /64 is itself taken as an address, so that a key the operator copies from a list names the same
 * addresses again.
 * @returns Null if the text is no network address.
 */
export function networkKeyOf(text: string): string | null {
  const given = text.trim()
  if (isIP(given) === 4) return given
  const isPrefix = given.endsWith('/64')
  const written = isPrefix ? given.slice(0, -'/64'.length) : given
  if (isIP(written) !== 6) return null
  const groups = groupsOf(written.split('%')[0] ?? '')
  if (!isPrefix && groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6)
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
  }
  // The last four groups are zeros in the key: the longest run of zeros ends with them, and begins after
  // the last group of the first four that is not one.
  const first = groups.slice(0, 4)
  let end = first.length
  while (end > 0 && first[end - 1] === 0) end -= 1
  return `${first
    .slice(0, end)
    .map((group) => group.toString(16))
    .join(':')}::/64`
}

/**
 * A network address as a number, read as `networkKeyOf` reads it: an IPv4 address as its 32 bits, and an
 * IPv6 address as the first 64 of its bits, its /64, by which the desk counts it. An IPv4 address that is
 * written as an IPv6 one is the IPv4 address, and a zone is no part of the address.
 * @returns Null if the text is no network address.
 */
export function addressBits(
  text: string,
):
  | { readonly family: 4; readonly bits: number }
  | { readonly family: 6; readonly prefix: bigint }
  | null {
  const given = text.trim()
  if (isIP(given) === 4) {
    const [a = 0, b = 0, c = 0, d = 0] = given.split('.').map(Number)
    return { family: 4, bits: ((a * 256 + b) * 256 + c) * 256 + d }
  }
  if (isIP(given) !== 6) return null
  const groups = groupsOf(given.split('%')[0] ?? '')
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6)
    return { family: 4, bits: high * 65_536 + low }
  }
  const prefix = groups.slice(0, 4).reduce((sum, group) => (sum << 16n) + BigInt(group), 0n)
  return { family: 6, prefix }
}

/**
 * The key by which the open API counts what comes from a caller: that of the network address it calls
 * from, or, for a caller that is named by no network address, such as the desk's own code in a test, the
 * name as it is.
 */
export function callerKey(caller: string): string {
  return networkKeyOf(caller) ?? caller
}

/** The eight groups of sixteen bits of an IPv6 address that `isIP` takes, written without a zone. */
function groupsOf(address: string): number[] {
  let text = address.toLowerCase()
  // An IPv4 address at its end is its last two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (v4) {
    const [a = 0, b = 0, c = 0, d = 0] = v4.slice(1).map(Number)
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const zeros =
    tail === undefined ? [] : Array.from({ length: 8 - left.length - right.length }, () => '0')
  return [...left, ...zeros, ...right].map((group) => Number.parseInt(group, 16))
}
