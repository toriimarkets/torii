# Contributing

This is a testnet simulation. Read the banner in the [README](README.md) first: nothing here involves real stocks, derivatives or money.

## Setup

You need Node 22, pnpm 12 and Foundry.

```sh
git clone --recurse-submodules <this repository>
pnpm install
```

`pnpm install` switches on the commit hooks in `.githooks/`. Before your first commit, set a GitHub noreply address as your email for this clone:

```sh
git config user.email "<id>+<login>@users.noreply.github.com"
```

## The commit hooks

The hooks refuse a commit or a push that contains

- a file from `docs-private/` or an environment file other than `.env.example`,
- anything that looks like a private key,
- a term on the maintainers' private deny-list, in a file, a path, a commit message or a branch name,
- an author or committer email that is not a GitHub noreply address,
- a subject line that is not in Conventional Commits form,
- a rewrite of `main`.

The deny-list is not part of the repository. If you were never given one, set `DESK_GUARD_ALLOW_NO_DENY_LIST=1`. The other checks still run.

Before a push the hook also runs `pnpm lint` and `pnpm test:fast`, which is every test but the scenario tests of `services/stack` and the contracts' tests. Those two run in CI. A push that fails the linters or a fast test does not leave your machine.

How the list is matched, for maintainers who keep one:

- One entry per line. A line that starts with `#` is a comment. Letter case never matters.
- A plain entry matches whole words. A word ends at any character that is not a letter or a digit, and at a change of case inside an identifier. An entry `term` is found in `term_x`, `xTerm`, `TermX` and `ITerm`, and not in `terms`.
- The words of an entry may be joined by white space, by `_` or `-`, or by a change of case.
- An entry that starts with `*` matches anywhere, inside longer words too.
- An entry in a script without word breaks, such as Japanese, matches anywhere.
- Checksums of the form `sha512-...` are not searched. They are random text and cannot be reworded.

## Before you open a pull request

```sh
pnpm lint
pnpm test
```

If you changed `packages/params`, run `pnpm vectors` and commit the regenerated files. The contracts are tested against them.

If you changed a contract, run `pnpm contracts:coverage` as well. It fails below a floor.

## Style

- Small commits, [Conventional Commits](https://www.conventionalcommits.org/) subjects.
- Plain English, short sentences.
- Integers for every price and amount. Every rounding overstates risk.
- Simulated liquidity providers carry fictional names. Name no real institution.
