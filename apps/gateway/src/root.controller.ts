import { Controller, Get } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

// GET / : the deployment's link opens here, so it says what the API offers
// instead of a 404. Public and cheap: no upstream call, no auth.
@Controller()
export class RootController {
  constructor(private readonly config: ConfigService) {}

  @Get()
  index() {
    return {
      service: "Blinkut Flash Sale API",
      endpoints: [
        { method: "GET", path: "/api/stores/:storeId/products", auth: false },
        { method: "POST", path: "/api/cart/reserve", auth: true, body: { store_id: "s1", product_id: "p1", qty: 1 } },
        { method: "POST", path: "/api/checkout", auth: true, headers: ["Idempotency-Key"], body: { reservation_id: "<uuid>" } },
        { method: "GET", path: "/api/orders/:id", auth: true },
        { method: "POST", path: "/api/payments/webhook", auth: false, headers: ["X-Signature"] },
        { method: "POST", path: "/api/eval/setup", auth: false, body: { store_id: "s1", product_id: "p1", stock: 10, users: 2 } },
      ],
      auth: "Authorization: Bearer <token>; get tokens from POST /api/eval/setup",
      eval_hooks: this.config.get("EVAL_HOOKS") === "true",
      health: "/readyz",
      docs: { readme: "README.md", architecture: "ARCHITECTURE.md", openapi: "docs/openapi.json", events: "docs/events/" },
    };
  }
}
