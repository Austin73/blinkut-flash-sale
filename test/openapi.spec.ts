import { readFileSync } from "fs";
import { join } from "path";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { validate } = require("../scripts/lib/schema-lite.js") as { validate: (schema: object, value: unknown) => string[] };

const doc = JSON.parse(readFileSync(join(__dirname, "../docs/openapi.json"), "utf8"));
const op = (path: string, method: string) => doc.paths[path][method];

describe("OpenAPI document", () => {
  it("is OpenAPI 3.1 and lists exactly the brief's public endpoints", () => {
    expect(doc.openapi).toBe("3.1.0");
    const ops = Object.entries(doc.paths).flatMap(([p, m]) => Object.keys(m as object).map((k) => `${k.toUpperCase()} ${p}`)).sort();
    expect(ops).toEqual([
      "GET /api/orders/{id}", "GET /api/stores/{storeId}/products", "POST /api/cart/reserve", "POST /api/checkout",
      "POST /api/eval/setup", "POST /api/payments/webhook",
    ]);
  });

  it("JWT only where the gateway requires it", () => {
    const secured = (p: string, m: string) => JSON.stringify(op(p, m).security ?? doc.security ?? []) !== "[]";
    expect(secured("/api/cart/reserve", "post")).toBe(true);
    expect(secured("/api/checkout", "post")).toBe(true);
    expect(secured("/api/orders/{id}", "get")).toBe(true);
    expect(secured("/api/stores/{storeId}/products", "get")).toBe(false);
    expect(secured("/api/payments/webhook", "post")).toBe(false);
    expect(secured("/api/eval/setup", "post")).toBe(false);
    expect(doc.components.securitySchemes.bearer).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
  });

  it("documents the status codes and headers the code uses", () => {
    const codes = (p: string, m: string) => Object.keys(op(p, m).responses).sort();
    expect(codes("/api/cart/reserve", "post")).toEqual(["201", "400", "401", "404", "409", "429"]);
    expect(op("/api/cart/reserve", "post").responses["429"].headers["Retry-After"]).toBeDefined();
    expect(codes("/api/checkout", "post")).toEqual(["201", "400", "401", "404", "409", "422", "429", "503"]);
    expect(codes("/api/payments/webhook", "post")).toEqual(["200", "400", "401", "404", "422"]);
    expect(codes("/api/orders/{id}", "get")).toEqual(["200", "400", "401", "404", "429"]); // the gateway limits every protected route
    const header = (p: string, m: string, name: string) => op(p, m).parameters.find((x: any) => x.in === "header" && x.name === name);
    expect(header("/api/checkout", "post", "Idempotency-Key")).toMatchObject({ required: true });
    expect(header("/api/payments/webhook", "post", "X-Signature")).toMatchObject({ required: true });
    expect(header("/api/cart/reserve", "post", "X-Correlation-Id")).toMatchObject({ required: false });
  });

  it("every example validates against its own schema", () => {
    let checked = 0;
    for (const [path, methods] of Object.entries<any>(doc.paths)) for (const [m, o] of Object.entries<any>(methods)) {
      const bodies = [o.requestBody, ...Object.values<any>(o.responses)].filter(Boolean);
      for (const b of bodies) for (const media of Object.values<any>(b.content ?? {})) {
        if (media.example === undefined) continue;
        expect([`${m} ${path}`, validate(media.schema, media.example)]).toEqual([`${m} ${path}`, []]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(10);
  });
});
