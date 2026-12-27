import { DynamicModule, Module, Provider } from "@nestjs/common";
import { TerminusModule } from "@nestjs/terminus";
import { HealthController, READINESS_CHECKS } from "./health.controller";
import { PostgresHealthIndicator } from "./postgres.health";
import { RedisHealthIndicator } from "./redis.health";

export interface HealthOptions {
  postgres: boolean;
  redis: boolean;
}

// Each app enables only the dependencies it really has, so e.g. the gateway
// is never taken out of rotation because Postgres is down.
@Module({})
export class HealthModule {
  static register(options: HealthOptions): DynamicModule {
    const providers: Provider[] = [];
    const inject: unknown[] = [];
    if (options.postgres)
      (providers.push(PostgresHealthIndicator),
        inject.push(PostgresHealthIndicator));
    if (options.redis)
      (providers.push(RedisHealthIndicator), inject.push(RedisHealthIndicator));

    providers.push({
      provide: READINESS_CHECKS,
      inject: inject as never[],
      useFactory: (...indicators: { ping(): Promise<unknown> }[]) =>
        indicators.map((i) => () => i.ping()),
    });

    return {
      module: HealthModule,
      imports: [TerminusModule],
      controllers: [HealthController],
      providers,
    };
  }
}
