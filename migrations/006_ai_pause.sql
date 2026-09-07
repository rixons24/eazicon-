-- Tracks whether the AI should stop auto-replying to a conversation because
-- a human has taken over. Without this, "talk to a human" was just a label —
-- nothing actually stopped the AI from answering the guest's next message
-- behind the human's back. Once true, new guest messages get logged for
-- staff but get no AI-generated reply, until a manager explicitly resumes it.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ai_paused BOOLEAN NOT NULL DEFAULT FALSE;
