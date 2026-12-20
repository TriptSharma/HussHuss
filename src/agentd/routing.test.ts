import { expect, it } from 'vitest'
import { route, type RoutingSignal } from './routing'

const provider = { authenticated: true, compatible: true, permitted: true }
const base: RoutingSignal = {
  enabled: true, qualityApproved: true, hardLimitReached: false, contextFraction: 0.85,
  providers: [{ ...provider, kind: 'codex', relativeCost: 2 }, { ...provider, kind: 'claude-code', relativeCost: 1 }],
}
const choose = (change: Partial<RoutingSignal>) => route('codex', { ...base, ...change }, 0, 0, 0)

it('requires approval, eligibility and available budget', () => {
  for (const change of [{ enabled: false }, { qualityApproved: false }, { hardLimitReached: true }, { contextFraction: 0.84 }])
    expect(choose(change)).toBeUndefined()
  for (const flag of ['authenticated', 'compatible', 'permitted'])
    expect(choose({ providers: base.providers.map(p => ({ ...p, [flag]: false })) })).toBeUndefined()
})
it('routes confirmed events, limits spending switches and enforces cooldown and cap', () => {
  expect(choose({})?.trigger).toBe('context')
  expect(choose({ confirmedLimit: true })?.trigger).toBe('usage limit')
  expect(choose({ unrecoverable: true })?.trigger).toBe('failure')
  expect(choose({ contextFraction: 0, spendThresholdReached: true })?.trigger).toBe('cost')
  expect(route('claude-code', { ...base, spendThresholdReached: true }, 0, 0, 0)).toBeUndefined()
  expect(route('codex', base, 1, 0, 299999)).toBeUndefined()
  expect(route('codex', base, 1, 0, 300000)?.kind).toBe('claude-code')
  expect(() => route('codex', base, 2, 0, 600000)).toThrow(/manually/)
})
