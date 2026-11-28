import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// End-to-end tests: real git repositories in a temporary directory, with this
// repository's hooks switched on and a made-up deny-list.

const hooksDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.githooks')
const NOREPLY = '1234+some-one@users.noreply.github.com'
const PRIVATE_EMAIL = 'some.one@example.com'

let sandbox = ''
let baseEnv: Record<string, string> = {}
let repoCount = 0

interface Result {
  ok: boolean
  output: string
}

function run(cwd: string, args: string[], extraEnv: Record<string, string> = {}): Result {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...baseEnv, ...extraEnv },
    encoding: 'utf8',
  })
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}` }
}

function must(result: Result): void {
  if (!result.ok) throw new Error(`test setup failed: ${result.output}`)
}

function makeRepo(email = NOREPLY, name = 'Some One'): string {
  repoCount += 1
  const dir = path.join(sandbox, `repo-${repoCount}`)
  mkdirSync(dir)
  must(run(dir, ['init', '-q', '-b', 'main']))
  must(run(dir, ['config', 'user.name', name]))
  must(run(dir, ['config', 'user.email', email]))
  must(run(dir, ['config', 'commit.gpgsign', 'false']))
  must(run(dir, ['config', 'core.hooksPath', hooksDir]))
  return dir
}

function stage(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  must(run(dir, ['add', '-A', '-f']))
}

interface CommitOptions {
  message?: string
  env?: Record<string, string>
  args?: string[]
}

function commit(dir: string, files: Record<string, string>, options: CommitOptions = {}): Result {
  stage(dir, files)
  const message = options.message ?? 'feat: add a file'
  return run(dir, ['commit', '-q', '-m', message, ...(options.args ?? [])], options.env)
}

function addRemote(dir: string): void {
  const remote = `${dir}-remote.git`
  must(run(sandbox, ['init', '-q', '--bare', '-b', 'main', remote]))
  must(run(dir, ['remote', 'add', 'origin', remote]))
}

beforeAll(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'guard-'))
  const denyList = path.join(sandbox, 'deny-list.txt')
  writeFileSync(denyList, '# made-up terms for the tests\nZebra\nBlue Heron\n灯台\n*Okapi\n')
  const gitConfig = path.join(sandbox, 'gitconfig')
  writeFileSync(gitConfig, '')
  baseEnv = {
    PATH: process.env.PATH ?? '',
    HOME: sandbox,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    DESK_DENY_LIST: denyList,
    DESK_GUARD_SKIP_GITLEAKS: '1',
  }
})

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

describe('pre-commit', () => {
  it('accepts a clean commit', () => {
    const repo = makeRepo()
    expect(commit(repo, { 'src/a.ts': 'export const a = 1\n' })).toMatchObject({ ok: true })
  })

  it('refuses a file in the private directory', () => {
    const repo = makeRepo()
    const result = commit(repo, { 'docs-private/notes.md': 'internal\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('holds private documents')
  })

  it('refuses an environment file and accepts the example', () => {
    const repo = makeRepo()
    expect(commit(repo, { '.env.example': 'RPC_URL=\n' }).ok).toBe(true)
    const result = commit(repo, { '.env': 'RPC_URL=https://rpc.example\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('environment files hold secrets')
  })

  it('refuses a deny-listed term in a file, in any letter case', () => {
    const repo = makeRepo()
    const result = commit(repo, { 'README.md': '# Title\n\nBuilt by zEbRa.\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('README.md: the deny-listed term "Zebra" (line 3')
  })

  it('accepts a deny-listed term inside a longer word', () => {
    const repo = makeRepo()
    expect(commit(repo, { 'README.md': 'zebras and thezebra\n' }).ok).toBe(true)
  })

  it('refuses a deny-listed term inside a camel-case or Pascal-case name', () => {
    const repo = makeRepo()
    const camel = commit(repo, { 'src/a.ts': 'export const deskZebraVault = 1\n' })
    expect(camel.ok).toBe(false)
    expect(camel.output).toContain('src/a.ts')
    must(run(repo, ['reset', '-q']))
    const pascal = commit(repo, { 'src/IZebraVault.sol': 'interface Clean {}\n' })
    expect(pascal.ok).toBe(false)
    expect(pascal.output).toContain('the path itself')
  })

  it('refuses an entry that starts with * anywhere, inside longer words too', () => {
    const repo = makeRepo()
    const result = commit(repo, { 'notes.md': 'the unokapilike thing\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('*Okapi')
    must(run(repo, ['reset', '-q']))
    expect(commit(repo, { 'notes.md': 'clean\n' }, { message: 'feat: add okapis' }).ok).toBe(false)
  })

  it('does not take a checksum in a lockfile for a term', () => {
    const repo = makeRepo()
    const body = 'xZebraQ' + 'a'.repeat(72) + 'okapi+/'
    const lock = `packages:\n  thing@1.0.0:\n    resolution: {integrity: sha512-${body}==}\n`
    expect(commit(repo, { 'pnpm-lock.yaml': lock }).ok).toBe(true)
  })

  it('refuses a term of several words that is split over two lines', () => {
    const repo = makeRepo()
    expect(commit(repo, { 'notes.md': 'the blue\nheron\n' }).ok).toBe(false)
  })

  it('refuses a term in a script without word breaks', () => {
    const repo = makeRepo()
    expect(commit(repo, { 'notes.md': 'この灯台は古い\n' }).ok).toBe(false)
  })

  it('refuses a deny-listed term in a path', () => {
    const repo = makeRepo()
    const result = commit(repo, { 'docs/zebra-notes.md': 'clean\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('(the path itself)')
  })

  it('refuses a deny-listed term in the branch name', () => {
    const repo = makeRepo()
    must(run(repo, ['checkout', '-q', '-b', 'feat/zebra-desk']))
    const result = commit(repo, { 'a.txt': 'clean\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('branch name')
  })

  it('refuses an author email that is not a GitHub noreply address', () => {
    const repo = makeRepo(PRIVATE_EMAIL)
    const result = commit(repo, { 'a.txt': 'clean\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('author email is not a GitHub noreply address')
    expect(result.output).not.toContain(PRIVATE_EMAIL)
  })

  it('refuses a private author email given on the command line', () => {
    const repo = makeRepo()
    const result = commit(
      repo,
      { 'a.txt': 'clean\n' },
      { args: [`--author=Some One <${PRIVATE_EMAIL}>`] },
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain('author email')
    expect(result.output).not.toContain('committer email')
  })

  it('refuses a private committer email given in the environment', () => {
    const repo = makeRepo()
    const result = commit(
      repo,
      { 'a.txt': 'clean\n' },
      { env: { GIT_COMMITTER_EMAIL: PRIVATE_EMAIL } },
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain('committer email')
  })

  it('refuses a deny-listed term in the author name', () => {
    const repo = makeRepo(NOREPLY, 'Zebra Team')
    const result = commit(repo, { 'a.txt': 'clean\n' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('author name')
  })

  it('refuses what looks like a private key', () => {
    const repo = makeRepo()
    const key = '0x' + 'cd'.repeat(32)
    const result = commit(repo, { 'config.ts': `const RELAYER_PRIVATE` + `_KEY = '${key}'\n` })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('looks like a private key')
  })

  it('does not scan binary files or files that are being deleted', () => {
    const repo = makeRepo()
    must(commit(repo, { 'keep.txt': 'clean\n', 'gone.txt': 'clean\n' }))
    must(run(repo, ['rm', '-q', 'gone.txt']))
    expect(commit(repo, { 'image.bin': 'Zebra\0\0\0' }).ok).toBe(true)
  })

  it('is refused when the deny-list is missing, unless that is allowed explicitly', () => {
    const repo = makeRepo()
    const missing = { DESK_DENY_LIST: path.join(sandbox, 'no-such-list.txt') }
    const refused = commit(repo, { 'a.txt': 'clean\n' }, { env: missing })
    expect(refused.ok).toBe(false)
    expect(refused.output).toContain('the deny-list is missing')
    const allowed = commit(
      repo,
      { 'a.txt': 'clean\n' },
      { env: { ...missing, DESK_GUARD_ALLOW_NO_DENY_LIST: '1' } },
    )
    expect(allowed.ok).toBe(true)
  })
})

describe('commit-msg', () => {
  it('refuses a deny-listed term in the message', () => {
    const repo = makeRepo()
    const result = commit(repo, { 'a.txt': 'clean\n' }, { message: 'feat: thank the Blue Heron' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('commit message: the deny-listed term "Blue Heron"')
  })

  it('refuses a subject that is not in Conventional Commits form', () => {
    const repo = makeRepo()
    const result = commit(repo, { 'a.txt': 'clean\n' }, { message: 'added a file' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('Conventional Commits')
  })
})

describe('pre-push', () => {
  it('accepts clean commits', () => {
    const repo = makeRepo()
    addRemote(repo)
    must(commit(repo, { 'a.txt': 'clean\n' }))
    expect(run(repo, ['push', '-q', 'origin', 'main']).ok).toBe(true)
    must(commit(repo, { 'b.txt': 'clean\n' }))
    expect(run(repo, ['push', '-q', 'origin', 'main']).ok).toBe(true)
  })

  it('refuses a commit that slipped past the other hooks', () => {
    const repo = makeRepo()
    addRemote(repo)
    must(commit(repo, { 'a.txt': 'clean\n' }))
    must(run(repo, ['push', '-q', 'origin', 'main']))
    must(commit(repo, { 'b.txt': 'a zebra\n' }, { args: ['--no-verify'] }))
    must(commit(repo, { 'b.txt': 'clean again\n' }))
    const result = run(repo, ['push', '-q', 'origin', 'main'])
    expect(result.ok).toBe(false)
    expect(result.output).toContain('b.txt: the deny-listed term "Zebra"')
  })

  it('refuses a commit with a private email or a deny-listed message', () => {
    const repo = makeRepo()
    addRemote(repo)
    must(
      commit(
        repo,
        { 'a.txt': 'clean\n' },
        {
          message: 'feat: for the zebra',
          args: ['--no-verify'],
          env: { GIT_AUTHOR_EMAIL: PRIVATE_EMAIL },
        },
      ),
    )
    const result = run(repo, ['push', '-q', 'origin', 'main'])
    expect(result.ok).toBe(false)
    expect(result.output).toContain('author email is not a GitHub noreply address')
    expect(result.output).toContain('message: the deny-listed term "Zebra"')
  })

  it('refuses a deny-listed term in the name of the pushed branch', () => {
    const repo = makeRepo()
    addRemote(repo)
    must(commit(repo, { 'a.txt': 'clean\n' }))
    const result = run(repo, ['push', '-q', 'origin', 'main:refs/heads/zebra'])
    expect(result.ok).toBe(false)
    expect(result.output).toContain('ref name')
  })

  it('refuses to rewrite or delete main', () => {
    const repo = makeRepo()
    addRemote(repo)
    must(commit(repo, { 'a.txt': 'clean\n' }))
    must(run(repo, ['push', '-q', 'origin', 'main']))
    must(run(repo, ['commit', '-q', '--amend', '-m', 'feat: a rewritten first commit']))
    const forced = run(repo, ['push', '-q', '--force', 'origin', 'main'])
    expect(forced.ok).toBe(false)
    expect(forced.output).toContain('main is never rewritten')
    const deleted = run(repo, ['push', '-q', 'origin', ':main'])
    expect(deleted.ok).toBe(false)
    expect(deleted.output).toContain('deleting main is refused')
  })

  it('lets other branches be rewritten', () => {
    const repo = makeRepo()
    addRemote(repo)
    must(commit(repo, { 'a.txt': 'clean\n' }))
    must(run(repo, ['push', '-q', 'origin', 'main:refs/heads/draft']))
    must(run(repo, ['commit', '-q', '--amend', '-m', 'feat: a rewritten draft']))
    expect(run(repo, ['push', '-q', '--force', 'origin', 'main:refs/heads/draft']).ok).toBe(true)
  })
})
