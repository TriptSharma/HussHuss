declare const __HUSSHUSS_APP_NAME__: string | undefined

/**
 * The app's name in one place: it sets the tmux socket, branch prefix and folder names (DESIGN.md §9).
 * HUSSHUSS_APP_NAME at build time renames a throwaway build, so its folders, tmux server and agentd stay apart
 * from the installed app's (scripts/test-update.sh). Outside a build (tests) it's HussHuss.
 */
export const APP_NAME = typeof __HUSSHUSS_APP_NAME__ === 'string' && __HUSSHUSS_APP_NAME__ ? __HUSSHUSS_APP_NAME__ : 'HussHuss'
export const TMUX_SOCKET = APP_NAME.toLowerCase()
