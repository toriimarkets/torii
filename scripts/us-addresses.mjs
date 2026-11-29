#!/usr/bin/env node
// Derives the table of the network addresses of the United States that the open API refuses openings from,
// from one release of DB-IP's IP to Country Lite (CC BY 4.0), as the operator downloaded it:
//
//   node scripts/us-addresses.mjs ~/Downloads/dbip-country-lite-2026-11.csv.gz
//
// It reads the file and nothing else, and asks nothing of any network. It writes two files:
//
//   services/stack/data/us-addresses.bin   the runs of addresses of the United States, and those that are not listed
//   services/stack/data/us-addresses.json  which release they are from, its checksums, the licence, and what was changed
//
// The same download gives the same two files, byte for byte: anyone can check the table against the release it
// names. The checksums it prints are to be compared with those on DB-IP's page of the release before the files are
// committed.
//
// The release lists every address once, IPv4 and IPv6, each row the range that follows the row before it. A row of
// "ZZ" is an address that is not in use as a public one: a private, reserved or local range. The table keeps three
// kinds: the United States, not listed, and everything else, which it does not store. IPv4 is kept address by
// address. IPv6 is kept by /64, as the open API counts an IPv6 caller: a /64 that holds an address of the United
// States counts as one of the United States, and only a /64 that is wholly not listed counts as not listed.
//
// The layout of the table, every number little-endian: "USIP", the version 1 as four bytes, then the number of runs
// of each part as four bytes each, then the parts one after another, each run its first and its last number:
//   IPv4 of the United States, IPv4 not listed (four bytes a number),
//   IPv6 of the United States, IPv6 not listed (eight bytes a number: the first 64 bits of an address).

import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'

const NAME = /^dbip-country-lite-(\d{4}-\d{2})\.csv\.gz$/
const MAGIC = 'USIP'
const VERSION = 1
/** @type {Record<4 | 6, bigint>} */
const LAST = { 4: 2n ** 32n - 1n, 6: 2n ** 128n - 1n }

/** @typedef {{ first: bigint, last: bigint }} Run */
/** @typedef {{ us: Run[], notListed: Run[] }} Kinds */
/** @typedef {Record<4 | 6, Kinds>} Runs */

/**
 * The number an address stands for. The text has been checked to be an address of its family.
 * @param {string} text
 * @param {4 | 6} family
 * @returns {bigint}
 */
export function numberOf(text, family) {
  if (family === 4) {
    return text.split('.').reduce((sum, part) => (sum << 8n) + BigInt(part), 0n)
  }
  const [head = '', tail] = text.toLowerCase().split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const zeros =
    tail === undefined ? [] : Array.from({ length: 8 - left.length - right.length }, () => '0')
  const groups = [...left, ...zeros, ...right]
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) {
    throw new Error(`not an IPv6 address the table can read: ${text}`)
  }
  return groups.reduce((sum, group) => (sum << 16n) + BigInt(Number.parseInt(group, 16)), 0n)
}

/**
 * Adds a run to a list of runs in order, joined to the last one if it follows on from it or overlaps it.
 * @param {Run[]} runs
 * @param {bigint} first
 * @param {bigint} last
 */
function add(runs, first, last) {
  const previous = runs.at(-1)
  if (previous && first <= previous.last + 1n) {
    if (last > previous.last) previous.last = last
    return
  }
  runs.push({ first, last })
}

/**
 * Reads the rows of a release and keeps the runs of each kind.
 * @param {AsyncIterable<string> | Iterable<string>} lines The rows, each "first,last,country".
 * @returns {Promise<{ runs: Runs, rows: number }>}
 * @throws If a row is malformed, does not follow on from the row before it, or the rows leave an address out.
 */
export async function runsOf(lines) {
  /** @type {Runs} */
  const runs = { 4: { us: [], notListed: [] }, 6: { us: [], notListed: [] } }
  /** @type {Record<4 | 6, bigint>} */
  const next = { 4: 0n, 6: 0n }
  let rows = 0
  for await (const line of lines) {
    if (line === '') continue
    rows += 1
    const parts = line.split(',')
    const [firstText = '', lastText = '', country = ''] = parts
    const found = isIP(firstText)
    if (parts.length !== 3 || (found !== 4 && found !== 6) || isIP(lastText) !== found) {
      throw new Error(
        `row ${rows} is not "first,last,country" of one family: ${line.slice(0, 120)}`,
      )
    }
    if (!/^[A-Z]{2}$/.test(country))
      throw new Error(`row ${rows} names no country of two letters: ${line}`)
    /** @type {4 | 6} */
    const family = found
    const first = numberOf(firstText, family)
    const last = numberOf(lastText, family)
    if (first !== next[family] || last < first) {
      throw new Error(`row ${rows} does not follow on from the row before it: ${line}`)
    }
    next[family] = last + 1n
    const kind = country === 'US' ? 'us' : country === 'ZZ' ? 'notListed' : null
    if (family === 4) {
      if (kind) add(runs[4][kind], first, last)
      continue
    }
    if (kind === 'us') {
      add(runs[6].us, first >> 64n, last >> 64n)
    } else if (kind === 'notListed') {
      // Only the /64s that lie wholly inside the range.
      const from = (first + 2n ** 64n - 1n) >> 64n
      const to = ((last + 1n) >> 64n) - 1n
      if (from <= to) add(runs[6].notListed, from, to)
    }
  }
  for (const family of /** @type {const} */ ([4, 6])) {
    if (next[family] !== LAST[family] + 1n) {
      throw new Error(`the rows of IPv${family} stop before its last address`)
    }
  }
  return { runs, rows }
}

/**
 * The table, as the open API reads it.
 * @param {Runs} runs
 * @returns {Buffer}
 */
export function tableOf(runs) {
  /** @type {[Run[], 4 | 8][]} */
  const parts = [
    [runs[4].us, 4],
    [runs[4].notListed, 4],
    [runs[6].us, 8],
    [runs[6].notListed, 8],
  ]
  const size = 8 + 16 + parts.reduce((sum, [list, width]) => sum + list.length * 2 * width, 0)
  const table = Buffer.alloc(size)
  table.write(MAGIC, 0, 'ascii')
  table.writeUInt32LE(VERSION, 4)
  parts.forEach(([list], index) => table.writeUInt32LE(list.length, 8 + 4 * index))
  let at = 24
  for (const [list, width] of parts) {
    for (const { first, last } of list) {
      for (const value of [first, last]) {
        if (width === 4) table.writeUInt32LE(Number(value), at)
        else table.writeBigUInt64LE(value, at)
        at += width
      }
    }
  }
  return table
}

/** @param {string} algorithm @param {Uint8Array} data */
const sha = (algorithm, data) => createHash(algorithm).update(data).digest('hex')

async function main() {
  const given = process.argv[2]
  if (!given) {
    console.error(
      'Name the release: node scripts/us-addresses.mjs <path>/dbip-country-lite-YYYY-MM.csv.gz',
    )
    process.exit(2)
  }
  const file = resolve(given)
  const release = NAME.exec(basename(file))?.[1]
  if (!release) {
    console.error(
      'The file is named as DB-IP names a release of IP to Country Lite: dbip-country-lite-YYYY-MM.csv.gz',
    )
    process.exit(2)
  }
  const download = readFileSync(file)
  const csv = createHash('sha1')
  let csvBytes = 0
  const unpacked = createReadStream(file).pipe(createGunzip())
  unpacked.on('data', (/** @type {Buffer} */ chunk) => {
    csv.update(chunk)
    csvBytes += chunk.length
  })
  const { runs, rows } = await runsOf(createInterface({ input: unpacked, crlfDelay: Infinity }))
  const table = tableOf(runs)
  const here = join(dirname(fileURLToPath(import.meta.url)), '..', 'services', 'stack', 'data')
  const manifest = {
    source: {
      name: 'IP to Country Lite',
      by: 'DB-IP',
      page: 'https://db-ip.com/db/download/ip-to-country-lite',
      file: basename(file),
      release,
      sha256: sha('sha256', download),
      csvSha1: csv.digest('hex'),
      csvBytes,
      rows,
      licence: 'CC BY 4.0',
      licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
      attribution: 'IP Geolocation by DB-IP',
    },
    changes:
      'Reduced to whether an address is in the United States, not listed, or elsewhere. IPv6 by /64: a /64 that holds an address of the United States counts as one of the United States, and only a /64 that is wholly not listed counts as not listed.',
    table: {
      file: 'us-addresses.bin',
      bytes: table.length,
      sha256: sha('sha256', table),
      runs: {
        ipv4: { unitedStates: runs[4].us.length, notListed: runs[4].notListed.length },
        ipv6: { unitedStates: runs[6].us.length, notListed: runs[6].notListed.length },
      },
    },
  }
  writeFileSync(join(here, 'us-addresses.bin'), table)
  writeFileSync(join(here, 'us-addresses.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`release ${release}: ${String(rows)} rows`)
  console.log(`the download's SHA-256  ${manifest.source.sha256}`)
  console.log(
    `the CSV's SHA-1         ${manifest.source.csvSha1} (compare with the release's page)`,
  )
  console.log(`the CSV's size          ${String(csvBytes)} bytes`)
  console.log(
    `the table: ${String(table.length)} bytes, SHA-256 ${manifest.table.sha256}; IPv4 ${String(runs[4].us.length)} runs of the United States and ${String(runs[4].notListed.length)} not listed, IPv6 ${String(runs[6].us.length)} and ${String(runs[6].notListed.length)}`,
  )
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  main().catch((/** @type {unknown} */ error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
