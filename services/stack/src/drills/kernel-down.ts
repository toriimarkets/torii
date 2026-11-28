import type { RemoteClient } from '../api/remote-client.ts'

/**
 * The kernel-down drill.
 *
 * The risk kernel's process is stopped the way its host stops one. While it is gone, an
 * order must be refused with `RISK_KERNEL_UNAVAILABLE`, to open and to close alike: nothing
 * settles without the kernel's signature. Started again, the kernel signs again by itself,
 * after a minute on alert, and nothing has to be reopened.
 *
 * The drill trades with a labelled bot account of the team. No public number counts it.
 */
export interface KernelDownOptions {
  /** A labelled bot account. It takes the faucet's grant if it has not had it. */
  readonly client: RemoteClient
  /** The symbol the bot trades: the currency pair, which is open through the night. */
  readonly symbolId: number
  /** The size of each order, in units of the symbol. */
  readonly size: bigint
  /** Stops the kernel's process, and returns once it is gone. */
  readonly stop: () => Promise<void>
  /** Starts it again. */
  readonly start: () => Promise<void>
  /** Says what happens, a line at a time. */
  readonly say: (line: string) => void
  readonly sleep?: (ms: number) => Promise<void>
}

export interface KernelDownOutcome {
  /** Whether an order was refused for want of the kernel while it was gone. */
  readonly refused: boolean
  /** Whether the desk's status said that the kernel is not running. */
  readonly alarmed: boolean
  /** Whether an order was filled again once the kernel was back, and how long that took. */
  readonly filledAgain: boolean
  readonly secondsUntilFilled: number
}

export async function kernelDownDrill(options: KernelDownOptions): Promise<KernelDownOutcome> {
  const { client, symbolId, size, say } = options
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))
  await client.onboard()
  /** What the bot bought in the drill, to sell back at its end. */
  let bought = 0n
  const buy = async () => {
    const result = await client.order({ symbolId, isBuy: true, size })
    if (result.status === 'filled') {
      bought += result.fills.reduce((sum, fill) => sum + BigInt(fill.size), 0n)
    }
    return result
  }

  say("Drill: the risk kernel's process is stopped.")
  await options.stop()
  // The engine hears the kernel every second, and takes it for gone after three without it.
  let refused = false
  let detail = ''
  for (let attempt = 0; attempt < 15 && !refused; attempt += 1) {
    await sleep(1_000)
    const result = await buy()
    if (result.status === 'rejected') {
      refused = result.reason === 'RISK_KERNEL_UNAVAILABLE'
      detail = `${result.reason}. ${result.detail}`
    } else {
      detail = 'filled'
    }
  }
  say(
    refused
      ? `An order is refused: ${detail}`
      : `An order was NOT refused for want of the kernel. The last answer: ${detail}`,
  )
  // The status follows within a few seconds: the engine takes the kernel for gone after three without it.
  let alarmed = false
  for (let look = 0; look < 20 && !alarmed; look += 1) {
    const { alarms } = await client.desk.status()
    alarmed = alarms.some((alarm) => alarm.startsWith('The risk kernel is not running'))
    if (!alarmed) await sleep(1_000)
  }
  say(
    alarmed
      ? "The desk's status says so, which is what alerts the operator: The risk kernel is not running: nothing settles."
      : "The desk's status does NOT say that the kernel is not running.",
  )

  say("The risk kernel's process is started again.")
  const startedAt = Date.now()
  await options.start()
  let filledAgain = false
  for (let attempt = 0; attempt < 60 && !filledAgain; attempt += 1) {
    await sleep(2_000)
    filledAgain = (await buy()).status === 'filled'
  }
  const secondsUntilFilled = Math.round((Date.now() - startedAt) / 1_000)
  say(
    filledAgain
      ? `An order is filled again ${secondsUntilFilled} s later. The kernel signs by itself, on alert for its first minute, and nothing had to be reopened.`
      : 'No order was filled within two minutes of the start. Read the status of the desk.',
  )

  // The bot sells back what it bought, once the open API shows the position.
  for (let look = 0; look < 30 && bought > 0n; look += 1) {
    const held = BigInt((await client.position(symbolId))?.size ?? '0')
    if (held >= bought) {
      const closed = await client.order({
        symbolId,
        isBuy: false,
        size: bought,
        reduceOnly: true,
        slippageBps: 100n,
      })
      if (closed.status === 'filled') {
        say('The bot sold back what it bought in the drill.')
        bought = 0n
        break
      }
    }
    await sleep(1_000)
  }
  return { refused, alarmed, filledAgain, secondsUntilFilled }
}
