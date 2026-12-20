-- Meta signs each WhatsApp message with the app secret of the hotel's Meta app.
ALTER TABLE hotels ADD COLUMN IF NOT EXISTS whatsapp_app_secret TEXT;

-- What visitors write on the website's contact page.
CREATE TABLE IF NOT EXISTS contact_messages (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  property    TEXT,
  topic       TEXT,
  message     TEXT NOT NULL,
  handled_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contact_messages_created ON contact_messages(created_at DESC);
ALTER TABLE contact_messages ENABLE ROW LEVEL SECURITY;
