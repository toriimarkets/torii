/** The pages of the site, by the id in the address after the #, and the name each is shown by. */
export const PAGES = [
  ['trade', 'Trade'],
  ['markets', 'Markets'],
  ['portfolio', 'Portfolio'],
  ['about', 'About'],
  ['risk', 'Risk'],
  ['books', 'Books'],
  ['drills', 'Drills'],
  ['stats', 'Stats'],
] as const
export type PageId = (typeof PAGES)[number][0]

/** The name each page is shown by. */
export const NAMES: Readonly<Record<PageId, string>> = Object.fromEntries(PAGES) as Record<
  PageId,
  string
>

/** The trading pages: the masthead offers these, and nothing else. */
export const TRADING: readonly PageId[] = ['trade', 'markets', 'portfolio']

/**
 * The pages that explain how the desk works: the site itself, its risk, its books, its drills and its numbers. They
 * keep their content out of the trading pages' way: one link at the foot of every page leads to them, and at the head
 * of each they link to one another.
 */
export const HOW_IT_WORKS: readonly PageId[] = ['about', 'risk', 'books', 'drills', 'stats']
