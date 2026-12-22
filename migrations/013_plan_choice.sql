-- What the hotel picked on the price page: {"rooms": 12, "voice": false, "yearly": false}.
-- The price is worked out from it (public/pricing.js), never stored.
ALTER TABLE hotels ADD COLUMN IF NOT EXISTS plan_choice JSONB;
