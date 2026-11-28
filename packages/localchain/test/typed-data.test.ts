import {
  collateralAbi,
  domainsOf,
  FORCED_ACTION,
  hashCloseRequest,
  hashFill,
  hashForced,
  hashInterest,
  hashLockRelease,
  hashMarginAdd,
  hashOrder,
  hashOrderLock,
  hashPermit,
  hashSession,
  hashSessionRevoke,
  hashWithdraw,
  PATH,
  settlementAbi,
  signHash,
  vaultAbi,
  type Domains,
  type Fill,
  type InterestItem,
  type Order,
  type Session,
} from '@desk/sdk'
import { keccak256, parseSignature, toHex, zeroAddress, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localAccount, startVirtualChain, type VirtualChain } from '../src/index.ts'

/**
 * The SDK writes out every typed-data type by hand. Here each hash is compared with the
 * one the contract computes, and a few signatures are put through the contracts.
 */
describe('the typed data of the SDK against the contracts', () => {
  let chain: VirtualChain
  let domains: Domains
  const alice = localAccount('trader: alice')
  const sessionKey = localAccount('session key: alice')

  const order: Order = {
    trader: alice.address,
    symbolId: 3n,
    isBuy: true,
    size: 300n,
    worstPrice: 34_250_000n,
    marginBps: 2_227n,
    reduceOnly: false,
    expiry: 1_795_305_700n,
    nonce: 42n,
    originId: keccak256(toHex('web')),
  }

  beforeAll(async () => {
    chain = await startVirtualChain()
    domains = domainsOf(chain.deployment)
  })

  afterAll(async () => {
    await chain.stop()
  })

  /** Sends a transaction from the relayer and waits for the block that takes it. */
  async function relay(request: { to: `0x${string}`; data: Hex }): Promise<'success' | 'reverted'> {
    const relayer = chain.operators.relayer
    const hash = await chain.wallet(relayer).sendTransaction({
      account: relayer,
      chain: chain.chain,
      gas: 2_000_000n,
      ...request,
    })
    await chain.scheduler.advanceBy(1_000)
    return (await chain.public.getTransactionReceipt({ hash })).status
  }

  it('hashes an order, a fill and a forced instruction as the settlement contract does', async () => {
    const { settlement } = chain.deployment.contracts
    const read = chain.public.readContract.bind(chain.public)

    const orderHash = hashOrder(domains.settlement, order)
    expect(orderHash).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashOrder',
        args: [order],
      }),
    )

    const fill: Fill = {
      orderHash,
      price: 34_210_000n,
      size: 300n,
      fxRate: 1_597_300n,
      path: PATH.hedgeFirst,
      hedgeRef: keccak256(toHex('hedge 1')),
      issuedAt: 1_795_305_650n,
      deadline: 1_795_305_680n,
    }
    expect(hashFill(domains.settlement, fill)).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashFill',
        args: [fill],
      }),
    )

    // A lock on a part of an order, and its early release, as the desk and the risk kernel sign them.
    const lock = {
      orderHash: fill.orderHash,
      size: 300n,
      price: 34_180_000n,
      fxRate: 1_597_300n,
      issuedAt: 1_800_000_000n,
      deadline: 1_800_000_030n,
    }
    const lockHash = hashOrderLock(domains.settlement, lock)
    expect(lockHash).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashOrderLock',
        args: [lock],
      }),
    )
    expect(hashLockRelease(domains.settlement, lockHash)).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashLockRelease',
        args: [lockHash],
      }),
    )

    for (const action of Object.values(FORCED_ACTION)) {
      const forced = { action, account: alice.address, symbolId: 7n, nonce: 9n }
      expect(hashForced(domains.settlement, forced)).toBe(
        await read({
          address: settlement,
          abi: settlementAbi,
          functionName: 'hashForced',
          args: [forced.action, forced.account, forced.symbolId, forced.nonce],
        }),
      )
    }
    const book = {
      action: FORCED_ACTION.settleTakeoverShort,
      account: zeroAddress,
      symbolId: 3n,
      nonce: 1n,
    }
    expect(hashForced(domains.settlement, book)).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashForced',
        args: [book.action, book.account, book.symbolId, book.nonce],
      }),
    )
  })

  it('hashes sessions, margin requests and interest as the settlement contract does', async () => {
    const { settlement } = chain.deployment.contracts
    const read = chain.public.readContract.bind(chain.public)

    const session: Session = {
      trader: alice.address,
      key: sessionKey.address,
      validUntil: 1_795_400_000n,
      maxNotionalPerOrder: 25_000_000_000n,
    }
    expect(hashSession(domains.settlement, session)).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashSession',
        args: [session],
      }),
    )

    const revocation = { trader: alice.address, key: sessionKey.address }
    expect(hashSessionRevoke(domains.settlement, revocation)).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashSessionRevoke',
        args: [revocation],
      }),
    )

    const request = {
      trader: alice.address,
      symbolId: 3n,
      amount: 50_000_000n,
      nonce: 1n,
      deadline: 1_795_305_900n,
    }
    expect(hashMarginAdd(domains.settlement, request)).toBe(
      await read({
        address: settlement,
        abi: settlementAbi,
        functionName: 'hashMarginAdd',
        args: [request],
      }),
    )

    for (const close of [true, false]) {
      const asked = {
        trader: alice.address,
        symbolId: 3n,
        close,
        nonce: 5n,
        deadline: 1_795_305_900n,
      }
      expect(hashCloseRequest(domains.settlement, asked)).toBe(
        await read({
          address: settlement,
          abi: settlementAbi,
          functionName: 'hashCloseRequest',
          args: [asked],
        }),
      )
    }

    const items: InterestItem[] = [
      { account: alice.address, symbolId: 3n, amount: 1_234n },
      { account: localAccount('trader: bob').address, symbolId: 1n, amount: -77n },
    ]
    for (const batch of [items, []]) {
      expect(hashInterest(domains.settlement, 5n, batch)).toBe(
        await read({
          address: settlement,
          abi: settlementAbi,
          functionName: 'hashInterest',
          args: [5n, batch],
        }),
      )
    }
  })

  it("hashes a withdrawal request as the vault does, under the vault's own domain", async () => {
    const request = {
      trader: alice.address,
      amount: 1_000_000_000n,
      nonce: 3n,
      deadline: 1_795_305_900n,
    }
    const onchain = await chain.public.readContract({
      address: chain.deployment.contracts.vault,
      abi: vaultAbi,
      functionName: 'hashWithdraw',
      args: [request],
    })
    expect(hashWithdraw(domains.vault, request)).toBe(onchain)
    expect(hashWithdraw(domains.settlement, request)).not.toBe(onchain)
  })

  it('signs a permit the collateral token accepts: faucet, then a deposit with no gas', async () => {
    const { collateral, vault } = chain.deployment.contracts
    const { encodeFunctionData } = await import('viem')
    expect(
      await relay({
        to: collateral,
        data: encodeFunctionData({
          abi: collateralAbi,
          functionName: 'faucet',
          args: [alice.address],
        }),
      }),
    ).toBe('success')

    const amount = 5_000_000_000n
    const deadline = BigInt(chain.scheduler.now() / 1_000 + 600)
    const permit = { owner: alice.address, spender: vault, value: amount, nonce: 0n, deadline }
    const signature = parseSignature(await signHash(alice, hashPermit(domains.collateral, permit)))
    expect(
      await relay({
        to: vault,
        data: encodeFunctionData({
          abi: vaultAbi,
          functionName: 'depositWithPermit',
          args: [alice.address, amount, deadline, Number(signature.v), signature.r, signature.s],
        }),
      }),
    ).toBe('success')
    expect(
      await chain.public.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: 'free',
        args: [alice.address],
      }),
    ).toBe(amount)
  })

  it('signs a session the contract registers, and a revocation by the key itself', async () => {
    const { settlement } = chain.deployment.contracts
    const { encodeFunctionData } = await import('viem')
    const session: Session = {
      trader: alice.address,
      key: sessionKey.address,
      validUntil: BigInt(chain.scheduler.now() / 1_000 + 3_600),
      maxNotionalPerOrder: 25_000_000_000n,
    }
    const traderSig = await signHash(alice, hashSession(domains.settlement, session))
    expect(
      await relay({
        to: settlement,
        data: encodeFunctionData({
          abi: settlementAbi,
          functionName: 'registerSession',
          args: [session, traderSig],
        }),
      }),
    ).toBe('success')
    const stored = await chain.public.readContract({
      address: settlement,
      abi: settlementAbi,
      functionName: 'sessions',
      args: [alice.address, sessionKey.address],
    })
    expect(stored).toEqual([session.validUntil, session.maxNotionalPerOrder])

    const revocation = { trader: alice.address, key: sessionKey.address }
    const keySig = await signHash(sessionKey, hashSessionRevoke(domains.settlement, revocation))
    expect(
      await relay({
        to: settlement,
        data: encodeFunctionData({
          abi: settlementAbi,
          functionName: 'revokeSessionFor',
          args: [revocation, keySig],
        }),
      }),
    ).toBe('success')
    expect(
      await chain.public.readContract({
        address: settlement,
        abi: settlementAbi,
        functionName: 'sessions',
        args: [alice.address, sessionKey.address],
      }),
    ).toEqual([0n, 0n])
  })
})
