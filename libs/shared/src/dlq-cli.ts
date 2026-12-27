import { Type } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type Redis from "ioredis";
import { REDIS } from "./redis.module";
import { StreamConsumerBase } from "./stream-consumer";

const USAGE = "usage: dlq list [group] | dlq replay <group> (--all | <dlq-id>...) | dlq discard <group> <dlq-id>...";

// The commands, separate from Nest so they can be tested. Exit codes: 0 ok,
// 1 some replays still failing, 2 usage error.
export async function dlqCommand(consumers: StreamConsumerBase[], argv: string[]): Promise<{ exitCode: number; output: unknown }> {
  const [cmd, group, ...rest] = argv;
  const usage = (why: string) => ({ exitCode: 2, output: { error: why, usage: USAGE, groups: consumers.map((c) => c.group) } });
  if (cmd === "list") {
    const chosen = consumers.filter((c) => !group || c.group === group);
    if (!chosen.length) return usage(`unknown group ${group}`);
    const output = [];
    for (const c of chosen) {
      const dl = await c.deadLetters(1000);
      output.push({ group: c.group, count: dl.length, entries: dl.map((d) => ({ dlqId: d.dlqId, attempts: d.attempts, error: d.error,
        stream: d.stream, type: typeof d.event === "string" ? "(unparseable)" : d.event.type,
        event_id: typeof d.event === "string" ? undefined : d.event.event_id })) });
    }
    return { exitCode: 0, output };
  }
  const c = consumers.find((x) => x.group === group);
  if (cmd !== "replay" && cmd !== "discard") return usage(`unknown command ${cmd ?? ""}`);
  if (!c) return usage(`unknown group ${group ?? ""}`);
  if (cmd === "replay") {
    if (!rest.length) return usage("replay needs --all or dlq ids");
    const r = await c.replayDeadLetters(rest.includes("--all") ? {} : { ids: rest });
    return { exitCode: r.failed.length ? 1 : 0, output: r };
  }
  if (!rest.length) return usage("discard needs explicit dlq ids (no --all: discarding loses the event)");
  return { exitCode: 0, output: { discarded: await c.discardDeadLetters(rest) } };
}

// Entry point for apps/<service>/src/dlq.ts, run inside the service's container:
//   docker compose exec catalog node dist/apps/catalog/src/dlq.js list
// Boots the app context with every timer off, so it does not start consuming.
export async function runDlqCli(module: Type<unknown>, consumerTypes: Type<StreamConsumerBase>[]) {
  for (const k of ["CONSUMER_INTERVAL_MS", "RELAY_INTERVAL_MS", "SWEEPER_INTERVAL_MS", "PAYMENT_SWEEP_INTERVAL_MS"]) process.env[k] = "0";
  const app = await NestFactory.createApplicationContext(module, { logger: ["error", "warn"] });
  try {
    // The shared client fails fast (no offline queue): wait for the connection.
    const redis = app.get<Redis>(REDIS);
    if (redis.status !== "ready") await new Promise((resolve) => redis.once("ready", resolve));
    const r = await dlqCommand(consumerTypes.map((t) => app.get(t)), process.argv.slice(2));
    process.stdout.write(JSON.stringify(r.output, null, 2) + "\n");
    process.exitCode = r.exitCode;
  } finally {
    await app.close();
  }
}
