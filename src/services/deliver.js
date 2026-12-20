// Gets a staff message to the guest. The website chat picks it up from the
// database by itself; a WhatsApp guest only sees what is actually sent.
const { query } = require('../db/pool');
const whatsapp = require('./whatsapp');

// Returns { ok: true } or { ok: false, reason }.
async function deliverToGuest(conversationId, text) {
  const { rows } = await query(
    `SELECT c.channel, c.guest_session, h.whatsapp_enabled, h.whatsapp_phone_number_id, h.whatsapp_access_token
     FROM conversations c JOIN hotels h ON h.id = c.hotel_id WHERE c.id = $1`, [conversationId]);
  const c = rows[0];
  if (!c) return { ok: false, reason: 'This conversation no longer exists.' };
  if (c.channel !== 'whatsapp') return { ok: true };
  if (!c.whatsapp_enabled || !c.whatsapp_phone_number_id || !c.whatsapp_access_token) {
    return { ok: false, reason: 'WhatsApp is switched off in Settings, so the guest did not get this.' };
  }
  try {
    await whatsapp.sendMessage({
      phoneNumberId: c.whatsapp_phone_number_id, accessToken: c.whatsapp_access_token, to: c.guest_session, text,
    });
    return { ok: true };
  } catch (e) {
    console.warn('[deliver] WhatsApp message not delivered', e.message);
    return {
      ok: false,
      reason: /131047|re-?engagement/i.test(e.message)
        ? "WhatsApp did not send this: the guest's last message is more than 24 hours old. Please call or message them yourself."
        : 'WhatsApp did not send this. Please call or message the guest yourself.',
    };
  }
}

module.exports = { deliverToGuest };
