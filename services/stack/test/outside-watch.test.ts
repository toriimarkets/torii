import { describe, expect, it } from 'vitest'
import {
  BEGAN_TEXT,
  NOTHING_NOW,
  NOT_ANSWERING,
  notRunning,
  watchOnce,
  type WatchEnv,
  type WatchWorld,
} from '../src/outside-watch.ts'

const API = 'https://desk.example'
const TOKEN = '123456:secret-token-of-the-bot'
const CHAT = '-1009876543210'
const BOT_URL = `https://api.telegram.org/bot${TOKEN}/sendMessage?chat_id=${CHAT}`
const RUNNING = { engine: true, riskKernel: true, relayer: true, reconciliation: true }
const TITLE = 'Desk, from outside its host'

/**
 * The open API, the chat service and the watch's store, played by the test. Each look at the status takes the next of
 * `state.answers`, the last one again when they run out; `null` is no answer at all.
 */
function worldOf(answers: (Record<string, boolean> | null)[], chat = 200) {
  const store = new Map<string, string>()
  const sent: { url: string; body: unknown }[] = []
  const logged: string[] = []
  const state = { nowMs: 1_800_000_000_000, looks: 0, answers, chat }
  const env: WatchEnv = {
    DESK_API_URL: `${API}/`,
    ALERT_WEBHOOK_URL: BOT_URL,
    WATCH: {
      get: (key) => Promise.resolve(store.get(key) ?? null),
      put: (key, value) => {
        store.set(key, value)
        return Promise.resolve()
      },
    },
  }
  const world: WatchWorld = {
    fetch: (input, init) => {
      if (input === `${API}/v1/status`) {
        const answer = state.answers[Math.min(state.looks, state.answers.length - 1)]
        state.looks += 1
        return answer === null || answer === undefined
          ? Promise.reject(new Error(`no answer from ${input}`))
          : Promise.resolve(Response.json({ services: answer }))
      }
      // The open API that gives no status gives no name either.
      if (input === `${API}/v1/config`) {
        return state.answers.every((answer) => answer === null)
          ? Promise.reject(new Error(`no answer from ${input}`))
          : Promise.resolve(Response.json({ appName: 'Desk' }))
      }
      sent.push({ url: input, body: JSON.parse(init?.body as string) })
      return Promise.resolve(new Response('{"ok":true}', { status: state.chat }))
    },
    sleep: (ms) => {
      state.nowMs += ms
      return Promise.resolve()
    },
    now: () => state.nowMs,
    log: (line) => logged.push(line),
  }
  /** Answers from here on, from the first. */
  const answering = (next: (Record<string, boolean> | null)[]): void => {
    state.answers = next
    state.looks = 0
  }
  const texts = (): string[] => sent.map((one) => (one.body as { text: string }).text)
  return { env, world, state, sent, texts, logged, answering }
}

describe('the outside watch', () => {
  it('says once that it began, and nothing more while the open API answers and every service runs', async () => {
    const { env, world, texts, state } = worldOf([RUNNING])
    await watchOnce(env, world)
    await watchOnce(env, world)
    expect(texts()).toEqual([`${TITLE}\n${BEGAN_TEXT}`])
    // A calm look is one look: nothing waits half a minute.
    expect(state.looks).toBe(2)
  })

  it('says when the open API does not answer twice half a minute apart, once, and when it answers again', async () => {
    const { env, world, texts, answering } = worldOf([RUNNING])
    await watchOnce(env, world)
    // One look without an answer and the next with one: nothing to say.
    answering([null, RUNNING])
    await watchOnce(env, world)
    expect(texts()).toHaveLength(1)
    answering([null])
    await watchOnce(env, world)
    expect(texts().at(-1)).toBe(`${TITLE}\nNEW: ${NOT_ANSWERING}`)
    // Five minutes later it still does not answer: nothing new.
    await watchOnce(env, world)
    expect(texts()).toHaveLength(2)
    answering([RUNNING])
    await watchOnce(env, world)
    expect(texts().at(-1)).toBe(`${TITLE}\nOVER: ${NOT_ANSWERING}\n${NOTHING_NOW}`)
  })

  it('says a service the status shows not running twice, and not one that came back within half a minute', async () => {
    const { env, world, texts, answering } = worldOf([RUNNING])
    await watchOnce(env, world)
    answering([{ ...RUNNING, relayer: false }, RUNNING])
    await watchOnce(env, world)
    expect(texts()).toHaveLength(1)
    answering([{ ...RUNNING, riskKernel: false }])
    await watchOnce(env, world)
    expect(texts().at(-1)).toBe(`${TITLE}\nNEW: ${notRunning('the risk kernel')}`)
    answering([RUNNING])
    await watchOnce(env, world)
    expect(texts().at(-1)).toBe(`${TITLE}\nOVER: ${notRunning('the risk kernel')}\n${NOTHING_NOW}`)
  })

  it('says again every three hours what still stands, without the name of a desk that never answered', async () => {
    const { env, world, texts, state } = worldOf([null])
    await watchOnce(env, world)
    expect(texts()).toEqual([
      `The desk, from outside its host\n${BEGAN_TEXT}\nNEW: ${NOT_ANSWERING}`,
    ])
    state.nowMs += 2 * 3_600_000
    await watchOnce(env, world)
    expect(texts()).toHaveLength(1)
    state.nowMs += 3_600_000
    await watchOnce(env, world)
    expect(texts().at(-1)).toBe(`The desk, from outside its host\nSTILL: ${NOT_ANSWERING}`)
  })

  it('sends a bot the chat and the text at the address without its query, and says nothing of the address when it is refused', async () => {
    const { env, world, sent, logged, state } = worldOf([RUNNING], 401)
    await watchOnce(env, world)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`)
    expect(sent[0]?.body).toEqual({ chat_id: CHAT, text: `${TITLE}\n${BEGAN_TEXT}` })
    expect(logged).toEqual([
      "the outside watch could not send its message: the alert's address answered 401",
    ])
    for (const part of [TOKEN, CHAT, 'secret-token', BOT_URL]) {
      expect(logged.join('\n')).not.toContain(part)
    }
    // Not said is not taken as said: the next run says it.
    state.chat = 200
    await watchOnce(env, world)
    expect(sent).toHaveLength(2)
    expect(logged.at(-1)).toBe('the outside watch sent its message')
  })
})
