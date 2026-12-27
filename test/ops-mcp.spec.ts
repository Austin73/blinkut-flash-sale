import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { incidentSummary, parseTime, traceCorrelationId } from "../apps/ops-mcp/src/ops";
import { createOpsServer } from "../apps/ops-mcp/src/server";

const T = new Date("2026-12-26T20:03:00Z");
const sec = (d: Date) => d.getTime() / 1000;

// Fake Prometheus + Loki: answers by what the query asks for.
let promDown = false;
function fakeBackends(): Promise<Server> {
  const line = (o: object) => JSON.stringify({ ts: new Date(sec(T) * 1000 + 10_000).toISOString(), ...o });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const q = url.searchParams.get("query") ?? "";
    const json = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "success", data }));
    if (url.pathname.startsWith("/api/v1/")) {
      if (promDown) return void res.writeHead(503).end();
      if (q.includes('status=~"5.."}[1m])) /')) // error ratio over time
        return json({ resultType: "matrix", result: [{ metric: { service: "checkout", route: "/api/checkout" },
          values: [[sec(T) - 60, "0"], [sec(T) + 30, "0.42"], [sec(T) + 120, "0"]] }] });
      if (q.startsWith("min by (instance) (min_over_time(up"))
        return json({ resultType: "vector", result: [{ metric: { instance: "inventory:9100" }, value: [sec(T), "0"] },
          { metric: { instance: "checkout:9100" }, value: [sec(T), "1"] }] });
      if (q.includes("increase(http_request_duration_seconds_count"))
        return json({ resultType: "vector", result: [{ metric: { service: "checkout", route: "/api/checkout", status: "503" }, value: [sec(T), "40"] }] });
      return json({ resultType: q.includes("[1m])) by") ? "matrix" : "vector", result: [] });
    }
    if (url.pathname === "/loki/api/v1/query_range") {
      if (q.includes("correlation_id")) return json({ resultType: "streams", result: [
        { stream: { service: "checkout" }, values: [[String((sec(T) + 2) * 1e9), line({ service: "checkout", msg: "http", path: "/api/checkout", status: 503, correlation_id: "c1" })]] },
        { stream: { service: "gateway" }, values: [[String((sec(T) + 1) * 1e9), line({ service: "gateway", msg: "http", path: "/api/checkout", status: 503, correlation_id: "c1" })]] },
      ] });
      const err = (i: number) => [String((sec(T) + i) * 1e9), line({ service: "checkout", level: "error", context: "CheckoutService",
        msg: `inventory unavailable for order 3d3ded78-1293-4005-bb9b-60abda43593${i}`, correlation_id: `c${i}` })];
      return json({ resultType: "streams", result: [{ stream: { service: "checkout", level: "error" }, values: [err(1), err(2), err(3)] }] });
    }
    res.writeHead(404).end();
  });
  return new Promise((r) => server.listen(0, () => r(server)));
}

describe("AI ops tools", () => {
  let backends: Server;
  let cfg: { prometheusUrl: string; lokiUrl: string };
  beforeAll(async () => {
    backends = await fakeBackends();
    const base = `http://127.0.0.1:${(backends.address() as AddressInfo).port}`;
    cfg = { prometheusUrl: base, lokiUrl: base };
  });
  afterAll(() => backends.close());
  afterEach(() => (promDown = false));

  it("parses times people type: ISO, HH:MM (today, local), relative", () => {
    const now = new Date(2026, 11, 26, 21, 0, 0);
    expect(parseTime("2026-12-26T20:03:00Z", now).toISOString()).toBe("2026-12-26T20:03:00.000Z");
    expect(parseTime("20:03", now)).toEqual(new Date(2026, 11, 26, 20, 3, 0));
    expect(parseTime("-15m", now)).toEqual(new Date(2026, 11, 26, 20, 45, 0));
    expect(() => parseTime("teatime", now)).toThrow(/time/);
  });

  it("incident summary: peak error route, down targets, error counts, top log message (ids normalised), observations", async () => {
    const s = await incidentSummary(cfg, { at: T, windowMinutes: 10 });
    expect(s.error_ratio_peaks[0]).toMatchObject({ service: "checkout", route: "/api/checkout", peak_ratio: 0.42 });
    expect(s.error_ratio_peaks[0].peak_at).toBe(new Date((sec(T) + 30) * 1000).toISOString());
    expect(s.targets_down).toEqual(["inventory:9100"]);
    expect(s.error_and_shed_counts).toContainEqual({ service: "checkout", route: "/api/checkout", status: "503", count: 40 });
    expect(s.top_error_logs[0]).toMatchObject({ service: "checkout", context: "CheckoutService",
      message: "inventory unavailable for order :id", count: 3 });
    expect(s.top_error_logs[0].sample_correlation_ids).toHaveLength(3);
    expect(s.observations.join("\n")).toMatch(/checkout \/api\/checkout 5xx peaked at 42%/);
    expect(s.observations.join("\n")).toMatch(/inventory:9100 .*down/);
  });

  it("a missing backend is reported in the summary, not thrown", async () => {
    promDown = true;
    const s = await incidentSummary(cfg, { at: T, windowMinutes: 10 });
    expect(s.errors.join(" ")).toMatch(/prometheus/i);
    expect(s.top_error_logs).toHaveLength(1); // logs still answered
  });

  it("traces a correlation ID across services in time order", async () => {
    const t = await traceCorrelationId(cfg, "c1", { start: new Date(sec(T) * 1000 - 60_000), end: new Date(sec(T) * 1000 + 60_000) });
    expect(t.map((e) => e.service)).toEqual(["gateway", "checkout"]);
  });

  it("MCP server: lists the four tools and answers incident_summary", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createOpsServer(cfg);
    await server.connect(a);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(b);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["incident_summary", "query_metrics", "search_logs", "trace_correlation_id"]);
    const r = await client.callTool({ name: "incident_summary", arguments: { at: T.toISOString(), window_minutes: 10 } });
    const body = JSON.parse((r.content as { text: string }[])[0].text);
    expect(body.targets_down).toEqual(["inventory:9100"]);
    const bad = await client.callTool({ name: "incident_summary", arguments: { at: "teatime" } });
    expect(bad.isError).toBe(true);
    await client.close();
  });
});
