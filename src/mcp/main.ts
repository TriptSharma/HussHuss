import { APP_NAME } from '../core/identity'

// Placeholder: the MCP shim arrives with the control socket (T15); see spikes/mcp_shim.py.
// Runs as a plain Node script on Electron's own Node (ELECTRON_RUN_AS_NODE=1).
console.log(`${APP_NAME} mcp: not implemented yet (node ${process.versions.node}, electron ${process.versions.electron ?? 'none'})`)
