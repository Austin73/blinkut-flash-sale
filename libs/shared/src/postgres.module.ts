import {
  Global,
  Inject,
  Logger,
  Module,
  OnApplicationShutdown,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Pool } from "pg";

export const PG_POOL = Symbol("PG_POOL");

// One bounded pool per service. Plain SQL only: no ORM (see CLAUDE.md).
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const pool = new Pool({
          connectionString: config.getOrThrow<string>("DATABASE_URL"),
          max: Number(config.get("PG_POOL_MAX") ?? 10),
          connectionTimeoutMillis: 2000, // fail fast instead of queueing forever
        });
        // Idle clients emit 'error' when Postgres drops them (restart, failover).
        // Unhandled, that kills the process; the pool discards the client itself.
        pool.on("error", (err) => new Logger("Postgres").warn(err.message));
        return pool;
      },
    },
  ],
  exports: [PG_POOL],
})
export class PostgresModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  onApplicationShutdown() {
    return this.pool.end();
  }
}
