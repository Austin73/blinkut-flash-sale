import { readFileSync } from "fs";
import { join } from "path";
import { parseEnv } from "util";
import { INestApplication } from "@nestjs/common";
import { REDIS } from "@app/shared";
import { once } from "events";
import Redis from "ioredis";
import { Client, Pool } from "pg";

// DB tests run against the Compose Postgres (published on 127.0.0.1 only),
// in a separate database so they never touch the stack's own data.
const root = join(__dirname, "../..");
// Read .env directly: Jest gives each test file its own copy of process.env.
const env = parseEnv(readFileSync(join(root, ".env"), "utf8")) as Record<
  string,
  string
>;
const { POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_HOST_PORT = "5433", REDIS_HOST_PORT = "6380" } = env;
const server = `postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_HOST_PORT}`;
export const TEST_DATABASE_URL = `${server}/blinkut_test`;
// Redis database 1: the running stack uses database 0, so tests never touch its streams.
export const TEST_REDIS_URL = `redis://127.0.0.1:${REDIS_HOST_PORT}/1`;

// Fresh database with the current schema.sql. Call once per test file.
export async function createTestDatabase(): Promise<Pool> {
  const admin = new Client(`${server}/postgres`);
  await admin.connect().catch((err: Error) => {
    throw new Error(
      `Postgres on 127.0.0.1:${POSTGRES_HOST_PORT} failed (${err.message}). Is it up? docker compose up -d postgres`,
    );
  });
  await admin.query("DROP DATABASE IF EXISTS blinkut_test WITH (FORCE)");
  await admin.query("CREATE DATABASE blinkut_test");
  await admin.end();

  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 20 });
  await pool.query(readFileSync(join(root, "db/schema.sql"), "utf8"));
  return pool;
}

// Empty Redis test database. Caller must quit() it.
export async function createTestRedis(): Promise<Redis> {
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 1 });
  await redis.flushdb();
  return redis;
}

// The app's Redis client has no offline queue, so commands fail until it has
// connected. Production retries on the next tick; tests wait instead.
export async function redisReady(app: INestApplication): Promise<void> {
  const redis = app.get<Redis>(REDIS);
  if (redis.status !== "ready") await once(redis, "ready");
}
