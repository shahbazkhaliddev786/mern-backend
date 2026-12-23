import dns from 'dns';

import { isSpanContextValid, trace } from '@opentelemetry/api';
import { logs, SeverityNumber, type AnyValue } from '@opentelemetry/api-logs';
import pino, { stdSerializers } from 'pino';
import type { Logger as PinoLogger } from 'pino';
import pretty from 'pino-pretty';
import config from '../config/config.js';
import * as sourceMapSupport from 'source-map-support';

// Enable source map support for stack traces
sourceMapSupport.install();

// Only override Node's DNS resolver in safe scenarios:
// - Explicitly enabled via `FORCE_NODE_DNS_SERVERS=true`, OR
// - Running on Windows in local development (`config.ENV === 'development'`)
// Never force in Vercel/production environments.
try {
  const shouldForce = process.env.FORCE_NODE_DNS_SERVERS === 'true' || (process.platform === 'win32' && config.ENV === 'development')
  if (!process.env.VERCEL && shouldForce) {
    dns.setServers(['8.8.8.8', '1.1.1.1'])
  }
} catch {
  // Keep the default resolver if the servers can't be set.
}

// --------------------
// Trace ids (spec 017): a line written during a traced request names its trace, so an alert or
// audit line leads to the full request. Nothing is added when tracing is off.
//
// Kept as a format-like object with a `transform(info)` method so the shape the original
// winston format exposed (and the tests depend on) survives the move to pino. The same
// helper feeds pino's `mixin`, so every line inside a span still carries traceId/spanId.
// --------------------
export const withTraceIds = () => ({
  transform(info: Record<string, unknown>) {
    const span = trace.getActiveSpan()?.spanContext();
    if (span && isSpanContextValid(span)) {
      info.traceId = span.traceId;
      info.spanId = span.spanId;
    }
    return info;
  },
});

// --------------------
// Pino instance
// --------------------
// Development: pretty, colorized console (replaces the old winston console + file transports;
//   the comment below still holds — on Vercel the console is the log). pino-pretty is wired as a
//   direct synchronous stream rather than a transport target, so no worker thread is spawned —
//   which keeps it safe under tsx/vitest where the logger is imported at module load.
// Production / Vercel: structured JSON straight to stdout, serverless-safe.
const isDevelopment = config.ENV === 'development' && !process.env.VERCEL;

const pinoOptions = {
  level: process.env.LOG_LEVEL || 'info',
  // Inject the active trace/span ids into every line, matching the old winston format.
  mixin: () => withTraceIds().transform({}),
};

const pinoInstance: PinoLogger = isDevelopment
  ? pino(pinoOptions, pretty({ colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' }))
  : pino(pinoOptions);

// --------------------
// Logger wrapper
// --------------------
// Preserves the winston-style `logger.level(message, meta)` call signature used across the
// codebase. Pino's native order is `(mergingObject, message)`, so we flip the arguments here —
// keeping all existing call sites untouched.
type Meta = Record<string, unknown>;

// pino only serializes an Error under the `err` key; under any other key a raw Error becomes `{}`
// (message/stack are non-enumerable), silently dropping the detail at sites like
// `logger.error('X', { meta: err })`. The old winston format serialized Errors under any key, so
// restore that: replace any Error value with pino's standard error shape (type, message, stack).
// Only clones `meta` when an Error is actually present.
const serializeErrors = (meta: Meta): Meta => {
  let out: Meta | undefined;
  for (const [key, value] of Object.entries(meta)) {
    if (value instanceof Error) {
      out ??= { ...meta };
      out[key] = stdSerializers.err(value);
    }
  }
  return out ?? meta;
};

// Ship each line to the OTel Logs SDK as well, so logs reach Loki over the same OTLP pipeline as
// traces and metrics (spec 024). `logs.getLogger` resolves the global LoggerProvider lazily at emit
// time — a no-op until tracing.ts registers one (off in dev/tests), and the emit captures the active
// span so the log line links to its trace. This explicit emit needs no module-hooking, so it's
// deterministic under any loader.
const otelLogger = logs.getLogger('aljo-store-backend');
const SEVERITY: Record<'info' | 'warn' | 'error' | 'debug', SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

const emit = (level: 'info' | 'warn' | 'error' | 'debug', message: string, meta?: Meta) => {
  const serialized = meta !== undefined ? serializeErrors(meta) : undefined;
  if (serialized !== undefined) {
    pinoInstance[level](serialized, message);
  } else {
    pinoInstance[level](message);
  }
  otelLogger.emit({
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    body: message,
    ...(serialized ? { attributes: serialized as Record<string, AnyValue> } : {}),
  });
};

const logger = {
  info: (message: string, meta?: Meta) => emit('info', message, meta),
  warn: (message: string, meta?: Meta) => emit('warn', message, meta),
  error: (message: string, meta?: Meta) => emit('error', message, meta),
  debug: (message: string, meta?: Meta) => emit('debug', message, meta),
};

export default logger;
