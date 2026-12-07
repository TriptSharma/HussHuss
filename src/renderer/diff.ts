export type DiffLineKind = 'added' | 'removed' | 'hunk' | 'meta' | 'context'

/** Classifies one line of a unified diff. */
export function diffLineKind(line: string): DiffLineKind {
  // git diff's file headers (diff --git, index, new file mode…) start with a letter; content lines never do.
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('\\') || /^[a-z]/.test(line)) return 'meta'
  if (line.startsWith('+')) return 'added'
  if (line.startsWith('-')) return 'removed'
  if (line.startsWith('@@')) return 'hunk'
  return 'context'
}

/** The diff's lines, without the empty one after a trailing newline. */
export const diffLines = (unified: string): string[] => unified.replace(/\n$/, '').split('\n')

export function diffStats(unified: string): { added: number; removed: number } {
  const kinds = diffLines(unified).map(diffLineKind)
  return { added: kinds.filter((k) => k === 'added').length, removed: kinds.filter((k) => k === 'removed').length }
}
