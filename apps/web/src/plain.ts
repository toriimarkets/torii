import { DECLARE_FIRST, NOT_IN_THE_UNITED_STATES, type RejectReason } from '@desk/sdk/client'
import { unitOf, whole, type Kind } from './format.ts'

/**
 * The words of the desk's inner workings, which no screen of a client's says: how the desk covers a trade (its hedge,
 * the liquidity providers and where it trades with them), the steps an order takes inside the desk, such as its lock,
 * and the names of the desk's parts. The README and the documents explain them, and so do the pages of the desk's view
 * of itself. The trading pages show what an exchange's trade page shows. A stock locked at its limit, and the limit
 * lock of the drills, are facts of the market, and are said.
 */
export const INSIDE_WORDS =
  /\b(?:hedg\w*|cover(?:s|ed|ing)?|LPs?|LP-\w+|liquidity|providers?|venues?|kernel|engine|reconcil\w*|relayer|simulator|timelock|guardian|risk signer|firm quote|inventory buffer|internal offset)\b|(?<!limit )\block(?:ed|s|ing)?\b(?!\s+at\s+(?:its|the)\b)/i

/** Whether a sentence speaks of the desk's inner workings. */
export function speaksOfTheInside(sentence: string): boolean {
  return INSIDE_WORDS.test(sentence)
}

/**
 * Why an order, or what was left of one, was not filled: one sentence for each reason the open API gives, as an
 * exchange says it. The API's own sentence tells how the desk came to refuse, and the trading pages do not show it.
 */
export const NOT_FILLED: Readonly<Record<RejectReason, string>> = {
  PRICE_MOVED: 'The price moved. Please try again.',
  HEDGE_UNAVAILABLE: 'The order could not be filled at this moment. Please try again.',
  BUDGET_FULL: 'This market takes no new positions right now. You can still close.',
  CLOSE_ONLY:
    'This market takes no new positions right now. You can still reduce or close a position.',
  FROZEN: 'Nothing was filled: orders are not taken right now. Please try again later.',
  NEAR_LIMIT:
    'The price is near its daily limit, so no new positions are taken for now. You can still close.',
  SIDE_FULL:
    'No new position can be opened on this side right now. You can still add to one you hold, or close it.',
  MARGIN_INSUFFICIENT:
    'Not enough margin for this order. Add collateral, or choose a smaller size or less leverage.',
  RATE_LIMIT: 'Too many orders at once. Please wait a moment and try again.',
  ORDER_USED: 'This order can no longer be filled. Please place a new one.',
  RISK_KERNEL_UNAVAILABLE: 'Orders cannot be taken right now. Please try again in a moment.',
  POSITIONS_FULL: 'No more positions can be opened right now. Close one, or try again later.',
  UNITED_STATES: NOT_IN_THE_UNITED_STATES,
  DECLARATION_NEEDED: DECLARE_FIRST,
}

/** Why nothing opens in a market right now, where the open API's own sentence speaks of the desk's inner workings. */
export const CLOSE_ONLY_NOW = 'For now a position in it can be reduced or closed, not opened.'
/** Why nothing trades in a market right now, where the open API's own sentence speaks of them. */
export const NOTHING_NOW = 'Nothing trades in it right now. Please try again in a moment.'

/**
 * The words of the desk's inside that the open API's sentences use, each with the plain words a client's screen says
 * in its place, and a few of the desk's own words that a client reads more plainly otherwise.
 */
const PLAIN_WORDS: readonly (readonly [RegExp, string])[] = [
  [/\bthe risk kernel\b/gi, "the desk's risk check"],
  [/\bthe kernel\b/gi, "the desk's risk check"],
  [/\breconciliation\b/gi, "the desk's check of its books"],
  [/\bthe relayer paid\b/gi, 'the desk paid'],
  [/\bthe relayer\b/gi, "the desk's sender"],
  [/\bthe engine\b/gi, 'the desk'],
  [/\bthe liquidity providers have\b/gi, 'the market has'],
  [/\bthe liquidity providers\b/gi, 'the market'],
  [/\bno liquidity provider\b/gi, 'nobody in the market'],
  [/\ba hedge of its size\b/gi, 'a trade of its size'],
  [/\bcould hedge at\b/gi, 'could trade at'],
  [/\bthe budget\b/gi, 'the risk limit'],
  [/\bits budget\b/gi, 'its risk limit'],
  [/\bworked already\b/gi, 'used already'],
  [/\bis worked once\b/gi, 'is used once'],
  [/\bsign a new one\b/gi, 'place a new one'],
]

/**
 * A sentence of the open API in a client's words: each word of the desk's inside it uses is replaced, and everything
 * else of it is kept, its times and its figures above all, such as until when a caller is turned away.
 */
export function inPlainWords(sentence: string): string {
  let said = sentence
  for (const [inside, plain] of PLAIN_WORDS) {
    said = said.replace(inside, (_found: string, at: number, whole: string) =>
      at === 0 || /[.!?]\s+$/.test(whole.slice(0, at))
        ? `${plain.charAt(0).toUpperCase()}${plain.slice(1)}`
        : plain,
    )
  }
  return said
}

/**
 * The open API's sentence of why a market takes less right now, in a client's words, and `instead` where it is none, or
 * where it would still speak of the desk's inside with its words replaced.
 */
export function plainOr(sentence: string | null | undefined, instead: string): string {
  if (!sentence) return instead
  const said = inPlainWords(sentence)
  return speaksOfTheInside(said) ? instead : said
}

/** Why an order of a size was not filled: the largest size allowed on its side now. */
export function largestNow(largest: bigint | null, kind: Kind): string {
  return largest === null || largest <= 0n
    ? 'No size can be filled on this side right now. Please try again later.'
    : `The largest size allowed now is ${whole(largest)} ${unitOf(kind, largest !== 1n)}. Please choose a smaller size.`
}

/**
 * Why an order, or what was left of one, was not filled, as the receipt says it. A moved price is said as the owner put
 * it. A size that could not be filled is said by the largest size allowed now on its side, where that is smaller than
 * the size or there is none, and as the page says it otherwise. Else the open API's own sentence is kept, in a client's
 * words, where it carries a time or a figure, such as until when a caller is turned away or how many positions stand;
 * and the page's sentence for the reason is said where it does not.
 */
export function whyNotFilled(
  rejection: { readonly reason: RejectReason; readonly detail: string },
  sizes?: { readonly size: bigint; readonly largest: bigint | null; readonly kind: Kind },
): string {
  if (rejection.reason === 'PRICE_MOVED') return NOT_FILLED.PRICE_MOVED
  if (rejection.reason === 'HEDGE_UNAVAILABLE' && sizes) {
    const { size, largest, kind } = sizes
    return largest === null || size > largest
      ? largestNow(largest, kind)
      : NOT_FILLED.HEDGE_UNAVAILABLE
  }
  const said = inPlainWords(rejection.detail)
  return /\d/.test(said) && !speaksOfTheInside(said) ? said : NOT_FILLED[rejection.reason]
}
