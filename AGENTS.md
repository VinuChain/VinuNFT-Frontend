# Agent notes for VinuNFT-Frontend

Run the checks CI runs (`.github/workflows/`, `package.json` scripts) before you
commit. On the Windows machine the agents use, these traps cost earlier agents
hours. Set them up first.

## Node 20 and yarn

The system Node is 24, outside `engines` (`>=20 <23`), and `yarn` is not on
`PATH`. Put a Node 20 and a yarn 1 shim first on `PATH`:

```bash
N20=$(npx -y -p node@20 -- node -e "console.log(process.execPath)")
mkdir -p ~/bin20
printf '#!/bin/sh\nexec "%s" "$@"\n' "$N20" > ~/bin20/node && chmod +x ~/bin20/node
corepack enable --install-directory "$(cygpath -m ~/bin20)" yarn
export PATH="$HOME/bin20:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
node --version && yarn --version   # must print v20.x and 1.22.22
```

- Run `yarn` from inside the repo. Elsewhere under the home folder, corepack finds
  `~/package.json`, which pins pnpm, and refuses.
- Inside shim scripts use `C:/...` paths: Windows `node.exe` can't open MSYS
  `/c/...` paths.
- `yarn install --frozen-lockfile` takes about 10 minutes cold and `yarn build`
  about 6. Run them in the background.

## Git hooks

`core.hooksPath=.husky` lives in the shared `.git/config`, so every worktree
runs `.husky/pre-commit` (`yarn precommit`, lint-staged + prettier). The hook
sources `.husky/_/husky.sh`, which only `yarn install` writes. In a fresh
worktree, run `yarn install` with the shims above, then commit: the hook must
run and pass. If it still can't run, stop and report it rather than committing
past it.

## Tests

- yarn runs scripts through `cmd.exe`, which does not expand `test/*.test.js`.
  Run the `test` script's command from bash instead:
  `node --import tsx --test --test-concurrency=4 test/*.test.js test/*.test.mjs`.
- Node 20 prints TAP when there is no TTY. Add `--test-reporter=spec` to read
  pass/fail lines.
- A check that fails locally is a gap to fix or file as an issue, even when
  Ubuntu CI passes.
