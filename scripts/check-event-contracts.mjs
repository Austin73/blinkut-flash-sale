// Contract check against the running stack: every payload ever written to the
// outbox tables, and a sample of real envelopes on the Redis streams, must match
// docs/events/*.schema.json. Usage: node scripts/check-event-contracts.mjs
import { readFileSync, readdirSync } from "fs";
import { createRequire } from "module";
import pg from "pg";
import Redis from "ioredis";

const require = createRequire(import.meta.url);
const { validate } = require("./lib/schema-lite.js");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter((l) => /^\w+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
const schemas = Object.fromEntries(readdirSync("docs/events").filter((f) => f.endsWith(".schema.json"))
  .map((f) => [f.replace(".schema.json", ""), JSON.parse(readFileSync(`docs/events/${f}`, "utf8"))]));

const db = new pg.Client({ host: "localhost", port: Number(env.POSTGRES_HOST_PORT ?? 5433), user: env.POSTGRES_USER,
  password: env.POSTGRES_PASSWORD, database: "blinkut" });
await db.connect();
const { rows } = await db.query("SELECT 'inventory' AS producer, type, payload FROM inventory.outbox UNION ALL SELECT 'checkout', type, payload FROM checkout.outbox");
await db.end();

const counts = {};
const failures = [];
for (const r of rows) {
  counts[r.type] = (counts[r.type] ?? 0) + 1;
  const s = schemas[r.type];
  const errs = s ? validate(s, r.payload) : ["no schema for this type"];
  if (errs.length) failures.push({ type: r.type, errors: errs, payload: r.payload });
}

const redis = new Redis({ port: Number(env.REDIS_HOST_PORT ?? 6380), lazyConnect: true });
await redis.connect();
let envelopes = 0;
for (const producer of ["inventory", "checkout"]) for (let p = 0; p < 8; p++) {
  for (const [, fields] of await redis.xrevrange(`${producer}.events.${p}`, "+", "-", "COUNT", 50)) {
    envelopes++;
    const e = JSON.parse(fields[1]);
    const errs = [...validate(schemas.envelope, e), ...(schemas[e.type] ? validate(schemas[e.type], e.payload) : ["no schema"])];
    if (errs.length) failures.push({ type: `envelope:${e.type}`, errors: errs, payload: e });
  }
}
redis.disconnect();

console.log(JSON.stringify({ payloads_checked: rows.length, by_type: counts, envelopes_checked: envelopes, failures: failures.length,
  first_failures: failures.slice(0, 5) }, null, 2));
process.exit(failures.length ? 1 : 0);
