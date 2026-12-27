-- schema.sql only runs on a fresh database. For an existing one:
--   docker compose exec -T postgres psql -U blinkut -d blinkut < db/migrations/001_is_flash.sql
ALTER TABLE inventory.stock ADD COLUMN IF NOT EXISTS is_flash boolean NOT NULL DEFAULT false;
