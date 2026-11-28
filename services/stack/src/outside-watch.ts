/**
 * The outside watch: a Worker that runs on a schedule on a host of its own, and asks the desk's open API how it is.
 *
 * The desk tells a person what needs one from inside its own host: reconciliation sends what the status says, and the
 * engine says when reconciliation does not answer. When both are down, or the host is, nothing inside can say so. The
 * outside watch asks the open API for its status every five minutes from somewhere else, and sends to the same chat
 * when it gets no answer twice, half a minute apart, or when the status says twice, half a minute apart, that a
 * service is not running. What it said is kept in a store of its own: a message comes when something is new and when it
 * is over, and again every three hours while it stands. It holds no key of the desk and reads nothing but the open API.
 *
 * The module imports nothing, so that the host's tool bundles it alone (`deploy/watch/wrangler.example.jsonc`). The
 * alert's address is a secret: no line it writes and no error it throws carries any part of it.
 */

/** A store of text by key, as the host's key-value store has it. */
export interface WatchStore {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

/** What the host hands the watch: two settings and its store. */
export interface WatchEnv {
  /** The open API, as `https://<prefix>-engine.fly.dev`. */
  readonly DESK_API_URL: string
  /** Where the alert goes: the same address as the desk's `ALERT_WEBHOOK_URL`. A secret. */
  readonly ALERT_WEBHOOK_URL: string
  readonly WATCH: WatchStore
}

/** What the watch does to the world, handed in so that a test can play it. */
export interface WatchWorld {
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
  /** A line about what the watch did. Never anything of the alert's address. */
  readonly log: (line: string) => void
}

/** The services the status names, and how a message names each. */
const SERVICES = [
  ['engine', 'the engine'],
  ['riskKernel', 'the risk kernel'],
  ['relayer', 'the relayer'],
  ['reconciliation', 'reconciliation'],
] as const
/** How long the watch waits before it looks a second time. */
const AGAIN_AFTER_MS = 30_000
/** How long the open API has to answer. */
const ANSWER_WITHIN_MS = 10_000
/** How long something may stand before it is said again. */
const REMIND_AFTER_MS = 3 * 3_600_000
/** The host of the one chat service whose bots are sent a chat's id and a text. */
const BOT_HOST = 'api.telegram.org'
/** The most characters that service takes in one message. */
const BOT_MOST_CHARACTERS = 4_096
/** The keys of the watch's store. */
const STANDING = 'standing'
const BEGAN = 'began'
const TITLE = 'title'

export const BEGAN_TEXT =
  'The outside watch began. Every five minutes it asks the open API from outside its host, and says here when it gets no answer twice, half a minute apart, or when the status says twice that a service is not running.'
export const NOT_ANSWERING =
  'Seen from outside its host, the open API does not answer, twice half a minute apart: the engine, or the host, may be down, and the alerts of the desk itself with it.'
export const notRunning = (service: string): string =>
  `Seen from outside its host, the status says twice, half a minute apart, that ${service} is not running.`
export const NOTHING_NOW = 'Nothing that the outside watch sees needs a person now.'

/** What one look at the open API found: no answer, or the services it says are not running. */
type Look =
  { readonly answered: false } | { readonly answered: true; readonly down: readonly string[] }

/** What stands, by its key: the text, and when it was last said. */
type Standing = Record<string, { readonly text: string; readonly saidAtMs: number }>

const withoutSlash = (url: string): string => url.replace(/\/+$/, '')

async function look(env: WatchEnv, world: WatchWorld): Promise<Look> {
  try {
    const response = await world.fetch(`${withoutSlash(env.DESK_API_URL)}/v1/status`, {
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    })
    if (!response.ok) return { answered: false }
    const status = (await response.json()) as { services?: Record<string, unknown> }
    const services = status.services ?? {}
    return {
      answered: true,
      down: SERVICES.filter(([key]) => services[key] === false).map(([, name]) => name),
    }
  } catch {
    return { answered: false }
  }
}

/** What stands now, by its key, from two looks half a minute apart. */
function alarmsOf(first: Look, second: Look): Map<string, string> {
  const alarms = new Map<string, string>()
  if (!first.answered && !second.answered) alarms.set('open-api', NOT_ANSWERING)
  if (first.answered && second.answered) {
    for (const service of first.down) {
      if (second.down.includes(service)) alarms.set(`service:${service}`, notRunning(service))
    }
  }
  return alarms
}

/**
 * Sends one message to the alert's address: to a bot of the chat service the chat from the address's query and the
 * text, at the address without its query; to any other the text as JSON. What it throws names the status and nothing of
 * the address.
 */
async function send(url: string, text: string, world: WatchWorld): Promise<void> {
  let address: URL
  try {
    address = new URL(url)
  } catch {
    throw new Error("the alert's address is not a web address")
  }
  const bot = address.host === BOT_HOST
  const chat = address.searchParams.get('chat_id')
  if (bot && !chat) throw new Error("the alert's address names no chat")
  let response: Response
  try {
    response = await world.fetch(bot ? `${address.origin}${address.pathname}` : url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        bot ? { chat_id: chat, text: text.slice(0, BOT_MOST_CHARACTERS) } : { text },
      ),
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    })
  } catch {
    throw new Error("the alert's address could not be reached")
  }
  if (!response.ok) throw new Error(`the alert's address answered ${response.status}`)
}

/** The desk's name for the first line of a message, as the open API says it, kept once it was read. */
async function titleOf(env: WatchEnv, world: WatchWorld): Promise<string> {
  const kept = await env.WATCH.get(TITLE)
  if (kept) return kept
  try {
    const response = await world.fetch(`${withoutSlash(env.DESK_API_URL)}/v1/config`, {
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    })
    const name = response.ok
      ? ((await response.json()) as { appName?: unknown }).appName
      : undefined
    if (typeof name === 'string' && name !== '') {
      await env.WATCH.put(TITLE, `${name}, from outside its host`)
      return `${name}, from outside its host`
    }
  } catch {
    // The desk's name is not to be had while the open API does not answer: the message goes out without it.
  }
  return 'The desk, from outside its host'
}

/** One run of the watch: two looks if the first finds anything wrong, and a message if what stands has changed. */
export async function watchOnce(env: WatchEnv, world: WatchWorld): Promise<void> {
  const first = await look(env, world)
  const calm = first.answered && first.down.length === 0
  let second = first
  if (!calm) {
    await world.sleep(AGAIN_AFTER_MS)
    second = await look(env, world)
  }
  const alarms = alarmsOf(first, second)
  const now = world.now()
  const standing = JSON.parse((await env.WATCH.get(STANDING)) ?? '{}') as Standing
  const began = (await env.WATCH.get(BEGAN)) !== null
  const fresh = [...alarms].filter(([key]) => standing[key] === undefined)
  const over = Object.entries(standing).filter(([key]) => !alarms.has(key))
  const due = [...alarms].filter(([key]) => {
    const kept = standing[key]
    return kept !== undefined && now - kept.saidAtMs >= REMIND_AFTER_MS
  })
  const changed = fresh.length > 0 || over.length > 0
  const still = changed ? [...alarms].filter(([key]) => standing[key] !== undefined) : due
  const lines: string[] = []
  if (!began) lines.push(BEGAN_TEXT)
  lines.push(...fresh.map(([, text]) => `NEW: ${text}`))
  lines.push(...over.map(([, one]) => `OVER: ${one.text}`))
  lines.push(...still.map(([, text]) => `STILL: ${text}`))
  if (changed && alarms.size === 0) lines.push(NOTHING_NOW)
  if (lines.length === 0) {
    world.log(
      first.answered
        ? 'the outside watch looked: the open API answered'
        : 'the outside watch looked again',
    )
    return
  }
  try {
    await send(env.ALERT_WEBHOOK_URL, [await titleOf(env, world), ...lines].join('\n'), world)
  } catch (error) {
    // Not said is not taken as said: the next run finds the same change, and says it then.
    world.log(
      `the outside watch could not send its message: ${error instanceof Error ? error.message : 'no reason'}`,
    )
    return
  }
  const said = (key: string): number =>
    fresh.some(([one]) => one === key) || still.some(([one]) => one === key)
      ? now
      : (standing[key]?.saidAtMs ?? now)
  const after: Standing = Object.fromEntries(
    [...alarms].map(([key, text]) => [key, { text, saidAtMs: said(key) }]),
  )
  await env.WATCH.put(STANDING, JSON.stringify(after))
  if (!began) await env.WATCH.put(BEGAN, String(now))
  world.log('the outside watch sent its message')
}

/** The Worker: the host calls `scheduled` at each time of its schedule. */
export default {
  async scheduled(_controller: unknown, env: WatchEnv): Promise<void> {
    await watchOnce(env, {
      fetch: (input, init) => fetch(input, init),
      sleep: (ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms)
        }),
      now: () => Date.now(),
      log: (line) => {
        console.log(line)
      },
    })
  },
}
