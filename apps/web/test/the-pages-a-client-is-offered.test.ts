// The pages a client is offered.
//
// The masthead offers the trading pages alone: Trade, Markets and Portfolio. The pages that explain how the desk
// works, About, Risk, Books, Drills and Stats, keep their content under one link at the foot of every page, and link to
// one another at the head of each.

import { describe, expect, it } from 'vitest'
import { HOW_IT_WORKS, NAMES, PAGES, TRADING } from '../src/pages.ts'

describe('the pages a client is offered', () => {
  it('are the trading pages in the masthead, and the others under the one link at the foot', () => {
    expect(TRADING.map((id) => NAMES[id])).toEqual(['Trade', 'Markets', 'Portfolio'])
    expect(HOW_IT_WORKS.map((id) => NAMES[id])).toEqual([
      'About',
      'Risk',
      'Books',
      'Drills',
      'Stats',
    ])
    // Every page is in one list or the other, once.
    expect([...TRADING, ...HOW_IT_WORKS].sort()).toEqual(PAGES.map(([id]) => id).sort())
  })
})
