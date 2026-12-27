import { ConfigModule } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import { PG_POOL, PostgresModule } from "./postgres.module";

describe("PostgresModule", () => {
  it("survives an idle-connection error (e.g. Postgres restarted) instead of crashing", async () => {
    process.env.DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PostgresModule],
    }).compile();
    const pool = moduleRef.get<Pool>(PG_POOL);

    // An 'error' event with no listener throws, which kills a Node process.
    expect(() =>
      pool.emit(
        "error",
        new Error("terminating connection due to administrator command"),
      ),
    ).not.toThrow();

    await moduleRef.close();
  });
});
