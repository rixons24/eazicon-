-- Supabase publishes tables in the public schema through its own web API.
-- With row level security on and no policies, that API returns nothing, so
-- password hashes and guest chats stay private. This backend connects as the
-- table owner, which is not affected, on Supabase or on Render Postgres.
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE hotels ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE operators ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE discovery_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_message_links ENABLE ROW LEVEL SECURITY;
