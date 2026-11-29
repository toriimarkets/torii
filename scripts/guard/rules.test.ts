import { describe, expect, it } from 'vitest'
import {
  compileTerm,
  findSecretShapes,
  findTerms,
  isBinary,
  isGithubNoreply,
  maskChecksums,
  parseDenyList,
  parseIdent,
  parseRawDiff,
  privatePathReason,
  stripMessageComments,
  subjectProblem,
} from './rules.mjs'

// Made-up terms. The real list is private and never appears in this repository.
const LIST = [
  '# a comment',
  '',
  'Zebra',
  '  Blue Heron  ',
  'ACME.io',
  '灯台',
  'Ibex-7',
  '*Okapi',
  '* Red Panda',
].join('\n')
const terms = parseDenyList(LIST).map(compileTerm)
const found = (text: string) => findTerms(text, terms).map((hit) => hit.what)

describe('parseDenyList', () => {
  it('keeps one trimmed term per line and drops comments and blank lines', () => {
    expect(parseDenyList(LIST)).toEqual([
      'Zebra',
      'Blue Heron',
      'ACME.io',
      '灯台',
      'Ibex-7',
      '*Okapi',
      '* Red Panda',
    ])
  })

  it('reads Windows line endings', () => {
    expect(parseDenyList('one\r\ntwo\r\n')).toEqual(['one', 'two'])
  })
})

describe('findTerms', () => {
  it('ignores case', () => {
    expect(found('a ZEBRA and a zebra')).toEqual(['Zebra', 'Zebra'])
  })

  it('matches whole words only', () => {
    expect(found('zebras')).toEqual([])
    expect(found('thezebra')).toEqual([])
    expect(found('zebra9')).toEqual([])
    expect(found('MYZEBRA')).toEqual([])
  })

  it('treats hyphens, underscores, dots and slashes as word breaks', () => {
    expect(found('zebra-desk')).toEqual(['Zebra'])
    expect(found('zebra_desk')).toEqual(['Zebra'])
    expect(found('/Users/someone/code/zebra/file.ts')).toEqual(['Zebra'])
    expect(found('zebra.example')).toEqual(['Zebra'])
  })

  it('treats a change from lower case to upper case as a word break', () => {
    expect(found('deskZebra')).toEqual(['Zebra'])
    expect(found('ZebraDesk')).toEqual(['Zebra'])
    expect(found('zebraDesk')).toEqual(['Zebra'])
    expect(found('theZebraDesk')).toEqual(['Zebra'])
    expect(found('const myZEBRA = 1')).toEqual(['Zebra'])
  })

  it('finds a term after a digit or an acronym in an identifier', () => {
    expect(found('v2Zebra')).toEqual(['Zebra'])
    expect(found('interface IZebra {}')).toEqual(['Zebra'])
    expect(found('ZEBRADesk')).toEqual(['Zebra'])
    expect(found('USDZebraVault')).toEqual(['Zebra'])
  })

  it('does not take a change of case inside the term for a break', () => {
    expect(found('zeBra')).toEqual(['Zebra'])
    expect(found('myzeBra')).toEqual([])
    expect(found('Zebrafish')).toEqual([])
  })

  it('matches a term of several words across any white space, including a line break', () => {
    expect(found('the blue heron')).toEqual(['Blue Heron'])
    expect(found('the Blue\n   heron')).toEqual(['Blue Heron'])
    expect(found('blueheron')).toEqual([])
  })

  it('matches a term of several words joined as an identifier', () => {
    expect(found('BlueHeron')).toEqual(['Blue Heron'])
    expect(found('blueHeron')).toEqual(['Blue Heron'])
    expect(found('blue_heron')).toEqual(['Blue Heron'])
    expect(found('blue-heron')).toEqual(['Blue Heron'])
    expect(found('theBlueHeronDesk')).toEqual(['Blue Heron'])
    expect(found('blue. Heron')).toEqual([])
  })

  it('matches an entry that starts with * anywhere', () => {
    expect(found('okapi')).toEqual(['*Okapi'])
    expect(found('theokapis')).toEqual(['*Okapi'])
    expect(found('XOKAPIX')).toEqual(['*Okapi'])
    expect(found('0xokapi9')).toEqual(['*Okapi'])
    expect(found('redpanda, red_panda and RED  PANDA')).toEqual([
      '* Red Panda',
      '* Red Panda',
      '* Red Panda',
    ])
    expect(found('okap')).toEqual([])
  })

  it('reports a place once when a plain entry and its * twin both match', () => {
    const both = ['Zebra', '*Zebra'].map(compileTerm)
    expect(findTerms('a zebra and thezebras', both)).toEqual([
      { what: 'Zebra', line: 1, column: 3 },
      { what: '*Zebra', line: 1, column: 16 },
    ])
  })

  it('refuses an entry that is only a *', () => {
    expect(() => compileTerm('*')).toThrow(/no term/)
    expect(() => compileTerm('*   ')).toThrow(/no term/)
  })

  it('takes a hyphen in a term literally', () => {
    expect(found('the ibex-7 file')).toEqual(['Ibex-7'])
    expect(found('ibex7')).toEqual([])
  })

  it('takes punctuation in a term literally', () => {
    expect(found('see acme.io today')).toEqual(['ACME.io'])
    expect(found('see acmexio today')).toEqual([])
  })

  it('matches a term in a script without word breaks anywhere', () => {
    expect(found('この灯台は古い')).toEqual(['灯台'])
  })

  it('reports where each term starts', () => {
    expect(findTerms('first line\n  a zebra here', terms)).toEqual([
      { what: 'Zebra', line: 2, column: 5 },
    ])
  })

  it('finds nothing in clean text', () => {
    expect(found('decide the worst-case loss first')).toEqual([])
  })
})

describe('maskChecksums', () => {
  // Random-looking base64 that spells two of the made-up terms by chance.
  const body512 = 'xZebraQ' + 'a'.repeat(72) + 'okapi+/'
  const lockLine = `    resolution: {integrity: sha512-${body512}==}`

  it('blanks the body of a checksum and keeps every position', () => {
    const masked = maskChecksums(lockLine)
    expect(masked).toHaveLength(lockLine.length)
    expect(masked).toBe(`    resolution: {integrity: sha512-${'#'.repeat(88)}}`)
  })

  it('keeps a term that chance spelled inside a checksum out of the hits', () => {
    expect(body512).toHaveLength(86)
    expect(found(lockLine)).toEqual([])
    expect(found(`${lockLine}\n  zebra: 1.0.0`)).toEqual(['Zebra'])
  })

  it('knows the other checksum lengths', () => {
    for (const text of [
      `sha384-${'okapi+/A'.repeat(8)}`,
      `sha256-${'okapiZ9'.repeat(6)}a=`,
      `sha1-${'okapi/+'.repeat(3)}abcdef=`,
    ]) {
      expect(found(text), text).toEqual([])
    }
  })

  it('leaves text that only looks a little like a checksum alone', () => {
    expect(found('sha512-okapi')).toEqual(['*Okapi'])
    expect(found(`sha512-${'a'.repeat(80)}okapi==`)).toEqual(['*Okapi'])
    // Unmasked, the same body is searched like any other text.
    expect(found(`xsha512-${body512}==`)).toEqual(['Zebra', '*Okapi'])
    expect(found(`sha999-${body512}==`)).toEqual(['Zebra', '*Okapi'])
    expect(found(`sha512-${body512}==extra`)).toEqual(['Zebra', '*Okapi'])
    expect(found(`sha384-${'okapi+/A'.repeat(8)}okapi`)).toEqual([
      '*Okapi',
      '*Okapi',
      '*Okapi',
      '*Okapi',
      '*Okapi',
      '*Okapi',
      '*Okapi',
      '*Okapi',
      '*Okapi',
    ])
  })
})

describe('isGithubNoreply', () => {
  it('accepts both forms of a user noreply address', () => {
    expect(isGithubNoreply('1234+some-one@users.noreply.github.com')).toBe(true)
    expect(isGithubNoreply('someone@users.noreply.github.com')).toBe(true)
  })

  it('refuses everything else', () => {
    for (const email of [
      'someone@example.com',
      'noreply@github.com',
      'someone@users.noreply.github.com.example.com',
      '-someone@users.noreply.github.com',
      'some one@users.noreply.github.com',
      '',
    ]) {
      expect(isGithubNoreply(email), email).toBe(false)
    }
  })
})

describe('privatePathReason', () => {
  it('refuses the private directory at any depth', () => {
    expect(privatePathReason('docs-private/notes.md')).not.toBeNull()
    expect(privatePathReason('packages/x/docs-private/notes.md')).not.toBeNull()
  })

  it('refuses environment files but not the example', () => {
    expect(privatePathReason('.env')).not.toBeNull()
    expect(privatePathReason('.env.local')).not.toBeNull()
    expect(privatePathReason('services/sim/.env.production')).not.toBeNull()
    expect(privatePathReason('.env.example')).toBeNull()
  })

  it('lets ordinary paths through', () => {
    expect(privatePathReason('docs/RISK.md')).toBeNull()
    expect(privatePathReason('packages/params/src/env.ts')).toBeNull()
  })
})

describe('findSecretShapes', () => {
  // Built at run time so that this file holds nothing that looks like a secret.
  const key = '0x' + 'ab'.repeat(32)

  it('spots a private key assigned to a variable', () => {
    expect(findSecretShapes(`DEPLOYER_PRIVATE` + `_KEY=${key}\n`)).toHaveLength(1)
    expect(findSecretShapes(`{ "PRIVATE` + `_KEY": "${key}" }`)).toHaveLength(1)
  })

  it('spots a PEM private key', () => {
    expect(findSecretShapes('-----BEGIN EC ' + 'PRIVATE KEY-----')).toHaveLength(1)
  })

  it('leaves hashes and empty variables alone', () => {
    expect(findSecretShapes(`txHash: ${key}`)).toEqual([])
    expect(findSecretShapes('DEPLOYER_PRIVATE' + '_KEY=\n')).toEqual([])
  })

  // Each made up, and put together here, so that this file holds none of them whole.
  const joined = (...parts: string[]): string => parts.join('')
  const shapes: readonly (readonly [string, string])[] = [
    // A chat bot's token one character short of a real one's: a public scanner took it for one.
    ["a chat bot's token", joined('987654321', ':', 'AA', 'x'.repeat(32))],
    ["a chat service's token or webhook", joined('xox', 'b-', '1234567890-abcdefghij')],
    [
      "a chat service's token or webhook",
      joined('hooks.slack', '.com/services/', 'T0AB/B0CD/', 'q'.repeat(24)),
    ],
    [
      "a chat service's token or webhook",
      joined('discord', '.com/api/webhooks/', '123456789/', 'w'.repeat(40)),
    ],
    ["a code host's token", joined('gh', 'p_', 'a'.repeat(36))],
    ["a cloud's access key", joined('AK', 'IA', 'Q'.repeat(16))],
    ["a cloud's access key", joined('AI', 'za', 'k'.repeat(35))],
    ["a payment service's key", joined('sk', '_live_', 'z'.repeat(24))],
    ["an AI service's key", joined('sk-', 'ant-', 'api03-', 'y'.repeat(40))],
    ["a package registry's token", joined('np', 'm_', 'n'.repeat(36))],
    ["a mail service's key", joined('SG', '.', 'm'.repeat(22), '.', 'g'.repeat(43))],
    ["a node provider's key in an address", joined('mainnet.infura', '.io/v3/', 'f'.repeat(32))],
    ["a host's deploy token", joined('fo', '1_', 'd'.repeat(43))],
  ]
  for (const [what, text] of shapes) {
    it(`spots ${what}`, () => {
      expect(findSecretShapes(`const value = '${text}'`).map((hit) => hit.what)).toEqual([what])
    })
  }

  it('leaves alone what only looks a little like a token', () => {
    for (const text of [
      // A time of day, a chain id and a ratio.
      '12:34:56',
      '84532:1',
      // A webhook of the alert tests, whose id and secret are too short for a real one's.
      joined('https://discord', '.com/api/webhooks/1/a-secret?wait=true'),
      // A key that names itself as one but holds nothing like it.
      'sk_test_short',
    ]) {
      expect(findSecretShapes(text)).toEqual([])
    }
  })
})

describe('commit messages', () => {
  it('drops comment lines and everything below the scissors line', () => {
    const raw = [
      'feat: add a thing',
      '',
      'Body.',
      '# Please enter the commit message',
      '# ------------------------ >8 ------------------------',
      'diff --git a/x b/x',
    ].join('\n')
    expect(stripMessageComments(raw)).toBe('feat: add a thing\n\nBody.')
  })

  it('accepts Conventional Commits subjects', () => {
    for (const subject of [
      'feat: add the band function',
      'fix(params): round the upper limit up',
      'chore!: drop a setting',
      'Merge branch main',
    ]) {
      expect(subjectProblem(subject), subject).toBeNull()
    }
  })

  it('refuses other subjects', () => {
    for (const subject of ['add the band function', 'Feat: x', 'feat:x', 'feat(Params): x', '']) {
      expect(subjectProblem(subject), subject).not.toBeNull()
    }
    expect(subjectProblem(`feat: ${'x'.repeat(100)}`)).not.toBeNull()
  })
})

describe('git output', () => {
  it('reads an identity', () => {
    expect(parseIdent('Some One <1+someone@users.noreply.github.com> 1700000000 +0900')).toEqual({
      name: 'Some One',
      email: '1+someone@users.noreply.github.com',
    })
    expect(parseIdent('no email here')).toBeNull()
  })

  it('reads a raw diff', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    const zero = '0'.repeat(40)
    const raw = `:000000 100644 ${zero} ${a} A\0src/new file.ts\0:100644 160000 ${a} ${b} T\0lib/dep\0`
    expect(parseRawDiff(raw)).toEqual([
      { mode: '100644', blob: a, status: 'A', path: 'src/new file.ts' },
      { mode: '160000', blob: b, status: 'T', path: 'lib/dep' },
    ])
    expect(parseRawDiff('')).toEqual([])
  })

  it('tells binary content from text', () => {
    expect(isBinary(new Uint8Array([104, 105, 0, 1]))).toBe(true)
    expect(isBinary(new TextEncoder().encode('plain text'))).toBe(false)
  })
})
