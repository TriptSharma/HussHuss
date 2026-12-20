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

4. The workflow runs typecheck, tests and `npm run package` on `macos-14`, then tests `install.sh` against the built zip. It then publishes the release `v0.2.0`, with generated notes and these files:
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
- **Decide `-L` vs `-S` for the tmux socket** (reports/I3.md recommends `-S` before the first release).
