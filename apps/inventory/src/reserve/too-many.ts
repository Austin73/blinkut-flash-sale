import { HttpException, HttpStatus } from "@nestjs/common";

// A 429 that carries its Retry-After (the controller sets the header).
export class TooManyRequests extends HttpException {
  constructor(readonly retryAfterSec: number, body: Record<string, unknown>) {
    super(body, HttpStatus.TOO_MANY_REQUESTS);
  }
}
