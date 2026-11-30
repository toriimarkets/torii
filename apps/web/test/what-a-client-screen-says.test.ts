// What a client's screen says.
//
// The trading pages, Trade, Portfolio and Markets, and what every page shows around them, the masthead, the wallet's
// panel and the notices, show what an exchange's trade page shows: side, size, leverage, fill price, margin, take
// profit and stop loss, the price at which the margin runs out, profit or loss, the spread, overnight interest, an
// order's status (filling, filled, or rejected with a plain reason) and its settlement on Basescan. They name nothing
// of how the desk works inside: not how it covers a trade, not the steps an order takes in it, not the names of its
// parts. The README, the documents and the pages of the desk's view of itself explain those.
//
// This file reads every file that a client's screen is made of and holds each word it can show to that. It holds the
// page's sentences for a refusal to it, renders the receipt of an order, and holds that the open API's own sentences of
// the desk's inner workings are not shown.

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ApiError,
  DECLARATION,
  DECLARE_FIRST,
  NOT_IN_THE_UNITED_STATES,
  REJECT_REASONS,
} from '@desk/sdk/client'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { Receipt } from '../src/components/Receipt.tsx'
import { closingWhy, nowOf, openingWhy } from '../src/now.ts'
import { HOW_IT_WORKS } from '../src/pages.ts'
import {
  CLOSE_ONLY_NOW,
  inPlainWords,
  NOT_FILLED,
  NOTHING_NOW,
  plainOr,
  speaksOfTheInside,
} from '../src/plain.ts'
import type { OrderResult, Wire } from '../src/types.ts'
import { plainProblem } from '../src/wallet/problems.ts'

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src')

/** The pages under "How it works", which explain the desk as the README and the documents do: the files they are. */
const EXPLAINS_THE_DESK: ReadonlySet<string> = new Set(
  HOW_IT_WORKS.map((id) => `pages/${id.charAt(0).toUpperCase()}${id.slice(1)}.tsx`),
)

function parse(name: string, text: string): ts.SourceFile {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
}

/** Every file of the site that a client's screen is made of: all that the site loads, but the pages that explain it. */
function clientFiles(): string[] {
  const seen = new Set<string>()
  const visit = (path: string): void => {
    const name = relative(SRC, path)
    if (seen.has(name) || EXPLAINS_THE_DESK.has(name)) return
    seen.add(name)
    const follow = (node: ts.Node): void => {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined
      if (specifier && ts.isStringLiteral(specifier) && /^\.\.?\/.*\.tsx?$/.test(specifier.text)) {
        visit(resolve(dirname(path), specifier.text))
      }
      ts.forEachChild(node, follow)
    }
    follow(parse(name, readFileSync(path, 'utf8')))
  }
  visit(resolve(SRC, 'main.tsx'))
  return [...seen].sort()
}

/** A string the code compares a value with, or names a key by: a value of the code's, not a word on a screen. */
function aValueOfTheCode(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral): boolean {
  const { parent } = node
  if (ts.isBinaryExpression(parent)) {
    const kind = parent.operatorToken.kind
    return (
      kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      kind === ts.SyntaxKind.InKeyword
    )
  }
  return (
    ts.isCaseClause(parent) ||
    ts.isElementAccessExpression(parent) ||
    (ts.isPropertyAssignment(parent) && parent.name === node)
  )
}

/** What a file can put in front of somebody: its strings, the text of its templates, and its JSX text, by line. */
function wordsOf(name: string, text: string): { readonly line: number; readonly words: string }[] {
  const source = parse(name, text)
  const found: { line: number; words: string }[] = []
  const add = (node: ts.Node, words: string): void => {
    const tidy = words.replace(/\s+/g, ' ').trim()
    if (tidy === '') return
    found.push({
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      words: tidy,
    })
  }
  const visit = (node: ts.Node): void => {
    // What names a module, a type or a class of style, and what the code writes to the console, is said to nobody.
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isLiteralTypeNode(node))
      return
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'className') return
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return
      if (node.expression.getText(source).startsWith('console.')) return
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!aValueOfTheCode(node)) add(node, node.text)
    } else if (ts.isTemplateExpression(node)) {
      add(
        node,
        [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' … '),
      )
    } else if (ts.isJsxText(node)) {
      add(node, node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe("what a client's screen says", () => {
  const files = clientFiles()

  it('is made of the trading pages and what every page has, and not of the pages that explain the desk', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        'pages/Trade.tsx',
        'pages/Portfolio.tsx',
        'pages/Markets.tsx',
        'components/Shell.tsx',
        'components/Receipt.tsx',
        'components/Ticket.tsx',
        'first-steps.ts',
        'wallet/test-usdc.ts',
        'wallet/wallet.tsx',
        'wallet/walletconnect.ts',
      ]),
    )
    for (const page of EXPLAINS_THE_DESK) expect(files).not.toContain(page)
  })

  it("names nothing of the desk's inner workings", () => {
    const said = files.flatMap((name) =>
      wordsOf(name, readFileSync(resolve(SRC, name), 'utf8'))
        .filter(({ words }) => speaksOfTheInside(words))
        .map(({ line, words }) => `${name}:${String(line)}: ${words}`),
    )
    expect(said).toEqual([])
  })

  it('is read for what a file can show, and not for what it cannot', () => {
    const source = [
      "const a = <p className='receipt-hedge'>The desk hedged it with <b>LP-01</b>.</p>",
      'const b = `Up to ${size}. The desk only quotes what it can hedge.`',
      "if (largest.by === 'hedge') console.log('hedge')",
      '// The kernel says so in a comment.',
      "const c = 'Margin locked. Hedging…'",
    ].join('\n')
    expect(wordsOf('example.tsx', source).map(({ words }) => words)).toEqual([
      'The desk hedged it with',
      'LP-01',
      '.',
      'Up to … . The desk only quotes what it can hedge.',
      'Margin locked. Hedging…',
    ])
  })
})

describe('a refusal', () => {
  it('is said in plain words for every reason the open API gives', () => {
    for (const reason of REJECT_REASONS) {
      const sentence = NOT_FILLED[reason]
      expect(sentence, reason).toMatch(/^[A-Z].*\.$/)
      expect(speaksOfTheInside(sentence), reason).toBe(false)
    }
    expect(NOT_FILLED.PRICE_MOVED).toBe('The price moved. Please try again.')
    for (const sentence of [
      DECLARATION,
      DECLARE_FIRST,
      NOT_IN_THE_UNITED_STATES,
      CLOSE_ONLY_NOW,
      NOTHING_NOW,
    ]) {
      expect(speaksOfTheInside(sentence), sentence).toBe(false)
    }
  })
})

/** Sentences the open API writes, as it writes them, that speak of the desk's inner workings. */
const OF_THE_INSIDE = [
  'The risk kernel cannot be reached. Nothing settles without it.',
  'Reconciliation found a difference in this symbol.',
  'The risk kernel started again and has not yet seen how this stock stands against its limit. Until the session looks, positions in it can only be reduced.',
  'The desk could not cover the order.',
  'No liquidity provider shows a price the desk could hedge at.',
  "No part of this order can be filled now: the liquidity providers have no room for a hedge of its size, and the desk's own book does not take it. A smaller order may fill.",
  'The relayer is not running. Nothing can reach the chain.',
  'The order could not be locked onchain. Nothing was filled.',
  'The fill is further from its hedge than the desk may charge.',
  'The hedge is too old for this fill.',
  'The contracts refused this in its block, after its trial: the relayer paid for it.',
]

/** And sentences it writes that are plain as they stand, which the screens show as they come. */
const AS_THEY_STAND = [
  'Stocks open in the day session only.',
  'The band of the day is not set yet.',
  'The stock is near its daily limit.',
  'Positions in this symbol can only be reduced.',
  'The desk is paused.',
  'The symbol is frozen.',
  'Stocks pause for a minute after the close.',
  'The index and the currency pair pause once a night, for half a minute.',
  "This stock is set aside for the desk's drills: a limit lock is played in it once a day, and only the desk's own labelled bots open positions in it.",
  'Too many requests. Try again in a moment.',
  'The desk shows no price for this size right now.',
  'Locked at its limit.',
]

describe("the open API's own sentences", () => {
  it("are shown in a client's words: the inside's words replaced, every time and figure kept", () => {
    const figures = (sentence: string): string[] => sentence.match(/\d[\d:,.%]*/g) ?? []
    for (const sentence of OF_THE_INSIDE) {
      expect(speaksOfTheInside(sentence), sentence).toBe(true)
      const said = plainOr(sentence, 'instead')
      expect(speaksOfTheInside(said), said).toBe(false)
      if (said !== 'instead') expect(figures(said)).toEqual(figures(sentence))
    }
    for (const sentence of AS_THEY_STAND) {
      expect(speaksOfTheInside(sentence), sentence).toBe(false)
      expect(plainOr(sentence, 'instead')).toBe(sentence)
    }
    expect(inPlainWords('The risk kernel cannot be reached. Nothing settles without it.')).toBe(
      "The desk's risk check cannot be reached. Nothing settles without it.",
    )
    expect(inPlainWords('Reconciliation found a difference in this symbol.')).toBe(
      "The desk's check of its books found a difference in this symbol.",
    )
    expect(
      inPlainWords(
        "No part of this order can be filled now: the liquidity providers have no room for a hedge of its size, and the desk's own book does not take it. A smaller order may fill.",
      ),
    ).toBe(
      "No part of this order can be filled now: the market has no room for a trade of its size, and the desk's own book does not take it. A smaller order may fill.",
    )
    // Where a sentence keeps a word of the inside with its words replaced, the page says its own sentence instead.
    expect(plainOr('The hedge is too old for this fill.', 'instead')).toBe('instead')
  })

  it('say why a market takes less in plain words', () => {
    const inside = 'The risk kernel cannot be reached. Nothing settles without it.'
    const open = { open: true, why: null } as const
    expect(nowOf({ state: 'open', opening: { open: false, why: inside }, closing: open })).toEqual({
      can: 'close',
      label: 'Close only',
      why: "The desk's risk check cannot be reached. Nothing settles without it.",
    })
    const kept = 'The order could not be locked onchain. Nothing was filled.'
    expect(nowOf({ state: 'open', opening: { open: false, why: kept }, closing: open }).why).toBe(
      CLOSE_ONLY_NOW,
    )
    expect(
      nowOf({
        state: 'open',
        opening: { open: false, why: kept },
        closing: { open: false, why: kept },
      }).why,
    ).toBe(NOTHING_NOW)
    expect(
      openingWhy({ opening: { open: false, why: 'Stocks open in the day session only.' } }),
    ).toBe('Stocks open in the day session only.')
    expect(closingWhy({ closing: open })).toBeNull()
  })

  it('keep their times and figures where an error of the open API names the inside, and are told by their code where its words would still name it', () => {
    expect(
      plainProblem(
        new ApiError(
          429,
          'RATE_LIMIT',
          'This account is turned away until 12:34:56 UTC. The contracts refused this in its block, after its trial: the relayer paid for it.',
        ),
      ),
    ).toBe(
      'This account is turned away until 12:34:56 UTC. The contracts refused this in its block, after its trial: the desk paid for it.',
    )
    expect(
      plainProblem(
        new ApiError(
          503,
          'INTERNAL',
          'The risk kernel cannot be reached. Nothing settles without it.',
        ),
      ),
    ).toBe("The desk's risk check cannot be reached. Nothing settles without it.")
    expect(plainProblem(new ApiError(503, 'INTERNAL', 'The hedge is too old for this fill.'))).toBe(
      'Something went wrong at the desk. Please try again in a moment.',
    )
    expect(
      plainProblem(
        new ApiError(409, 'REFUSED', 'The desk shows no price for this size right now.'),
      ),
    ).toBe('The desk shows no price for this size right now.')
  })
})

describe('the receipt of an order', () => {
  const fill = {
    price: '34500000',
    size: '100',
    fxRate: '1555000',
    path: 4,
    opening: true,
    hedge: { size: '100', avgPx: '34480000', venues: ['LP-01', 'LP-S1'] },
    txHash: `0x${'ab'.repeat(32)}`,
  }
  interface Sizes {
    readonly ordered: bigint
    readonly largest: bigint | null
  }
  const html = (result: unknown, sizes?: Sizes): string =>
    renderToStaticMarkup(
      createElement(Receipt, {
        result: result as Wire<OrderResult>,
        isBuy: true,
        kind: 'stock',
        name: 'Toyota Motor',
        chainId: 84_532,
        ...(sizes === undefined ? {} : { sizes }),
      }),
    )
  const words = (result: unknown, sizes?: Sizes): string =>
    html(result, sizes)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  it('says filled, the size and the price, and the settlement on Basescan, and nothing of the hedge', () => {
    const filled = { status: 'filled', fills: [fill], unfilled: '0' }
    const said = words(filled)
    expect(said).toContain('Filled: bought Toyota Motor')
    expect(said).toContain('100 shares at 3,450')
    expect(said).toContain('Settlement on Basescan:')
    expect(said).not.toContain('3,448')
    expect(speaksOfTheInside(said)).toBe(false)
    expect(html(filled)).toContain(`href="https://sepolia.basescan.org/tx/0x${'ab'.repeat(32)}"`)
  })

  it("says rejected and the reason in plain words, never the open API's own", () => {
    const rejected = {
      status: 'rejected',
      reason: 'HEDGE_UNAVAILABLE',
      detail: 'The desk could not cover the order.',
    }
    expect(words(rejected)).toBe(`Rejected ${NOT_FILLED.HEDGE_UNAVAILABLE}`)
  })

  it('says the largest size allowed now where a size larger than it could not be filled', () => {
    const rejected = {
      status: 'rejected',
      reason: 'HEDGE_UNAVAILABLE',
      detail:
        "No part of this order can be filled now: the liquidity providers have no room for a hedge of its size, and the desk's own book does not take it. A smaller order may fill.",
    }
    expect(words(rejected, { ordered: 500n, largest: 400n })).toBe(
      'Rejected The largest size allowed now is 400 shares. Please choose a smaller size.',
    )
    expect(words(rejected, { ordered: 500n, largest: null })).toBe(
      'Rejected No size can be filled on this side right now. Please try again later.',
    )
    // A size inside what is allowed now was not the matter: the page says so as for any moment that could not fill.
    expect(words(rejected, { ordered: 100n, largest: 400n })).toBe(
      `Rejected ${NOT_FILLED.HEDGE_UNAVAILABLE}`,
    )
  })

  it("keeps the open API's sentence where it carries a time or a figure, and says its own where it does not", () => {
    const away = {
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail:
        '0xA0a0…a0a0 is turned away by the desk until 12:34:56 UTC: none of the orders from it in 10 minutes filled.',
    }
    expect(words(away)).toBe(`Rejected ${away.detail}`)
    const margin = {
      status: 'rejected',
      reason: 'MARGIN_INSUFFICIENT',
      detail: 'At the price of the fill the margin is too small.',
    }
    expect(words(margin)).toBe(`Rejected ${NOT_FILLED.MARGIN_INSUFFICIENT}`)
  })

  it('says what was not filled of an order filled in part, in plain words', () => {
    const inPart = {
      status: 'filled',
      fills: [fill],
      unfilled: '100',
      rest: {
        reason: 'PRICE_MOVED',
        detail: 'The fill is further from its hedge than the desk may charge.',
      },
    }
    const said = words(inPart)
    expect(said).toContain('100 not filled: The price moved. Please try again.')
    expect(speaksOfTheInside(said)).toBe(false)
  })
})
