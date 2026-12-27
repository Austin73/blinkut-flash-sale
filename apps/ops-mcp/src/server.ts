import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  incidentSummary,
  OpsConfig,
  parseTime,
  promInstant,
  promRange,
  searchLogs,
  traceCorrelationId,
} from "./ops";

const time = (d: string) => ({
  type: "string",
  description: `${d}: ISO-8601, HH:MM (today, local time), now, or -15m`,
});

const TOOLS = [
  {
    name: "incident_summary",
    description:
      "Start here for 'why did X spike/fail at <time>?'. Gathers evidence around a time: 5xx ratio peaks by route, " +
      "error and 429 counts, scrape targets that were down, traffic drops, pipeline health (outbox age, consumer lag, DLQs, " +
      "overdue orders, event-loop lag, reserve outcomes) and the most frequent error logs with sample correlation IDs.",
    inputSchema: {
      type: "object",
      required: ["at"],
      properties: {
        at: time("Centre of the window"),
        service: {
          type: "string",
          description:
            "Optional: gateway, catalog, inventory, checkout, payment-mock, notification",
        },
        window_minutes: {
          type: "number",
          description: "Minutes either side of `at` (default 10)",
        },
      },
    },
  },
  {
    name: "trace_correlation_id",
    description:
      "Every log line carrying one correlation ID, across services, in time order: follows one request or saga.",
    inputSchema: {
      type: "object",
      required: ["correlation_id"],
      properties: {
        correlation_id: { type: "string" },
        start: time("From (default -1h)"),
        end: time("To (default now)"),
      },
    },
  },
  {
    name: "search_logs",
    description:
      "Log lines (JSON) from Loki by service, level and text, in time order.",
    inputSchema: {
      type: "object",
      required: ["start"],
      properties: {
        start: time("From"),
        end: time("To (default now)"),
        service: { type: "string" },
        level: { type: "string", description: "Regex, e.g. error|warn" },
        contains: { type: "string" },
        limit: { type: "number", description: "Default 200" },
      },
    },
  },
  {
    name: "query_metrics",
    description:
      "Run a PromQL query, instant (at) or range (start, end, step). Metrics: http_request_duration_seconds{service,route,status}, " +
      "reserve_outcomes_total{outcome}, orders{status}, orders_oldest_overdue_seconds, outbox_unpublished{schema}, " +
      "outbox_oldest_unpublished_seconds{schema}, stream_consumer_lag{group}, stream_dlq_length{group}, events_handled_total{group,type,outcome}, up, nodejs_*.",
    inputSchema: {
      type: "object",
      required: ["promql"],
      properties: {
        promql: { type: "string" },
        at: time("Instant time"),
        start: time("Range start"),
        end: time("Range end"),
        step_seconds: { type: "number" },
      },
    },
  },
];

// Read-only: these tools only query Prometheus and Loki.
export function createOpsServer(cfg: OpsConfig) {
  const server = new Server(
    { name: "blinkut-ops", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const a = (req.params.arguments ?? {}) as Record<string, any>;
    const t = (v: string | undefined, d: string) => parseTime(v ?? d);
    try {
      let result: unknown;
      switch (req.params.name) {
        case "incident_summary":
          result = await incidentSummary(cfg, {
            at: parseTime(String(a.at)),
            service: a.service,
            windowMinutes: a.window_minutes,
          });
          break;
        case "trace_correlation_id":
          result = await traceCorrelationId(cfg, String(a.correlation_id), {
            start: t(a.start, "-1h"),
            end: t(a.end, "now"),
          });
          break;
        case "search_logs":
          result = await searchLogs(cfg, {
            service: a.service,
            level: a.level,
            contains: a.contains,
            limit: a.limit,
            start: parseTime(String(a.start)),
            end: t(a.end, "now"),
          });
          break;
        case "query_metrics":
          result = a.start
            ? await promRange(
                cfg,
                String(a.promql),
                parseTime(a.start),
                t(a.end, "now"),
                a.step_seconds ?? 15,
              )
            : await promInstant(cfg, String(a.promql), t(a.at, "now"));
          break;
        default:
          throw new Error(`unknown tool ${req.params.name}`);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: (err as Error).message }],
      };
    }
  });
  return server;
}
