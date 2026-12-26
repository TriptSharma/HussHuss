import { expect, it } from 'vitest'
import { gitGraph } from './git-graph'

it('keeps the session in the first lane, and gives a merged and an open branch lanes of their own', () => {
  const commits = [
    { hash: 'folder', parents: ['three'] },
    { hash: 'open', parents: ['merge'] }, // a sub-agent still at work
    { hash: 'three', parents: ['merge'] },
    { hash: 'merge', parents: ['two', 'kid'] },
    { hash: 'kid', parents: ['one'] },
    { hash: 'two', parents: ['one'] },
    { hash: 'one', parents: ['base'] },
    { hash: 'base', parents: ['older'] }, // its parent isn't listed, so no line leaves it
  ]
  const { rows, lanes } = gitGraph(commits)
  expect(lanes).toBe(2)
  expect(Object.fromEntries(rows.map((row, i) => [commits[i]!.hash, row]))).toEqual({
    folder: { lane: 0, into: [], out: [0], past: [] },
    open: { lane: 1, into: [], out: [1], past: [0] },
    three: { lane: 0, into: [0], out: [0], past: [1] },
    merge: { lane: 0, into: [0, 1], out: [0, 1], past: [] },
    kid: { lane: 1, into: [1], out: [1], past: [0] },
    two: { lane: 0, into: [0], out: [0], past: [1] },
    one: { lane: 0, into: [0, 1], out: [0], past: [] },
    base: { lane: 0, into: [0], out: [], past: [] },
  })
})
