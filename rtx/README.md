# rtx

rtx is the RealtimeX Agent: a coding agent for the terminal. This repository is a fork of
[pi](https://github.com/earendil-works/pi) (MIT). rtx is pi, packaged under the name `rtx`, with a
small and recorded set of RealTimeX additions.

Everything RealTimeX owns lives in this `rtx/` folder and in the `.github/workflows/rtx-*.yml` files.
The rest of the repository is upstream pi, unchanged unless `CUSTOMIZATIONS.md` says otherwise.
`CUSTOMIZATIONS.md` lists every way rtx differs from pi: packaging, extensions and source patches,
each with the smoke check that proves it, plus what the RealTimeX app relies on from upstream.

## Branches

| Branch | What it is |
|---|---|
| `main` | An untouched mirror of upstream `main`. Never commit to it. |
| `realtimex` | Ours, and the default branch. An upstream release tag plus the RealTimeX additions. |
| `sync/pi-vX.Y.Z` | A short-lived branch that merges one upstream release into `realtimex` through a pull request. |

No rebase and no force push on `realtimex` or on any pushed branch.

## Where a change goes

Use the first place in this list that can carry the change:

1. **Packaging.** `rtx/scripts/pack-rtx.mjs` writes the shipped `package.json`. The name `rtx`, the
   `~/.rtx` folder and the `rtx` command come from there (pi reads `piConfig` at run time), so the
   rebrand needs no source change.
2. **An extension** in this `rtx/` folder. pi's extension API covers tools, commands, providers, UI
   and lifecycle events. Files we add never conflict with upstream.
3. **A source patch**, only when 1 and 2 cannot do it. Keep it small, put it behind the
   `rtx.customizations` switch when it changes what pi does, and add a row to `CUSTOMIZATIONS.md`
   and a check to `rtx/test/smoke.mjs` in the same pull request.

Among forms that work, prefer the one that fails loudly on a later sync (a merge conflict, a failing
check) over one that silently stops working.

Do not plan on sending changes upstream: pi closes pull requests from new contributors by default
and keeps features out of its core.

## Build, package and test

```bash
npm ci --ignore-scripts
node rtx/scripts/hydrate-release-model-data.mjs
npm run build:offline
node rtx/scripts/pack-rtx.mjs --rtx-version 0.0.0-dev --out /tmp/rtx
node rtx/test/smoke.mjs /tmp/rtx --expect-version 0.0.0-dev
node rtx/scripts/check-customizations.mjs
```

Use `build:offline` after the hydrate script, not `npm run build`. `npm run build` regenerates the
model data from the live models.dev catalog, so the same commit builds differently from day to day
and upstream tests written for the release-day catalog fail on an older tag. The hydrate script
takes the data upstream published with the same pi version instead.

The packed folder is the whole product: pi's bundled CLI, its assets and docs, and the four runtime
packages it loads from `node_modules`. It has no native parts, so one package serves every platform.
It needs Node 22.19 or later; the RealTimeX desktop app runs it on its own Node.

The smoke test runs the packed CLI against a fake model server in an isolated home folder. It checks
what the desktop app relies on and every customization in `CUSTOMIZATIONS.md`; the interactive checks
run rtx in a pseudo-terminal through `python3` (Linux and macOS; skipped on Windows). Add a check there
whenever the app starts to depend on something new.

`rtx CI` builds and packs on Linux, runs the smoke test on Linux and Windows, and runs upstream's
coding-agent tests. macOS is not in CI yet (its runner did not start in this repository), so before
a release download the `rtx-package` artifact of the CI run and run the smoke test on a Mac:

```bash
gh run download <run id> --repo therealtimex/rtx -n rtx-package -D /tmp/rtx-ci
tar -xzf /tmp/rtx-ci/realtimex-rtx-0.0.0-ci.tgz -C /tmp/rtx-ci
node rtx/test/smoke.mjs /tmp/rtx-ci/package --expect-version 0.0.0-ci
```

## Versions and releases

rtx has its own version line. The pi version it was built from is recorded in the shipped
`package.json` under `rtx.upstream`.

To release, push a tag named `rtx-v<version>` on a commit of `realtimex` whose CI is green:

```bash
git tag rtx-v1.0.0 <commit> && git push origin rtx-v1.0.0
```

`rtx release` builds, packs and tests that commit, then publishes a GitHub release with the package
(`realtimex-rtx-<version>.tgz`) and `SHA256SUMS`. A version with a hyphen (`1.0.0-rc.1`) becomes a
pre-release. The desktop app pins one release by its SHA-256.

## Taking an upstream release

Sync from upstream **release tags** only, never from the head of `main`. Upstream releases about
once a week; take one about monthly, or when a fix is needed. `rtx upstream check` runs weekly and
fails when a newer upstream release exists, as a reminder.

From a worktree of this repository:

```bash
rtx/scripts/sync-upstream.sh v1.8.0
```

It pushes the upstream tag, merges it into a new `sync/pi-v1.8.0` branch and opens a pull request
into `realtimex`. Then follow "After an upstream sync" in `CUSTOMIZATIONS.md`, and:

1. Resolve conflicts, if any. Each one is in a file listed under "Source patches" in
   `CUSTOMIZATIONS.md`.
2. Check `rtx/scripts/pack-rtx.mjs` still lists the runtime packages upstream allows
   (`allowedExternalPackages` in `scripts/build-coding-agent-bundle.mjs`).
3. Wait for `rtx CI` to pass, then merge with a merge commit (never squash: the upstream history
   must stay).
4. Switch off any workflow the release added (see below), and update `main` with GitHub's
   "Sync fork" button.

## Things to know

- **`gh` targets upstream by default in a fork.** Always pass `--repo therealtimex/rtx` to
  `gh pr create`, `gh release` and `gh workflow`.
- **Upstream's workflows are switched off in this repository's Actions settings**, not deleted, so
  their files never conflict. A new upstream workflow file arrives switched on: turn it off with
  `gh workflow disable <file> --repo therealtimex/rtx`. Only `rtx-*.yml` should be active.
- **Env names.** The agent folder is read from `RTX_CODING_AGENT_DIR` and the session folder from
  `RTX_CODING_AGENT_SESSION_DIR` (they follow the app name). pi's other variables keep their `PI_`
  prefix, for example `PI_OFFLINE=1`, which turns off the version check and the model catalog
  refresh against `pi.dev`.
- **Tracking.** Issues are off here. Work is tracked in the RealTimeX app repository (epic #3626).
