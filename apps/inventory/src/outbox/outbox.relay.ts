import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { OutboxRelayBase, PG_POOL, REDIS } from "@app/shared";
import Redis from "ioredis";
import { Pool } from "pg";
import { SoldOutFlags } from "../reserve/sold-out";
import { WaitingRoom } from "../reserve/waiting-room";

// Inventory's relay: inventory.outbox → inventory.events.<p>. All logic is in
// OutboxRelayBase. 734001 is an arbitrary lock id, unique to this service.
@Injectable()
export class OutboxRelay extends OutboxRelayBase {
  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(REDIS) redis: Redis,
    config: ConfigService,
    private readonly soldOut: SoldOutFlags,
    private readonly waitingRoom: WaitingRoom,
  ) {
    super(pool, redis, config, { schema: "inventory", lockId: 734001 });
  }

  // Every committed change passes here: keep the flash marker in step, and when
  // units are back (release, seed, eval reset, ...) drop the sold-out flag.
  protected async afterPublish(rows: { type: string; payload: Record<string, unknown> }[]) {
    for (const r of rows) {
      const p = r.payload as { store_id: string; product_id: string; available: number; is_flash?: boolean };
      if (r.type === "product.upserted") await this.waitingRoom.setFlash(p.store_id, p.product_id, p.is_flash === true);
      if (r.type === "stock.changed" && p.available > 0) await this.soldOut.clear(p.store_id, p.product_id);
    }
  }
}
