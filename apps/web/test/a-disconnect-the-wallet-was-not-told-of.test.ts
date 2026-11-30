// A disconnect the wallet was not told of.
//
// When the visitor disconnects, the connector takes its flag down and has WalletConnect's provider end the session.
// The provider's own rule, in 2.26.0: it has its client tell the wallet first, and forgets the session only after that.
// The client refuses before anything else where the browser is not online, and where the message to the wallet is not
// published. The session then stands at the wallet, which was never told. So the connector forgets it in this browser
// all the same, and the page says that the wallet app still holds it; and a tap takes up only a session that the
// page's storage says stood, and ends any other first.
//
// This file asks what a later tap on WalletConnect does after such a disconnect: on the same page, and after a reload.
// A session the visitor disconnected is not taken up again: a tap asks the wallet for a new session, which shows a
// code and takes an approval, or says that the old one could not be ended. The last case is the control: a disconnect
// that the wallet was told of.
//
// From a finding of the independent review (F-94), whose test this is.

import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { createConfig, createStorage, http } from 'wagmi'
import { connect, disconnect, getConnection, reconnect } from 'wagmi/actions'
import {
  walletConnect,
  WALLETCONNECT_METHODS,
  type RelayProvider,
} from '../src/wallet/walletconnect.ts'

const ALICE = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const SESSION = {
  namespaces: {
    eip155: {
      accounts: [`eip155:${String(baseSepolia.id)}:${ALICE}`],
      methods: WALLETCONNECT_METHODS,
    },
  },
}

/** The page's own storage, which a reload keeps. */
function memory() {
  const kept = new Map<string, string>()
  return {
    kept,
    storage: createStorage({
      storage: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => {
          kept.set(key, value)
        },
        removeItem: (key: string) => {
          kept.delete(key)
        },
      },
    }),
  }
}

/** What outlives a page: whether the browser is online, and the session that stands at the wallet and in the provider's storage. */
interface World {
  online: boolean
  session: RelayProvider['session']
}

/** One load of the page: a wallet configuration of its own, and a provider that starts with what its storage holds. */
function page(kept: ReturnType<typeof memory>, world: World) {
  const seen = { loads: 0, asked: 0, ended: 0 }
  const make = (): RelayProvider => {
    const provider: RelayProvider & { session?: RelayProvider['session'] } = {
      session: world.session,
      // A new session: the wallet is shown a code and approves.
      connect: () => {
        seen.asked += 1
        world.session = SESSION
        provider.session = SESSION
        return Promise.resolve(SESSION)
      },
      // The provider's rule: the wallet is told first, and the session is forgotten only after that.
      disconnect: () => {
        if (!world.online) {
          return Promise.reject(
            new Error(
              'No internet connection detected. Please restart your network and try again.',
            ),
          )
        }
        seen.ended += 1
        world.session = undefined
        provider.session = undefined
        return Promise.resolve()
      },
      request: ({ method }) =>
        method === 'eth_chainId' ? Promise.resolve(baseSepolia.id) : Promise.resolve(null),
      on: () => undefined,
      removeListener: () => undefined,
    }
    return provider
  }
  const config = createConfig({
    chains: [baseSepolia],
    connectors: [
      walletConnect({
        projectId: 'a made-up project',
        metadata: {
          name: 'The desk',
          description: 'A test',
          url: 'https://example.test',
          icons: [],
        },
        onUri: () => undefined,
        load: () => {
          seen.loads += 1
          return Promise.resolve(make())
        },
      }),
    ],
    storage: kept.storage,
    transports: { [baseSepolia.id]: http() },
  })
  return { config, seen }
}

type Page = ReturnType<typeof page>

/** A tap on WalletConnect: what the page is connected as, or the word it is refused with. */
async function tap(at: Page): Promise<string> {
  const connector = at.config.connectors[0]
  try {
    const answer = await connect(at.config, { connector })
    return `connected as ${answer.accounts.join(', ')}`
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** A visitor connects through WalletConnect, and disconnects while the browser is as `online` says. */
async function connectedThenDisconnected(online: boolean) {
  const kept = memory()
  const world: World = { online: true, session: undefined }
  const first = page(kept, world)
  expect(await tap(first)).toMatch(/^connected as /)
  expect(first.seen.asked).toBe(1)
  world.online = online
  await disconnect(first.config)
  world.online = true
  const flag = [...kept.kept.keys()].some((key) => key.includes('walletConnect.standing'))
  return { kept, world, first, says: getConnection(first.config).status, flag }
}

describe('a disconnect the wallet was not told of', () => {
  it('is not picked up again by a tap on the same page', async () => {
    const { world, first, says } = await connectedThenDisconnected(false)
    const stands = world.session !== undefined
    const answer = await tap(first)
    const silently = answer.startsWith('connected as ') && first.seen.asked === 1
    expect(says).toBe('disconnected')
    expect(stands).toBe(true)
    expect(silently, 'the session the visitor disconnected was picked up again, with no code').toBe(
      false,
    )
  })

  it('is not picked up again by a tap after a reload', async () => {
    const { kept, world } = await connectedThenDisconnected(false)
    const second = page(kept, world)
    // As the page does at load.
    await reconnect(second.config)
    const atLoad = { loads: second.seen.loads }
    const answer = await tap(second)
    const silently = answer.startsWith('connected as ') && second.seen.asked === 0
    expect(atLoad.loads).toBe(0)
    expect(silently, 'the session the visitor disconnected was picked up again, with no code').toBe(
      false,
    )
  })

  it('the control: after a disconnect the wallet was told of, a tap asks the wallet anew', async () => {
    const { world, first, says, flag } = await connectedThenDisconnected(true)
    expect(says).toBe('disconnected')
    expect(flag).toBe(false)
    expect(world.session).toBeUndefined()
    expect(await tap(first)).toMatch(/^connected as /)
    expect(first.seen.asked).toBe(2)
  })
})
