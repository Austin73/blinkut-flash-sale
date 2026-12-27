import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { REDIS } from "@app/shared";
import Redis from "ioredis";

const key = (storeId: string, productId: string) => `soldout:${storeId}:${productId}`;

// A hint, never the truth: Postgres's conditional UPDATE still decides every sale.
// Set when stock hits 0, so a sold-out flash product stops costing a DB round trip.
// Cleared from the outbox relay when a stock.changed shows units again (every
// path that returns stock goes through the outbox, after commit). A short TTL
// bounds the one race left: a reserve that saw 0 setting it just after a clear.
// Fails open: if Redis is slow or down, ask Postgres.
@Injectable()
export class SoldOutFlags {
  private readonly logger = new Logger(SoldOutFlags.name);
  private readonly ttlMs: number;

  constructor(@Inject(REDIS) private readonly redis: Redis, config: ConfigService) {
    this.ttlMs = Number(config.get("SOLD_OUT_TTL_MS") ?? 2000);
  }

  async isSoldOut(storeId: string, productId: string): Promise<boolean> {
    try {
      return (await this.withTimeout(this.redis.exists(key(storeId, productId)))) === 1;
    } catch {
      return false;
    }
  }

  async mark(storeId: string, productId: string): Promise<void> {
    await this.withTimeout(this.redis.set(key(storeId, productId), "1", "PX", this.ttlMs))
      .catch((err: Error) => this.logger.warn(`could not set sold-out flag: ${err.message}`));
  }

  async clear(storeId: string, productId: string): Promise<void> {
    await this.redis.del(key(storeId, productId));
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), 100))]);
  }
}
