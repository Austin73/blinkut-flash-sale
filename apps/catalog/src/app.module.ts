import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { HealthModule, PostgresModule, RedisModule } from "@app/shared";
import { StreamConsumer } from "./consumer/stream.consumer";
import { CatalogCache } from "./products/catalog-cache";
import { ProductsController } from "./products/products.controller";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PostgresModule,
    RedisModule,
    HealthModule.register({ postgres: true, redis: true }),
  ],
  controllers: [ProductsController],
  providers: [StreamConsumer, CatalogCache],
})
export class AppModule {}
