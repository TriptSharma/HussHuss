import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { uiSocketPath } from '../core/paths'
import { nodeHost } from '../core/tools'
import { type CheckResult, checkLocally, checkViaAgentd, formatChecks, isOlderAgentd, olderAgentdNote, readOverrides, summary, tmuxSelfTest } from './check'

// The user check's Node part (I7), run by scripts/doctor.sh on Electron's own Node (ELECTRON_RUN_AS_NODE=1), like agentd.
// Usage: check [--bundled-tmux <path>] [--tmux-config <path>] [--socket <path>] [--local] [--json]
//   --local  don't ask a running agentd; run the checks here.
// Exits 0 when HussHuss is ready to start a chat, 1 when not, 2 when the check itself failed.

const { values } = parseArgs({
  options: { 'bundled-tmux': { type: 'string' }, 'tmux-config': { type: 'string' }, socket: { type: 'string' }, local: { type: 'boolean' }, json: { type: 'boolean' } },
})
const socket = values.socket ?? uiSocketPath()
const config = values['tmux-config'] ?? join(__dirname, '../../config/tmux.conf')

async function main(): Promise<number> {
  let result: CheckResult | undefined
  let note: string | undefined
  if (values.local) note = 'Ran the checks here (--local), with the same code as the setup screen.'
  else {
    result = await withTimeout(checkViaAgentd(socket), 60_000).catch((error: unknown) => {
      if (!isOlderAgentd(error) && !(error instanceof TimeoutError)) throw error
      note = olderAgentdNote(error)
      return undefined
    })
  }
  // Codex agents' own CODEX_HOME (T46), which agentd makes on start: Codex refuses one that doesn't exist, `codex login` included.
  const codexHome = join(dirname(socket), 'codex')
  mkdirSync(codexHome, { recursive: true, mode: 0o700 })
  const agyHome = join(dirname(socket), 'agy')
  mkdirSync(agyHome, { recursive: true, mode: 0o700 })
  result ??= await checkLocally({ host: nodeHost(), overrides: readOverrides(join(dirname(socket), 'husshuss.db')), bundledTmux: values['bundled-tmux'], codexHome, agyHome })
  const selfTest = await tmuxSelfTest(result.tools, config)

  if (values.json) {
    console.log(JSON.stringify({ ...result, note, selfTest }, null, 2))
  } else {
    const color = process.stdout.isTTY === true
    console.log(note ?? (result.source === 'agentd' ? 'Checked by the running HussHuss helper (agentd), as the setup screen does.' : "HussHuss's helper (agentd) isn't running, so the checks ran here, with the same code."))
    for (const line of formatChecks([...result.report.checks, selfTest], color)) console.log(line)
    if (result.tools.shellError) console.log(`\n  Note: ${result.tools.shellError}`)
    console.log(`\n${summary(result.report, selfTest)}`)
  }
  return result.report.ready && selfTest.status === 'ok' ? 0 : 1
}

class TimeoutError extends Error {}
const withTimeout = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new TimeoutError(`no answer in ${ms / 1000}s`)), ms).unref())])

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`The check failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  },
)
