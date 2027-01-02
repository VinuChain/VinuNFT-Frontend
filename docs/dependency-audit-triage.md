# Dependency Audit Triage

`yarn audit:triage` runs `yarn audit --json --groups dependencies` and fails when
any severity exceeds the baseline in `scripts/audit-triage.js`. This document is
what the number means.

## Position

| Severity | Baseline (2026-12-25) | 2026-09-30 | 2026-09-24 | 2026-09-14 | 2026-09-01 | 2026-08-20 |
|---|---:|---:|---:|---:|---:|---:|
| Critical | 0 | 0 | 0 | 0 | 2 | 39 |
| High | 22 | 7 | 6 | 22 | 28 | 252 |
| Moderate | 23 | 5 | 5 | 26 | 28 | 153 |
| Low | 9 | 9 | 9 | 13 | 13 | 109 |
| **Total advisories** | **54** | **21** | **20** | **61** | **71** | **553** |
| Audited packages | 1574 | 1600 | 1687 | 1610 | 1652 | 2365 |

The dated sections below cover the changes between these columns.

The baseline is the exact observed count, so a newly published advisory against a
package that is still installed fails the gate. That is intended. The response is
to re-read this document and decide whether the new advisory is reachable — not
to raise the number.

## How the 482 advisories went away

Three different things, deliberately not summed into one figure.

### 1. Uninstalled — 91 advisories, 713 fewer packages

These roots had zero imports across `src/`, `gatsby-*.js`, `add_csp.js`,
`scripts/` and `test/`, and are gone from `package.json`:

| Root removed | Advisories it carried | Why it was dead |
|---|---:|---|
| `crypto-browserify` | 26 | `resolve.fallback` shim; a fallback only activates when a module requests the builtin, and none did |
| `net-browserify` | 18 | same |
| `tls-browserify` | 15 | same |
| `browserify-fs` | 4 | same |
| `sanitize-html` | 11 | sanitisation goes through `unified` + `rehype-sanitize` in `src/common/sanitize.js` |
| `gatsby-source-filesystem` | 8 | sourced `./src/pages` into GraphQL; no page runs a `graphql` query or `useStaticQuery` |
| `file-loader` | 6 | never referenced by a webpack rule |
| `ws` | 3 | one commented-out import |

Also removed with no advisories of their own: `assert`, `https-browserify`,
`stream-http`, `stream-browserify`, `os-browserify`, `path-browserify`,
`zlib-browserify`, `url-polyfill` (the rest of the inert fallback block),
`browserslist`, `recoil-persist`, `rehype-react`, `gatsby-plugin-csp` (the
plugins array uses `gatsby-plugin-csp-nonce`, a different package).

`buffer` and `process` were kept: both are supplied by `ProvidePlugin` and
`Buffer` is referenced in the emitted bundle.

**Compatibility evidence.** A webpack `resolve.fallback` entry only activates
when something requests the builtin, so `yarn clean && yarn build` either
succeeds — proving nothing needed them — or fails naming the requester. It
succeeds. That result is also the reachability proof used below: with no
fallbacks at all, nothing in the browser graph can `require("net")`,
`require("tls")`, `require("crypto")` or `require("http")`.

### 2. Reclassified, still installed — 2 advisories

`husky` (0 advisories) and `lint-staged` (2) moved from `dependencies` to
`devDependencies`. They are commit-hook tooling; they were never production
dependencies. They are still on disk, so this is a scoping change, not a
remediation, and it is 2 of the 482.

### 3. Upgraded within the declared range — the rest

No `package.json` range changed; this is a lockfile re-resolution.

| Package | Was | Now | Advisories |
|---|---|---|---:|
| `gatsby` | 5.13.7 | 5.16.1 | 324 -> 46 |
| `ethers` | 5.5.2 | 5.8.0 | 67 -> 11 |
| `@uiw/react-md-editor` | 3.9.3 | 3.25.6 | 58 -> 0 |
| `joi` | 17.5.0 | 17.13.6 | 2 -> 0 |
| `query-string` | 7.0.1 | 7.1.3 | 2 -> 1 |
| `react-hook-form` | 7.15.3 | 7.87.0 | 0 |
| `react-tooltip` | 4.2.21 | 4.5.1 | 1 |

`joi` mattered most here: it then validated hostile token metadata in
`src/common/nftInfo.js` (now checked without joi, by
`src/common/tokenMetadataSchema.js`), and 17.5.0 carried an uncaught `RangeError` on deeply
nested input through recursive `link()` schemas. `query-string` pulled
`decode-uri-component` from 0.2.0 to 0.2.2, closing the high-severity DoS on
`location.search` parsing.

**Compatibility evidence for the upgrade:** `yarn lint`, `yarn clean && yarn
build`, `yarn test` (578), `yarn verify:rendered` (145 in Chromium against the
built `public/`), `yarn verify:csp` (13) and `yarn verify:deployed` (every
frontend ABI view without arguments `eth_call`ed against deployed bytecode) all
pass. The rendered and deployed gates are the ones that would catch an `ethers`
behaviour change; the 145 browser tests drive buy, list, transfer, burn, mint
and bridge against the real build.

## The 71 that remain, and why each class is not exploitable here

As of 2026-09-01. The 2026-09-14 re-resolution, further down this document,
closed some advisories inside these classes; the reasoning for what is left is
unchanged.

### `gatsby` — 46, build toolchain only

`sharp`, `webpack`, `js-yaml`, `immutable`, `lodash`, `ajv`, `cross-spawn`,
`tmp`, `flatted`, `semver`, `serialize-javascript`, `path-to-regexp`, `cookie`,
`word-wrap`, `file-type`, `uuid`, `@parcel/reporter-dev-server`. What is
deployed is the static `public/` directory plus the serverless functions in
`src/api/`. No Gatsby process runs in production, and
`@parcel/reporter-dev-server` and `path-to-regexp`/`cookie` only exist inside
`gatsby develop`. Reaching any of these requires already being able to run the
build.

### `ethers` — 11

- `elliptic` low x9: **reachable, and confirmed in the shipped bundle.** The
  package name does not survive minification, so grepping for `elliptic` finds
  nothing; grepping for what it emits does. `public/app-*.js` contains
  elliptic's own curve preset — `("secp256k1",{type:"short",prime:"k256",...})`
  — next to `signing-key/5.8.0` constructing `new EC("secp256k1")`. There is no
  fixed version (`patched_versions: <0.0.0`); the advisory is the risky
  primitive itself. The only remediation is ethers 6, which signs with
  `@noble/curves` instead. This is the strongest concrete argument for that
  migration.
- `ws` high x1 + moderate x1: `WebSocketProvider` only. The app has no
  `WebSocketProvider` (`grep` in `src/` is empty) and reads through
  `JsonRpcProvider`/`StaticJsonRpcProvider` over HTTPS. `ws` needs `net`/`tls`, and the
  build resolves neither, so it is not in the browser bundle. The functions in
  `src/api/` load it through ethers but never open a `WebSocketProvider`.

### `eth-provider` — 5 (removed on 2027-01-01, see the end)

`ws` high x2 + moderate x1, `cookiejar` moderate x1 (via `xhr2-cookies`), `uuid`
moderate x1. All are the Node transport half of the package; the browser build
uses the injected wallet provider. Same fallback proof: `ws` and `xhr2-cookies`
cannot be in a graph that resolves no `net`, `tls` or `http`.

### `styled-components` build plugin — 5, incl. both criticals

`react-drag-drop-files` (4, uninstalled 2026-12-25) and `web3modal` (1) both pull
`styled-components` -> `@babel/traverse` critical and
`babel-plugin-styled-components` -> `lodash`. `@babel/traverse`'s arbitrary code
execution requires an attacker to control source code being *compiled*; the
plugin runs at build time over this repository's own source. No NFT content, no
route parameter and no API response ever reaches a Babel compile. Both criticals
are closed as of 2026-09-14: `@babel/traverse` now resolves to 7.29.8 in the
same range.

### `uuid` moderate x2 (`react-tooltip`, and `eth-provider` until 2027-01-01)

Missing buffer bounds check in v3/v5/v6 **when `buf` is provided**. Nothing in
`src/` calls `uuid`; the callers use v4 with no `buf`. The fix is uuid 11, well
outside their declared ranges.

### `@babel/runtime` moderate x2 (`@geoffcox/react-splitter`, uninstalled 2026-12-25, and `gatsby-plugin-react-helmet`)

ReDoS in transpiled `.replace` with named capturing groups. It fires only when
attacker-controlled input reaches such a call; the helmet plugin transpiles tag
props built from validated route parameters (`src/common/socialPreview.js`).
`@geoffcox/react-splitter` reached the bundle only through the HTML editor,
which was deleted as unreachable UI, and has since been uninstalled (see
2026-12-25).

### `query-string` -> `decode-uri-component` moderate x1

Closed for the app on 2026-09-24: `src/pages/nft/index.js` parses
`location.search` with the platform's `URLSearchParams`, and `query-string` is no
longer a dependency. The advisory stays open because `gatsby` still depends on
`query-string` 6 -> `decode-uri-component` 0.2.2, and Gatsby only imports it in
its `gatsby develop` 404 page (`internal-plugins/dev-404-page`), which is not in
the production build.

## Deferred, with the reason

These are the upgrades not taken.

- **ethers 5 -> 6.** Rewrites `ethers.utils.*`, `ethers.providers.*` and
  `BigNumber` across essentially every file in `src/`. It is the only fix for the
  9 `elliptic` advisories. (The Alchemy host move it once implied is done:
  `src/common/provider.js` already targets `eth-mainnet.g.alchemy.com`.)
- **`@uiw/react-md-editor` 3 -> 4.** Now carries 0 advisories at 3.25.6, so this
  is currency, not remediation.
- **`web3modal` -> `@reown/appkit`.** `web3modal` 1.x is deprecated upstream. It
  carries no open advisory.
- **`prismjs`.** Pinned by `refractor` at `~1.25.0`. It carries no advisory in
  the current audit, and it is editor-only regardless: third-party NFT bodies
  render through `HTMLViewer`/`MarkdownViewer`
  (`src/pages/nft/index.js`), so the highlighter only ever sees the creator's own
  input in `MultiEditor.js`. No `resolutions` override was added.

## Other mitigations in this repo

- Pinata writes moved out of the browser bundle to `src/api/upload-ipfs.js`; the
  client no longer reads a public `GATSBY_*JWT*` value.
- The upload function requires a payload-digest-bound wallet signature from an
  allowlisted wallet and applies per-wallet/IP/global rate limits before using
  the server-held JWT.
- The PHP social-preview route that fetched user-controlled NFT metadata was
  removed.
- HTML sanitisation does not expand the default schema with `style` tags,
  `style` attributes or `data:` URLs.
- `img-src` names the configured IPFS gateway origins instead of every `https:`
  host, and `form-action 'none'` is set.

## Baseline moved 28 -> 32 moderate on 2026-09-03: `qs`

Four moderate advisories appeared with no dependency change — `git diff` on
`yarn.lock` is empty across the branch that raised this, so the tree is
identical and the advisory database moved, not the code.

All four are `qs`, which enters only through `gatsby` -> `express` and
`gatsby` -> `body-parser`, i.e. the dev server:

```
gatsby@5.16.1
├─┬ body-parser@2.3.0 └── qs@6.16.0
└─┬ express@4.22.2    ├─┬ body-parser@1.20.6 └── qs@6.15.3 deduped
                      └── qs@6.15.3
```

Nothing in `src/` imports `qs`, and it is absent from the built bundle. The
deployed artifact is the static `public/` directory plus the serverless functions
in `src/api/`, none of which run Express. That is the same unreachable class as
the build-only modules already carried above, so the baseline is ratcheted rather
than the gate disabled.

Route query strings in this app are parsed by `URLSearchParams`, not `qs`.

## Baseline moved down on 2026-09-14: lockfile re-resolution

On `main` the gate reported high 33 against a baseline of 28, failing every
branch. The response was the one section 3 used, not a higher number: re-resolve
`yarn.lock` inside the ranges `package.json` already declares. No range changed.

| Package | Was | Now | Closed |
|---|---|---|---|
| `@babel/traverse` | 7.16.7 | 7.29.8 | the critical: code execution when compiling crafted source |
| `js-yaml` | 3.14.1 | 3.15.2 | high x3, moderate x2: merge-key CPU exhaustion, prototype pollution |
| `flatted` | 3.2.4 | 3.4.4 | high x2: `parse()` prototype pollution and unbounded recursion |
| `semver` | 7.3.5 | 7.8.5 | high x1: ReDoS |
| `cross-spawn` | 7.0.3 | 7.0.6 | high x1: ReDoS |
| `lodash` | 4.17.21 | 4.17.23 / 4.18.1 | moderate x1: `_.unset`/`_.omit` prototype pollution |

The gate counts each advisory once per vulnerable install, so the table does
not sum to the change in the Position row.

### The high advisories that remain

Every one has its fix outside the range that pulls it in, so no re-resolution
reaches it:

- Under `gatsby`, build toolchain only (same class as the `gatsby` section
  above): `immutable` 3.7.6 (`~3.7.6`, fixed in 3.8.3), `lodash` 4.17.23
  (`~4.17.0`, fixed in 4.18.0), `path-to-regexp` 0.1.12 (exact pin, fixed in
  0.1.13), `serialize-javascript` 5.0.1 (`^5.0.1`, fixed in 7.0.3), `sharp`
  0.32.6 (`^0.32.6`, fixed in 0.35), `tmp` 0.0.33 (`^0.0.33`, fixed in 0.2.6).
- `ws` 8.18.0 (exact pin by `ethers`) and 8.9.0 (exact pin by `eth-provider`):
  the Node WebSocket transport covered in the `ethers` and `eth-provider`
  sections above, not in the browser bundle.

Closing these needs a `resolutions` override or a root upgrade (`gatsby`,
ethers 6), each with its own compatibility run.

**Compatibility evidence:** `yarn install --frozen-lockfile` on Node 22 without
`--ignore-engines`, `yarn lint`, `yarn test`, `yarn build`, `yarn verify:csp`
and `yarn verify:rendered` (Chromium against the built `public/`) all pass.
`yarn audit:triage` returned identical counts on two consecutive runs before the
baseline was lowered, so the new numbers are not a partial audit response.

## Baseline moved down on 2026-09-24: `resolutions` overrides

The overrides the 2026-09-14 section called for. Each pins a patched release
that is API-compatible with the parent's use, inside the same major where one
exists:

| Package | Was | Now | Parent pinning the old one |
|---|---|---|---|
| `immutable` | 3.7.6 | 3.8.4 | `gatsby` > `@ardatan/relay-compiler` (`~3.7.6`) |
| `lodash` | 4.17.23 | 4.18.1 | `gatsby` > `@graphql-codegen/plugin-helpers` (`~4.17.0`) |
| `path-to-regexp` | 0.1.12 | 0.1.13 | `gatsby` (exact pin) |
| `qs` | 6.15.3 | 6.16.0 | `gatsby` > `express` (`~6.15.1`) |
| `serialize-javascript` | 5.0.1 | 7.1.1 | `gatsby` > `css-minimizer-webpack-plugin` (`^5.0.1`) |
| `tmp` | 0.0.33 | 0.2.7 | `gatsby-cli` > `inquirer` > `external-editor` (`^0.0.33`) |
| `cookie` | 0.5.0 | 0.7.2 | `gatsby` (`^0.5.0`) |
| `webpack` | 5.98.0 | 5.104.1 | `gatsby` (`~5.98.0`); the lowest patched release, not latest |
| `ws` | 8.9.0 / 8.18.0 | 8.21.3 | `eth-provider`, `ethers` (exact pins) |
| `uuid` | 7.0.3 / 8.3.2 / 9.0.0 | 11.1.1 | `react-tooltip`, `gatsby`, `eth-provider`; `v4()`, plus `v5()` in Gatsby's `createNodeId`, none with a `buf` |

`serialize-javascript` 7 declares `node >=20`, so `engines` moves from
`>=18 <23` to `>=20 <23`. CI already builds on Node 20, and Node 18 has been
end-of-life since April 2025.

In-range re-resolution, no override: `ajv` 6.12.6 / 8.8.2 -> 6.15.0 / 8.20.0,
`@babel/runtime` 7.16.7 / 7.17.9 -> 7.29.7, `word-wrap` 1.2.3 -> 1.2.5,
`cookiejar` 2.1.3 -> 2.1.4.

`uuid` is the one override that reaches the browser bundle: `react-tooltip`
calls `uuid.v4()` in the constructor of every `ReactTooltip`, which each
listing group mounts, so the buy and listing journeys in `verify:rendered`
exercise it.

### What remains, and why

- `sharp` high x2 (libvips/libheif). The fix is 0.35, and `gatsby build` then
  fails `ENGINE.VALIDATION`: Gatsby copies sharp's native addon into its
  rendering engine without the `@img/sharp-libvips-*` shared library that
  sharp >= 0.33 loads from a separate package. `gatsby-sharp` pins `^0.32.6` on
  the latest Gatsby (5.16.1). No plugin here processes images
  (`gatsby-plugin-sharp`/`gatsby-plugin-image` are not installed), so no input
  reaches libvips.
- `file-type` moderate (ASF parser loop). The fix is 21, ESM-only, under
  `gatsby-core-utils`' CommonJS `require`. It only sniffs files Gatsby downloads
  at build time, and this site downloads none.
- `decode-uri-component` moderate. The fix is 0.5, ESM-only, under the CommonJS
  `query-string` 6 inside Gatsby (dev-server 404 page only); the app's own use
  moved to `URLSearchParams`. See the `query-string` section above.
- `@parcel/reporter-dev-server` moderate. `gatsby-parcel-config` pins the whole
  Parcel family at exactly 2.8.3; overriding one member splits it, and the dev
  server reporter never runs in `gatsby build`.
- `elliptic` low x9. No patched version exists; the fix is ethers 6 (see
  "Deferred, with the reason").

**Compatibility evidence:** `yarn install --frozen-lockfile` after removing
`node_modules`, `yarn lint`, `yarn test`, `yarn clean && yarn build`,
`yarn verify:csp`, `yarn verify:rendered` (230 in Chromium) and
`yarn verify:deployed` all pass, and a console and network pass over the main
pages matched the pre-change build.

## Baseline moved on 2026-09-30: in-range re-resolution, high 6 -> 7

Advisories published after the 2026-09-24 ratchet pushed the audit to high 22,
moderate 11. Every one with a patched release inside the declared range is
closed by a lockfile re-resolution, with no `package.json` change:

| Package | Was | Now | Parent | Where it runs |
|---|---|---|---|---|
| `joi` (high, `Joi.string().isoDate()` regex backtracking; no `isoDate` rule here) | 17.13.6 | 17.13.8 | direct (`^17.4.2`) | **browser**: price and form validation (`src/common/schemas.js`, `ListModal`, `EditModal`) and token-metadata validation (`src/common/nftInfo.js`; since then checked without joi) |
| `fast-uri` (high, host confusion) | 3.1.6 | 3.1.8 | `ajv` 8 under `webpack`/`schema-utils` and `eslint` | build and lint only: validates webpack options, never user input |
| `brace-expansion` (high x2, moderate) | 1.1.18 | 1.1.21 | `minimatch` 3 | build and lint glob matching |
| `engine.io` (high, protocol DoS) | 6.6.9 | 6.6.11 | `gatsby` > `socket.io` | `gatsby develop` only |
| `multer` (moderate, aborted-upload DoS) | 2.3.0 | 2.4.0 | `gatsby` (`^2.0.1`) | `gatsby develop` only |
| `moment` (moderate, locale path traversal) | 2.30.1 | 2.31.0 | `gatsby` | build and dev server |

`multer` 2.4.0 dropped `concat-stream`, which removes `concat-stream` and
`typedarray` from the lockfile.

The one advisory without an in-range fix raises the high baseline from 6 to 7:
`webpack-dev-middleware` 5.3.4 (path traversal, GHSA-g84c-rxfj-3j2c). The fix
is 7.4.6, two majors past Gatsby's own `^5.3.4`, and the middleware only runs
inside `gatsby develop`, bound to the developer's machine. No Gatsby process
runs in production, and CI never starts the dev server, so an override would
ship unverified.

`sharp`, `file-type`, `decode-uri-component`, `@parcel/reporter-dev-server`
and `elliptic` stay deferred for the reasons in the 2026-09-24 section: Gatsby
5.16.1 is still the latest release and still pins the same parents, and
`elliptic` still has no patched version.
`sharp` 0.35.5, published after that section, was re-tested with a
`resolutions` pin: `gatsby build` still fails `ENGINE.VALIDATION` for the same
reason.

## Baseline moved on 2026-10-07: in-range re-resolution, high 7 -> 26

Newly published advisories (yarn audit counts one per dependency path) pushed
the audit to critical 2, high 29, moderate 11. In-range lockfile
re-resolutions, with no `package.json` change, closed the critical pair and
some high/moderate:

| Package | Was | Now | Where it runs |
|---|---|---|---|
| `proxy-addr` (critical) | 2.0.7 | 2.0.8 | `gatsby develop` (express) |
| `shell-quote` (critical) | 1.10.0 | 1.12.0 | `gatsby develop` launch-editor |
| `compression` (high) | 1.8.1 | 1.8.2 | `gatsby develop` / `gatsby serve` |
| `source-map-js` (high) | 1.2.1 | 1.2.2 | postcss, build time |
| `serialize-javascript` 7 (low) | 7.1.1 | 7.1.2 | webpack terser, build time |
| `postcss-selector-parser` 7 (moderate) | 7.1.5 | 7.1.6 | cssnano, build time |

GitHub classes every alert in this repo as runtime scope, because `yarn.lock`
does not distinguish dev from production dependencies. "Runtime" in the
alert list therefore means "in the lockfile", not "in the shipped bundle"; the
bundle is judged separately below.

### Open Dependabot alerts after the 2026-10-07 follow-up

| # | Package | Sev | In the shipped bundle? | Status |
|---|---|---|---|---|
| 39, 29, 24 | `sharp` 0.32.6 (fix 0.35.x) | high | No. Gatsby build only; no image plugin runs, and no SVG reaches librsvg/libvips | Deferred: 0.35.5 fails `gatsby build` with `ENGINE.VALIDATION` (re-tested with a `resolutions` pin); `gatsby-sharp` pins `^0.32.6` |
| 38 | `sprintf-js` 1.0.3 (no fix) | medium | No. `argparse` under `js-yaml` 3, parsing this repo's own YAML | Deferred: no patched version; precision specifiers never come from untrusted input |
| 37 | `@graphql-tools/utils` 8.13.1, 9.2.1 (fix 12.0.1) | high | No. Gatsby's GraphQL codegen at build time; `mergeDeep` is only reachable with attacker-aliased subgraph responses, and there is no gateway | Deferred: 12 is ESM-only (`"type": "module"`) under CommonJS `require` in Gatsby's codegen |
| 36 | `postcss-selector-parser` 6.1.4 (fix 7.1.6) | medium | No. css-loader and cssnano at build time, over this repo's own CSS | **Fixed** by a `resolutions` pin to 7.1.6 |
| 35 | `http-cache-semantics` 4.2.0 (no fix) | high | No. `got`/`cacheable-request` in Gatsby's build-time downloads, no shared cache | Deferred: no patched version; cross-user disclosure needs a shared HTTP cache |
| 34 | `braces` 3.0.3 (no fix) | high | No. `micromatch` under `lint-staged` and `chokidar` under `gatsby develop`, with patterns from config | Deferred: no patched version; patterns are not attacker-supplied |
| 33 | `webpack-dev-middleware` 5.3.4 (fix 7.4.6) | high | No. `gatsby develop` only | Deferred: two majors past Gatsby's `^5.3.4`; see 2026-09-30 |
| 25 | `decode-uri-component` 0.2.2 (fix 0.5.0) | medium | No. `gatsby` > `query-string` 6, dev-server 404 page | Deferred: 0.5 is ESM-only under a CommonJS `require` |
| 15 | `file-type` 16.5.4 (fix 21.3.1) | medium | No. Sniffs files Gatsby downloads at build time; this site downloads none | Deferred: 21 is ESM-only under `gatsby-core-utils` |
| 8 | `elliptic` 6.6.1 (no fix) | low | **Yes.** Confirmed in the shipped bundle (see the `ethers` section) | Deferred until the ethers 6 migration; no patched version exists |
| 7 | `@parcel/reporter-dev-server` 2.8.3 (fix 2.16.4) | medium | No. `gatsby develop` only | Deferred: `gatsby-parcel-config` pins the whole Parcel family at 2.8.3 |

`postcss-selector-parser` 6 -> 7 for css-loader was checked by building before
and after: the emitted `public/styles.*.css` is byte-identical.

Alerts are not dismissed here; that is the repository owner's call. `elliptic`
is the only entry above that is reachable from the browser: its advisory
describes the primitive itself, it is low severity, and no version patches it.
The baseline is set to the observed counts (low 9, moderate 7, high 26,
critical 0); the next new advisory must be triaged, not absorbed.

## Baseline moved down on 2026-10-24: in-range re-resolution, low 16 -> 9, moderate 11 -> 5, high 22 -> 19

Advisories published after the 2026-10-07 baseline took the gate to low 16,
moderate 11 (high 22 was still under its ceiling of 26). Every new one has a
patched release inside the declared range, so a lockfile re-resolution (no
`package.json` change, no added or duplicated packages) closes it:

| Package | Was | Now | Advisory | Where it runs |
|---|---|---|---|---|
| `fast-uri` (low x6, moderate x6, one per path) | 3.1.8 | 3.1.9 | GHSA-333x-w4r6-6crp, GHSA-xhq7-xmqj-769h, GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr | build and lint only: `ajv` 8 under `webpack`/`schema-utils` and `eslint`, validating tool options, never user input |
| `serialize-javascript` 7 (low) | 7.1.2 | 7.1.4 | GHSA-m5mm-p8h7-m29v | webpack terser, build time |
| `body-parser` (high x2) | 2.3.0 / 1.20.6 | 2.4.0 / 1.20.9 | GHSA-27r3-jxmh-p828 | `gatsby develop` (express) only; the deployed `public/` runs no Express |
| `multer` (high) | 2.4.0 | 2.5.0 | GHSA-q7qp-rjg7-q26m | `gatsby develop` only |

The `body-parser` bump moved `qs` to 6.16.x, `content-type` and `iconv-lite` to
their newest in-range patch; `qs` stays inside the existing `^6.16.0` override.

### New advisories that stay open

Both are in packages already deferred above, with the same reachability:

- `sharp` high x9 (three new advisories, three paths each): GHSA-f88m-g3jw-g9cj
  (libvips), GHSA-rgj7-g3m4-5g8c (libheif), GHSA-wq5f-xc86-pv6w (librsvg). All
  are native-library parsers of image input. `gatsby-plugin-sharp` and
  `gatsby-plugin-image` are not installed, nothing in `src/` or the `gatsby-*.js`
  files references `sharp`, and the site downloads no images at build time, so
  no input reaches libvips, libheif or librsvg. The fix is `sharp` >= 0.35.x,
  which still fails `gatsby build` with `ENGINE.VALIDATION` (see 2026-09-24).
- `http-cache-semantics` high (GHSA-ch52-4w7c-c8xp), now counted on four paths
  (it was one alert in the 2026-10-07 table): `got`/`cacheable-request` in
  Gatsby's build-time downloads. Disclosure needs a shared HTTP cache serving
  several users; there is none. No patched version exists.

Everything else still open (`@graphql-tools/utils`, `webpack-dev-middleware`,
`elliptic`, `decode-uri-component`, `file-type`, `@parcel/reporter-dev-server`)
is unchanged from the 2026-10-07 table. `braces` and `sprintf-js` no longer
appear in the audit. The baseline is now the exact observed count (low 9,
moderate 5, high 19, critical 0).

## Baseline re-set on 2026-12-18: in-range re-resolution, high 32 -> 16, critical 3 -> 0, moderate 59 -> 19

Advisories published since 2026-10-24 had taken `main` to low 9, moderate 59,
high 32, critical 3, so the gate was already red. A lockfile re-resolution
(no `package.json` change, no added or duplicated packages) closes every one
that has a patched release inside the declared range:

| Package | Was | Now | Where it runs |
|---|---|---|---|
| `cross-spawn` (alerts 47, 51) | 7.0.6 | 7.1.2 | build and lint tooling |
| `engine.io` (alerts 45, 48) | 6.6.11 | 6.6.13 | `gatsby develop` socket server |
| `ws` (alert 46) | 8.21.3 | 8.23.3 | `gatsby develop`, within the `^8.21.0` override |
| `terser` (alert 44) | 5.51.2 | 5.51.4 | webpack minifier, build time |
| `semver` 5 / 6 / 7 (alert 55 and the 6.x and 7.x advisories) | 5.7.2 / 6.3.1 / 7.8.5 | 5.7.3 / 6.3.2 / 7.8.6 | build tooling |
| `joi` | 17.13.8 | 17.13.9 | runtime, in the browser bundle: validates the mint, transfer, list and buy forms and addresses; direct dependency, same major. The advisory is `email({ multiple })`, which `src` never calls |
| `follow-redirects` | 1.16.1 | 1.16.3 | build-time downloads |
| `qs` | 6.16.0 | 6.17.2 | inside the existing `^6.16.0` override |

### Still open (alerts 42, 49, 50, 52, 53, 54)

- `decode-uri-component` (alert 42, high): the fix, 0.5.1, is ESM-only.
  Gatsby's `query-string` 6 calls `require("decode-uri-component")` as a function;
  with 0.5.1 that `require` returns `{ __esModule, default }` (checked on Node
  22), so an override would break it. Only `query-string` 10 drops the
  dependency; it is Gatsby's own, not ours. Deferred.
- `css-what` (alerts 52-54, moderate): reached through
  `css-select` 4 on three build-time routes (`node-html-parser`, `gatsby-cli >
  pretty-error > renderkid`, and `css-minimizer-webpack-plugin > cssnano > svgo`),
  which need `css-what` 6; the fix is two majors away. Each advisory counts once
  per route (9 moderate). Build time, parsing our own HTML. Deferred.
- `glob` (alert 49, moderate): fix is 14.0.6, seven majors past the glob 7 that Gatsby
  and Babel tooling call (mostly `glob.sync`). Build tooling (5 moderate). Deferred.
- `webpack-dev-middleware` (alert 50, high): `gatsby develop` only, two majors
  past Gatsby's `^5.3.4` (see 2026-09-30). Deferred.

The baseline is now the exact observed count (low 9, moderate 19, high 16,
critical 0). Moderate rises from 5 because new advisories on `css-what` (9) and
`glob` (5), published after 2026-10-24, are deferred above; high falls from 19
to 16 (`http-cache-semantics` no longer appears, `decode-uri-component` adds
one). `sharp` (9 high), `@graphql-tools/utils` (5 high), `file-type` (3),
`@parcel/reporter-dev-server` (1) and `elliptic` (9 low) are unchanged from the
2026-10-24 section. `qs` 6.17.2 and `ws` 8.23.3 sit outside `body-parser` and
`socket.io-adapter` pins but inside our `resolutions`; both run in
`gatsby develop` only.

## 2026-12-24

Re-resolved inside the declared ranges: `postcss-selector-parser` 7.1.8
(alert 57, resolution floor raised), `axios` 1.21.1 (through Gatsby's `^1.6.4`)
and `http-cache-semantics` 4.3.0 (advisory GHSA-f27v).

`domutils`, counted by the gate: five advisories (GHSA-42h4, 67qx, 5pwf, f3vc,
pvqx; 6 high, 9 moderate by path) on 2.8.0. The fix is 4.1.0 and `css-select` 4
needs `^2.8.0`. Every route is build tooling parsing our own HTML. Deferred.

Alert 56 (GHSA-qx47, `find`/`findAll`) is not in the gate count: it is on
`domutils` 3.x under our devDependency `htmlparser2` 9, and the gate reads only
`dependencies`. It is fixable by moving to `htmlparser2` 12, a major that needs
Node 20.19+. `add_csp.js` uses only the tokenizer, so it is deferred.

The baseline is the observed count: low 9, moderate 23, high 22, critical 0.
Moderate is 19 + 9 (`domutils`) - 5 (`glob`, which the audit no longer reports,
so its entry above is closed). High is 16 + 6 (`domutils`).

## 2026-12-24, later: `axios` GHSA-26pv-57r2-4g6r

`axios` re-resolved inside Gatsby's `^1.6.4`, from 1.21.1 to 1.23.0 (lockfile
only). This closes GHSA-26pv-57r2-4g6r (`allowAbsoluteUrls` bypass; patched
`>=1.22.0`), which reached `yarn audit` after the 1.21.1 bump above and took
moderate to 24. 1.23.0 also drops its `proxy-from-env` dependency. The
baseline is unchanged at low 9, moderate 23, high 22, critical 0.

## 2026-12-25: eight unused or replaced dependencies removed

| Root removed | Why |
|---|---|
| `ace-builds`, `react-ace`, `@geoffcox/react-splitter` | only the deleted HTML editor used them |
| `react-drag-drop-files`, `react-modal` | imported by nothing |
| `@fortawesome/fontawesome-svg-core`, `@fortawesome/free-solid-svg-icons`, `@fortawesome/react-fontawesome` | drew two icons, now inline SVGs in `TransactionNotifications.js` and `mint.js` |

`yarn.lock` loses 21 entries and gains or upgrades none. Audited packages fall
from 1596 to 1574. The advisory counts do not move, because none of the removed
packages carries an open advisory: every one still counted comes in through
`gatsby` (45) or `ethers` (9). The baseline therefore already equals the
observed count and stays at low 9, moderate 23, high 22, critical 0.
`styled-components` now enters only through `web3modal`.

## 2026-12-30: ua-parser-js 1.0.42

[GHSA-xmcr-vgrj-vxj8](https://github.com/advisories/GHSA-xmcr-vgrj-vxj8)
added three moderate entries on the same locked version, 1.0.41. All three
paths run through Gatsby's GraphQL code generation and `fbjs` 3.0.5.
Two reach `fbjs` through the Relay compiler directly and one through
`relay-runtime`.

The lockfile now selects 1.0.42 within the existing `^1.0.35` range.
A frozen install resolved that version from `fbjs`. The dependency audit
no longer lists this advisory. Moderate entries fell from 26 to 23. The
other counts stayed at 9 low, 22 high and 0 critical. The limits are unchanged.

## 2026-12-31: ws 8.23.4 and js-yaml 3.15.3

On `af61a18`, the dependency check counted 30 high entries against a limit
of 22. Six were for `ws` 8.23.3 and two for `js-yaml` 3.15.2.

Yarn counts each advisory once per dependency path.
[GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w)
and [GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525)
each appeared on three paths to `ws` through `ethers > @ethersproject/providers`,
`gatsby > socket.io > engine.io` and `eth-provider`.
[GHSA-2xrw-5p2q-h55j](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)
appeared on two paths to `js-yaml` through `gatsby > eslint` and
`gatsby > eslint > @eslint/eslintrc`.

The lockfile now selects `ws` 8.23.4 under the existing `^8.21.0` Yarn
resolution and `js-yaml` 3.15.3 under `^3.13.1`. A clean frozen install
confirmed both versions. Neither package added a dependency.

The same check then counted 9 low, 23 moderate, 22 high and 0 critical
entries. The manifest and audit limits are unchanged.

## 2027-01-01: `eth-provider` removed

`eth-provider` was there only for the wallet picker's Frame option. That option
connected to `127.0.0.1:1248`. The content security policy has blocked that
since #3 (June 2026), so the option no longer worked on the site. Frame's
browser extension is an injected wallet and connects like MetaMask, without the
package.

`ethereum-provider`, `oboe`, `http-https`, `xhr2-cookies` and `cookiejar` went
with it. No open advisory was on these, so the counts and the baseline stay as
they are. `ws` and `uuid` stay for their other parents.
