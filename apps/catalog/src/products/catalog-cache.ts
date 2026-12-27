import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { REDIS } from "@app/shared";
import Redis from "ioredis";

const key = (storeId: string) => `catalog:${storeId}`;

// Cache-aside for a store's product list. Invalidated by the consumer after each
// commit; the TTL bounds the one race left (a slow reader caching the old list
// just after the delete). Every Redis failure falls back to Postgres.
@Injectable()
export class CatalogCache {
  private readonly logger = new Logger(CatalogCache.name);
  private readonly ttlMs: number;

  constructor(@Inject(REDIS) private readonly redis: Redis, config: ConfigService) {
    this.ttlMs = Number(config.get("CATALOG_CACHE_TTL_MS") ?? 2000);
  }

  async get<T>(storeId: string): Promise<T | null> {
    try {
      const v = await this.withTimeout(this.redis.get(key(storeId)));
      return v ? (JSON.parse(v) as T) : null;
    } catch {
      return null;
    }
  }

  async set(storeId: string, value: unknown): Promise<void> {
    await this.withTimeout(this.redis.set(key(storeId), JSON.stringify(value), "PX", this.ttlMs))
      .catch((err: Error) => this.logger.warn(`cache set failed: ${err.message}`));
  }

  async invalidate(storeId: string): Promise<void> {
    await this.withTimeout(this.redis.del(key(storeId)))
      .catch((err: Error) => this.logger.warn(`cache invalidate failed: ${err.message}`));
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), 100))]);
  }
}
