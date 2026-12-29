# Releasing HussHuss

Releases are built by GitHub Actions (`.github/workflows/release.yml`) when a `vX.Y.Z` tag is pushed. They go to GitHub Releases. The app is ad-hoc signed, not notarized: there's no Apple Developer ID (docs/PLATFORMS.md §3).

## Cut a release

1. On `main`, with CI green, set the version in `package.json` and the lockfile:

   ```sh
   npm version 0.2.0 --no-git-tag-version   # or edit "version" by hand, then: npm install --package-lock-only
   ```

2. Optionally, build and check it locally first (see below).
3. Commit, tag and push. The tag must be `v` plus `package.json`'s version, or the workflow stops:

   ```sh
   git commit -am "Release 0.2.0"
   git tag v0.2.0
   git push origin main v0.2.0
   ```

4. The workflow runs typecheck, tests and `npm run package` on `macos-15`, then tests `install.sh` against the built zip. It then publishes the release `v0.2.0`, with generated notes and these files:
   - `HussHuss-0.2.0-mac-arm64.zip`, which `install.sh` downloads;
   - `HussHuss-0.2.0-mac-arm64.dmg`;
   - `install.sh`, with `HUSSHUSS_REPO` set to this repository;
   - `SHA256SUMS`, covering all of the above.

   A tag with a hyphen (`v0.2.0-beta.1`) becomes a pre-release, which GitHub's "latest" (and so `install.sh`) skips.

5. Check it: `curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh | bash`.

To build without publishing, run the workflow by hand (Actions › Release › Run workflow). The zip and DMG stay on the run's page for 14 days.

A failed release can be retried: delete the GitHub release and the tag (`git push --delete origin v0.2.0`), fix the problem, then tag and push again.

## Build and check locally

```sh
npm run package          # bundled tmux, app, dir + zip + DMG in dist/, then scripts/verify-package.sh
scripts/test-install.sh  # install.sh against dist/ served on 127.0.0.1, into temporary folders only
```

- `scripts/verify-package.sh` checks `codesign --verify --deep --strict` on the app, and on the copies inside the zip and the DMG. It also checks the bundled `tmux` and the helpers in `app.asar.unpacked`.
- `dist/mac-arm64/HussHuss.app` is the unpacked app for local runs.
- To try `install.sh` against any folder holding a zip and `SHA256SUMS`:

  ```sh
  HUSSHUSS_BASE_URL=http://127.0.0.1:8000 HUSSHUSS_INSTALL_DIR=/tmp/apps ./install.sh 0.2.0
  ```

  Add `--dry-run` to only download and verify.

## Before the first release

- **The repository in `install.sh`.** `HUSSHUSS_REPO` at the top says `TriptSharma/HussHuss`. The copy attached to each release gets the repository it was built in from the workflow, so a fork's releases point at the fork. `HUSSHUSS_REPO=owner/repo` in the environment overrides both.
- **Decide `-L` vs `-S` for the tmux socket** The recommendation is `-S <supportDir>/tmux.sock`. `-L husshuss` puts the socket under `$TMUX_TMPDIR` or `/tmp`, and agentd always uses `/tmp` because it runs tmux with a clean environment, so a copied attach command finds no server if your shell sets `TMUX_TMPDIR`. An absolute `-S` path avoids that and is out of reach of `/tmp` cleaners. The change touches `Tmux.baseArgs`, the attach command, the socket checks in tests and `setup.sh`. Making it after release would orphan running servers and their agents, so make it before the first release or never.
- **Set up release signing** (below), so that the first release's users only ever take signed updates.

## Release signing

The in-app updater (I5) checks each release's `SHA256SUMS` against `SHA256SUMS.sig`, an ed25519 signature, before it installs anything. That's what stands in for an Apple Developer ID: someone who could replace a release's files on GitHub still can't sign them.

1. Make the key, on your own machine: `node scripts/release-signing.mjs keygen`.
2. Store the private key as the repository's Actions secret `UPDATE_SIGNING_KEY` (Settings › Secrets and variables › Actions). Keep no other copy outside a password manager.
3. Put the public key in `UPDATE_PUBLIC_KEY` in `src/core/update/config.ts`, and commit it.

From then on, the release workflow writes `SHA256SUMS.sig`, and builds with the public key refuse any release without a valid one. Builds from before step 3 check `SHA256SUMS` only. Losing the private key means users must reinstall with `install.sh` to get a build with a new public key.

## How the updater works

- **Checks.** HussHuss looks at GitHub Releases 15 seconds after it starts, every 12 hours, and from **HussHuss › Check for Updates…**. Pre-releases count only with **Include Pre-releases in Updates**. Only the packaged app checks.
- **Installs.** An update shows at the foot of the sidebar and in the board's bar. Installing it does four things:
  1. downloads the zip with Node's `fetch`, which doesn't add the quarantine flag;
  2. verifies it;
  3. unpacks it beside the app and checks its signature and version;
  4. quits.

  A detached helper then swaps the bundles and opens the new app. The old copy stays in `.husshuss-update/` beside the app until no agentd, runner or MCP shim from it still runs. The new app checks a minute after it starts, then every 10 minutes.
- **agentd and running agents.** The new window replaces the old agentd, and its agents reattach (T20). That holds while both speak the same `RUNNER_PROTOCOL` (`src/core/agent/runner-link.ts`). Raise that number with any change to the runner or MCP socket protocol that an older runner can't handle. The window then keeps the old agentd until its agents stop, and the old agentd starts no new agents, since its app was replaced.
- **Where it can't update itself:** a copy in a folder you can't write to, or one macOS runs from a temporary read-only path. The updater says so, and `install.sh` updates it instead.
- **Testing against a local release:** set `HUSSHUSS_UPDATE_API_URL` to a URL that answers like `https://api.github.com/repos/<repo>/releases`. `scripts/test-update.sh` does this.
