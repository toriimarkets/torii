# Provenance

What in this repository was written for it, what comes from elsewhere, and where the numbers come from.

## Built from an empty repository

The repository was created empty on 15 November 2026 (Japan time). Every file in it was written from that day on. The commit history is the record: `main` is never rewritten, so the dates of its commits stand.

No source file was copied from an earlier project. The choice of tools follows the maintainers' earlier work: pnpm with pinned versions, ESLint and Prettier, vitest, Foundry with pinned submodules, and a secret scan in CI.

The code is written with Claude Code, an AI coding assistant, under the owner's direction. Commits made that way carry a `Co-Authored-By` trailer.

## What was built, by date

| Date (Japan time) | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-15        | Workspace scaffold and CI. The commit guard. `packages/params`: limit table, tick tables, band function, limit-expansion rule, scenario formulas, risk budget, instruments, session phases, test vectors. `services/sim`: session clock, random streams. `contracts`: `LimitTable`. The key script.                                                                                                                                                                                                                                               |
| 2026-11-15        | Commit guard: terms inside identifiers, entries that match anywhere. `contracts`: `TestUSDC`, `MarginVault`, `DeskLimits`, `DeskSettlement`, `ReconAttestor`, their tests, and the scripts to deploy, fund and run a first set of fills. `packages/params`: the contracts' arithmetic, the deployment parameters and vectors for both. First deployment to Base Sepolia.                                                                                                                                                                          |
| 2026-11-15        | After the first review of the contracts: an escape hatch that pays no profit and books no bad debt, opening tied to the statement of the day before, budget usage of a stock measured from its fill price to the scenario price, usage by rate for the index and the currency pair, session keys retired by signature. The explorer key under a name no tool reads by itself, with a test that asks the installed tools.                                                                                                                          |
| 2026-11-15        | The services, end to end on a local chain. `packages/runtime`: the scheduler and the logger. `packages/localchain`: a local chain in virtual time. `packages/marketdata`: the reference price and the hedgeable price. `services/sim`: the market, the exchange book, fourteen fictional liquidity providers, the events of the drills. `services/engine`, `services/risk`, `services/relayer`, `services/recon`, and `services/stack` with the demo in the terminal. The scenario tests of the four guarantees and of the same-direction budget. |

This table gains a row at each checkpoint.

## Third-party code

The contracts build on OpenZeppelin Contracts, listed with the submodules below.

Runtime dependencies of the TypeScript packages, with exact versions in `pnpm-workspace.yaml` and `pnpm-lock.yaml`:

| Package                                                                 | Licence                 | Used for                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| viem                                                                    | MIT                     | Talking to the chain, ABI encoding, EIP-712 hashes and signatures                                                                                                                                          |
| @noble/curves                                                           | MIT                     | Recovering who signed a digest. It is the curve code viem itself uses, at the version viem pins                                                                                                            |
| ws                                                                      | MIT                     | The stream of the open API. It is the version viem already brings                                                                                                                                          |
| react, react-dom                                                        | MIT                     | The web app                                                                                                                                                                                                |
| wagmi                                                                   | MIT                     | Connecting a wallet in the web app, and asking it to sign                                                                                                                                                  |
| @tanstack/react-query                                                   | MIT                     | Asking the open API again at intervals. wagmi needs it too                                                                                                                                                 |
| @fontsource-variable/newsreader, @fontsource-variable/schibsted-grotesk | OFL-1.1 (the typefaces) | The web app's two typefaces, served as files of its own: no request goes to a font service                                                                                                                 |
| lightweight-charts                                                      | Apache-2.0              | The Trade page's chart, bundled into the site. Its logo is off, and the chart's caption names TradingView, which made it, and links to tradingview.com, as its licence asks. It brings `fancy-canvas`, MIT |

viem brings its own dependencies, all under the MIT licence: `@noble/curves`, `@noble/hashes`, `@noble/ciphers`, `@scure/base`, `@scure/bip32`, `@scure/bip39`, `@adraffy/ens-normalize`, `abitype`, `eventemitter3`, `isows`, `ox` and `ws`. `@noble/curves` is imported directly as well: viem's own function for recovering a signer loads that code when it is called and waits for it, and a service whose time comes from a scheduler must not wait for anything the scheduler does not know of.

On Base Sepolia the services read the contracts through Multicall3, a contract that is deployed at `0xcA11bde05977b3631167028862bE2a173976CA11` on that chain as on many others, so that the reads of one decision are one request to a node. It is not part of this repository and nothing is sent to it but reads. A local chain has no such contract, so `contracts/test/Aggregate3.sol` stands in for it there. That file was written for this repository and answers the two functions the services use in the same way.

Development dependencies, with exact versions in `pnpm-workspace.yaml` and `pnpm-lock.yaml`:

| Package                                        | Licence    | Used for         |
| ---------------------------------------------- | ---------- | ---------------- |
| typescript                                     | Apache-2.0 | Type checking    |
| tsx                                            | MIT        | Running scripts  |
| vitest                                         | MIT        | Tests            |
| fast-check                                     | MIT        | Property tests   |
| eslint, @eslint/js, typescript-eslint, globals | MIT        | Linting          |
| prettier                                       | MIT        | Formatting       |
| @types/node                                    | MIT        | Type definitions |

Git submodules, each pinned to a release:

| Path                                   | Project                | Version | Licence           | Used for                                                                                                                                              |
| -------------------------------------- | ---------------------- | ------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts/lib/forge-std`              | forge-std              | v1.17.0 | MIT or Apache-2.0 | Contract tests and scripts only                                                                                                                       |
| `contracts/lib/openzeppelin-contracts` | OpenZeppelin Contracts | v5.7.0  | MIT               | Deployed code: the token base with permit, access control, the timelock, EIP-712 and signature checks, safe transfers and casts, the reentrancy guard |

The contracts in `contracts/src` were written for this repository. They import the OpenZeppelin parts named above and nothing else.

Third-party data, kept in the repository:

- **The network addresses of the United States.** `services/stack/data/us-addresses.bin` is made by `scripts/us-addresses.mjs` from DB-IP's IP to Country Lite, release 2026-11 (`dbip-country-lite-2026-11.csv.gz`, downloaded from [db-ip.com](https://db-ip.com/db/download/ip-to-country-lite) on 28 November 2026; SHA-256 of the download `e5c8459d638a272ece7f4d7cfa49dce18d91b4f403f6940ba9249bf0db3781fd`, and SHA-1 of the CSV in it `e2061015c43ec91c94a12191a6a613279eb94c0c`, as the release's page gives it). IP Geolocation by DB-IP, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). It is reduced to whether an address is in the United States, not listed, or elsewhere, and IPv6 is kept by /64: a /64 that holds an address of the United States counts as one. `us-addresses.json` beside it names the release, both checksums and the table's own, and the same download gives the same table, byte for byte. The open API reads it when it starts, and sends no visitor's address anywhere.

CI uses these GitHub Actions, each pinned to a commit: `actions/checkout`, `actions/setup-node`, `pnpm/action-setup`, `foundry-rs/foundry-toolchain`. It also downloads the gitleaks 8.30.1 binary (MIT) and checks it against its published SHA-256 before running it.

## Where the numbers come from

- **Daily price limits and tick sizes.** Transcribed from the Tokyo Stock Exchange's published trading rules, read on 14 November 2026. The rows of the daily limit table above 150,000 yen were read on 17 November 2026 from the exchange's page "Daily Price Limits", which gave 16 November 2026 as its last update.
- **Limit prices on the tick grid, and the limit-expansion rule.** From the same rules and from limit prices in the exchange's published notices. [RISK.md](RISK.md) gives the examples.
- **Seed prices.** Static numbers in config. No market data feed is connected. Everything after the seed is simulated.
- **Regression shapes.** Eight price shapes taken from historical two-day limit locks of large-cap stocks. They are shapes for simulated symbols, not statements about any company.
- **Risk budget and starting values.** Parameters of the simulation, chosen by the owner. The capital figure is a simulation parameter, not a statement about real funds.
