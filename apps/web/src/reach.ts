/**
 * What the price at which a stock position's margin is used up is to the band, in words.
 *
 * The price is at the yen's rate of the moment, and the band is today's. The margin rule counts
 * with the lowest rate of the yen's own band, and against tomorrow's band as well once it is
 * announced. So a position can be due for a reduction while its price lies outside today's
 * band: what the desk says the position lacks decides, and the band only where it says nothing.
 * @param used The price at which the margin is used up.
 * @param shortOf The band the desk finds the margin short of, by the rule. Null: it reaches both.
 */
export function reachInWords(
  used: bigint,
  low: bigint,
  high: bigint,
  shortOf: { readonly band: 'today' | 'tomorrow' } | null,
): string {
  if (used >= low && used <= high) return 'INSIDE the band'
  if (shortOf === null) return 'outside the band'
  return shortOf.band === 'today' ? "short of today's band" : "short of tomorrow's band"
}
