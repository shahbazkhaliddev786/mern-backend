// Custom metrics for the shopping agent (spec 017 observability). These sit beside the existing
// AGENT_MODEL_USAGE / AGENT_ESCALATION log lines in graph.ts — the logs keep the per-turn detail,
// these give the aggregate view (token spend, escalation rate) in Grafana/Mimir.
//
// The OpenTelemetry metrics API is a no-op until a MeterProvider is registered (src/tracing.ts
// registers one only when an OTLP endpoint is set). So these functions are safe to call
// unconditionally — in tests, in development, and when observability is off, nothing is recorded.

import { metrics } from '@opentelemetry/api';

const meter = metrics.getMeter('aljo-store-agent');

// Total model tokens, split by token type so cost and cache behaviour are both visible. The
// cache-hit rate is derived in the dashboard (cache_read / total), so it needs no own instrument.
// Attributes stay low-cardinality on purpose: model (≤2) × effort (≤2) × type (4) = a handful of
// series. Never add thread/user ids here — those belong in logs and traces, not metric labels.
const tokenCounter = meter.createCounter('agent.model.tokens', {
  description: 'Anthropic tokens used by the shopping agent',
  unit: '{token}',
});

// One count per escalation attempt, sliceable by why the turn got stuck and how it ended. The
// escalation *rate* is derived in the dashboard against the overall turn/request rate.
const escalationCounter = meter.createCounter('agent.escalations', {
  description: 'Shopping-agent turns handed to the escalation model',
});

// Matches the shape of usageOf() in graph.ts (Record<string, number>); extra keys like cacheHitRate
// are ignored, missing ones count as zero.
export function recordModelTokens(attrs: { model: string; effort: string }, usage: Record<string, number>): void {
  const base = { 'agent.model': attrs.model, 'agent.effort': attrs.effort };
  tokenCounter.add(usage.input ?? 0, { ...base, 'agent.token_type': 'input' });
  tokenCounter.add(usage.output ?? 0, { ...base, 'agent.token_type': 'output' });
  tokenCounter.add(usage.cacheRead ?? 0, { ...base, 'agent.token_type': 'cache_read' });
  tokenCounter.add(usage.cacheCreation ?? 0, { ...base, 'agent.token_type': 'cache_creation' });
}

export function recordEscalation(attrs: { reason: string; outcome: string }): void {
  escalationCounter.add(1, { 'agent.reason': attrs.reason, 'agent.outcome': attrs.outcome });
}
