// @ts-check
/**
 * Rules of the commit guard, as pure functions.
 *
 * The guard keeps three things out of the history: private files, terms on the
 * maintainers' private deny-list, and commit identities that expose a private
 * email address. Nothing in this file reads the disk or runs git, so every rule
 * can be unit-tested.
 */

/** The directory that holds private documents. It is git-ignored; the guard is the second lock. */
export const PRIVATE_DIR = 'docs-private'

/**
 * @param {string} path A repository path with forward slashes.
 * @returns {string | null} Why the path may not be committed, or null if it may.
 */
export function privatePathReason(path) {
  const parts = path.split('/')
  if (parts.includes(PRIVATE_DIR)) return `${PRIVATE_DIR}/ holds private documents`
  const name = parts[parts.length - 1] ?? ''
  if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) {
    return 'environment files hold secrets'
  }
  return null
}

/**
 * @param {string} text Contents of a deny-list: one entry per line; a line starting with `#` is a comment.
 * @returns {string[]} The entries as written, trimmed. An entry that starts with `*` matches anywhere.
 */
export function parseDenyList(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

/**
 * Escapes what has a meaning in a pattern. A hyphen has none outside a character class,
 * and a pattern with the `u` flag refuses an escaped one.
 * @param {string} text
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

/**
 * A word written so that it matches in any letter case without the `i` flag. The patterns
 * for word breaks below look at letter case, so the flag cannot be used with them.
 * @param {string} word
 */
function anyCase(word) {
  let source = ''
  for (const char of word) {
    source += /[A-Za-z]/.test(char)
      ? `[${char.toLowerCase()}${char.toUpperCase()}]`
      : escapeRegExp(char)
  }
  return source
}

/**
 * A change of case that starts a new word inside an identifier: `deskZebra`, `v2Zebra`,
 * `IZebra`, `ZEBRADesk`. That is a lower-case letter or a digit followed by a capital, or
 * a capital followed by a capital and then a lower-case letter.
 */
const CASE_BREAK = '(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])'
const WORD_START = `(?:(?<![A-Za-z0-9])|${CASE_BREAK})`
const WORD_END = `(?:(?![A-Za-z0-9])|${CASE_BREAK})`
/** What may stand between two words of a term: white space, one `_` or `-`, or a change of case. */
const BETWEEN_WORDS = `(?:\\s+|[_-]|${CASE_BREAK})`

/**
 * @typedef {object} DenyTerm
 * @property {string} term The entry as written in the list.
 * @property {RegExp} pattern A global pattern for it.
 */

/**
 * Compiles one entry of the list. Matching ignores letter case.
 *
 * A plain entry written in ASCII matches whole words only. A word ends where the text
 * ends, at any character that is not an ASCII letter or digit (so `_` and `-` are word
 * breaks), and at a change of case inside an identifier: `Zebra` is found in `zebra_desk`,
 * `deskZebra`, `ZebraDesk` and `IZebra`, and not in `zebras` or `thezebra`. The words of a
 * term may be joined by white space (a line break included), by one `_` or `-`, or by a
 * change of case: `Blue Heron` is found in `blue_heron` and `BlueHeron`.
 *
 * An entry that starts with `*` matches anywhere, inside longer words too.
 *
 * An entry with other characters (Japanese, for example) matches anywhere as well, because
 * such text has no word breaks.
 *
 * @param {string} entry
 * @returns {DenyTerm}
 */
export function compileTerm(entry) {
  const anywhere = entry.startsWith('*')
  const text = (anywhere ? entry.slice(1) : entry).trim()
  if (text === '') throw new Error(`the deny-list has an entry with no term: "${entry}"`)
  const words = text.split(/\s+/)
  if (anywhere) {
    return {
      term: entry,
      pattern: new RegExp(words.map(escapeRegExp).join('(?:\\s+|[_-])?'), 'giu'),
    }
  }
  if (!/^[\x20-\x7e]+$/.test(text)) {
    return { term: entry, pattern: new RegExp(words.map(escapeRegExp).join('\\s*'), 'giu') }
  }
  const body = words.map(anyCase).join(BETWEEN_WORDS)
  return { term: entry, pattern: new RegExp(`${WORD_START}${body}${WORD_END}`, 'gu') }
}

/**
 * Checksums of the form `sha512-...` are random base64 text. A lockfile holds hundreds of
 * them, and sooner or later one spells a short term by chance. Nobody can reword a
 * checksum, so their bodies are blanked before the search. The length of the text and the
 * position of everything else stay the same.
 */
const CHECKSUM =
  /(?<![A-Za-z0-9])(?:(sha512-)[A-Za-z0-9+/]{86}==|(sha384-)[A-Za-z0-9+/]{64}|(sha256-)[A-Za-z0-9+/]{43}=|(sha1-)[A-Za-z0-9+/]{27}=)(?![A-Za-z0-9+/=])/g

/**
 * @param {string} text
 * @returns {string} The text with the body of every checksum replaced by `#` characters.
 */
export function maskChecksums(text) {
  return text.replace(
    CHECKSUM,
    (/** @type {string} */ match, /** @type {(string | undefined)[]} */ ...groups) => {
      const label = groups.slice(0, 4).find((group) => typeof group === 'string') ?? ''
      return label + '#'.repeat(match.length - label.length)
    },
  )
}

/**
 * @typedef {object} Hit
 * @property {string} what What was found.
 * @property {number} line 1-based line of the first character.
 * @property {number} column 1-based column of the first character.
 */

/**
 * @param {string} text
 * @param {number} index
 * @returns {{ line: number, column: number }}
 */
function position(text, index) {
  let line = 1
  let lineStart = 0
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) {
    line += 1
    lineStart = i + 1
  }
  return { line, column: index - lineStart + 1 }
}

/**
 * @param {string} text
 * @param {readonly { what: string, pattern: RegExp }[]} patterns Each pattern must be global.
 * @returns {Hit[]}
 */
function findAll(text, patterns) {
  /** @type {Hit[]} */
  const hits = []
  for (const { what, pattern } of patterns) {
    for (const match of text.matchAll(pattern)) {
      hits.push({ what, ...position(text, match.index) })
    }
  }
  return hits.sort((a, b) => a.line - b.line || a.column - b.column)
}

/**
 * @param {string} text
 * @param {readonly DenyTerm[]} terms
 * @returns {Hit[]} Every place a deny-listed term appears. A place that several entries
 * match (a plain entry and its `*` twin, for example) is reported once, for the first of them.
 */
export function findTerms(text, terms) {
  const hits = findAll(
    maskChecksums(text),
    terms.map(({ term, pattern }) => ({ what: term, pattern })),
  )
  /** @type {Set<string>} */
  const seen = new Set()
  return hits.filter((hit) => {
    const place = `${String(hit.line)}:${String(hit.column)}`
    if (seen.has(place)) return false
    seen.add(place)
    return true
  })
}

/**
 * Shapes that look like a secret. A full scanner runs as well where it is installed;
 * this check needs no install. The shapes of providers' tokens are looser than the
 * providers' own rules: a made-up token that is one character off a real one's shape
 * is still taken for a secret by a public scanner, and a fixture is built from parts
 * when the test runs instead (see services/stack/test/alert-address.test.ts).
 */
const SECRET_SHAPES = [
  {
    what: 'a private key assigned to a variable',
    pattern: /PRIVATE_KEY["']?\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g,
  },
  { what: 'a PEM private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  // Where no digit stands before it: in a bot's address the token follows the word `bot` with nothing between.
  { what: "a chat bot's token", pattern: /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g },
  {
    what: "a chat service's token or webhook",
    pattern:
      /\bxox[abposr]-[A-Za-z0-9-]{10,}|hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]{12,}|discord(?:app)?\.com\/api\/webhooks\/\d{6,}\/[\w-]{20,}|\b[MN][A-Za-z\d]{23,28}\.[\w-]{6}\.[\w-]{27,40}\b/g,
  },
  {
    what: "a code host's token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})/g,
  },
  {
    what: "a cloud's access key",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}/g,
  },
  {
    what: "a payment service's key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}|\bwhsec_[A-Za-z0-9]{24,}/g,
  },
  {
    what: "an AI service's key",
    pattern:
      /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}T3BlbkFJ[A-Za-z0-9_-]{16,}|\bsk-ant-[A-Za-z0-9_-]{20,}|\bhf_[A-Za-z]{30,}/g,
  },
  { what: "a package registry's token", pattern: /\bnpm_[A-Za-z0-9]{30,}/g },
  { what: "a mail service's key", pattern: /\bSG\.[\w-]{16,}\.[\w-]{30,}/g },
  {
    what: "a node provider's key in an address",
    pattern:
      /infura\.io\/v3\/[0-9a-f]{32}|alchemy\.com\/v2\/[A-Za-z0-9_-]{24,}|quiknode\.pro\/[0-9a-f]{32,}/g,
  },
  {
    what: "a host's deploy token",
    pattern: /\bfo1_[A-Za-z0-9_-]{30,}|FlyV1 fm[12]_[A-Za-z0-9+/=_-]{40,}/g,
  },
]

/**
 * @param {string} text
 * @returns {Hit[]} Every place that looks like a secret.
 */
export function findSecretShapes(text) {
  return findAll(text, SECRET_SHAPES)
}

/**
 * @param {string} email
 * @returns {boolean} Whether the address is a GitHub noreply address of a user account.
 */
export function isGithubNoreply(email) {
  return /^(?:\d+\+)?[A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?@users\.noreply\.github\.com$/.test(
    email,
  )
}

/**
 * @param {string} ident An identity as git prints it: `Name <email> 1700000000 +0900`.
 * @returns {{ name: string, email: string } | null}
 */
export function parseIdent(ident) {
  const match = /^(.*?)\s*<([^<>]*)>/.exec(ident.trim())
  if (!match) return null
  return { name: match[1] ?? '', email: match[2] ?? '' }
}

const SCISSORS = '# ------------------------ >8 ------------------------'

/**
 * @param {string} raw A commit message file as the editor left it.
 * @returns {string} The message git will record: no comment lines, nothing below the scissors line.
 */
export function stripMessageComments(raw) {
  const cut = raw.indexOf(SCISSORS)
  const body = cut === -1 ? raw : raw.slice(0, cut)
  return body
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .trim()
}

const COMMIT_TYPES = [
  'build',
  'chore',
  'ci',
  'docs',
  'feat',
  'fix',
  'perf',
  'refactor',
  'revert',
  'style',
  'test',
]
const SUBJECT = new RegExp(`^(?:${COMMIT_TYPES.join('|')})(?:\\([a-z0-9][a-z0-9-]*\\))?!?: \\S.*$`)
const MAX_SUBJECT_LENGTH = 100

/**
 * @param {string} message A commit message without comment lines.
 * @returns {string | null} What is wrong with the subject line, or null.
 */
export function subjectProblem(message) {
  const subject = message.split('\n', 1)[0] ?? ''
  if (/^(?:Merge|Revert) /.test(subject)) return null
  if (!SUBJECT.test(subject)) {
    return 'the subject line is not in Conventional Commits form, for example "feat(params): add the band function"'
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    return `the subject line is longer than ${String(MAX_SUBJECT_LENGTH)} characters`
  }
  return null
}

/**
 * @param {Uint8Array} bytes
 * @returns {boolean} Whether the content looks binary: a NUL byte in the first 8,000 bytes, as git decides it.
 */
export function isBinary(bytes) {
  const end = Math.min(bytes.length, 8000)
  for (let i = 0; i < end; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

/**
 * @typedef {object} RawEntry
 * @property {string} mode File mode after the change; `160000` is a submodule link.
 * @property {string} blob Object id of the content after the change.
 * @property {string} status One letter: A, C, M or T.
 * @property {string} path
 */

/**
 * @param {string} raw Output of `git diff --raw -z --no-abbrev --no-renames` or the same from `git diff-tree`.
 * @returns {RawEntry[]}
 */
export function parseRawDiff(raw) {
  const tokens = raw.split('\0')
  /** @type {RawEntry[]} */
  const entries = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i] ?? ''
    const path = tokens[i + 1] ?? ''
    if (!meta.startsWith(':') || path === '') continue
    const [, mode = '', , blob = '', status = ''] = meta.slice(1).split(' ')
    entries.push({ mode, blob, status, path })
  }
  return entries
}
