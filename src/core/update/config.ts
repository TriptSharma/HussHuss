import { PLACEHOLDER_REPO } from './release'

// The updater's build-time settings (I5).

declare const __HUSSHUSS_REPO__: string | undefined

/**
 * The GitHub repository releases come from, as `owner/repo`: the same setting as install.sh's HUSSHUSS_REPO.
 * electron-vite fills it in at build time: HUSSHUSS_REPO from the environment (the release workflow sets its own
 * repository), else TriptSharma/HussHuss. Outside a build (tests) it's the placeholder, and nothing checks.
 */
export const UPDATE_REPO: string = typeof __HUSSHUSS_REPO__ === 'string' && __HUSSHUSS_REPO__ ? __HUSSHUSS_REPO__ : PLACEHOLDER_REPO

export const updatesEnabled = (repo: string = UPDATE_REPO): boolean => repo !== PLACEHOLDER_REPO && /^[\w.-]+\/[\w.-]+$/.test(repo)

/**
 * The release key's ed25519 public key: its raw 32 bytes, base64. When set, the updater refuses any release
 * whose SHA256SUMS isn't signed with the matching private key (the UPDATE_SIGNING_KEY secret of the release
 * workflow). Empty: releases are checked against SHA256SUMS only. How to make the key: docs/RELEASING.md.
 */
export const UPDATE_PUBLIC_KEY = ''

/** How often the app looks for a new release, besides at start and from the menu. */
export const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000
