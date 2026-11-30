// The colours reach WCAG AA.
//
// The design tokens set the page's colours by role, dark by default and light where the visitor chooses it. In both,
// every colour that text is drawn in reaches 4.5:1 against the page, a panel and a panel's well (WCAG 2.2, 1.4.3), and
// the white of a button of buying or selling against its fill. What is not text reaches 3:1 against a panel (1.4.11):
// a control's border, a button's fill, and the vermilion of the logo and of the line under the open tab. This file
// reads the tokens from the stylesheet and works the ratios out.

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SHEET = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../src/styles/tokens.css'),
  'utf8',
)

/** The custom properties of the first block of the sheet whose selector is the one given. */
function block(selector: string): Map<string, string> {
  const at = SHEET.indexOf(`${selector} {`)
  if (at < 0) throw new Error(`no block ${selector}`)
  const body = SHEET.slice(at, SHEET.indexOf('}', at))
  return new Map(
    [...body.matchAll(/(--[a-z-]+):\s*([^;]+);/g)].map(([, name, value]) => [
      name ?? '',
      value ?? '',
    ]),
  )
}

type Rgba = readonly [number, number, number, number]

function parse(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (hex?.[1]) {
    const n = Number.parseInt(hex[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1]
  }
  const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value.trim())
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])]
  throw new Error(`not a colour: ${value}`)
}

/** A colour with alpha, laid on an opaque ground. */
function over(colour: Rgba, ground: Rgba): Rgba {
  const [r, g, b, a] = colour
  return [r * a + ground[0] * (1 - a), g * a + ground[1] * (1 - a), b * a + ground[2] * (1 - a), 1]
}

function luminance([r, g, b]: Rgba): number {
  const linear = (channel: number): number => {
    const c = channel / 255
    return c <= 0.040_45 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrast(a: Rgba, b: Rgba): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

/** The colours text is drawn in, and the grounds it is drawn on. */
const TEXT = ['--text', '--text-soft', '--text-faint', '--buy', '--sell']
const GROUNDS = ['--ground', '--panel', '--well']

describe('the colours', () => {
  for (const [theme, selector] of [
    ['dark', ':root'],
    ['light', ":root[data-theme='light']"],
  ] as const) {
    it(`reach AA in the ${theme} theme`, () => {
      const tokens = block(selector)
      const colour = (name: string): Rgba => {
        const value = tokens.get(name)
        if (value === undefined) throw new Error(`${theme}: no ${name}`)
        return parse(value)
      }
      const short: string[] = []
      const need = (what: string, ratio: number, least: number): void => {
        if (ratio < least) short.push(`${what}: ${ratio.toFixed(2)}, under ${String(least)}`)
      }
      for (const groundName of GROUNDS) {
        const ground = colour(groundName)
        for (const name of TEXT)
          need(`${name} on ${groundName}`, contrast(colour(name), ground), 4.5)
        need(
          `--line-strong on ${groundName}`,
          contrast(over(colour('--line-strong'), ground), ground),
          3,
        )
      }
      for (const fill of ['--buy-fill', '--sell-fill']) {
        need(`--on-fill on ${fill}`, contrast(colour('--on-fill'), colour(fill)), 4.5)
        need(`${fill} against --panel`, contrast(colour(fill), colour('--panel')), 3)
      }
      for (const groundName of GROUNDS) {
        need(`--brand against ${groundName}`, contrast(colour('--brand'), colour(groundName)), 3)
      }
      // A button drawn in the text's colour, with the page's colour on it.
      need('--ground on --text', contrast(colour('--ground'), colour('--text')), 4.5)
      expect(short).toEqual([])
    })
  }
})
