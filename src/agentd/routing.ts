import type { AgentKind } from '../core/agent/interface'

export interface RoutingSignal {
  enabled: boolean
  qualityApproved: boolean
  hardLimitReached: boolean
  confirmedLimit?: boolean
  unrecoverable?: boolean
  contextFraction?: number
  contextThreshold?: number
  spendThresholdReached?: boolean
  cooldownMs?: number
  providers: {
    kind: AgentKind
    authenticated: boolean
    compatible: boolean
    permitted: boolean
    relativeCost: number
  }[]
}

/** Inputs must come from trusted host telemetry. Never infer a limit from model text. */
export function route(current: AgentKind, signal: RoutingSignal, count: number, last: number, now: number) {
  if (!signal.enabled || !signal.qualityApproved || signal.hardLimitReached !== false) return
  const threshold = signal.contextThreshold ?? 0.85
  const trigger = signal.confirmedLimit ? 'usage limit' : signal.unrecoverable ? 'failure' :
    threshold > 0 && threshold <= 1 && (signal.contextFraction ?? 0) >= threshold ? 'context' :
    signal.spendThresholdReached ? 'cost' : undefined
  if (!trigger) return
  if (count >= 2) throw new Error('Two automatic handoffs already attempted. Choose the next agent manually.')
  if (count && now - last < (signal.cooldownMs ?? 300_000)) return
  const price = signal.providers.find(p => p.kind === current)?.relativeCost
  const candidate = signal.providers.filter(p =>
    p.kind !== current && p.kind !== 'fake' && p.authenticated && p.compatible && p.permitted &&
    Number.isFinite(p.relativeCost) && p.relativeCost >= 0 &&
    (!signal.spendThresholdReached || (price !== undefined && p.relativeCost < price))
  ).sort((a, b) => a.relativeCost - b.relativeCost)[0]
  if (candidate) return { kind: candidate.kind, trigger }
}
