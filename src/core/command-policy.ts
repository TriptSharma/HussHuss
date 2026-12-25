/** A preflight hint, not a shell parser. Never rewrite a user's script. */
export function waitPattern(script: string): 'polling' | 'fixed delay' | undefined {
  // Ignore quoted data, comments and common heredocs (agents often write code with cat).
  const shell = script.replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?^\t*\1[ \t]*$/gm, '')
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"|(?:^|\s)#[^\n]*/gm, ' ')
  const pollingLoop = /(?:^|[;&|\n(])\s*(?:while|until)\s/.test(shell)
  const batch = /(?:^|[;&|\n(])\s*for\s/.test(shell)
  const sleeps = [...shell.matchAll(/(?:^|[;&|\n(])\s*(?:do\s+|then\s+)?(?:\/bin\/)?sleep\s+([^\s;&|)]+)/g)]
  if (sleeps.length && (pollingLoop || batch)) return 'polling'
  if (pollingLoop && /\b(?:kill\s+-0|pgrep|ps\s+-p|curl|test\s+-[ef])\b/.test(shell)) return 'polling'
  if (sleeps.some(([, delay]) => {
    const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(delay!)
    return match && Number(match[1]) * ({ m: 60, h: 3600, d: 86400 }[match[2]!] ?? 1) >= 5
  })) return 'fixed delay'
}
