import { createServer, Server } from "http";
import { collectDefaultMetrics, Histogram, Registry } from "prom-client";

// One registry per process; Prometheus scrapes it from a private port.
export const metrics = new Registry();

// RED: rate = _count, errors = status 5xx share, duration = buckets. Recorded by
// requestContext() when a response finishes.
export const httpDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP requests by method, normalised route and status",
  labelNames: ["method", "route", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metrics],
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Label values must be few: one series per order id would exhaust Prometheus.
export function normaliseRoute(path: string): string {
  const parts = path.split("/");
  return parts
    .map((p, i) =>
      UUID.test(p)
        ? ":id"
        : /^\d+$/.test(p)
          ? ":n"
          : parts[i - 1] === "stores" && p
            ? ":store"
            : p,
    )
    .join("/");
}

let initialised = false;

// Call once from main.ts. A separate port (not published by Compose), so the
// gateway's metrics are not public, and scrapes stay out of logs and limits.
export function serveMetrics(service: string, port: number): Promise<Server> {
  if (!initialised) {
    metrics.setDefaultLabels({ service });
    collectDefaultMetrics({ register: metrics });
    initialised = true;
  }
  const server = createServer(async (req, res) => {
    if (req.url !== "/metrics") return void res.writeHead(404).end();
    res
      .writeHead(200, { "content-type": metrics.contentType })
      .end(await metrics.metrics());
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

// prom-client collects all metrics concurrently. Gauges fed by one query share
// the in-flight snapshot, so one scrape runs the query once.
export function shared<T>(load: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | undefined;
  return () => (inFlight ??= load().finally(() => (inFlight = undefined)));
}
