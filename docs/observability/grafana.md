# Grafana — dashboards & alerts

How to see **metrics, logs, traces** together and wire **alerts**, on top of the OTLP pipeline from
spec 024. Nothing here needs code changes — it's all in Grafana Cloud. Everything correlates on
`service.name = aljo-store-backend` and on `traceId`.

## 0. Prerequisite
The OTLP env vars are set on Vercel and the app is deployed (spec 024). Confirm data is arriving:
Explore → Prometheus → `db_client_connection_count` returns a series; Explore → Loki →
`{service_name="aljo-store-backend"}` returns lines; Explore → Tempo → service `aljo-store-backend`
returns traces.

## 1. Metrics + traces, for free — Application Observability
Grafana Cloud auto-builds **RED dashboards (rate / errors / duration) and the service map** from the
OTLP traces we already send — no dashboard to author.

- Left nav → **Observability → Application** → pick **`aljo-store-backend`**.
- You get request rate, error rate, latency percentiles, the downstream Postgres calls, and
  click-through to the individual traces.

Use this for HTTP RED + traces. The custom dashboard below covers what App Observability doesn't:
the **agent domain metrics**, **Postgres pool**, and **logs**.

## 2. Import the custom dashboard
`grafana/dashboards/aljo-store-overview.json` in this repo.

- Dashboards → **New → Import** → upload the file (or paste its JSON).
- When prompted, map the two inputs:
  - **DS_PROMETHEUS** → your `grafanacloud-<stack>-prom`
  - **DS_LOKI** → your `grafanacloud-<stack>-logs`
- Save.

Panels: agent tokens/s by type, agent escalations/s by outcome, prompt cache-read hit rate, Postgres
pool connections, log volume by level, recent error/warning logs.

### If a panel shows "No data" — verify the names
Metric and label names depend on exporter/instrumentation versions. Check the real names in Explore
and adjust the panel query:

| Panel uses | Verify in Explore (Prometheus metric browser) |
|---|---|
| `agent_model_tokens_total` | type `agent_` — confirm the exact name (counter → `_total`) |
| `agent_escalations_total` | type `agent_` |
| `db_client_connection_count` | type `db_client` |

For logs, the backend's level label may be `detected_level` (Grafana Cloud auto-detection) or
`severity_text` (OTLP). In Explore → Loki, run `{service_name="aljo-store-backend"}` and expand a line
to see the actual label, then fix the two Loki panels if needed.

## 3. Logs ↔ traces correlation
Each log line carries `traceId`/`spanId` (the logger mixin + the OTel logs API emit, spec 024). To
click from a log straight to its trace:

- Connections → Data sources → your **Loki** source → **Derived fields** → add a field:
  - **Name:** TraceID · **Type:** Regex in log line (or label `traceId`) · map to the **Tempo** data source.
- Now a Loki log line in Explore shows a **"View trace"** button.

## 4. Alerts
Create these in **Alerting → Alert rules → New alert rule**. Each uses a data source query + a
threshold condition; set the notification contact point (email/Slack) once under **Contact points**.
Values below are starting points — tune to your traffic.

| # | Alert | Data source | Query | Condition | For |
|---|---|---|---|---|---|
| 1 | **AGENT_ALERT fired** (spec 016 — urgent agent issue) | Loki | `sum(count_over_time({service_name="aljo-store-backend"} |= "AGENT_ALERT" [5m]))` | `> 0` | `0m` |
| 2 | **Error-log spike** | Loki | `sum(count_over_time({service_name="aljo-store-backend", detected_level="error"} [5m]))` | `> 10` | `5m` |
| 3 | **Agent escalation spike** | Prometheus | `sum(rate(agent_escalations_total[10m]))` | `> 0.05` | `10m` |
| 4 | **Postgres pool near exhaustion** | Prometheus | `max(db_client_connection_count{db_client_connection_state="used"})` | `>= 5` | `5m` |
| 5 | **HTTP 5xx error ratio** | Prometheus | the error-rate panel from **Application Observability** (right-click → *New alert rule*) | `> 0.05` (5%) | `5m` |
| 6 | **App silent / pipeline down** | Prometheus | `absent_over_time(db_client_connection_count[10m])` | `is above 0` (absent) | `10m` |

Notes:
- **#1 is the most important** — the app deliberately logs `AGENT_ALERT` for urgent agent conditions
  (spec 016) precisely so a log-based alert can catch it. Alert at the first occurrence (`0m`).
- **#5**: the easiest way to alert on HTTP 5xx is from an Application Observability panel — open the
  error-rate panel and choose *New alert rule*, which pre-fills the correct metric/query for your
  instrumentation version (avoids guessing the metric name).
- Serverless caveat (spec 024): non-agent-route metrics/logs are best-effort on frozen instances, so
  keep `For` windows ≥ 5m to avoid flapping on sparse data.

## 5. The combined dashboard (portfolio shot)
With the custom dashboard imported and Application Observability open, you have **metrics + logs +
traces** for `aljo-store-backend`, correlated by `traceId`. For a single screenshot-worthy board, add
an **Application Observability** RED panel and a **Loki logs** panel to the imported dashboard (Edit →
Add → Panel → pick the data source), so one page shows all three signals plus the agent domain
metrics.
