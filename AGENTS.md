# Agent notes for VinuNFT-Frontend

Run the checks CI runs (`.github/workflows/`, `package.json` scripts) before you
commit.

## Node and yarn

The repo needs Node `>=20 <23` and yarn 1.22.22 (`engines` and `packageManager`
in `package.json`). Check what you have, from inside the repo:

```bash
node --version && yarn --version
```

If one is missing or out of range, put temporary shims first on `PATH`. In Git
Bash on Windows:

```bash
shims=$(mktemp -d) &&
node20=$(npx -y -p node@20 -- node -p process.execPath) && [ -x "$node20" ] &&
printf '#!/bin/sh\nexec "%s" "$@"\n' "$node20" > "$shims/node" &&
chmod +x "$shims/node" &&
corepack enable --install-directory "$(cygpath -m "$shims")" yarn &&
export PATH="$shims:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 &&
node --version && yarn --version && echo "shims are in $shims"
```

- It must print v20.x and 1.22.22. If a step fails, `PATH` is unchanged.
- A new shell needs the `export` line again, with the folder printed above.
- `rm -r "$shims"` removes the shims when you are done.
- Run `yarn` from inside the repo. Corepack takes the package manager from the
  nearest `package.json`, so elsewhere it can pick another one and refuse.
- In scripts for Windows programs, write `C:/...` paths. Git Bash converts
  `/c/...` only in arguments and environment variables.

## Git hooks

`yarn install --frozen-lockfile` runs the `prepare` script, `husky install`. That
writes `.husky/_/husky.sh` and points Git at `.husky`, so each commit runs
`.husky/pre-commit` (`yarn precommit`: lint-staged and prettier).

- Every worktree needs its own install: Git ignores `.husky/_` and
  `node_modules`.
- `core.hooksPath` is local Git config, not part of the repo. Before you commit,
  `git config core.hooksPath` must print `.husky`; otherwise Git skips the hook
  without a word.
- If that setting or `husky.sh` is missing, run `yarn prepare`.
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
