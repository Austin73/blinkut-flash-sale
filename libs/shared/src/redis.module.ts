import {
  Global,
  Inject,
  Logger,
  Module,
  OnApplicationShutdown,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";

export const REDIS = Symbol("REDIS");

@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redis = new Redis(config.getOrThrow<string>("REDIS_URL"), {
          // While disconnected, fail commands at once instead of queueing them:
          // under a spike a growing in-memory queue is hidden backpressure.
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
        });
        // ioredis reconnects by itself; without a listener it prints a stack per attempt.
        redis.on("error", (err) => new Logger("Redis").warn(err.message));
        return redis;
      },
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  onApplicationShutdown() {
    this.redis.disconnect();
  }
}
