// Request tracing (spec 017). Imported first by both entry points, so the HTTP and Postgres
// instrumentations patch those modules before anything loads them. Keep this file free of
// app imports beyond config, so nothing it imports loads them first.
//
// On when LangSmith tracing is on or an OTLP endpoint is set; otherwise nothing is registered.
// Spans come from the instrumentations and from the agent's own code (graph.ts, chat.service.ts).
// They carry ids, names and numbers, never message text; prompts go to LangSmith through
// LangChain's own tracing instead.

import { context, propagation, trace } from '@opentelemetry/api';
import { NodeSDK, resources, tracing as sdkTracing } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { AggregationTemporalityPreference } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchLogRecordProcessor, type LogRecordProcessor } from '@opentelemetry/sdk-logs';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { LangSmithOTLPTraceExporter } from 'langsmith/experimental/otel/exporter';
import config from './config/config.js';

let sdk: NodeSDK | null = null;
let processors: sdkTracing.SpanProcessor[] = [];
let metricReader: PeriodicExportingMetricReader | null = null;
let logProcessor: LogRecordProcessor | null = null;

/**
 * Starts tracing with the given exporters. `immediate` exports each span as it ends, for tests;
 * otherwise spans are batched. Calling it again does nothing.
 */
export function startTracing(exporters: sdkTracing.SpanExporter[], { immediate = false } = {}): void {
  if (sdk) return;
  processors = exporters.map((exporter) => (immediate ? new sdkTracing.SimpleSpanProcessor(exporter) : new sdkTracing.BatchSpanProcessor(exporter)));
  // Metrics go to the general OTLP backend only (Grafana Cloud's Mimir, spec: push over OTLP — the
  // app is serverless, so Prometheus can't scrape it). LangSmith is traces only, so a LangSmith-only
  // run has no reader. Off in tests (`immediate`), which only assert on spans. Once a reader is
  // registered, HttpInstrumentation and PgInstrumentation emit RED metrics on their own.
  //
  // DELTA temporality (not the default cumulative): each Vercel function is ephemeral, so cumulative
  // counters would reset to 0 on every cold start and show up as constant counter resets. DELTA lets
  // each short-lived instance report its own increment, which Grafana Cloud sums.
  metricReader =
    !immediate && config.OTEL_EXPORTER_OTLP_ENDPOINT
      ? new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter({ temporalityPreference: AggregationTemporalityPreference.DELTA }),
          exportIntervalMillis: 15000,
        })
      : null;
  // Logs go to the same OTLP backend (Grafana Cloud's Loki, spec 024). Registering a log processor
  // makes NodeSDK set the global LoggerProvider; logger.ts then emits each line through the logs API
  // (an explicit emit, not module-hooked auto-instrumentation — deterministic under any loader). The
  // emit captures the active span, so a log line links to its trace in Grafana. Off in tests
  // (`immediate`) and when no endpoint is set.
  const logsOn = !immediate && Boolean(config.OTEL_EXPORTER_OTLP_ENDPOINT);
  logProcessor = logsOn ? new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }) : null;

  sdk = new NodeSDK({
    resource: resources.resourceFromAttributes({ 'service.name': 'aljo-store-backend', 'deployment.environment.name': config.ENV }),
    spanProcessors: processors,
    ...(metricReader ? { metricReader } : {}),
    ...(logProcessor ? { logRecordProcessors: [logProcessor] } : {}),
    // No query values: Postgres spans keep the SQL, whose values travel separately as parameters
    // and aren't recorded.
    instrumentations: [new HttpInstrumentation(), new PgInstrumentation({ enhancedDatabaseReporting: false })],
  });
  // OpenTelemetry's registrations are process-wide and can't be replaced once set. Clearing them
  // first makes this the one in force (at start-up there's nothing to clear; in tests, a previous
  // file's may linger).
  trace.disable();
  context.disable();
  propagation.disable();
  sdk.start();
}

/** The exporters the environment asks for: LangSmith's OTLP endpoint, and/or a general backend. */
export function configuredExporters(): sdkTracing.SpanExporter[] {
  const exporters: sdkTracing.SpanExporter[] = [];
  if (config.LANGSMITH_TRACING === 'true' && config.LANGSMITH_API_KEY) {
    exporters.push(new LangSmithOTLPTraceExporter({ apiKey: config.LANGSMITH_API_KEY, projectName: config.LANGSMITH_PROJECT }));
  }
  if (config.OTEL_EXPORTER_OTLP_ENDPOINT) exporters.push(new OTLPTraceExporter());
  return exporters;
}

const exporters = configuredExporters();
if (exporters.length > 0) startTracing(exporters);

export const isTracingOn = (): boolean => sdk !== null;

/**
 * Stops tracing and releases OpenTelemetry's process-wide registrations, so another test file
 * running in the same worker can start its own. For tests.
 */
export async function stopTracing(timeoutMs = 1000): Promise<void> {
  if (!sdk) return;
  const stopping = sdk;
  sdk = null;
  processors = [];
  metricReader = null;
  logProcessor = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    // Shutdown flushes first; an exporter that never answers mustn't keep the registrations alive.
    await Promise.race([stopping.shutdown(), new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  } catch {
    // Released below either way.
  } finally {
    clearTimeout(timer);
    trace.disable();
    context.disable();
    propagation.disable();
  }
}

/**
 * Sends buffered spans before a response ends: a Vercel function can be frozen right after.
 * Waits at most `timeoutMs`, and never throws.
 */
export async function flushTraces(timeoutMs = 2000): Promise<void> {
  if (!sdk) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), timeoutMs)));
  try {
    const result = await Promise.race([Promise.all(processors.map((processor) => processor.forceFlush())), timeout]);
    if (result === 'timeout') await logWarning('TRACE_FLUSH_TIMEOUT', { timeoutMs });
  } catch (error) {
    await logWarning('TRACE_FLUSH_FAILED', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends buffered metrics before a response ends, for the same reason as spans: a Vercel function
 * can be frozen right after, and the periodic reader may never fire on its own. Waits at most
 * `timeoutMs`, and never throws. A no-op when metrics are off.
 */
export async function flushMetrics(timeoutMs = 2000): Promise<void> {
  if (!metricReader) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), timeoutMs)));
  try {
    const result = await Promise.race([metricReader.forceFlush(), timeout]);
    if (result === 'timeout') await logWarning('METRIC_FLUSH_TIMEOUT', { timeoutMs });
  } catch (error) {
    await logWarning('METRIC_FLUSH_FAILED', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends buffered logs before a response ends, for the same reason as spans and metrics. Waits at
 * most `timeoutMs`, and never throws. A no-op when logs are off.
 */
export async function flushLogs(timeoutMs = 2000): Promise<void> {
  if (!logProcessor) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), timeoutMs)));
  try {
    const result = await Promise.race([logProcessor.forceFlush(), timeout]);
    if (result === 'timeout') await logWarning('LOG_FLUSH_TIMEOUT', { timeoutMs });
  } catch (error) {
    await logWarning('LOG_FLUSH_FAILED', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearTimeout(timer);
  }
}

/** Flushes spans, metrics and logs. Call this at the end of a request that may freeze the function. */
export async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  await Promise.all([flushTraces(timeoutMs), flushMetrics(timeoutMs), flushLogs(timeoutMs)]);
}

// Loaded on use, long after start-up, so this file keeps no app imports beyond config.
async function logWarning(event: string, meta: Record<string, unknown>): Promise<void> {
  const { default: logger } = await import('./utils/logger.js');
  logger.warn(event, meta);
}
