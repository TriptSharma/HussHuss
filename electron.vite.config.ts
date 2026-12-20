import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    // The GitHub repository the updater checks (I5), like install.sh's HUSSHUSS_REPO: the release workflow
    // builds with its own (src/core/update/config.ts).
    // HUSSHUSS_APP_NAME: a throwaway build's own name (src/core/identity.ts).
    define: {
      __HUSSHUSS_REPO__: JSON.stringify(process.env.HUSSHUSS_REPO || 'TriptSharma/HussHuss'),
      __HUSSHUSS_APP_NAME__: JSON.stringify(process.env.HUSSHUSS_APP_NAME || 'HussHuss'),
    },
    build: {
      rollupOptions: {
        // The window process plus the helpers, which run as plain Node scripts on Electron's own
        // Node (ELECTRON_RUN_AS_NODE=1): agentd in the background, the runner and MCP shim in tmux,
        // and check, the user check scripts/doctor.sh runs (I7).
        input: {
          index: resolve('src/main/index.ts'),
          agentd: resolve('src/agentd/main.ts'),
          check: resolve('src/agentd/check-main.ts'),
          runner: resolve('src/runner/main.ts'),
          mcp: resolve('src/mcp/main.ts'),
        },
      },
    },
  },
  // Default entry src/preload/index.ts, built as CommonJS (sandboxed preloads can't be ES modules).
  preload: {},
  renderer: {
    plugins: [react()],
  },
})
