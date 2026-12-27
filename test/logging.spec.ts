import { Logger } from "@nestjs/common";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { currentCorrelationId, JsonLogger, requestContext, withCorrelation } from "@app/shared";

// Structured logs: one JSON object per line, carrying the correlation ID of the
// request or event being handled (AsyncLocalStorage, no manual passing).
describe("JSON logs with correlation IDs", () => {
  let lines: Record<string, any>[];
  let spy: jest.SpyInstance;
  beforeEach(() => {
    lines = [];
    spy = jest.spyOn(process.stdout, "write").mockImplementation((chunk: any) => {
      for (const l of String(chunk).split("\n").filter(Boolean)) lines.push(JSON.parse(l));
      return true;
    });
    Logger.overrideLogger(new JsonLogger("svc"));
  });
  afterEach(() => {
    spy.mockRestore();
    Logger.overrideLogger(false as never);
  });

  it("writes one JSON line: ts, level, service, context, msg; correlation_id from the context", async () => {
    await withCorrelation("corr-1", async () => {
      await new Promise((r) => setTimeout(r, 5)); // survives awaits
      new Logger("Reserve").log("reserved");
    });
    new Logger("Sweeper").warn("outside any request");
    expect(lines[0]).toMatchObject({ level: "info", service: "svc", context: "Reserve", msg: "reserved", correlation_id: "corr-1" });
    expect(new Date(lines[0].ts).getTime()).toBeGreaterThan(0);
    expect(lines[1]).toMatchObject({ level: "warn", context: "Sweeper", msg: "outside any request" });
    expect(lines[1].correlation_id).toBeUndefined();
  });

  it("object messages become fields; errors carry the stack", () => {
    withCorrelation("corr-2", () => {
      new Logger("Notify").log({ notification: "order.confirmed", order_id: "o1" });
      new Logger("Relay").error("publish failed", "Error: boom\n    at x", "Relay");
    });
    expect(lines[0]).toMatchObject({ level: "info", notification: "order.confirmed", order_id: "o1", correlation_id: "corr-2" });
    expect(lines[1]).toMatchObject({ level: "error", msg: "publish failed", stack: expect.stringContaining("boom"), correlation_id: "corr-2" });
  });

  describe("requestContext middleware", () => {
    let server: Server;
    const call = (path: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers }).then((r) => r.text());
    beforeAll(async () => {
      const mw = requestContext();
      server = createServer((req, res) => mw(req, res, () => {
        new Logger("Handler").log(`handled, id=${currentCorrelationId()}`);
        res.statusCode = req.url === "/missing" ? 404 : 200;
        res.end("ok");
      }));
      await new Promise<void>((r) => server.listen(0, r));
    });
    afterAll(() => server.close());

    it("runs the handler in the request's correlation context and writes one access line", async () => {
      await call("/api/cart/reserve?x=1", { "x-correlation-id": "abc-123" });
      await new Promise((r) => setTimeout(r, 20));
      expect(lines[0]).toMatchObject({ msg: "handled, id=abc-123", correlation_id: "abc-123" });
      expect(lines[1]).toMatchObject({ msg: "http", method: "GET", path: "/api/cart/reserve", status: 200, correlation_id: "abc-123" });
      expect(lines[1].duration_ms).toBeGreaterThanOrEqual(0);
    });

    it("errors are logged at warn (4xx) and health checks are not logged", async () => {
      await call("/missing", { "x-correlation-id": "c" });
      await call("/healthz");
      await call("/readyz");
      await new Promise((r) => setTimeout(r, 20));
      const access = lines.filter((l) => l.msg === "http");
      expect(access).toHaveLength(1);
      expect(access[0]).toMatchObject({ level: "warn", status: 404 });
    });
  });
});
