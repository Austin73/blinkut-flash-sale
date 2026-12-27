import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { REDIS } from "@app/shared";
import Redis from "ioredis";

import { TooManyRequests } from "./too-many";

export class WaitingRoomFull extends TooManyRequests {
  constructor(retryAfterSec: number, position: number) {
    super(retryAfterSec, { error: "waiting_room", position });
  }
}

// One atomic step in Redis (Redis's clock). Not flash → admit. Otherwise the
// user's first attempt takes a ticket, kept for 10 min so retries hold their place.
// `admitted` grows at `rate`/s but never past issued tickets + `burst` (default
// 100 ms worth), so a quiet spell cannot bank capacity for a huge burst later.
// Returns {admitted 0/1, wait_ms, position}.
const ADMIT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {1, 0, 0} end
local rate, burst = tonumber(ARGV[1]), tonumber(ARGV[2])
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local q = redis.call('HMGET', KEYS[2], 'issued', 'admitted', 'ts')
local issued, admitted, ts = tonumber(q[1]) or 0, tonumber(q[2]), tonumber(q[3]) or now
admitted = math.min((admitted or issued + burst) + (now - ts) * rate / 1000, issued + burst)
local ticket = tonumber(redis.call('GET', KEYS[3]))
if not ticket then
  issued = issued + 1; ticket = issued
  redis.call('SET', KEYS[3], ticket, 'EX', 600)
end
redis.call('HSET', KEYS[2], 'issued', issued, 'admitted', tostring(admitted), 'ts', now)
redis.call('EXPIRE', KEYS[2], 3600)
if ticket <= admitted then return {1, 0, 0} end
return {0, math.ceil((ticket - admitted) * 1000 / rate), math.ceil(ticket - admitted)}`;

@Injectable()
export class WaitingRoom {
  private readonly logger = new Logger(WaitingRoom.name);
  private readonly rate: number;
  private readonly burst: number;
  private readonly maxHoldMs: number;

  constructor(@Inject(REDIS) private readonly redis: Redis, config: ConfigService) {
    // Must stay below what one hot row sustains: the full load test measured ~170
    // reserves/s on the laptop stack (each serialises on the row lock), and 200/s
    // admitted made the pool shed ~1000 requests. 150 leaves headroom.
    this.rate = Number(config.get("WAITING_ROOM_RATE") ?? 150);
    this.burst = Number(config.get("WAITING_ROOM_BURST") ?? Math.max(1, Math.round(this.rate / 10)));
    // Retry-After is whole seconds: everyone told "1" comes back together. So a
    // turn due within this long is waited for here (an open socket, no DB
    // connection), and admissions reach Postgres as a smooth stream.
    this.maxHoldMs = Number(config.get("WAITING_ROOM_MAX_HOLD_MS") ?? 1000);
  }

  // Throws WaitingRoomFull (429). Fails open: if Redis is slow or down, admit.
  async admit(storeId: string, productId: string, userId: string): Promise<void> {
    const p = `${storeId}:${productId}`;
    let r: [number, number, number];
    try {
      r = (await Promise.race([
        this.redis.eval(ADMIT, 3, `flash:${p}`, `wr:${p}`, `wr:${p}:user:${userId}`, this.rate, this.burst),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 100)),
      ])) as [number, number, number];
    } catch (err) {
      this.logger.warn(`waiting room unavailable, admitting: ${(err as Error).message}`);
      return;
    }
    if (r[0] === 1) return;
    // Admission only grows with time, so once this wait is over the ticket is in.
    if (r[1] <= this.maxHoldMs) return void (await new Promise((resolve) => setTimeout(resolve, r[1])));
    throw new WaitingRoomFull(Math.max(1, Math.ceil(r[1] / 1000)), r[2]);
  }

  // Called from the relay with each committed product.upserted.
  async setFlash(storeId: string, productId: string, isFlash: boolean): Promise<void> {
    const k = `flash:${storeId}:${productId}`;
    await (isFlash ? this.redis.set(k, "1") : this.redis.del(k));
  }
}
