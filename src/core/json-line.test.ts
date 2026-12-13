import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { jsonLine } from './json-line'

it('keeps a value with Unicode line separators on one line', async () => {
  const value = { text: 'a\u2028b\u2029c\nd' }
  const input = new PassThrough()
  const lines: string[] = []
  const reader = createInterface({ input }).on('line', (line) => lines.push(line))
  input.end(jsonLine(value))
  await new Promise((resolve) => reader.on('close', resolve))
  expect(lines.map((line) => JSON.parse(line))).toEqual([value])
})
