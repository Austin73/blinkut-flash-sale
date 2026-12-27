import { INestApplication, Type } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule as Catalog } from "../apps/catalog/src/app.module";
import { AppModule as Checkout } from "../apps/checkout/src/app.module";
import { AppModule as Gateway } from "../apps/gateway/src/app.module";
import { AppModule as Inventory } from "../apps/inventory/src/app.module";
import { AppModule as Notification } from "../apps/notification/src/app.module";
import { AppModule as PaymentMock } from "../apps/payment-mock/src/app.module";

// Port 1 has nothing listening: simulates dead dependencies.
process.env.DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
process.env.REDIS_URL = "redis://127.0.0.1:1";
process.env.INVENTORY_URL = "http://127.0.0.1:1"; // required by checkout at start-up
process.env.PAYMENT_PROVIDER_URL = "http://127.0.0.1:1";
process.env.WEBHOOK_URL = "http://127.0.0.1:1/hook"; // required by payment-mock
process.env.PAYMENT_WEBHOOK_SECRET = "test";
process.env.JWT_SECRET = "test"; // required by the gateway (never read from a developer's .env)

// Each app must report exactly the dependencies it really has.
const apps: [string, Type, string[]][] = [
  ["gateway", Gateway, ["redis"]],
  ["catalog", Catalog, ["postgres", "redis"]],
  ["inventory", Inventory, ["postgres", "redis"]],
  ["checkout", Checkout, ["postgres", "redis"]],
  ["payment-mock", PaymentMock, ["postgres", "redis"]],
  ["notification", Notification, ["postgres", "redis"]],
];

describe.each(apps)(
  "%s health (dependencies unreachable)",
  (_name, module, deps) => {
    let app: INestApplication;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [module],
      }).compile();
      app = moduleRef.createNestApplication();
      await app.init();
    });

    afterAll(() => app.close());

    it("GET /healthz is 200: alive even if dependencies are down", async () => {
      await request(app.getHttpServer())
        .get("/healthz")
        .expect(200, { status: "ok" });
    });

    it(`GET /readyz is 503 and reports exactly: ${deps.join(", ")}`, async () => {
      const res = await request(app.getHttpServer()).get("/readyz").expect(503);
      expect(Object.keys(res.body.error).sort()).toEqual(deps);
      for (const dep of deps) expect(res.body.error[dep].status).toBe("down");
    });
  },
);
