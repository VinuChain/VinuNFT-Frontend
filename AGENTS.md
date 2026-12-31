# Agent notes for VinuNFT-Frontend

Run the checks CI runs (`.github/workflows/`, `package.json` scripts) before you
commit.

## Node and yarn

The repo needs Node `>=20 <23` and yarn 1.22.22 (`engines` and `packageManager`
in `package.json`). Check what you have, from inside the repo:

```bash
node --version && yarn --version
```

If they don't fit and you have any Node with `npx`, this Git Bash block for
Windows puts Node 20 and yarn first on `PATH` for the current shell:

```bash
tools=$(mktemp -d) &&
node20=$(npx -y -p node@20 -- node -p process.execPath) &&
cp "$node20" "$tools/node.exe" &&
yarn1=$(npx -y -p yarn@1.22.22 -- which yarn) &&
export PATH="$tools:${yarn1%/*}:$PATH"
```

- Check the versions again afterwards. If a step fails, `PATH` is unchanged.
- `rm -r "$tools"` removes the copy of Node when you are done.
- Without any Node, install Node 20 or 22 first.
- In scripts for Windows programs, write `C:/...` paths. Git Bash converts
  `/c/...` only in arguments and environment variables.

## Git hooks

`yarn install --frozen-lockfile` runs the `prepare` script, `husky install`. That
writes `.husky/_/husky.sh` and sets `core.hooksPath` to `.husky`, so each commit
runs `.husky/pre-commit`. The hook calls lint-staged, which formats staged `*.js`
files with prettier. It does not cover `.mjs` or Markdown.

- Every worktree needs its own install: Git ignores `.husky/_` and
  `node_modules`.
- `core.hooksPath` is local Git config, not part of the repo. Before you commit,
  `git rev-parse --git-path hooks/pre-commit` should print `.husky/pre-commit`.
  Git skips a hook that isn't there without a word.
- If `husky.sh` is missing or `core.hooksPath` isn't set, run `yarn prepare`. It
  overwrites `core.hooksPath`, so if that already points somewhere else, find out
  why first.
- The hook must run and pass. If it can't, stop and report it rather than
  committing past it.

## Tests

- On Windows, yarn runs scripts through `cmd.exe`, which does not expand
  `test/*.test.js`. Run the `test` script's command from Git Bash instead:
  `node --import tsx --test --test-concurrency=4 test/*.test.js test/*.test.mjs`.
- Node 20 prints TAP when there is no TTY. Add `--test-reporter=spec` to read
  pass/fail lines.
- A check that fails locally is a gap to fix or file as an issue, even when
  Ubuntu CI passes.
