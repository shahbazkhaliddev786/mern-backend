# 024 — Observability: logs, traces and metrics to Grafana Cloud

| | |
|---|---|
| **Status** | In progress — code on the `observability` PRs; owner to set the Grafana Cloud env vars and the Vercel Log Drain |
| **Milestone** | Platform: observability |
| **Created** | 2026-12-21 |
| **Updated** | 2026-12-21 |
| **Repo** | `mern-backend` (PRs B `pino` + OpenTelemetry metrics, C `arcjet`) |

## Goal

Demonstrate a working grasp of observability — not a pile of tools. The stack is deliberately
small: **three signals, one managed backend, correlated by trace id.** Everything below is driven
by the decisions, not by the logos. The design doc this realises is `docs/shopping-agent/observability.md`.

## The stack

| Signal  | Produced by                          | Shipped via            | Lands in (Grafana Cloud) |
|---------|--------------------------------------|------------------------|--------------------------|
| Logs    | `pino` (`src/utils/logger.ts`)       | OTLP/HTTP push (logs API emit) | **Loki**          |
| Traces  | OpenTelemetry (`src/tracing.ts`)     | OTLP/HTTP push         | **Tempo**                |
| Metrics | OpenTelemetry auto-instrumentation   | OTLP/HTTP push         | **Mimir** (Prometheus-compatible) |

All three are visualized in **Grafana**. Mimir speaks PromQL, so it *is* Prometheus from the
query/dashboard side — we just don't run a Prometheus server.

## The three pillars, and when each is used

- **Logs** — *what happened* on one request. Structured JSON (`pino`), one event per line
  (`AGENT_ESCALATION`, `SUPPORT_REQUEST_SUBMITTED`, …). Dev uses `pino-pretty`; prod is raw JSON.
  The logger wrapper (`src/utils/logger.ts`) also **emits each line through the OTel Logs API**, which
  exports to Loki over the **same OTLP pipeline** as traces and metrics — no Vercel Log Drain needed
  (Log Drains are a Vercel Pro feature; this works on Hobby). It's an explicit emit, not module-hooked
  auto-instrumentation, so it's deterministic under any loader; the emit captures the active span, so
  logs ↔ traces correlate in Grafana.
- **Traces** — *where* time went and how a request flowed (HTTP → Postgres → agent turn). Spans
  come from the HTTP/PG instrumentation and from the agent's own code (`graph.ts`,
  `chat.service.ts`). They carry ids, names and numbers — **never** message text.
- **Metrics** — *how much / how often*, aggregated. RED on HTTP (rate, errors, duration) plus the
  Postgres client metrics, emitted automatically once a metric reader is registered, plus two
  custom agent instruments (see below).

### Custom agent metrics

Defined in `src/agent/metrics.ts`, recorded in `src/agent/graph.ts` beside the matching log lines:

- **`agent.model.tokens`** (counter, `{token}`) — Anthropic tokens, labelled by `agent.model`,
  `agent.effort` and `agent.token_type` (`input` / `output` / `cache_read` / `cache_creation`).
  Cache-hit rate is derived in the dashboard as `cache_read / total`.
- **`agent.escalations`** (counter) — one per escalation attempt, labelled by `agent.reason` (why
  the turn got stuck) and `agent.outcome` (`escalated` / `over_budget` / `no_model`). Escalation
  *rate* is derived against the turn/request rate.

Labels are deliberately low-cardinality — no thread or user ids on metrics (those stay in
logs/traces). The OTel metrics API is a no-op until a reader is registered, so these calls are safe
everywhere, including tests and when observability is off.

## Key decisions

### 1. Push, not scrape — because the app is serverless

Prometheus's native model is to **scrape** a `/metrics` endpoint on a long-lived process. This app
runs on **Vercel**, where each function is **ephemeral** — it scales to zero and may be a fresh
process per invocation. A scraped `/metrics` endpoint would return only whatever instance happened
to answer that scrape, with counters reset on every cold start: misleading at best.

So metrics are **pushed** over OTLP to Grafana Cloud's gateway, which writes them into Mimir via
Prometheus remote-write. We keep Prometheus-compatible storage and PromQL dashboards without the
scrape model that doesn't fit the platform. (If this app were ever moved to a long-running
container, classic scrape with `prom-client` would become the simpler option — the signal, not the
tool, is what's fixed.)

### 2. One OTLP pipeline for traces and metrics

Traces were already exported over OTLP (spec 017). Metrics reuse the **same** endpoint and the same
`NodeSDK` — `src/tracing.ts` registers a `PeriodicExportingMetricReader` with an `OTLPMetricExporter`
whenever `OTEL_EXPORTER_OTLP_ENDPOINT` is set. No second metrics vendor, no `prom-client`, no
`/metrics` route. Turning on the reader is enough: the existing `HttpInstrumentation` and
`PgInstrumentation` start emitting RED metrics on their own.

The exporter uses **DELTA** temporality (set in code, not the default cumulative): each Vercel
function is ephemeral, so cumulative counters would reset to 0 on every cold start and read as
constant counter resets. DELTA has each short-lived instance report its own increment, which Grafana
Cloud sums — the right choice for FaaS.

### 3. Logs ↔ traces correlation

Every log line written inside a trace carries `traceId` and `spanId` (injected by the `withTraceIds`
mixin in `src/utils/logger.ts`). In Grafana you can click from a Loki log line straight to its Tempo
trace and back. This is the single most useful property of the setup, and it's free once the mixin
is in place. The logger also serializes any `Error` value in a log's metadata (pino otherwise keeps
stacks only under the `err` key), so error detail isn't silently dropped.

### 4. No PII, bounded cardinality

- Logs and spans record **ids, names and numbers only** — never message text or email addresses.
  Prompts go to LangSmith through LangChain's own tracing, not here.
- High-cardinality values (user id, email, order id) must **never** become metric labels — that
  explodes Mimir's series count. They belong in logs/traces, which are indexed differently.

### 5. Sampling

Trace volume is controlled by sampling (and the agent eval sampler, `AGENT_EVAL_SAMPLE_RATE`), so
observability cost stays proportional to traffic rather than growing unbounded.

### 6. Serverless flush

A Vercel function can freeze the instant a response ends, before the periodic reader or batch
processors would flush. So request handlers that may freeze call `flushTelemetry()`
(`src/tracing.ts`), which force-flushes **spans, metrics and logs** with a timeout and never throws.
See the agent handlers in `src/controllers/agent.controller.ts`. Trade-off: telemetry on a cold
instance that's frozen between export intervals can still be lost — acceptable for this
workload, and called out here on purpose rather than hidden.

## Setup (Grafana Cloud free tier)

Grafana Cloud exposes a single OTLP/HTTP endpoint that fans **all three** signals — traces → Tempo,
metrics → Mimir, logs → Loki.

1. Create a free Grafana Cloud stack. In **Connections → Add new connection → OpenTelemetry**, choose
   **Serverless / Other**, and generate an API token (scopes `metrics:write`, `logs:write`,
   `traces:write`). The page prints the two env vars below (the token is embedded in the Base64 of the
   headers — there is no separate token variable).
2. Set these env vars on Vercel (Production) — no code change needed; the exporters read the standard
   variables directly:

   ```
   OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp-gateway-<region>.grafana.net/otlp
   OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <real base64(instanceID:token)>
   ```

   Setting the endpoint is the single switch that turns on traces, metrics **and** logs. `service.name`
   is set in code (`aljo-store-backend`), so `OTEL_SERVICE_NAME` is not needed.
3. Redeploy (env changes only apply to a new deployment).
4. In Grafana, the stack's Prometheus (Mimir), Loki and Tempo data sources are pre-wired; the trace ↔
   logs correlation works on the `traceId` the pino bridge attaches.

**No Vercel Log Drain** — logs ship in-process over OTLP (Log Drains are a Vercel Pro feature; this
approach works on Hobby and keeps everything on one pipeline).

## What's intentionally *not* here

- **No `/metrics` endpoint / `prom-client`** — wrong model for serverless (see decision 1).
- **No self-hosted Prometheus/Loki/Grafana** — managed Grafana Cloud instead; no infra to operate
  next to a serverless app.
- **Per-request metric flush on non-agent routes** — only the agent handlers force-flush today;
  other routes rely on the 15s periodic export, so metrics there can be lost on a frozen cold
  instance (see decision 6). Acceptable for this workload; a global `res.on('finish')` flush would
  close the gap at the cost of per-request export overhead.
