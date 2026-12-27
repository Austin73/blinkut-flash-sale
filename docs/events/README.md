# Event schemas

JSON Schema (draft 2020-12), one file per event type, plus [the envelope](envelope.schema.json). These files are the contract: `test/event-contracts.spec.ts` checks every emitted type has one, and `scripts/check-event-contracts.mjs` validates every event the running stack has written (outbox tables) and a sample of real stream envelopes against them (part of `scripts/smoke.sh`).

Transport: Redis Streams `<producer>.events.<partition>` (8 partitions, partition = hash(key) % 8), one field `event` holding the envelope JSON. At least once: consumers dedupe on `event_id`. Same key, same partition, so one product's (or one order's) events stay in order.

Versioning: `version` is 1 for every type. Adding an optional field keeps the version (consumers ignore unknown fields and default missing ones); removing, renaming or changing a field's meaning needs a new version published alongside the old one. Two optional fields were added this way: `product.upserted.is_flash` and `order.cancelled.user_id` (older events lack them, and the live check sees those events).

`?` marks an optional field.

| Type | Producer | Consumers | Key | Payload | Meaning |
| ---- | -------- | --------- | --- | ------- | ------- |
| [`order.cancelled`](order.cancelled.schema.json) | Checkout | Inventory (saga), Notification | `order_id` | order_id, reservation_id, user_id?, reason | The order will not complete. Inventory releases the hold if still held; Notification tells the buyer. |
| [`order.confirmed`](order.confirmed.schema.json) | Checkout | Notification | `order_id` | order_id, user_id, amount_paise | Paid and committed: the order is final. |
| [`order.created`](order.created.schema.json) | Checkout | Checkout (payment requester) | `order_id` | order_id, user_id, reservation_id, amount_paise, payment_due_at | An order awaits payment. The payment requester asks the provider to charge it (Idempotency-Key = order_id). |
| [`payment.succeeded`](payment.succeeded.schema.json) | Checkout | Inventory (saga) | `order_id` | order_id, reservation_id, user_id, payment_id | The provider confirmed payment; Inventory commits the hold. |
| [`product.upserted`](product.upserted.schema.json) | Inventory | Catalog | `store_id:product_id` | store_id, product_id, name, price_paise, is_flash? | A product was created or replaced at a store (seed, eval hook). Written before the stock.changed of the same transaction, same key. |
| [`refund.requested`](refund.requested.schema.json) | Checkout | Checkout (refund requester) | `order_id` | order_id, amount_paise, payment_id? | Money was taken for an order that will not complete; the refund requester asks the provider to refund (Idempotency-Key = order_id). |
| [`reservation.commit_rejected`](reservation.commit_rejected.schema.json) | Inventory | Checkout (saga results) | `order_id` | order_id, reservation_id, reason | Payment succeeded but the hold could not be committed; Checkout cancels and refunds. |
| [`reservation.committed`](reservation.committed.schema.json) | Inventory | Checkout (saga results) | `order_id` | order_id, reservation_id | Payment succeeded and the held units are now sold. |
| [`reservation.expired`](reservation.expired.schema.json) | Inventory | (none) | `store_id:product_id` | reservation_id | A hold passed its TTL and the sweeper returned its units (a stock.changed follows in the same transaction). |
| [`reservation.released`](reservation.released.schema.json) | Inventory | (none) | `order_id` | order_id, reservation_id | A cancelled order's hold was released and its units returned (a stock.changed follows). |
| [`stock.changed`](stock.changed.schema.json) | Inventory | Catalog | `store_id:product_id` | store_id, product_id, available, stock_version | Absolute stock after a change (reserve, release, expiry, upsert). Consumers keep the highest stock_version: late or repeated events never move stock backwards. |

Provider webhooks (`POST /api/payments/webhook`) are HTTP, not stream events: see `docs/openapi.yaml`.
