import { memoryLogger, VirtualScheduler } from '@desk/runtime'
import {
  InvalidRequestError,
  limitsAbi,
  NotSentError,
  settlementAbi,
  vaultAbi,
  type DeskCalls,
  type DeskReader,
  type SendRequest,
  type TxSender,
} from '@desk/sdk'
import { encodeFunctionData, toFunctionSelector } from 'viem'
import { describe, expect, it } from 'vitest'
import { Relayer } from '../src/index.ts'

const ALICE = '0x00000000000000000000000000000000000a11ce'
const BOB = '0x0000000000000000000000000000000000000b0b'
const SETTLEMENT = '0x00000000000000000000000000000000005e771e'
const VAULT = '0x00000000000000000000000000000000000fa017'
const LIMITS = '0x000000000000000000000000000000000011a175'

function world() {
  const scheduler = new VirtualScheduler(0)
  const sent: SendRequest[] = []
  const claimed = new Set<string>()
  const relayer = new Relayer({
    scheduler,
    logger: memoryLogger().logger,
    sender: {
      address: '0x00000000000000000000000000000000000000aa',
      send: (request: SendRequest) => {
        sent.push(request)
        return Promise.resolve({
          hash: '0x01',
          label: request.label,
          wait: () => Promise.reject(new Error('unused')),
        })
      },
    } as unknown as TxSender,
    reader: {
      faucetClaimed: (to: string) => Promise.resolve(claimed.has(to)),
    } as unknown as DeskReader,
    calls: {
      faucet: (to: string) => ({ to, data: '0x', label: 'faucet' }),
    } as unknown as DeskCalls,
    relaysTo: [SETTLEMENT, VAULT],
  })
  return { scheduler, sent, claimed, relayer }
}

describe('the relayer', () => {
  it('submits what it is given, unchanged', async () => {
    const { relayer, sent } = world()
    const request: SendRequest = { to: BOB, data: '0xabcd', label: 'settle' }
    await relayer.submit(request)
    expect(sent).toEqual([request])
    expect(relayer.address).toBe('0x00000000000000000000000000000000000000aa')
  })

  it('runs the faucet once per address', async () => {
    const { relayer, sent, claimed, scheduler } = world()
    await relayer.faucet(ALICE)
    expect(sent.map((request) => request.label)).toEqual(['faucet'])
    claimed.add(ALICE)
    await scheduler.advanceBy(60_000)
    await expect(relayer.faucet(ALICE)).rejects.toThrow(InvalidRequestError)
    await expect(relayer.faucet(ALICE)).rejects.toThrow('a moment ago')
    await scheduler.advanceBy(60_000)
    await expect(relayer.faucet(ALICE)).rejects.toThrow('gives once')
    expect(sent).toHaveLength(1)
  })

  it('does not take the same address twice in a row, and takes another at once', async () => {
    const { relayer, sent, scheduler } = world()
    await relayer.faucet(ALICE)
    await expect(
      relayer.faucet(ALICE.toUpperCase().replace('0X', '0x') as typeof ALICE),
    ).rejects.toThrow('a moment ago')
    await relayer.faucet(BOB)
    await scheduler.advanceBy(10_000)
    await relayer.faucet(ALICE)
    expect(sent).toHaveLength(3)
  })

  /**
   * What another service hands over. The relayer's key pays, and the service that asks may be in other
   * hands: from a note of the independent review on what an engine can have the relayer send.
   */
  describe('what another service hands it', () => {
    const release = encodeFunctionData({
      abi: settlementAbi,
      functionName: 'releaseLock',
      args: [ALICE, 1n],
    })
    const withdraw = encodeFunctionData({
      abi: vaultAbi,
      functionName: 'executeWithdraw',
      args: [ALICE],
    })
    // The first four bytes are all that is read of a call here.
    const takeOver = toFunctionSelector(
      settlementAbi.find(
        (item): item is Extract<(typeof settlementAbi)[number], { type: 'function' }> =>
          item.type === 'function' && item.name === 'takeOver',
      ) ?? 'function missing()',
    )

    const selectorOf = (name: string) =>
      toFunctionSelector(
        settlementAbi.find(
          (item): item is Extract<(typeof settlementAbi)[number], { type: 'function' }> =>
            item.type === 'function' && item.name === name,
        ) ?? 'function missing()',
      )
    const settleLocked = selectorOf('settleLocked')
    const closeOnRequest = selectorOf('closeOnRequest')
    const lockCloseOnRequest = selectorOf('lockCloseOnRequest')

    it('sends a call to the settlement contract or the vault, and says itself whom it is sent for', async () => {
      const { relayer, sent } = world()
      // Whatever the caller says of its own request: giving a lock back is the desk's own, a withdrawal is
      // a client's, a takeover is sent first, and the fill of a locked order and a close on request are
      // hedged already, the close on request an answer that waits behind the desk's own. The lock of a close
      // on request waits there too, and has nothing hedged yet.
      await relayer.relay({ to: SETTLEMENT, data: release, label: 'releaseLock', urgent: true })
      await relayer.relay({ to: VAULT, data: withdraw, label: 'executeWithdraw', gas: 400_000n })
      await relayer.relay({ to: SETTLEMENT, data: takeOver, label: 'takeOver', forClient: true })
      await relayer.relay({ to: SETTLEMENT, data: settleLocked, label: 'settleLocked' })
      await relayer.relay({ to: SETTLEMENT, data: closeOnRequest, label: 'closeOnRequest' })
      await relayer.relay({
        to: SETTLEMENT,
        data: lockCloseOnRequest,
        label: 'lockCloseOnRequest',
        hedged: true,
      })
      expect(sent).toEqual([
        { to: SETTLEMENT, data: release, label: 'releaseLock' },
        { to: VAULT, data: withdraw, label: 'executeWithdraw', gas: 400_000n, forClient: true },
        { to: SETTLEMENT, data: takeOver, label: 'takeOver', urgent: true },
        { to: SETTLEMENT, data: settleLocked, label: 'settleLocked', hedged: true },
        {
          to: SETTLEMENT,
          data: closeOnRequest,
          label: 'closeOnRequest',
          hedged: true,
          onRequest: true,
        },
        {
          to: SETTLEMENT,
          data: lockCloseOnRequest,
          label: 'lockCloseOnRequest',
          onRequest: true,
        },
      ])
    })

    it('forces nothing: what a trial refuses is not sent, whoever asks', async () => {
      const { relayer, sent } = world()
      await relayer.relay({ to: SETTLEMENT, data: release, label: 'releaseLock', force: true })
      expect(sent).toEqual([{ to: SETTLEMENT, data: release, label: 'releaseLock' }])
    })

    it('sends to no other address, and nothing that asks for more gas than its calls have', async () => {
      const { relayer, sent } = world()
      const pause = encodeFunctionData({ abi: limitsAbi, functionName: 'pause' })
      await expect(relayer.relay({ to: LIMITS, data: pause, label: 'pause' })).rejects.toThrow(
        NotSentError,
      )
      await expect(relayer.relay({ to: BOB, data: '0x', label: 'a payment' })).rejects.toThrow(
        'the settlement contract and the vault only',
      )
      await expect(
        relayer.relay({ to: SETTLEMENT, data: release, label: 'releaseLock', gas: 16_000_000n }),
      ).rejects.toThrow('more than 6000000 gas')
      expect(sent).toEqual([])
    })
  })
})
