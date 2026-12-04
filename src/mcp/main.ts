import { CONTROL_SOCKET_ENV } from '../core/control-protocol'
import { callControl, serve } from './server'

// The MCP shim each agent's CLI starts (DESIGN.md §7): runs as a plain Node script on Electron's own
// Node (ELECTRON_RUN_AS_NODE=1). It finds agentd through HUSSHUSS_CONTROL and proves which agent it
// serves with AGENT_TOKEN, which it inherits from the CLI and never puts on a command line.

const socket = process.env[CONTROL_SOCKET_ENV]
const token = process.env.AGENT_TOKEN
if (!socket || !token) {
  process.stderr.write(`husshuss mcp: ${CONTROL_SOCKET_ENV} and AGENT_TOKEN must be set\n`)
  process.exit(1)
}
serve(process.stdin, process.stdout, (tool, args) => callControl(socket, { token, tool, args }))
