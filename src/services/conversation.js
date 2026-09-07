// Get or create a conversation for a guest. guestSession is whatever stable
// identifier the channel provides: a random session id from localStorage
// for the web widget, or the guest's WhatsApp phone number for that channel.
// Shared across all inbound channels so the tiering/translation pipeline
// downstream never needs to know which one a message came from.

const { nanoid } = require('nanoid');
const { query } = require('../db/pool');

// Also returns aiPaused and storedLanguage so callers can (a) skip AI
// processing entirely once a human has taken over, and (b) fall back to the
// guest's last known language for short/ambiguous future messages instead
// of guessing cold every time.
async function ensureConversation(hotelId, guestSession, channel = 'web') {
  const { rows } = await query(
    "SELECT id, ai_paused, guest_language FROM conversations WHERE hotel_id = $1 AND guest_session = $2 AND status = 'open'",
    [hotelId, guestSession]
  );
  if (rows[0]) {
    return { id: rows[0].id, isNew: false, aiPaused: rows[0].ai_paused, storedLanguage: rows[0].guest_language };
  }
  const id = nanoid(12);
  await query(
    'INSERT INTO conversations (id, hotel_id, guest_session, channel) VALUES ($1, $2, $3, $4)',
    [id, hotelId, guestSession, channel]
  );
  return { id, isNew: true, aiPaused: false, storedLanguage: null };
}

module.exports = { ensureConversation };
