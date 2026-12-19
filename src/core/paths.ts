import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { APP_NAME } from './identity'

/** ~/Library/Application Support/HussHuss: agentd's sockets, log and store. */
export const supportDir = (): string => join(homedir(), 'Library/Application Support', APP_NAME)
export const uiSocketPath = (): string => join(supportDir(), 'ui.sock')

/**
 * Identifies an agentd build: its script's modification time and path. The window replaces an agentd whose stamp differs
 * from its own. The path is in it so an app moved to Applications (I2) doesn't keep an agentd started from the old place,
 * whose files are gone (a moved copy keeps its modification times).
 */
export const buildStamp = (script: string): string => `${statSync(script).mtimeMs}@${script}`
