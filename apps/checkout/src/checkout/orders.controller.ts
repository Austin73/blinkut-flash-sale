import {
  BadRequestException, Controller, Get, Headers, Inject, NotFoundException, Param, UnauthorizedException,
} from "@nestjs/common";
import { PG_POOL } from "@app/shared";
import { Pool } from "pg";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Clients poll this to watch the saga finish (checkout returns PENDING_PAYMENT at once).
@Controller("api/orders")
export class OrdersController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get(":id")
  async get(@Headers("x-user-id") userId: string | undefined, @Param("id") id: string) {
    if (!userId) throw new UnauthorizedException("missing X-User-Id"); // set by the gateway
    if (!UUID.test(id)) throw new BadRequestException("id must be a UUID");
    // Owner in the WHERE: someone else's order is indistinguishable from a missing one.
    const { rows: [o] } = await this.pool.query(
      `SELECT id, status, amount_paise, refund_status, payment_due_at, created_at, updated_at
         FROM checkout.orders WHERE id = $1 AND user_id = $2`, [id, userId]);
    if (!o) throw new NotFoundException("order not found");
    return { ...o, amount_paise: Number(o.amount_paise) };
  }
}
