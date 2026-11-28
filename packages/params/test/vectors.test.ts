import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildBandCases, buildTickCaps, GENERATED_FILES } from '../scripts/vectors.ts'
import { yen } from '../src/index.ts'

describe('generated vectors', () => {
  it.each(Object.keys(GENERATED_FILES))('%s on disk matches the implementation', (name) => {
    const build = GENERATED_FILES[name as keyof typeof GENERATED_FILES]
    const onDisk = readFileSync(new URL(`../vectors/${name}`, import.meta.url), 'utf8')
    expect(onDisk === build(), `vectors/${name} is stale: run "pnpm vectors"`).toBe(true)
  })

  it('carries the published limit examples as band cases', () => {
    const { band } = buildBandCases()
    const find = (baseYen: string, table: number): number =>
      band.basePx.findIndex((px, i) => BigInt(px) === yen(baseYen) && band.table[i] === table)
    // Standard table, expanded upward: 4,685 gives 7,490 and 3,775 gives 6,580.
    expect(band.highExpandedPx[find('4685', 1)]).toBe(Number(yen(7_490)))
    expect(band.highExpandedPx[find('3775', 1)]).toBe(Number(yen(6_580)))
    // Narrow table, normal limit: 9,251 gives 10,755 and 2,648.5 gives 3,149.
    expect(band.highPx[find('9251', 0)]).toBe(Number(yen(10_755)))
    expect(band.highPx[find('2648.5', 0)]).toBe(Number(yen(3_149)))
  })

  it('keeps every number small enough for a JSON reader', () => {
    const cases = buildBandCases()
    const numbers = [
      ...Object.values(cases.band),
      ...Object.values(cases.scenario),
      ...Object.values(cases.tick),
    ].flat()
    expect(numbers.every((value) => Number.isSafeInteger(value))).toBe(true)
    expect(cases.band.basePx.length).toBeGreaterThan(400)
  })

  it('shows the same caps with and without tick rounding for the ten seeds', () => {
    for (const stock of buildTickCaps().stocks) {
      expect(stock.tick.capUsd, stock.code).toBe(stock.unrounded.capUsd)
      expect(stock.tick.lots, stock.code).toBe(stock.unrounded.lots)
    }
  })
})
