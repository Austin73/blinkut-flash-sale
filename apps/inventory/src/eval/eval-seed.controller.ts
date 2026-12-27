import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  NotFoundException,
  Post,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { ProductService } from "../products/product.service";

const EVAL_PRICE_PAISE = 10_000; // the brief's setup body has no price: ₹100
const ID = /^[A-Za-z0-9._-]{1,64}$/;

// Inventory's half of the brief's POST /api/eval/setup. Internal only: the gateway
// calls it and never routes /internal/* from outside. Off unless EVAL_HOOKS=true,
// checked here too (defence in depth), and answering 404 as if it did not exist.
@Controller("internal/eval")
export class EvalSeedController {
  constructor(
    private readonly products: ProductService,
    private readonly config: ConfigService,
  ) {}

  @Post("seed")
  @HttpCode(204)
  async seed(
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Body() body: unknown,
  ) {
    if (this.config.get("EVAL_HOOKS") !== "true") throw new NotFoundException();
    const { store_id, product_id, stock } = (body ?? {}) as Record<
      string,
      unknown
    >;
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
    if (
      typeof stock !== "number" ||
      !Number.isInteger(stock) ||
      stock < 0 ||
      stock > 1_000_000
    ) {
      throw new BadRequestException(
        "stock must be an integer from 0 to 1000000",
      );
    }
    await this.products.upsert(
      {
        storeId: store_id,
        productId: product_id,
        name: product_id,
        pricePaise: EVAL_PRICE_PAISE,
        available: stock,
        isFlash: true, // eval products model the 8 PM drop
      },
      correlationId || `eval-${randomUUID()}`,
      { cancelHolds: true },
    );
  }
}
