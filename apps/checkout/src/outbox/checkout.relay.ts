import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { OutboxRelayBase, PG_POOL, REDIS } from "@app/shared";
import Redis from "ioredis";
import { Pool } from "pg";

// Checkout's relay: checkout.outbox → checkout.events.<p>. Lock 734002: unique
// per service (lock ids are database-wide; a shared id would stall one relay).
@Injectable()
export class CheckoutRelay extends OutboxRelayBase {
  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(REDIS) redis: Redis,
    config: ConfigService,
  ) {
    super(pool, redis, config, { schema: "checkout", lockId: 734002 });
  }
}
