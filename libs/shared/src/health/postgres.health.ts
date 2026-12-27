import { Inject, Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { Pool } from 'pg';
import { PG_POOL } from '../postgres.module';
import { runCheck } from './with-timeout';

// Terminus's built-in DB check needs TypeORM, so we ping with plain pg.
@Injectable()
export class PostgresHealthIndicator {
  constructor(
    private readonly indicator: HealthIndicatorService,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  ping() {
    return runCheck(this.indicator, 'postgres', () => this.pool.query('SELECT 1'));
  }
}
