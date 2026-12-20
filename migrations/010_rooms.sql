-- Room types a hotel sells. source/external_id are for a later connection to a
-- hotel system (such as UhuruPMS) that owns the rooms and the real availability.
CREATE TABLE IF NOT EXISTS room_types (
  id           TEXT PRIMARY KEY,
  hotel_id     TEXT NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT,
  price        NUMERIC(12,2),
  currency     TEXT NOT NULL DEFAULT 'USD',
  max_guests   INTEGER NOT NULL DEFAULT 2,
  quantity     INTEGER NOT NULL DEFAULT 1,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  source       TEXT NOT NULL DEFAULT 'manual',
  external_id  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_room_types_hotel ON room_types(hotel_id) WHERE active;
ALTER TABLE room_types ENABLE ROW LEVEL SECURITY;

-- A booking being put together message by message on WhatsApp.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS booking_draft JSONB;

-- FALSE when the answer could not be delivered (WhatsApp closes after 24 hours).
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS guest_notified BOOLEAN;
