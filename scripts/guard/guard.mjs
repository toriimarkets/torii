#!/usr/bin/env node
// @ts-check
/**
 * Commit guard. The hooks in `.githooks/` run it:
 *
 *   pre-commit   checks the staged files, the commit identity and the branch name
 *   commit-msg   checks the commit message
 *   pre-push     checks every commit and ref about to leave the machine, and refuses to rewrite `main`
 *
 * It needs Node and git, and nothing from `node_modules`, so it works before the first install.
 * If anything goes wrong inside the guard, the commit or push is refused.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import {
  compileTerm,
  findSecretShapes,
  findTerms,
  isBinary,
  isGithubNoreply,
  parseDenyList,
  parseIdent,
  parseRawDiff,
  PRIVATE_DIR,
  privatePathReason,
  stripMessageComments,
  subjectProblem,
} from './rules.mjs'

/** @typedef {import('./rules.mjs').DenyTerm} DenyTerm */

const MAX_SCAN_BYTES = 20 * 1024 * 1024
const MAX_BUFFER = 1024 * 1024 * 1024
const GITLINK_MODE = '160000'
const MAIN_REF = 'refs/heads/main'
const ZERO_ID = /^0+$/
const NOREPLY_HINT =
  'Set it for this clone: git config user.email "<id>+<login>@users.noreply.github.com"'

/** @type {string[]} */
const problems = []

/**
 * @param {string[]} args
 * @returns {string}
 */
function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * @param {string[]} args
 * @returns {Buffer}
 */
function gitBytes(args) {
  return execFileSync('git', args, { maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * @param {string[]} args
 * @returns {string | null} The output, or null if git failed.
 */
function tryGit(args) {
  try {
    return git(args)
  } catch {
    return null
  }
}

/** @returns {DenyTerm[]} */
function loadTerms() {
  const root = git(['rev-parse', '--show-toplevel']).trim()
  const file = process.env.DESK_DENY_LIST ?? path.join(root, PRIVATE_DIR, 'deny-list.txt')
  if (!existsSync(file)) {
    if (process.env.DESK_GUARD_ALLOW_NO_DENY_LIST === '1') {
      console.error(
        `guard: no deny-list at ${file}. Continuing without one because DESK_GUARD_ALLOW_NO_DENY_LIST=1.`,
      )
      return []
    }
    problems.push(
      `the deny-list is missing (${file}). Maintainers: restore it, or point DESK_DENY_LIST at it. ` +
        'Contributors who were never given one: set DESK_GUARD_ALLOW_NO_DENY_LIST=1.',
    )
    return []
  }
  return parseDenyList(readFileSync(file, 'utf8')).map(compileTerm)
}

/**
 * @param {string} where
 * @param {string} text
 * @param {readonly DenyTerm[]} terms
 */
function checkText(where, text, terms) {
  for (const hit of findTerms(text, terms)) {
    problems.push(
      `${where}: the deny-listed term "${hit.what}" (line ${String(hit.line)}, column ${String(hit.column)})`,
    )
  }
}

/**
 * @param {string} role
 * @param {string} name
 * @param {string} email
 * @param {readonly DenyTerm[]} terms
 */
function checkPerson(role, name, email, terms) {
  if (!isGithubNoreply(email)) {
    problems.push(`${role} email is not a GitHub noreply address. ${NOREPLY_HINT}`)
  }
  checkText(`${role} name`, name, terms)
}

/**
 * @param {string} where A prefix such as `commit 1a2b3c4d5: `, or the empty string for staged files.
 * @param {import('./rules.mjs').RawEntry} entry
 * @param {readonly DenyTerm[]} terms
 */
function checkEntry(where, entry, terms) {
  const label = `${where}${entry.path}`
  const reason = privatePathReason(entry.path)
  if (reason) problems.push(`${label}: ${reason}`)
  checkText(`${label} (the path itself)`, entry.path, terms)
  if (entry.mode === GITLINK_MODE) return

  const size = Number(git(['cat-file', '-s', entry.blob]).trim())
  if (size > MAX_SCAN_BYTES) {
    problems.push(`${label}: larger than 20 MB, so it was not scanned`)
    return
  }
  const bytes = gitBytes(['cat-file', 'blob', entry.blob])
  if (isBinary(bytes)) return
  const text = bytes.toString('utf8')
  checkText(label, text, terms)
  for (const hit of findSecretShapes(text)) {
    problems.push(`${label}: looks like ${hit.what} (line ${String(hit.line)})`)
  }
}

/** Runs the full secret scanner on the staged changes when it is installed. CI runs it in any case. */
function scanStagedSecrets() {
  if (process.env.DESK_GUARD_SKIP_GITLEAKS === '1') return
  const probe = spawnSync('gitleaks', ['version'], { stdio: 'ignore' })
  if (probe.error || probe.status !== 0) return
  const scan = spawnSync(
    'gitleaks',
    ['git', '--pre-commit', '--staged', '--redact', '--no-banner', '--log-level', 'error'],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  )
  if (scan.status !== 0) {
    problems.push('gitleaks found what looks like a secret in the staged changes (see above)')
  }
}

function preCommit() {
  const terms = loadTerms()

  for (const [role, variable] of /** @type {const} */ ([
    ['author', 'GIT_AUTHOR_IDENT'],
    ['committer', 'GIT_COMMITTER_IDENT'],
  ])) {
    const ident = parseIdent(tryGit(['var', variable]) ?? '')
    if (!ident) {
      problems.push(`the ${role} identity is not set. ${NOREPLY_HINT}`)
      continue
    }
    checkPerson(role, ident.name, ident.email, terms)
  }

  const branch = tryGit(['symbolic-ref', '--short', '-q', 'HEAD'])?.trim()
  if (branch) checkText(`branch name "${branch}"`, branch, terms)

  const raw = git([
    'diff',
    '--cached',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-renames',
    '--diff-filter=ACMT',
  ])
  for (const entry of parseRawDiff(raw)) checkEntry('', entry, terms)

  scanStagedSecrets()
}

/** @param {string | undefined} file */
function commitMsg(file) {
  if (!file) throw new Error('commit-msg was called without the message file')
  const terms = loadTerms()
  const message = stripMessageComments(readFileSync(file, 'utf8'))
  checkText('commit message', message, terms)
  const problem = subjectProblem(message)
  if (problem) problems.push(`commit message: ${problem}`)
}

/**
 * @param {string} id
 * @param {readonly DenyTerm[]} terms
 */
function checkCommit(id, terms) {
  const short = id.slice(0, 9)
  const fields = git(['show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce%x00%B', id]).split('\0')
  const [authorName = '', authorEmail = '', committerName = '', committerEmail = ''] = fields
  const message = fields.slice(4).join('\0')
  checkPerson(`commit ${short}: author`, authorName, authorEmail, terms)
  checkPerson(`commit ${short}: committer`, committerName, committerEmail, terms)
  checkText(`commit ${short}: message`, message, terms)

  const raw = git([
    'diff-tree',
    '--root',
    '-r',
    '-m',
    '--no-commit-id',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-renames',
    '--diff-filter=ACMT',
    id,
  ])
  for (const entry of parseRawDiff(raw)) checkEntry(`commit ${short}: `, entry, terms)
}

/**
 * @param {string} id An annotated tag object.
 * @param {readonly DenyTerm[]} terms
 */
function checkTag(id, terms) {
  const body = git(['cat-file', 'tag', id])
  const tagger = /^tagger (.*)$/m.exec(body)
  const ident = tagger ? parseIdent(tagger[1] ?? '') : null
  if (ident) checkPerson(`tag ${id.slice(0, 9)}: tagger`, ident.name, ident.email, terms)
  checkText(`tag ${id.slice(0, 9)}`, body, terms)
}

/** @param {string} remote */
function prePush(remote) {
  const terms = loadTerms()
  const lines = readFileSync(0, 'utf8').split('\n')
  for (const line of lines) {
    if (line.trim() === '') continue
    const [localRef = '', localId = '', remoteRef = '', remoteId = ''] = line.trim().split(' ')
    checkText(`ref name "${remoteRef}"`, remoteRef, terms)
    if (localRef !== remoteRef) checkText(`ref name "${localRef}"`, localRef, terms)

    if (ZERO_ID.test(localId)) {
      if (remoteRef === MAIN_REF) problems.push('deleting main is refused: main is never rewritten')
      continue
    }

    const isNew = ZERO_ID.test(remoteId)
    if (remoteRef === MAIN_REF && !isNew) {
      const check = spawnSync('git', ['merge-base', '--is-ancestor', remoteId, localId], {
        stdio: 'ignore',
      })
      if (check.status === 1) {
        problems.push('this push is not a fast-forward of main: main is never rewritten')
      } else if (check.status !== 0) {
        problems.push('the remote tip of main is not known locally. Fetch first.')
      }
    }

    const range = isNew ? [localId, '--not', `--remotes=${remote}`] : [`${remoteId}..${localId}`]
    const listed = tryGit(['rev-list', ...range])
    if (listed === null) {
      problems.push(`could not list the commits to push to ${remoteRef}. Fetch first.`)
      continue
    }
    for (const id of listed.split('\n')) {
      if (id !== '') checkCommit(id, terms)
    }
    if (tryGit(['cat-file', '-t', localId])?.trim() === 'tag') checkTag(localId, terms)
  }
}

const [hook, ...rest] = process.argv.slice(2)
try {
  if (hook === 'pre-commit') preCommit()
  else if (hook === 'commit-msg') commitMsg(rest[0])
  else if (hook === 'pre-push') prePush(rest[0] ?? 'origin')
  else throw new Error('usage: guard.mjs <pre-commit|commit-msg|pre-push>')
} catch (error) {
  problems.push(
    `the guard itself failed: ${error instanceof Error ? error.message : String(error)}`,
  )
}

if (problems.length > 0) {
  console.error(`guard: refused (${hook ?? 'unknown hook'})`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
