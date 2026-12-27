import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { EvalController } from "./eval.controller";
import { RootController } from "./root.controller";
import { HealthModule, RedisModule } from "@app/shared";

// No PostgresModule: the gateway holds no data. Redis is for rate limits
// and the waiting room, so a Postgres outage must not take it out of rotation.
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    RedisModule,
    HealthModule.register({ postgres: false, redis: true }),
    // Only the gateway holds JWT_SECRET: it alone can issue and verify tokens.
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>("JWT_SECRET"),
        signOptions: { algorithm: "HS256", expiresIn: "1h" },
        verifyOptions: { algorithms: ["HS256"], clockTolerance: 30 },
      }),
    }),
  ],
  controllers: [RootController, EvalController],
})
export class AppModule {}
