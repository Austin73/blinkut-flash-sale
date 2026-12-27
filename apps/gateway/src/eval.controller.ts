import {
  BadGatewayException,
  BadRequestException,
  Controller,
  HttpCode,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  Post,
  Req,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { randomUUID } from "crypto";
import type { IncomingMessage } from "http";

const MAX_USERS = 10_000;
const MAX_BODY_BYTES = 10_000;
const ID = /^[A-Za-z0-9._-]{1,64}$/;

// The brief's test hook. The gateway owns it because it alone holds JWT_SECRET:
// Inventory seeds the stock (internal call), the gateway issues the tokens.
// Off unless EVAL_HOOKS=true, and then it answers 404 as if it did not exist.
@Controller("api/eval")
export class EvalController {
  private readonly logger = new Logger(EvalController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
  ) {}

  @Post("setup")
  @HttpCode(200)
  async setup(@Req() req: IncomingMessage) {
    if (this.config.get("EVAL_HOOKS") !== "true") throw new NotFoundException();
    const { store_id, product_id, stock, users } = await readJson(req);
    if (
      typeof store_id !== "string" ||
      !ID.test(store_id) ||
      typeof product_id !== "string" ||
      !ID.test(product_id)
    ) {
      throw new BadRequestException(
        "store_id and product_id: 1-64 of A-Z a-z 0-9 . _ -",
      );
    }
    if (!isIntIn(stock, 0, 1_000_000))
      throw new BadRequestException("stock: integer 0-1000000");
    if (!isIntIn(users, 1, MAX_USERS))
      throw new BadRequestException(`users: integer 1-${MAX_USERS}`);

    await this.seedInventory(
      { store_id, product_id, stock },
      req.headers["x-correlation-id"] as string,
    );

    // Issued only after the seed succeeded: no tokens for a half-done setup.
    return {
      users: Array.from({ length: users as number }, () => {
        const id = `eval-${randomUUID()}`;
        return { id, token: this.jwt.sign({ sub: id }) };
      }),
    };
  }

  private async seedInventory(body: object, correlationId: string) {
    const res = await fetch(
      `${this.config.getOrThrow("INVENTORY_URL")}/internal/eval/seed`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-correlation-id": correlationId,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      },
    ).catch((err: Error) => {
      this.logger.warn(`inventory seed unreachable: ${err.message}`);
      return null;
    });
    if (res?.status === 400) throw new BadRequestException(await res.text());
    if (!res?.ok)
      throw new BadGatewayException("inventory could not seed the stock");
  }
}

function isIntIn(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

// The gateway's body parser is off (bodies stream through the proxy untouched),
// so this one route reads its small JSON body itself.
async function readJson(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new PayloadTooLargeException();
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed;
  } catch {
    // fall through
  }
  throw new BadRequestException("body must be a JSON object");
}
