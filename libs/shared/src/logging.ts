import { Logger, LoggerService } from "@nestjs/common";
import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import type { IncomingMessage, ServerResponse } from "http";
import { httpDuration, normaliseRoute } from "./metrics";

// The correlation ID of the request or event being handled, carried across
// awaits by Node's AsyncLocalStorage, so no function has to pass it by hand.
const context = new AsyncLocalStorage<{ correlationId: string }>();

export function withCorrelation<T>(correlationId: string, fn: () => T): T {
  return context.run({ correlationId }, fn);
}

export function currentCorrelationId(): string | undefined {
  return context.getStore()?.correlationId;
}

const LEVELS: Record<string, string> = {
  log: "info",
  error: "error",
  warn: "warn",
  debug: "debug",
  verbose: "debug",
  fatal: "fatal",
};

// One JSON object per line on stdout: {ts, level, service, context, msg,
// correlation_id, ...fields}. Object messages are merged in as fields.
export class JsonLogger implements LoggerService {
  constructor(private readonly service: string) {}

  log(message: unknown, ...params: unknown[]) {
    this.write("log", message, params);
  }
  error(message: unknown, ...params: unknown[]) {
    this.write("error", message, params);
  }
  warn(message: unknown, ...params: unknown[]) {
    this.write("warn", message, params);
  }
  debug(message: unknown, ...params: unknown[]) {
    this.write("debug", message, params);
  }
  verbose(message: unknown, ...params: unknown[]) {
    this.write("verbose", message, params);
  }
  fatal(message: unknown, ...params: unknown[]) {
    this.write("fatal", message, params);
  }

  private write(method: string, message: unknown, params: unknown[]) {
    // Nest passes the logger's context last; error() may pass a stack before it.
    const rest = [...params];
    const ctx =
      rest.length && typeof rest[rest.length - 1] === "string"
        ? (rest.pop() as string)
        : undefined;
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: LEVELS[method],
      service: this.service,
    };
    if (ctx) line.context = ctx;
    if (message instanceof Error)
      Object.assign(line, { msg: message.message, stack: message.stack });
    else if (message && typeof message === "object")
      Object.assign(line, message);
    else line.msg = String(message);
    if (method === "error" && typeof rest[0] === "string") line.stack = rest[0];
    const id = currentCorrelationId();
    if (id && line.correlation_id === undefined) line.correlation_id = id;
    process.stdout.write(JSON.stringify(line) + "\n");
  }
}

const QUIET = new Set(["/healthz", "/readyz", "/metrics"]);
const access = new Logger("Access");

// HTTP middleware: runs the rest of the request in its correlation context
// (from X-Correlation-Id, set by the gateway; a new one if absent) and writes
// one access line and one RED observation when the response finishes. Health checks and scrapes are not logged.
export function requestContext() {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const path = (req.url ?? "/").split("?")[0];
    if (QUIET.has(path)) return next();
    const header = req.headers["x-correlation-id"];
    const correlationId =
      typeof header === "string" && header ? header : randomUUID();
    req.headers["x-correlation-id"] = correlationId;
    const start = process.hrtime.bigint();
    res.on("finish", () =>
      withCorrelation(correlationId, () => {
        const fields = {
          msg: "http",
          method: req.method,
          path,
          status: res.statusCode,
          duration_ms: Number((process.hrtime.bigint() - start) / 1000n) / 1000,
        };
        httpDuration.observe(
          {
            method: req.method,
            route: normaliseRoute(path),
            status: String(res.statusCode),
          },
          fields.duration_ms / 1000,
        );
        if (res.statusCode >= 500) access.error(fields);
        else if (res.statusCode >= 400) access.warn(fields);
        else access.log(fields);
      }),
    );
    withCorrelation(correlationId, next);
  };
}
