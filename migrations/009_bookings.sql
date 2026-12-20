-- Booking requests made in the chat. The table exists since 001; these columns
-- record who answered it. Nothing is ever confirmed without staff.
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS staff_note TEXT;
ALTER TABLE booking_requests ADD COLUMN IF NOT EXISTS handled_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_bookings_conversation ON booking_requests(conversation_id, status);
