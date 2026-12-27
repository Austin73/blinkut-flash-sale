import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { metrics, normaliseRoute, requestContext, serveMetrics } from "@app/shared";

const port = (s: Server) => (s.address() as AddressInfo).port;

// RED metrics: one histogram per (method, route, status); scraped from a private port.
describe("metrics", () => {
  let app: Server;
  let scrape: Server;
  const text = async () => (await fetch(`http://127.0.0.1:${port(scrape)}/metrics`)).text();

  beforeAll(async () => {
    scrape = await serveMetrics("svc", 0);
    const mw = requestContext();
    app = createServer((req, res) => mw(req, res, () => {
      res.statusCode = req.url!.startsWith("/boom") ? 500 : 200;
      res.end();
    }));
    await new Promise<void>((r) => app.listen(0, r));
    jest.spyOn(process.stdout, "write").mockImplementation(() => true); // access logs
  });
  afterAll(() => {
    app.close();
    scrape.close();
    jest.restoreAllMocks();
  });

  it("normalises ids so a route is one series, not one per order", () => {
    expect(normaliseRoute("/api/orders/3d3ded78-1293-4005-bb9b-60abda435931")).toBe("/api/orders/:id");
    expect(normaliseRoute("/internal/reservations/3d3ded78-1293-4005-bb9b-60abda435931/hold")).toBe("/internal/reservations/:id/hold");
    expect(normaliseRoute("/api/stores/s1/products")).toBe("/api/stores/:store/products");
    expect(normaliseRoute("/v1/payments")).toBe("/v1/payments");
  });

  it("records rate, errors and duration per route and status, with the service label", async () => {
    const call = (p: string) => fetch(`http://127.0.0.1:${port(app)}${p}`).then((r) => r.text());
    await call("/api/orders/3d3ded78-1293-4005-bb9b-60abda435931");
    await call("/api/orders/11111111-1293-4005-bb9b-60abda435931");
    await call("/boom");
    await call("/healthz"); // not recorded
    await new Promise((r) => setTimeout(r, 20));
    const t = await text();
    // label order is not part of the format: match the line that has all of them
    const count = (labels: string[]) => t.split("\n").filter((l) => l.startsWith("http_request_duration_seconds_count{")
      && labels.every((x) => l.includes(x))).map((l) => Number(l.split(" ").pop()));
    expect(count(['method="GET"', 'route="/api/orders/:id"', 'status="200"', 'service="svc"'])).toEqual([2]);
    expect(count(['route="/boom"', 'status="500"', 'service="svc"'])).toEqual([1]);
    expect(t).not.toContain('route="/healthz"');
    expect(t).toContain("process_cpu_seconds_total"); // default process metrics
  });

  it("the scrape port serves only /metrics", async () => {
    expect((await fetch(`http://127.0.0.1:${port(scrape)}/other`)).status).toBe(404);
    expect(metrics.contentType).toContain("text/plain");
  });
});
