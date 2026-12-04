import type { HussHussAPI } from '../preload/api'

declare global {
  interface Window {
    /** Exposed by src/preload. */
    husshuss: HussHussAPI
  }
}
