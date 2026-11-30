import type { HistoryEntry, Wire } from './types.ts'

/** What a line of an account's history was, in a client's words. */
export function historyWhat(entry: Pick<Wire<HistoryEntry>, 'kind' | 'isBuy'>): string {
  switch (entry.kind) {
    case 'fill':
      return entry.isBuy ? 'Bought' : 'Sold'
    case 'forced':
      return 'Reduced by the desk'
    case 'budget':
      return "Reduced for the desk's risk limit"
    case 'request':
      return 'Closed by the desk at your request'
    case 'takeover':
      return 'Taken over by the desk'
    case 'escape':
      return 'Left through the escape hatch'
    case 'interest':
      return entry.isBuy ? 'Interest paid' : 'Interest received'
  }
}
