import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HealthModule, PostgresModule, RedisModule } from '@app/shared';
import { NotificationConsumer } from './notification.consumer';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PostgresModule,
    RedisModule,
    HealthModule.register({ postgres: true, redis: true }),
  ],
  providers: [NotificationConsumer],
})
export class AppModule {}
