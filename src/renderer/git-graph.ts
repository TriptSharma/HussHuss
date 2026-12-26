/** One row of the commit graph: its dot's lane, and the lanes whose lines run into it from above, on to its parents, and past it. */
export interface GraphRow {
  lane: number
  into: number[]
  out: number[]
  past: number[]
}

/** Lays out commits, each listed before its parents, in lanes from the left. A lane is freed once its line ends. */
export function gitGraph(commits: { hash: string; parents: string[] }[]): { rows: GraphRow[]; lanes: number } {
  const listed = new Set(commits.map((c) => c.hash))
  const next: (string | undefined)[] = [] // the commit each lane leads down to
  const free = () => {
    const lane = next.indexOf(undefined)
    return lane < 0 ? next.length : lane
  }
  let lanes = 1
  const rows = commits.map(({ hash, parents }) => {
    const into = next.flatMap((to, lane) => (to === hash ? [lane] : []))
    const past = next.flatMap((to, lane) => (to && to !== hash ? [lane] : []))
    const lane = into[0] ?? free()
    for (const ended of into) next[ended] = undefined
    // The first parent keeps the commit's own lane, so a branch stays a straight line.
    const out = parents.filter((parent) => listed.has(parent)).map((parent, nth) => {
      const known = nth > 0 ? next.indexOf(parent) : -1
      const to = nth === 0 ? lane : known < 0 ? free() : known
      next[to] = parent
      return to
    })
    lanes = Math.max(lanes, lane + 1, next.length)
    return { lane, into, out, past }
  })
  return { rows, lanes }
}
