// The guard's shape of a chat bot's token, and a token in an address.
//
// The commit guard refuses text of the shape of a provider's token (`SECRET_SHAPES` in rules.mjs). The place a chat
// bot's token is most often written is the address of the bot's API, where it follows the word `bot` with nothing
// between: `https://<the chat service's API>/bot<id>:<secret>/sendMessage`. No word boundary stands there before the id,
// so the shape begins where no digit stands before it. The desk's own alert address has that form (see
// services/stack/test/alert-address.test.ts, `bot${TOKEN}`).
//
// Every example is made up and put together when the test runs, so that this file holds none of them whole.
//
//   1  the token alone, in quotes;
//   2  the token in the address of the bot's API, after `bot`;
//   3  the same address as a setting's value, and in a JSON text;
//   4  the token after `=` and after `: `, one whose secret ends in a hyphen, and secrets of 41 and 45 characters.

import { describe, expect, it } from 'vitest'
import { findSecretShapes } from './rules.mjs'

const joined = (...parts: string[]): string => parts.join('')
const ID = joined('9876', '54321')
/** Thirty-four characters, as the fixture that a public scanner took for a token had. */
const SECRET = joined('AA', 'x'.repeat(32))
const TOKEN = joined(ID, ':', SECRET)
const API = joined('https://api.', 'chat-service', '.example')
const spotted = (text: string): string[] =>
  findSecretShapes(text).map((hit: { what: string }) => hit.what)

describe("the guard's shape of a chat bot's token", () => {
  it('1: takes the token alone', () => {
    expect(spotted(`const token = '${TOKEN}'`)).toEqual(["a chat bot's token"])
  })

  it("2: takes the token in the address of the bot's API, after `bot`", () => {
    const address = joined(API, '/bot', TOKEN, '/sendMessage?chat_id=-1001234567890')
    expect(spotted(`const address = '${address}'`)).toEqual(["a chat bot's token"])
  })

  it('3: takes that address as the value of a setting, and inside a JSON text', () => {
    const address = joined(API, '/bot', TOKEN, '/sendMessage')
    const asSetting = spotted(joined('ALERT_', 'ADDRESS=', address))
    const asJson = spotted(JSON.stringify({ alert: { address } }))
    expect(asSetting).toEqual(["a chat bot's token"])
    expect(asJson).toEqual(["a chat bot's token"])
  })

  it('4: takes the token after an equals sign, after a colon, with a secret that ends in a hyphen, and a longer one', () => {
    expect(spotted(joined('BOT_', 'TOKEN=', TOKEN))).toEqual(["a chat bot's token"])
    expect(spotted(joined('token: ', TOKEN))).toEqual(["a chat bot's token"])
    expect(spotted(`'${joined(ID, ':', 'AA', 'y'.repeat(31), '-')}'`)).toEqual([
      "a chat bot's token",
    ])
    for (const length of [41, 45]) {
      expect(spotted(`'${joined(ID, ':', 'z'.repeat(length))}'`)).toEqual(["a chat bot's token"])
    }
  })
})
