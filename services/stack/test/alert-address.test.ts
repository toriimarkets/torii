import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_NAME, INSTRUMENTS } from '@desk/params'
import { memoryLogger, VirtualScheduler } from '@desk/runtime'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AlertWatch,
  BOT_MOST_CHARACTERS,
  cutToFit,
  sendTestAlert,
  webhook,
  type WebhookOptions,
} from '../src/alerts.ts'
import { alertsOf } from '../src/process/config.ts'
import { withoutAlarm } from '../src/status.ts'

/**
 * A bot's token and a chat, made up, as the address of a chat service's bot carries them: the bot's id, a colon and its
 * secret. The token is put together when the test runs. Written out whole, a made-up token has the very shape of a
 * real one, and a scanner of secrets takes it for one that leaked.
 */
const BOT_ID = '987654321'
const SECRET_HALF = 'AAFakeTokenOfABotThatIsNotReal_Q7x'
const TOKEN = [BOT_ID, SECRET_HALF].join(':')
const CHAT = '-1009876543210'
const BOT_HOST = 'https://api.telegram.org'
const BOT_URL = `${BOT_HOST}/bot${TOKEN}/sendMessage?chat_id=${CHAT}`
const CUT_AND_GOES_ON = `Cut here: one message takes 4,096 characters. The list goes on in the next message.`

/** No part of the bot's address in a text: not the whole, not the token, not either half of it, not the chat. */
function carriesNothingOf(text: string): void {
  for (const part of [BOT_URL, TOKEN, BOT_ID, SECRET_HALF, CHAT, `bot${TOKEN}`, 'chat_id=']) {
    expect(text.includes(part), `${part} in: ${text}`).toBe(false)
  }
}

/** The address a request was made to, whatever form it was handed in. */
const urlOf = (input: string | URL | Request): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url

interface Received {
  readonly method: string
  readonly url: string
  readonly type: string
  readonly body: string
}

/**
 * A server that answers as the chat service's bot API answers: `{"ok":true,…}`, or a status of its
 * own with `{"ok":false,"description":…}`. What it is asked is written down.
 */
function fakeChatService(): {
  readonly received: Received[]
  answer: { status: number; body: string }
  readonly start: () => Promise<string>
  readonly stop: () => Promise<void>
} {
  let server: Server | undefined
  const fake = {
    received: [] as Received[],
    answer: { status: 200, body: '{"ok":true,"result":{"message_id":1}}' },
    start: () =>
      new Promise<string>((resolve) => {
        server = createServer((request, response) => {
          const chunks: Buffer[] = []
          request.on('data', (chunk: Buffer) => chunks.push(chunk))
          request.on('end', () => {
            fake.received.push({
              method: request.method ?? '',
              url: request.url ?? '',
              type: request.headers['content-type'] ?? '',
              body: Buffer.concat(chunks).toString('utf8'),
            })
            response.writeHead(fake.answer.status, { 'content-type': 'application/json' })
            response.end(fake.answer.body)
          })
        })
        server.listen(0, '127.0.0.1', () => {
          resolve(`http://127.0.0.1:${(server?.address() as AddressInfo).port}`)
        })
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        if (!server) {
          resolve()
          return
        }
        server.close(() => {
          resolve()
        })
      }),
  }
  return fake
}

/**
 * What a sender is handed so that the address of the real service reaches the fake one: everything
 * else, the form of the body above all, is decided by the address the desk was told.
 */
function reaching(base: string): WebhookOptions {
  return {
    fetch: (input: string | URL | Request, init?: RequestInit) =>
      fetch(urlOf(input).replace(BOT_HOST, base), init),
  }
}

/** A watch that sends what stands to the address, through `options`, and the log it writes to. */
function watchSending(url: string, options: WebhookOptions) {
  const scheduler = new VirtualScheduler(1_000_000)
  const log = memoryLogger()
  const state = { alarms: [] as string[] }
  const alerts = webhook(url, options)
  const watch = new AlertWatch({
    read: () => Promise.resolve(state.alarms),
    // Virtual time waits for the answer of the server here, as it waits for a node's.
    send: (text) => scheduler.track(alerts.send(text)),
    mostCharacters: alerts.mostCharacters,
    ...(alerts.goesOn === undefined ? {} : { goesOn: alerts.goesOn }),
    unreadable: 'The open API does not answer.',
    scheduler,
    logger: log.logger,
    title: APP_NAME,
  })
  return { scheduler, log, state, watch }
}

/**
 * The address of the alert can be a bot of a chat service. Its token is in the path and the chat in
 * the query, and the service wants a JSON body with both the chat and the text, at the address
 * without its query. It takes 4,096 characters in one message and refuses a longer one whole.
 */
describe("the alert, sent to a chat service's bot", () => {
  const fake = fakeChatService()
  let base = ''

  beforeAll(async () => {
    base = await fake.start()
  })

  afterAll(async () => {
    await fake.stop()
  })

  beforeEach(() => {
    fake.received.length = 0
    fake.answer = { status: 200, body: '{"ok":true,"result":{"message_id":1}}' }
  })

  it('goes as JSON with the chat from the query and the text, to the address without its query', async () => {
    await webhook(BOT_URL, reaching(base)).send(`${APP_NAME}\nNEW: The relayer is not running.`)
    expect(fake.received).toHaveLength(1)
    const [request] = fake.received
    expect(request?.method).toBe('POST')
    expect(request?.url).toBe(`/bot${TOKEN}/sendMessage`)
    expect(request?.type).toBe('application/json')
    expect(JSON.parse(request?.body ?? '')).toEqual({
      chat_id: CHAT,
      text: `${APP_NAME}\nNEW: The relayer is not running.`,
    })
  })

  it('hands back the number the service gave the message, for the log', async () => {
    fake.answer = { status: 200, body: '{"ok":true,"result":{"message_id":7123}}' }
    expect(await webhook(BOT_URL, reaching(base)).send('text')).toBe('7123')
    // An answer that names no number went all the same: there is just nothing to hand back.
    fake.answer = { status: 200, body: '{"ok":true,"result":true}' }
    expect(await webhook(BOT_URL, reaching(base)).send('text')).toBeUndefined()
  })

  it('says why the service refused it, with nothing of the address, when the service repeats it', async () => {
    // What a server says is not trusted to leave the address out: this one repeats all of it.
    fake.answer = {
      status: 400,
      body: JSON.stringify({
        ok: false,
        error_code: 400,
        description: `Bad Request: chat ${CHAT} not found\nfor bot${TOKEN} at ${BOT_URL} (${SECRET_HALF})`,
      }),
    }
    const failed = await webhook(BOT_URL, reaching(base))
      .send('text')
      .catch((error: unknown) => error as Error)
    expect(failed).toBeInstanceOf(Error)
    const message = failed instanceof Error ? failed.message : ''
    expect(message).toMatch(
      /^the chat service answered 400: Bad Request: chat \[\.\.\.\] not found for/,
    )
    carriesNothingOf(message)
    // One line, whatever the service sent.
    expect(message.includes('\n')).toBe(false)

    // A refusal inside an answer of 200 is a refusal too, and one that cannot be read says its status.
    fake.answer = { status: 200, body: '{"ok":false,"description":"Forbidden: bot was blocked"}' }
    await expect(webhook(BOT_URL, reaching(base)).send('text')).rejects.toThrow(
      'the chat service answered 200: Forbidden: bot was blocked',
    )
    fake.answer = { status: 502, body: '<html>bad gateway</html>' }
    await expect(webhook(BOT_URL, reaching(base)).send('text')).rejects.toThrow(
      /^the chat service answered 502$/,
    )
  })

  it('writes the reason to the log and nothing of the address, and says the alert again at its next look', async () => {
    fake.answer = {
      status: 401,
      body: JSON.stringify({ ok: false, error_code: 401, description: `Unauthorized ${TOKEN}` }),
    }
    const { scheduler, log, state, watch } = watchSending(BOT_URL, reaching(base))
    watch.start()
    state.alarms = ['The risk kernel is not running: nothing settles.']
    await scheduler.advanceBy(11_000)
    const failed = log.lines.filter((line) => line.event === 'an alert could not be sent')
    expect(failed[0]?.fields).toEqual({
      error: 'the chat service answered 401: Unauthorized [...]',
    })
    carriesNothingOf(JSON.stringify(log.lines))
    // The service takes it again: the alarm is said, as new.
    fake.answer = { status: 200, body: '{"ok":true}' }
    await scheduler.advanceBy(10_000)
    const texts = fake.received.map(
      (request) => (JSON.parse(request.body) as { text: string }).text,
    )
    expect(texts.at(-1)).toBe(`${APP_NAME}\nNEW: The risk kernel is not running: nothing settles.`)
    // What went out is a line of the log too: its first line, and still nothing of the address.
    expect(
      log.lines.filter((line) => line.event === 'an alert was sent').map((line) => line.fields),
    ).toEqual([{ first: 'NEW: The risk kernel is not running: nothing settles.' }])
    carriesNothingOf(JSON.stringify(log.lines))
  })

  it('says that the service could not be reached or did not answer, and nothing of the address', async () => {
    const gone = fakeChatService()
    const unreachable = await gone.start()
    await gone.stop()
    const refused = await webhook(BOT_URL, reaching(unreachable))
      .send('text')
      .catch((error: unknown) => error as Error)
    expect(refused instanceof Error ? refused.message : '').toBe(
      "the alert's address could not be reached (ECONNREFUSED)",
    )
    const late = await webhook(BOT_URL, {
      fetch: () =>
        Promise.reject(
          new DOMException(
            `The operation was aborted due to timeout at ${BOT_URL}`,
            'TimeoutError',
          ),
        ),
    })
      .send('text')
      .catch((error: unknown) => error as Error)
    expect(late instanceof Error ? late.message : '').toBe(
      "the alert's address did not answer within ten seconds",
    )
  })

  it('refuses an address that names no chat, or is none, and repeats nothing of it', () => {
    const without = `${BOT_HOST}/bot${TOKEN}/sendMessage`
    expect(() => webhook(without)).toThrow(
      "the alert's address names no chat: its query must carry chat_id",
    )
    expect(() => webhook(`not an address ${TOKEN}`)).toThrow(
      "the alert's address is not a web address",
    )
    // A process that is told such an address ends its start with the name of the setting.
    let said = ''
    try {
      alertsOf({ ALERT_WEBHOOK_URL: without })
    } catch (error) {
      said = error instanceof Error ? error.message : ''
    }
    expect(said).toBe(
      "ALERT_WEBHOOK_URL cannot be used: the alert's address names no chat: its query must carry chat_id",
    )
    carriesNothingOf(said)
    expect(alertsOf({})).toBeUndefined()
    expect(alertsOf({ ALERT_WEBHOOK_URL: BOT_URL })?.mostCharacters).toBe(4_096)
  })

  it("sends the longest alert of the review whole: every symbol's price gone, at the second the kernel closes them", async () => {
    // The independent review's case: the feed goes, and at sixty seconds every line changes at once. Its
    // message was 3,700 characters, which a channel of 2,000 refused. It is 3,701 now with this title.
    const { scheduler, state, watch } = watchSending(BOT_URL, reaching(base))
    watch.start()
    await scheduler.advanceBy(10_000)
    for (let gone = 10; gone <= 60; gone += 10) {
      state.alarms = INSTRUMENTS.map((one) =>
        withoutAlarm(one.id, 'no price', gone * 1_000, (60 - gone) * 1_000),
      )
      await scheduler.advanceBy(10_000)
    }
    const texts = fake.received.map(
      (request) => (JSON.parse(request.body) as { text: string }).text,
    )
    const longest = texts.reduce((most, text) => (text.length > most.length ? text : most), '')
    expect(longest.length).toBe(3_701)
    expect(longest.split('\n').filter((line) => line.startsWith('NEW: '))).toHaveLength(12)
    expect(longest.split('\n').filter((line) => line.startsWith('OVER: '))).toHaveLength(12)
    expect(longest.includes('Cut here')).toBe(false)
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(BOT_MOST_CHARACTERS)
  })

  it('cuts the longest list the status can make at a line, says so, and loses nothing', async () => {
    // Every symbol without a provider to hedge at, at the second the kernel closes them: 4,306 characters.
    const { scheduler, state, watch } = watchSending(BOT_URL, reaching(base))
    watch.start()
    state.alarms = INSTRUMENTS.map((one) =>
      withoutAlarm(one.id, 'no hedge channel', 50_000, 10_000),
    )
    await scheduler.advanceBy(11_000)
    fake.received.length = 0
    const before = state.alarms
    state.alarms = INSTRUMENTS.map((one) => withoutAlarm(one.id, 'no hedge channel', 60_000, 0))
    await scheduler.advanceBy(10_000)
    const texts = fake.received.map(
      (request) => (JSON.parse(request.body) as { text: string }).text,
    )
    expect(texts).toHaveLength(2)
    const [first, second] = texts
    expect(first?.length).toBeLessThanOrEqual(BOT_MOST_CHARACTERS)
    expect(second?.length).toBeLessThanOrEqual(BOT_MOST_CHARACTERS)
    expect((first?.length ?? 0) + (second?.length ?? 0)).toBeGreaterThan(BOT_MOST_CHARACTERS)
    // The first is cut after a whole line and says that the list goes on. The last says nothing of the kind.
    expect(first?.endsWith(`.\n${CUT_AND_GOES_ON}`)).toBe(true)
    expect(second?.includes('Cut here')).toBe(false)
    // Every line once, in order, each whole.
    const lines = texts.flatMap((text) =>
      text.split('\n').filter((line) => line !== APP_NAME && line !== CUT_AND_GOES_ON),
    )
    expect(lines).toEqual([
      ...state.alarms.map((alarm) => `NEW: ${alarm}`),
      ...before.map((alarm) => `OVER: ${alarm}`),
    ])
  })

  it('cuts a single text that is longer than one message at a line, and says so', async () => {
    const lines = Array.from({ length: 80 }, (_unused, index) => `Line ${index}: ${'x'.repeat(60)}`)
    const text = lines.join('\n')
    expect(text.length).toBeGreaterThan(5_000)
    await webhook(BOT_URL, reaching(base)).send(text)
    const sent = (JSON.parse(fake.received[0]?.body ?? '') as { text: string }).text
    expect(sent.length).toBeLessThanOrEqual(BOT_MOST_CHARACTERS)
    const note = 'Cut here: one message takes 4,096 characters.'
    expect(sent.endsWith(`\n${note}`)).toBe(true)
    // What is kept is whole lines from the start.
    const kept = sent.slice(0, -note.length - 1)
    expect(text.startsWith(`${kept}\n`)).toBe(true)
    // A text with no line to cut at is cut where it must be, and still says so.
    const one = cutToFit('y'.repeat(5_000), BOT_MOST_CHARACTERS, note)
    expect(one).toHaveLength(BOT_MOST_CHARACTERS)
    expect(one.endsWith(`\n${note}`)).toBe(true)
  })
})

describe('the other three forms of the address', () => {
  /** What a sender asked, without any network. */
  function recording(): { asked: { url: string; type: string; body: string }[] } & WebhookOptions {
    const asked: { url: string; type: string; body: string }[] = []
    return {
      asked,
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        asked.push({
          url: urlOf(input),
          type: headers.get('content-type') ?? '',
          body: typeof init?.body === 'string' ? init.body : '',
        })
        return Promise.resolve(new Response(null, { status: 204 }))
      },
    }
  }

  it('are sent as they were: to the whole address, at 1,800 characters a message, with no note', async () => {
    const cases = [
      {
        url: 'https://discord.com/api/webhooks/1/a-secret?wait=true',
        type: 'application/json',
        body: JSON.stringify({ content: 'hello' }),
      },
      { url: 'https://ntfy.sh/a-secret-topic', type: 'text/plain; charset=utf-8', body: 'hello' },
      {
        url: 'https://chat.example/hooks/a-secret-address?x=1',
        type: 'application/json',
        body: JSON.stringify({ text: 'hello' }),
      },
    ]
    for (const one of cases) {
      const options = recording()
      const alerts = webhook(one.url, options)
      expect(alerts.mostCharacters).toBe(1_800)
      expect(alerts.goesOn).toBeUndefined()
      await alerts.send('hello')
      expect(options.asked).toEqual([{ url: one.url, type: one.type, body: one.body }])
    }
  })
})

/**
 * `pnpm alert:test` prints one line: `sent`, or the reason the alert was not sent. Never the address,
 * which carries a secret. The command runs as the operator runs it, against a webhook of a server here.
 */
describe('the command that sends a test alert', () => {
  const fake = fakeChatService()
  let base = ''
  const command = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../src/tools/alert-test.ts',
  )
  const run = (url: string | undefined): Promise<{ status: number; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [command], {
        cwd: path.dirname(command),
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          ...(url === undefined ? {} : { ALERT_WEBHOOK_URL: url }),
        },
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
      child.on('close', (status) => {
        resolve({ status: status ?? -1, out, err })
      })
    })

  beforeAll(async () => {
    base = await fake.start()
  })

  afterAll(async () => {
    await fake.stop()
  })

  it('prints "sent" when the address took the alert, and the alert says it is a test', async () => {
    const url = `${base}/hooks/${SECRET_HALF}`
    const done = await run(url)
    expect(done).toEqual({ status: 0, out: 'sent\n', err: '' })
    expect(JSON.parse(fake.received.at(-1)?.body ?? '')).toEqual({
      text: `${APP_NAME}\nTEST: the operator's command sent this to see that an alert arrives. Nothing needs a person.`,
    })
  }, 30_000)

  it('prints the reason when it was not sent, and nothing of the address', async () => {
    fake.answer = { status: 500, body: '' }
    const refused = await run(`${base}/hooks/${SECRET_HALF}`)
    expect(refused).toEqual({ status: 1, out: 'not sent: the webhook answered 500\n', err: '' })
    const unset = await run(undefined)
    expect(unset).toEqual({
      status: 1,
      out: 'not sent: ALERT_WEBHOOK_URL is not set in .env\n',
      err: '',
    })
    for (const done of [refused, unset]) carriesNothingOf(done.out + done.err)
  }, 30_000)

  it('says the same in the process, for a bot whose service refuses it or cannot be reached', async () => {
    fake.answer = {
      status: 404,
      body: JSON.stringify({ ok: false, description: `Not Found: bot${TOKEN}` }),
    }
    const said = await sendTestAlert(BOT_URL, APP_NAME, reaching(base))
    expect(said).toBe('not sent: the chat service answered 404: Not Found: [...]')
    const gone = fakeChatService()
    const unreachable = await gone.start()
    await gone.stop()
    expect(await sendTestAlert(BOT_URL, APP_NAME, reaching(unreachable))).toBe(
      "not sent: the alert's address could not be reached (ECONNREFUSED)",
    )
    expect(await sendTestAlert(`no address ${TOKEN}`, APP_NAME)).toBe(
      "not sent: the alert's address is not a web address",
    )
    fake.answer = { status: 200, body: '{"ok":true}' }
    expect(await sendTestAlert(BOT_URL, APP_NAME, reaching(base))).toBe('sent')
  })
})
