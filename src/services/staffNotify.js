// WhatsApp notifications to the hotel's own staff number.
const { nanoid } = require('nanoid');
const { query } = require('../db/pool');
const whatsapp = require('./whatsapp');

const LABEL = { urgent: 'Urgent', needs_approval: 'Needs attention', human_requested: 'Wants a human', booking: 'New booking request' };

// The WhatsApp id is stored so that a reply quoting this message finds its way
// back to the right conversation (see routes/whatsapp.js).
async function notifyStaff({ hotel, conversationId, tier, guestMessage, guestMessageEnglish, language, channel = 'web chat' }) {
  if (!LABEL[tier]) return;
  if (!hotel.whatsapp_enabled || !hotel.staff_whatsapp_number || !hotel.whatsapp_phone_number_id || !hotel.whatsapp_access_token) return;
  try {
    const lang = language && language !== 'en' ? ` (${language})` : '';
    const res = await whatsapp.sendMessage({
      phoneNumberId: hotel.whatsapp_phone_number_id,
      accessToken: hotel.whatsapp_access_token,
      to: hotel.staff_whatsapp_number,
      text: `*${LABEL[tier]}* — ${channel}${lang}\n\n${guestMessageEnglish || guestMessage}\n\n_Reply directly to this message to respond to the guest._`,
    });
    const id = res?.messages?.[0]?.id;
    if (id) {
      await query('INSERT INTO whatsapp_message_links (id, hotel_id, conversation_id, wa_message_id) VALUES ($1, $2, $3, $4)',
        [nanoid(12), hotel.id, conversationId, id]);
    }
  } catch (e) {
    // Never let a notification failure break the guest's reply
    console.warn('[staffNotify] failed', e.message);
  }
}

module.exports = { notifyStaff };
