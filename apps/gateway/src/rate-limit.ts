import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { IncomingMessage, ServerResponse } from "http";
import Redis from "ioredis";

// Token bucket, atomic in Redis (all gateway instances share it). Uses Redis's
// clock (TIME), not each gateway's, so instances with skewed clocks agree.
// Returns {allowed, wait_ms}. Tokens refill at `rate`/s up to `burst`.
const BUCKET = `
local rate, burst = tonumber(ARGV[1]), tonumber(ARGV[2])
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens, ts = tonumber(b[1]) or burst, tonumber(b[2]) or now
tokens = math.min(burst, tokens + (now - ts) * rate / 1000)
local allowed, wait = 0, 0
if tokens >= 1 then tokens = tokens - 1; allowed = 1
else wait = math.ceil((1 - tokens) * 1000 / rate) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst * 1000 / rate) + 1000)
return {allowed, wait}`;

const logger = new Logger("RateLimit");

// Runs after authenticate(): only requests with a verified user (protected routes)
// are limited, per user. Fails open: if Redis is slow or down, let traffic
// through. The database still guarantees zero oversell; an outage of the limiter
// must never take the site down.
export function rateLimit(redis: Redis, config: ConfigService) {
  const rate = Number(config.get("RATE_LIMIT_PER_SEC") ?? 10);
  const burst = Number(config.get("RATE_LIMIT_BURST") ?? 20);
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ) => {
    const user = req.headers["x-user-id"];
    if (typeof user !== "string") return next(); // public route
    let result: [number, number] | null = null;
    try {
      result = (await Promise.race([
        redis.eval(BUCKET, 1, `ratelimit:${user}`, rate, burst),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), 200),
        ),
      ])) as [number, number];
    } catch (err) {
      logger.warn(
        `rate limiter unavailable, allowing: ${(err as Error).message}`,
      );
    }
    if (!result || result[0] === 1) return next();
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": String(Math.max(1, Math.ceil(result[1] / 1000))),
    });
    res.end(JSON.stringify({ error: "rate_limited" }));
  };
}
