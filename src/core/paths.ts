import { homedir } from 'node:os'
import { join } from 'node:path'
import { APP_NAME } from './identity'

/** ~/Library/Application Support/HussHuss: agentd's sockets, log and store. */
export const supportDir = (): string => join(homedir(), 'Library/Application Support', APP_NAME)
export const uiSocketPath = (): string => join(supportDir(), 'ui.sock')
