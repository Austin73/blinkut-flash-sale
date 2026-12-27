CREATE SCHEMA inventory;
CREATE SCHEMA checkout;
CREATE SCHEMA catalog;
CREATE SCHEMA notification;

-- Inventory: source of truth
CREATE TABLE inventory.stock (
  store_id   text NOT NULL,
  product_id text NOT NULL,
  name       text NOT NULL, -- Inventory is the per-store product master
  available  int  NOT NULL CHECK (available >= 0),
  version    bigint NOT NULL DEFAULT 1,
  -- Inventory owns the price; integer paise, never floats, for money.
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  is_flash   boolean NOT NULL DEFAULT false, -- flash sale: waiting room applies
  PRIMARY KEY (store_id, product_id)
);
CREATE TABLE inventory.reservations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    text NOT NULL,
  store_id   text NOT NULL,
  product_id text NOT NULL,
  qty        int  NOT NULL CHECK (qty > 0),
  -- Price agreed at reserve time; Checkout charges this, not the current price.
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  status     text NOT NULL DEFAULT 'HELD' CHECK (status IN ('HELD','COMMITTED','RELEASED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id, product_id) REFERENCES inventory.stock
);
CREATE INDEX ON inventory.reservations (expires_at) WHERE status = 'HELD';

-- Checkout: orders and saga state
CREATE TABLE checkout.orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        text NOT NULL,
  reservation_id uuid NOT NULL UNIQUE,
  amount_paise   bigint NOT NULL CHECK (amount_paise >= 0),
  status         text NOT NULL CHECK (status IN ('PENDING_PAYMENT','CONFIRMING','CONFIRMED','CANCELLED')),
  refund_status  text CHECK (refund_status IN ('REQUESTED','DONE')),
  payment_due_at timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON checkout.orders (payment_due_at) WHERE status = 'PENDING_PAYMENT';
CREATE TABLE checkout.idempotency_keys (
  user_id      text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid NOT NULL REFERENCES checkout.orders,
  response     jsonb NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE checkout.payment_events (
  event_id    text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES checkout.orders,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Catalog: read model
CREATE TABLE catalog.products (
  store_id      text NOT NULL,
  product_id    text NOT NULL,
  name          text NOT NULL,
  price_paise   bigint NOT NULL,
  is_flash      boolean NOT NULL DEFAULT false,
  available     int NOT NULL DEFAULT 0,
  stock_version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, product_id)
);

CREATE TABLE notification.sent (
  order_id uuid NOT NULL,
  kind     text NOT NULL,
  sent_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, kind)
);

-- Outbox for producers, dedupe table for consumers
DO $$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['inventory','checkout'] LOOP
    EXECUTE format('CREATE TABLE %I.outbox (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      type text NOT NULL,
      key text NOT NULL,
      correlation_id text NOT NULL,
      payload jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      published_at timestamptz)', s);
    EXECUTE format('CREATE INDEX ON %I.outbox (id) WHERE published_at IS NULL', s);
  END LOOP;
  FOREACH s IN ARRAY ARRAY['inventory','checkout','catalog','notification'] LOOP
    EXECUTE format('CREATE TABLE %I.processed_events (
      consumer text NOT NULL,
      event_id uuid NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (consumer, event_id))', s);
  END LOOP;
END $$;