import { fitForLog, type Logger, type Scheduler, type Slot } from '@desk/runtime'

/**
 * Tells a person when something at the desk needs one.
 *
 * Automation closes and never reopens, so whatever it closes waits for a person, and that
 * person must hear of it. This watch reads what needs a person every ten seconds and sends a
 * message when the list changes: what is new, and what is over. While something stays as it
 * is, it says so again every three hours and not more often, unless the alarm is one that
 * must not be left standing: that one is said again as often as it asks for. A watch with a
 * daily hour also says once a day what stands, or that nothing does, so that silence on a calm
 * day cannot be taken for a watch that has stopped. Every message it sends is a line in its log.
 */
export interface AlertWatchOptions {
  /** What needs a person right now, one sentence each. Rejects if that cannot be told. */
  readonly read: () => Promise<readonly string[]>
  /**
   * Sends a message to the person. A text it hands back is the number the service gave the message: anything else is
   * taken for none.
   */
  readonly send: (text: string) => Promise<unknown>
  /** What to say when `read` has failed this many times in a row. */
  readonly unreadable: string
  readonly scheduler: Scheduler
  readonly logger: Logger
  /** How often to look. Default: every ten seconds. */
  readonly everyMs?: number
  /** How many failed looks in a row count as "it does not answer". Default: two. */
  readonly failuresBeforeAlert?: number
  /**
   * How long an alarm may stand before it is said again: one time for all of them, or what
   * this answers for each. Default: three hours.
   */
  readonly remindEveryMs?: number | ((alarm: string) => number)
  /** What every message begins with, such as the name of the desk. */
  readonly title?: string
  /**
   * Where the watch keeps what stands and when it last said so. With it a watch that starts again says
   * nothing a second time: without it everything that stands is new to a process that has just begun.
   */
  readonly kept?: Slot<AlertsKept>
  /** The most characters one message may have. A longer one goes out in several. Default: 1,800. */
  readonly mostCharacters?: number
  /**
   * What a message ends with when it was cut and the list goes on in the next one. Default: nothing.
   * The room for it is kept in every message.
   */
  readonly goesOn?: string
  /**
   * Once a day, at `atMs` after midnight UTC, the watch says what stands, or that nothing does, and ends the message
   * with `says`: a day without that message then means that the watch, or the way to the person, is down. A watch
   * that never said it begins with the next day's. `kept` holds the day it was last said, so that a watch that starts
   * again says it once that day all the same.
   */
  readonly daily?: { readonly atMs: number; readonly says: string; readonly kept?: Slot<number> }
}

/** What stands, by its key: the text, and when the person was last told of it. */
export type AlertsKept = readonly (readonly [key: string, text: string, saidAtMs: number])[]

const DAY_MS = 86_400_000

/**
 * Two alarms are the same one if they differ in figures only: "the escape hatch opens in
 * 37 min" a minute later is no news, and neither is a balance that has moved. A figure is a number
 * that stands by itself. A number that is part of a name is not one: `LP-01` and `LP-02` are two
 * providers, and each gets a message of its own.
 */
export const keyOf = (alarm: string): string => alarm.replace(/(?<![\w-])\d[\d,.]*(?![\w-])/g, '#')

/** A chat channel takes messages of up to 2,000 characters. */
const MOST_CHARACTERS = 1_800

/**
 * A message as one or several, each no longer than `most`, cut between lines. A single line that is
 * longer is cut. With `goesOn`, every message but the last ends with those words, on a line of their own.
 */
export function inMessages(
  title: string,
  lines: readonly string[],
  most: number,
  goesOn = '',
): string[] {
  const head = title === '' ? '' : `${title}\n`
  const tail = goesOn === '' ? '' : `\n${goesOn}`
  const room = Math.max(1, most - head.length - tail.length)
  const messages: string[] = []
  let current = ''
  const close = (): void => {
    if (current !== '') messages.push(`${head}${current}`)
    current = ''
  }
  for (const line of lines) {
    for (let from = 0; from < Math.max(1, line.length); from += room) {
      const piece = line.slice(from, from + room)
      if (current !== '' && current.length + 1 + piece.length > room) close()
      current = current === '' ? piece : `${current}\n${piece}`
    }
  }
  close()
  return messages.map((message, index) =>
    index < messages.length - 1 ? `${message}${tail}` : message,
  )
}

export class AlertWatch {
  readonly #o: AlertWatchOptions
  /** What stands, by its key, with when the person was last told of it. */
  #standing = new Map<string, { readonly text: string; readonly saidAtMs: number }>()
  #failures = 0
  #running = false
  #busy = false
  /** The moment of the last daily message that was said. Undefined until the first look. */
  #dailySaidAtMs: number | undefined

  constructor(options: AlertWatchOptions) {
    this.#o = options
    for (const [key, text, saidAtMs] of options.kept?.read() ?? []) {
      this.#standing.set(key, { text, saidAtMs })
    }
    this.#dailySaidAtMs = options.daily?.kept?.read()
  }

  /** The moment of the daily message at or before `now`, or undefined for a watch without one. */
  #dailyMoment(now: number): number | undefined {
    const daily = this.#o.daily
    if (daily === undefined) return undefined
    return now - ((((now - daily.atMs) % DAY_MS) + DAY_MS) % DAY_MS)
  }

  start(): () => void {
    this.#running = true
    this.#tick()
    return () => {
      this.#running = false
    }
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, this.#o.everyMs ?? 10_000)
    if (this.#busy) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        await this.look()
      } finally {
        this.#busy = false
      }
    })
  }

  /** Looks once, and sends a message if something is new, is over, or has stood for long. */
  async look(): Promise<void> {
    const { scheduler, logger } = this.#o
    const most = this.#o.failuresBeforeAlert ?? 2
    let alarms: readonly string[]
    try {
      alarms = await this.#o.read()
      this.#failures = 0
    } catch (error) {
      this.#failures += 1
      if (this.#failures < most) return
      // What could not be read still stands, for all anybody knows. The silence itself is the news.
      alarms = [...[...this.#standing.values()].map((one) => one.text), this.#o.unreadable].filter(
        (alarm, index, all) => all.indexOf(alarm) === index,
      )
      if (this.#failures === most) {
        logger.error('what needs a person could not be read', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const now = scheduler.now()
    const remind = this.#o.remindEveryMs ?? 3 * 3_600_000
    const remindAfter = (alarm: string): number =>
      typeof remind === 'function' ? remind(alarm) : remind
    const seen = new Map(alarms.map((alarm) => [keyOf(alarm), alarm]))
    const fresh = [...seen].filter(([key]) => !this.#standing.has(key)).map(([, alarm]) => alarm)
    const over = [...this.#standing].filter(([key]) => !seen.has(key)).map(([, one]) => one.text)
    const due = [...seen]
      .filter(([key, alarm]) => {
        const kept = this.#standing.get(key)
        return kept !== undefined && now - kept.saidAtMs >= remindAfter(alarm)
      })
      .map(([, alarm]) => alarm)
    const changed = fresh.length > 0 || over.length > 0
    // The daily message is due once its moment of the day has passed since it was last said. A watch that never said
    // it begins with the next day's, whenever it starts.
    const moment = this.#dailyMoment(now)
    if (moment !== undefined && this.#dailySaidAtMs === undefined) this.#dailySaidAtMs = moment
    const daily = moment !== undefined && (this.#dailySaidAtMs ?? moment) < moment
    // After a change the message says everything that stands, and so does the daily one. A reminder says what is due
    // again.
    const still =
      changed || daily ? [...seen.values()].filter((alarm) => !fresh.includes(alarm)) : due
    const said = changed || daily || due.length > 0
    const after = new Map(
      [...seen].map(([key, alarm]) => [
        key,
        {
          text: alarm,
          saidAtMs:
            said && (fresh.includes(alarm) || still.includes(alarm))
              ? now
              : (this.#standing.get(key)?.saidAtMs ?? now),
        },
      ]),
    )
    if (!said) {
      this.#take(after)
      return
    }
    const lines: string[] = []
    if (fresh.length > 0) lines.push(...fresh.map((alarm) => `NEW: ${alarm}`))
    if (over.length > 0) lines.push(...over.map((alarm) => `OVER: ${alarm}`))
    if (still.length > 0) lines.push(...still.map((alarm) => `STILL: ${alarm}`))
    if (seen.size === 0) lines.push('Nothing needs a person now.')
    if (daily) lines.push(`DAILY: ${this.#o.daily?.says ?? ''}`)
    try {
      // With every symbol closed the list is longer than a chat channel takes in one message.
      const most = this.#o.mostCharacters ?? MOST_CHARACTERS
      const title = this.#o.title ?? ''
      const messages = inMessages(title, lines, most, this.#o.goesOn)
      for (const [index, message] of messages.entries()) {
        const number = await this.#o.send(message)
        // Each message that went out is a line in the log: the number the service gave it, if it named one, and the
        // message's first line. A message that seems lost can be looked for by them. The address is in none of it.
        logger.info('an alert was sent', {
          ...(typeof number === 'string' ? { number } : {}),
          first: message.split('\n')[title === '' ? 0 : 1] ?? '',
          ...(messages.length > 1 ? { part: `${index + 1} of ${messages.length}` } : {}),
        })
      }
    } catch (error) {
      // What could not be said was not said: the next look finds it new, or over, or due, as this one
      // did, and says it then. In the log meanwhile, where the next person looks.
      logger.error('an alert could not be sent', {
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    this.#take(after)
    if (daily) {
      this.#dailySaidAtMs = moment
      this.#o.daily?.kept?.write(moment)
    }
  }

  /** Takes what stands now and when it was last said, and writes it down if the watch keeps it. */
  #take(standing: Map<string, { readonly text: string; readonly saidAtMs: number }>): void {
    const changed =
      standing.size !== this.#standing.size ||
      [...standing].some(([key, one]) => this.#standing.get(key)?.saidAtMs !== one.saidAtMs)
    this.#standing = standing
    if (changed) {
      this.#o.kept?.write([...standing].map(([key, one]) => [key, one.text, one.saidAtMs] as const))
    }
  }
}

/** The host of the one chat service whose bots are sent a message as a chat's id and a text. */
const BOT_HOST = 'api.telegram.org'
/** The most characters that service takes in one message. It refuses a longer one whole. */
export const BOT_MOST_CHARACTERS = 4_096
/** What a message to it ends with when it was cut and the list goes on in the next one. */
const GOES_ON = `Cut here: one message takes ${BOT_MOST_CHARACTERS.toLocaleString('en-US')} characters. The list goes on in the next message.`
/** And when it was cut and nothing follows: a single text that is longer than one message. */
const CUT = `Cut here: one message takes ${BOT_MOST_CHARACTERS.toLocaleString('en-US')} characters.`

/** Where alerts are sent: how to send one there, and how long one message may be. */
export interface Webhook {
  /**
   * Sends one message, and hands back the number the service gave it where its answer names one: the chat service's
   * bots do. An error it throws says why in words that carry nothing of the address.
   */
  readonly send: (text: string) => Promise<string | undefined>
  /** The most characters one message may have there. */
  readonly mostCharacters: number
  /** What a message ends with there when it was cut and the list goes on in the next one. */
  readonly goesOn?: string
}

export interface WebhookOptions {
  /** What sends the request. A test hands in one that reaches a server of its own. */
  readonly fetch?: typeof fetch
}

/**
 * A text with nothing of an address left in it: the address itself, its path and each long part of the
 * path, its query and each value in the query. Whatever else looks like a web address is cut down to
 * its host, as every log line is.
 *
 * The address of a webhook is a secret, and so is each part of it: a bot's token is one part of a path.
 * An error is made of what a server said and of what the runtime said, and either may repeat what it
 * was sent. So every error of a sender goes through here before anybody sees it.
 */
function withoutTheAddress(text: string, address: URL): string {
  const parts = new Set<string>([address.href, `${address.origin}${address.pathname}`])
  if (address.pathname.length > 1) parts.add(address.pathname)
  for (const part of address.pathname.split('/')) {
    // A bot's token follows the word `bot` in one part of the path, and has a colon in the middle.
    for (const piece of [part, part.replace(/^bot/, ''), ...part.split(':')]) {
      if (piece.length >= 6) parts.add(piece)
    }
  }
  if (address.search.length > 1) parts.add(address.search).add(address.search.slice(1))
  for (const value of address.searchParams.values()) if (value.length >= 4) parts.add(value)
  let clean = text
  for (const part of [...parts].sort((a, b) => b.length - a.length)) {
    if (part.length >= 4) clean = clean.split(part).join('[...]')
  }
  return fitForLog(clean)
}

/**
 * Why a request did not come back, from what the runtime says of it: its kind, and never its words,
 * which name the address it could not reach.
 */
function whyNoAnswer(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') {
    return "the alert's address did not answer within ten seconds"
  }
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code
  return typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code)
    ? `the alert's address could not be reached (${code})`
    : "the alert's address could not be reached"
}

/**
 * A text of at most `most` characters: one that is longer is cut at the end of a line, and says so
 * in a line of its own. A text without a line break in reach is cut where it must be.
 */
export function cutToFit(text: string, most: number, note: string): string {
  if (text.length <= most) return text
  const room = Math.max(0, most - note.length - 1)
  const upTo = text.lastIndexOf('\n', room)
  const kept = upTo > 0 ? text.slice(0, upTo) : text.slice(0, room)
  return `${kept}\n${note}`.slice(0, most)
}

/**
 * Where alerts are sent, from its address: the incoming webhook of a chat application, a bot of a
 * chat service, or a topic of a push service. The address is a secret, because whoever has it can
 * post there. It is never logged, and no error that comes out of here carries any part of it.
 *
 * The body is what the service at that address reads: `{"text":…}`, or `{"content":…}` for
 * the one chat application that names it so, or the plain text for a push topic. A bot of the chat
 * service at `api.telegram.org` is sent `{"chat_id":…,"text":…}`: the chat's id is the `chat_id` in
 * the address's query, and the request goes to the address without its query. That service takes
 * 4,096 characters in one message and refuses a longer one whole: a list that is longer goes out as
 * several messages, each cut at a line and saying so, and a single text that is longer is cut at a
 * line and says so.
 *
 * @throws {Error} if the address is none, or is a bot's without a chat. The error names no part of it.
 */
export function webhook(url: string, options: WebhookOptions = {}): Webhook {
  let address: URL
  try {
    address = new URL(url)
  } catch {
    throw new Error("the alert's address is not a web address")
  }
  const send = options.fetch ?? fetch
  // What the runtime says of a request that did not come back names the address it could not reach. It
  // stays behind: only its kind is said.
  const post = (to: string, type: string, body: string): Promise<Response> =>
    send(to, {
      method: 'POST',
      headers: { 'content-type': type },
      body,
      signal: AbortSignal.timeout(10_000),
    }).catch((error: unknown) => Promise.reject(new Error(whyNoAnswer(error))))
  const { host } = address
  if (host === BOT_HOST) {
    const chat = address.searchParams.get('chat_id')
    if (chat === null || chat === '') {
      throw new Error("the alert's address names no chat: its query must carry chat_id")
    }
    const to = `${address.origin}${address.pathname}`
    return {
      mostCharacters: BOT_MOST_CHARACTERS,
      goesOn: GOES_ON,
      send: async (text) => {
        const response = await post(
          to,
          'application/json',
          JSON.stringify({ chat_id: chat, text: cutToFit(text, BOT_MOST_CHARACTERS, CUT) }),
        )
        // The service says why in its answer, with a status of its own or inside an answer of 200.
        let said: { ok?: unknown; description?: unknown; result?: unknown } = {}
        try {
          said = (await response.json()) as typeof said
        } catch {
          // No answer that can be read: the status is all there is.
        }
        if (response.ok && said.ok !== false) {
          // The number of the message in the chat, for the log: it tells which message to look for.
          const number =
            typeof said.result === 'object' && said.result !== null
              ? (said.result as { message_id?: unknown }).message_id
              : undefined
          return typeof number === 'number' && Number.isSafeInteger(number)
            ? String(number)
            : undefined
        }
        const why =
          typeof said.description === 'string' && said.description !== ''
            ? `: ${withoutTheAddress(said.description, address).replace(/\s+/g, ' ').slice(0, 200)}`
            : ''
        throw new Error(`the chat service answered ${response.status}${why}`)
      },
    }
  }
  const chat = host.endsWith('discord.com') || host.endsWith('discordapp.com')
  const plain = host.startsWith('ntfy.') || host.endsWith('.ntfy.sh') || host === 'ntfy.sh'
  return {
    mostCharacters: MOST_CHARACTERS,
    send: async (text) => {
      const response = await post(
        url,
        plain ? 'text/plain; charset=utf-8' : 'application/json',
        plain ? text : JSON.stringify(chat ? { content: text } : { text }),
      )
      if (!response.ok) throw new Error(`the webhook answered ${response.status}`)
      return undefined
    },
  }
}

/** How to send a message to a webhook. See `webhook`, which also says how long a message may be there. */
export function webhookSender(url: string): (text: string) => Promise<string | undefined> {
  return webhook(url).send
}

/**
 * Sends one test alert to an address, and says what came of it in one line: `sent`, or `not sent`
 * with the reason. The line carries nothing of the address, whatever went wrong.
 */
export async function sendTestAlert(
  url: string,
  title: string,
  options: WebhookOptions = {},
): Promise<string> {
  try {
    await webhook(url, options).send(
      `${title}\nTEST: the operator's command sent this to see that an alert arrives. Nothing needs a person.`,
    )
    return 'sent'
  } catch (error) {
    // A sender's own errors carry nothing of the address. Whatever else was thrown is not trusted to.
    const why = error instanceof Error ? error.message : 'something went wrong'
    let clean = fitForLog(why)
    try {
      clean = withoutTheAddress(why, new URL(url))
    } catch {
      // Not a web address at all: no part of it can be told from the words around it.
      if (url.length >= 4) clean = clean.split(url).join('[...]')
    }
    return `not sent: ${clean}`
  }
}
