import { Inject, Injectable } from "@nestjs/common";
import { HealthIndicatorService } from "@nestjs/terminus";
import Redis from "ioredis";
import { REDIS } from "../redis.module";
import { runCheck } from "./with-timeout";

@Injectable()
export class RedisHealthIndicator {
  constructor(
    private readonly indicator: HealthIndicatorService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  ping() {
    return runCheck(this.indicator, "redis", () => this.redis.ping());
  }
}
