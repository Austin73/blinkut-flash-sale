import { Controller, Get, Inject } from "@nestjs/common";
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorFunction,
} from "@nestjs/terminus";

export const READINESS_CHECKS = Symbol("READINESS_CHECKS");

@Controller()
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    @Inject(READINESS_CHECKS)
    private readonly checks: HealthIndicatorFunction[],
  ) {}

  // Liveness: "is the process alive?" Never checks dependencies,
  // otherwise a DB outage would make the orchestrator restart every service.
  @Get("healthz")
  liveness() {
    return { status: "ok" };
  }

  // Readiness: "can I serve traffic right now?" 503 if a dependency is down.
  @Get("readyz")
  @HealthCheck()
  readiness() {
    return this.health.check(this.checks);
  }
}
