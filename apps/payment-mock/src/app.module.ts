import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { HealthModule, PostgresModule, RedisModule } from "@app/shared";
import { ProviderController } from "./provider/provider.controller";
import { ProviderService } from "./provider/provider.service";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PostgresModule,
    RedisModule,
    HealthModule.register({ postgres: true, redis: true }),
  ],
  controllers: [ProviderController],
  providers: [ProviderService],
})
export class AppModule {}
