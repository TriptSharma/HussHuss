// Codex counts cache hits inside input_tokens. Claude itemizes hits and writes separately.
export function usageBreakdown(calls) {
  const result = {input:0, cachedInput:0, uncachedInput:0, output:0, total:0}
  for (const {usage:u} of calls) {
    const input = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    const cached = u.cached_input_tokens ?? u.cache_read_input_tokens
    if (![input,cached,u.output_tokens].every(n=>Number.isSafeInteger(n)&&n>=0) || cached>input)
      throw Error('Missing or invalid token accounting')
    result.input += input
    result.cachedInput += cached
    result.uncachedInput += input-cached
    result.output += u.output_tokens
    result.total += input+u.output_tokens
  }
  return result
}
export function byPhase(notes, calls) {
  return {notes:usageBreakdown(notes), proposal:usageBreakdown(calls), all:usageBreakdown([...notes,...calls])}
}
