import { ApiError } from '@desk/sdk/client'
import { inPlainWords, speaksOfTheInside } from '../plain.ts'

/** A message written for the visitor: it is shown as it is. */
export class Plain extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'Plain'
  }
}

/**
 * The code of a wallet's refusal (EIP-1193 or JSON-RPC), wherever it sits: on the error, on one of its causes, or, as a
 * wallet app may put it, on the original error inside an internal one.
 */
export function codeOf(error: unknown): number | undefined {
  let found: number | undefined
  const seen = new Set<unknown>()
  const look = (at: unknown): void => {
    if (at === null || typeof at !== 'object' || seen.has(at) || seen.size > 16) return
    seen.add(at)
    const { code, cause, data } = at as { code?: unknown; cause?: unknown; data?: unknown }
    // The innermost code says the most: an internal error that carries the original one is told by the original.
    if (typeof code === 'number') found = code
    look(cause)
    if (data !== null && typeof data === 'object')
      look((data as { originalError?: unknown }).originalError)
  }
  look(error)
  return found
}

/** What a refusal of each code tells the visitor. */
const BY_CODE: ReadonlyMap<number, string> = new Map([
  [4001, 'The request was declined in the wallet. Try again when you are ready.'],
  [
    4100,
    'The wallet has not let this page use the account. Connect the wallet again, then try again.',
  ],
  [4900, 'The wallet is not connected to a network. Open the wallet, then try again.'],
  [4901, 'The wallet is not connected to this network. Open the wallet, then try again.'],
  [
    4902,
    'The wallet does not know the network of the desk yet. Add it when the wallet asks, then try again.',
  ],
  [-32002, 'The wallet already has a request open. Answer it in the wallet, then try again.'],
  [-32602, 'The wallet could not sign for this page. Connect the wallet again, then try again.'],
])

/** Of a refusal for the parameters, the one a wallet gives when it is on another network than the signature names. */
const ANOTHER_NETWORK = /chainId/i

/** What an answer of the open API is told by where its own words speak of the desk's inner workings: its code. */
const FROM_THE_DESK: Readonly<Partial<Record<string, string>>> = {
  RATE_LIMIT: 'Too many requests at once. Please wait a moment and try again.',
  REFUSED: 'This was not accepted. Please try again.',
  NOT_SENT: 'This could not be sent just now. Please try again.',
  INTERNAL: 'Something went wrong at the desk. Please try again in a moment.',
}

/**
 * What a visitor is told when something fails: a sentence, never a library's or a wallet's own words, and one that
 * says it can be tried again. The site's own messages are written for the visitor and are shown as they are, and so
 * are the desk's, with any word of the desk's inner workings replaced and everything else kept, or told by its code
 * where the words would still speak of them. A wallet's refusal
 * is told by its code. A request that reached nobody, and anything else, is said plainly.
 */
export function plainProblem(error: unknown): string {
  if (error instanceof Plain) return error.message
  if (error instanceof ApiError) {
    // The desk's words of its inside are replaced, and the rest is kept, until when a caller is turned away above all.
    const said = inPlainWords(error.message)
    return speaksOfTheInside(said) ? (FROM_THE_DESK[error.code] ?? OTHERWISE) : said
  }
  const code = codeOf(error)
  if (code !== undefined) {
    if (code === -32602 && error instanceof Error && ANOTHER_NETWORK.test(error.message)) {
      return 'The wallet is on another network than the desk. Let it switch when it asks, then try again.'
    }
    return (
      BY_CODE.get(code) ??
      'The wallet could not do this. Try again, and if it fails again, connect the wallet again.'
    )
  }
  if (error instanceof TypeError) return 'The desk did not answer. Try again in a moment.'
  return OTHERWISE
}

/** What is said of a failure nothing more is known of. */
const OTHERWISE = 'That did not work. Try again.'

/** What a wallet's refusal is, in its own words: the innermost code and message, wherever the wallet put them. */
function refusalOf(
  error: unknown,
): { readonly code: number; readonly message: string } | undefined {
  let found: { readonly code: number; readonly message: string } | undefined
  const seen = new Set<unknown>()
  const look = (at: unknown): void => {
    if (at === null || typeof at !== 'object' || seen.has(at) || seen.size > 16) return
    seen.add(at)
    const { code, message, cause, data } = at as {
      code?: unknown
      message?: unknown
      cause?: unknown
      data?: unknown
    }
    if (typeof code === 'number')
      found = { code, message: typeof message === 'string' ? message : '' }
    look(cause)
    if (data !== null && typeof data === 'object') {
      look((data as { originalError?: unknown }).originalError)
    }
  }
  look(error)
  return found
}

/**
 * The wallet's own code and words for a refusal, on one short line, for a screenshot when something fails; or null
 * where the failure is not a wallet's. The visitor reads `plainProblem` first: this is what the owner of the site needs
 * to see what the wallet returned.
 */
export function walletDetails(error: unknown): string | null {
  const refusal = refusalOf(error)
  if (!refusal) return null
  const words = refusal.message.split('\n')[0]?.trim().slice(0, 200) ?? ''
  return words ? `code ${String(refusal.code)}: ${words}` : `code ${String(refusal.code)}`
}

/** Between the sentence a visitor reads and the wallet's own words. */
const DETAILS = '\nDetails: '

/**
 * A failure as the page shows it: the plain sentence and, for a wallet's refusal, its details after `DETAILS`. The
 * details are written to the console as well.
 */
export function problemOf(error: unknown, fallback?: string): string {
  const plain = plainProblem(error)
  const sentence = fallback !== undefined && plain === OTHERWISE ? fallback : plain
  const details = walletDetails(error)
  if (details === null) return sentence
  console.warn('The wallet refused:', details, error)
  return `${sentence}${DETAILS}${details}`
}

/** A problem's sentence and the wallet's details, apart, for a page that shows the details small. */
export function splitProblem(problem: string): {
  readonly sentence: string
  readonly details: string | null
} {
  const at = problem.indexOf(DETAILS)
  return at < 0
    ? { sentence: problem, details: null }
    : { sentence: problem.slice(0, at), details: problem.slice(at + DETAILS.length) }
}
