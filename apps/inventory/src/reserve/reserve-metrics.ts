import { metrics } from "@app/shared";
import { Counter } from "prom-client";

// HTTP status alone cannot tell a waiting-room 429 from an overload 429, or a
// cached 409 from one decided by Postgres.
export const reserveOutcomes = new Counter({
  name: "reserve_outcomes_total",
  help: "Reserve attempts by outcome: reserved, sold_out, sold_out_cached, waiting_room, overloaded, not_found",
  labelNames: ["outcome"],
  registers: [metrics],
});

// Create every series at 0 now. A counter first scraped at 100 has no earlier
// sample, so Prometheus sees no increase: a burst between two scrapes would vanish.
for (const outcome of ["reserved", "sold_out", "sold_out_cached", "waiting_room", "overloaded", "not_found"]) {
  reserveOutcomes.inc({ outcome }, 0);
}
