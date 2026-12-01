// A new wallet, from a first visit to a filled order.
//
// No panel walks a visitor through a first trade. The ticket's one button says what stands between the visitor and an
// order, and does it, in order: connect the wallet, switch it to the desk's network, wait for the balance, get test
// USDC, start a trading session, and then the order itself. This file walks a new wallet through each step as the page
// decides it (`stepOf`), renders the ticket as the page renders it at each, runs "Get test USDC" as the page runs it
// against a desk and a wallet of its own, and ends on the receipt of a filled order. It holds as well that the page's
// code offers no panel for a first trade, and what is offered once the faucet's one grant was had: a deposit while the
// wallet holds test USDC, and then nothing, with the one line that the faucet pays each address once. And while the desk
// says an account is loading, as for a moment after it started again, the page offers nothing and does nothing for it:
// no faucet, no deposit, no order.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DECLARATION } from '@desk/sdk/client'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { Receipt } from '../src/components/Receipt.tsx'
import { Ticket } from '../src/components/Ticket.tsx'
import {
  offerOf,
  onceLine,
  readOf,
  startNote,
  stepOf,
  type Standing,
  type Step,
} from '../src/first-steps.ts'
import type { AccountView, OrderResult, SymbolView, Wire } from '../src/types.ts'
import {
  getTestUsdc,
  PAID_ONCE,
  STILL_LOADING,
  type TestUsdcDeps,
} from '../src/wallet/test-usdc.ts'

const TRADER: Address = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const BASE_SEPOLIA = 84_532

/** Toyota Motor in the morning session, open, at 3,600, with a spread of ten yen. */
const TOYOTA = {
  id: 3,
  code: '7203',
  name: 'Toyota Motor',
  kind: 'stock',
  sizeStep: '100',
  quoteSizes: ['100', '500', '2000'],
  largest: { buy: { size: '2000', by: 'sizes' }, sell: { size: '2000', by: 'sizes' } },
  state: 'open',
  lock: null,
  opening: { open: true, why: null },
  closing: { open: true, why: null },
  stress: 0,
  alert: null,
  band: { day: 40, low: '29180000', high: '43180000', nextLow: '0', nextHigh: '0' },
  limitUsedBps: '0',
  limitSide: null,
  mark: '36000000',
  bid: '35950000',
  ask: '36050000',
  spread: { pct: '100', volPct: '100', sessionPct: '100', eventPct: '100' },
  minMarginBps: { long: '2000', short: '2000' },
  maxLeverageX100: { long: '500', short: '500' },
  leastMargin: '1000000000',
} as unknown as Wire<SymbolView>

/** An account as the open API answers it, with what a step changes. */
function account(changed: Record<string, unknown> = {}): Wire<AccountView> {
  return {
    address: TRADER,
    loading: false,
    free: '0',
    locked: '0',
    lockedForOrders: [],
    available: '0',
    pendingWithdrawal: { amount: '0', readyAt: '0' },
    ownDeposits: '0',
    heldProfit: null,
    wallet: '0',
    permitNonce: '0',
    faucetClaimed: false,
    positions: [],
    history: [],
    declaredAtMs: null,
    ...changed,
  }
}

/** The ticket as the Trade page renders it at a step, for Toyota at its smallest size. */
function ticket(step: Step, held: Wire<AccountView> | undefined, declares = false): string {
  return renderToStaticMarkup(
    createElement(Ticket, {
      symbol: TOYOTA,
      bid: 35_950_000n,
      ask: 36_050_000n,
      shownBid: 35_950_000n,
      shownAsk: 36_050_000n,
      wider: null,
      fxMark: 1_500_000n,
      account: held,
      step,
      deskChainId: BASE_SEPOLIA,
      faucetAmount: '5,000',
      declares,
      onStep: () => undefined,
      busy: false,
      opensIn: null,
      phase: 'morning',
      onSize: () => undefined,
      onOrder: () => undefined,
      problem: null,
    }),
  )
}

/** The ticket's one button: its words, and whether it can be pressed. */
function button(html: string): {
  readonly says: string
  readonly pressable: boolean
  readonly kind: string
} {
  const found = /<button type="submit"([^>]*)>([^<]*)<\/button>/.exec(html)
  if (!found) throw new Error('the ticket has no button')
  const attributes = found[1] ?? ''
  return {
    says: (found[2] ?? '').replace(/\s+/g, ' ').trim(),
    pressable: !/\sdisabled=""/.test(attributes),
    kind: /class="([^"]*)"/.exec(attributes)?.[1] ?? '',
  }
}

/** The page's words with its tags taken out. */
const text = (html: string): string =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

/**
 * A desk and a wallet of this file's own: the faucet's grant once an address, a read of the account, a deposit. A read
 * comes to the page as the page's hook gives it, with nothing for an answer that says the account is loading: as many of
 * those as `loadingReads` before the account is read.
 */
function aDesk(start: Wire<AccountView>, loadingReads = 0) {
  let held = start
  let loading = loadingReads
  const calls: string[] = []
  const deps: TestUsdcDeps = {
    faucet: (trader) => {
      calls.push('faucet')
      if (held.faucetClaimed) return Promise.reject(new Error(`AlreadyClaimed(${trader})`))
      held = account({ ...held, faucetClaimed: true, wallet: '5000000000' })
      return Promise.resolve()
    },
    account: () => {
      calls.push('account')
      if (loading > 0) {
        loading -= 1
        return Promise.resolve(readOf(account({ loading: true })))
      }
      return Promise.resolve(readOf(held))
    },
    deposit: (amount, permitNonce) => {
      calls.push(`deposit ${amount.toString()} with permit ${permitNonce.toString()}`)
      const deposited = BigInt(held.free) + amount
      held = account({
        ...held,
        wallet: (BigInt(held.wallet) - amount).toString(),
        free: deposited.toString(),
        available: deposited.toString(),
        permitNonce: (permitNonce + 1n).toString(),
      })
      return Promise.resolve()
    },
  }
  return {
    deps,
    calls,
    held: () => held,
  }
}

describe('a new wallet, from a first visit to a filled order', () => {
  it("goes there on the ticket's one button, step by step, with no panel", async () => {
    const said: string[] = []
    // 1. A first visit: no wallet.
    let standing: Standing = {
      connected: false,
      walletChainId: undefined,
      deskChainId: BASE_SEPOLIA,
      read: false,
      funded: false,
      session: false,
      declares: true,
    }
    expect(stepOf(standing)).toBe('connect')
    said.push(button(ticket('connect', undefined)).says)

    // 2. A wallet is connected, on another network.
    standing = { ...standing, connected: true, walletChainId: 1 }
    expect(stepOf(standing)).toBe('network')
    said.push(button(ticket('network', account())).says)

    // 3. On Base Sepolia, before the account's first answer: the button waits for the balance.
    standing = { ...standing, walletChainId: BASE_SEPOLIA }
    expect(stepOf(standing)).toBe('loading')
    said.push(button(ticket('loading', undefined)).says)

    // 4. Read, with no test USDC: the button gets it, the faucet's grant and then its deposit, with the one permit the
    // wallet signs.
    standing = { ...standing, read: true }
    expect(stepOf(standing)).toBe('collateral')
    said.push(button(ticket('collateral', account())).says)
    const desk = aDesk(account())
    await getTestUsdc(TRADER, desk.held(), desk.deps)
    expect(desk.calls).toEqual(['faucet', 'account', 'deposit 5000000000 with permit 0'])
    expect(desk.held().free).toBe('5000000000')

    // 5. Funded, with no session yet, and the declaration to make before a first position: the button starts a trading
    // session, under the one line on what its signature allows, once the declaration is ticked.
    standing = { ...standing, funded: BigInt(desk.held().free) > 0n }
    expect(stepOf(standing)).toBe('start')
    const starting = ticket('start', desk.held(), true)
    said.push(button(starting).says)
    expect(button(starting).pressable).toBe(false)
    expect(text(starting)).toContain(startNote(true))
    expect(text(starting)).toContain(DECLARATION)

    // 6. The session started, and its key signed the declaration: the button is the order.
    standing = { ...standing, session: true, declares: false }
    expect(stepOf(standing)).toBeNull()
    const ready = ticket(null, desk.held())
    said.push(button(ready).says)
    expect(button(ready).pressable).toBe(true)
    expect(button(ready).kind).toBe('t-submit buy')

    // 7. The order is filled, and the receipt says so.
    const filled = {
      status: 'filled',
      fills: [
        { price: '36050000', size: '100', fxRate: '1500000', txHash: `0x${'5e'.repeat(32)}` },
      ],
      unfilled: '0',
    } as unknown as Wire<OrderResult>
    const receipt = text(
      renderToStaticMarkup(
        createElement(Receipt, {
          result: filled,
          isBuy: true,
          kind: 'stock',
          name: 'Toyota Motor',
          chainId: BASE_SEPOLIA,
        }),
      ),
    )
    expect(receipt).toContain('Filled: bought Toyota Motor')
    expect(receipt).toContain('100 shares at 3,605')

    expect(said).toEqual([
      'Connect wallet',
      'Switch to Base Sepolia',
      'Loading balance…',
      'Get test USDC',
      'Start trading session',
      'Buy 100 shares',
    ])
  })

  it('offers no panel for a first trade anywhere in the page', () => {
    const source = resolve(dirname(fileURLToPath(import.meta.url)), '../src')
    const files: string[] = []
    const walk = (folder: string): void => {
      for (const name of readdirSync(folder)) {
        const path = join(folder, name)
        if (statSync(path).isDirectory()) walk(path)
        else files.push(path)
      }
    }
    walk(source)
    const naming = files.filter((path) => /start[\s-]?here/i.test(readFileSync(path, 'utf8')))
    expect(naming).toEqual([])
  })
})

describe('"Get test USDC" once the faucet has paid the address', () => {
  it('deposits what the wallet holds, and asks the faucet for nothing', async () => {
    const desk = aDesk(account({ faucetClaimed: true, wallet: '1250000000', permitNonce: '3' }))
    await getTestUsdc(TRADER, desk.held(), desk.deps)
    expect(desk.calls).toEqual(['account', 'deposit 1250000000 with permit 3'])
  })

  it('says that the faucet pays each address once, where the wallet holds none', async () => {
    const desk = aDesk(account({ faucetClaimed: true }))
    await expect(getTestUsdc(TRADER, desk.held(), desk.deps)).rejects.toThrow(PAID_ONCE)
    expect(desk.calls).toEqual(['account'])
  })
})

describe('an account the desk says is loading, as for a moment after it started again', () => {
  const loading = account({ loading: true })

  it('is not read: its figures mean nothing, and nothing is offered of test USDC', () => {
    expect(readOf(loading)).toBeUndefined()
    expect(readOf(account())).toEqual(account())
    expect(offerOf(readOf(loading))).toBeNull()
  })

  it('has the button wait for the balance, whatever else stands: it gets nothing and places no order', () => {
    const connected: Standing = {
      connected: true,
      walletChainId: BASE_SEPOLIA,
      deskChainId: BASE_SEPOLIA,
      read: false,
      funded: false,
      session: false,
      declares: true,
    }
    expect(stepOf(connected)).toBe('loading')
    expect(stepOf({ ...connected, funded: true, session: true, declares: false })).toBe('loading')
    const waiting = ticket('loading', readOf(loading))
    expect(button(waiting)).toEqual({
      says: 'Loading balance…',
      pressable: false,
      kind: 't-submit',
    })
    expect(text(waiting)).not.toContain(onceLine('5,000'))
    expect(text(waiting)).not.toContain('Get test USDC')
  })

  it('asks nothing of the faucet, and deposits nothing, before the account is read', async () => {
    const desk = aDesk(account({ faucetClaimed: true, wallet: '400000000' }))
    await expect(getTestUsdc(TRADER, readOf(loading), desk.deps)).rejects.toThrow(STILL_LOADING)
    expect(desk.calls).toEqual([])
  })

  it('deposits nothing after the grant while the read that follows it says loading', async () => {
    const desk = aDesk(account(), 1)
    await expect(getTestUsdc(TRADER, account(), desk.deps)).rejects.toThrow(STILL_LOADING)
    expect(desk.calls).toEqual(['faucet', 'account'])
    // Read the next time: the grant is there, and the button deposits it.
    await getTestUsdc(TRADER, readOf(desk.held()), desk.deps)
    expect(desk.calls).toEqual(['faucet', 'account', 'account', 'deposit 5000000000 with permit 0'])
  })
})

describe('what is offered of test USDC, before and after the faucet has paid the address', () => {
  it('is the grant, then a deposit while the wallet holds some, then nothing, and nothing before the account is read', () => {
    expect(offerOf(undefined)).toBeNull()
    expect(offerOf(account())).toBe('get')
    expect(offerOf(account({ faucetClaimed: true, wallet: '1250000000' }))).toBe('deposit')
    expect(offerOf(account({ faucetClaimed: true }))).toBeNull()
  })

  it("is what the ticket's button says: Deposit after the grant, and Insufficient balance, not to be pressed, when the wallet holds none", () => {
    const depositing = ticket('collateral', account({ faucetClaimed: true, wallet: '1250000000' }))
    expect(button(depositing).says).toBe('Deposit')
    expect(button(depositing).pressable).toBe(true)
    const none = ticket('collateral', account({ faucetClaimed: true }))
    expect(button(none).says).toBe('Insufficient balance')
    expect(button(none).pressable).toBe(false)
    expect(text(none)).toContain(onceLine('5,000'))
    expect(onceLine('5,000')).toBe('Each address gets 5,000 test USDC once.')
  })
})
